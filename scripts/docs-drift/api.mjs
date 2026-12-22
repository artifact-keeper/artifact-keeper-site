// Compares two versions of the backend's OpenAPI spec, both cleaned by build-api-reference.mjs.

const METHODS = ['get', 'post', 'put', 'patch', 'delete', 'head', 'options'];
const TEXT = new Set(['description', 'summary', 'title', 'x-dropped', 'example', 'examples']);

/** The node without its texts. Below `properties`, a key is a field name, also if it is "title". */
function shape(node, fields = false) {
  if (Array.isArray(node)) return node.map((x) => shape(x));
  if (!node || typeof node !== 'object') return node;
  const keys = Object.keys(node).filter((k) => fields || !TEXT.has(k)).sort();
  return Object.fromEntries(keys.map((k) => [k, shape(node[k], k === 'properties' && !fields)]));
}
const same = (a, b) => JSON.stringify(shape(a)) === JSON.stringify(shape(b));
const sorted = (list) => [...list].sort();

const operations = (spec) =>
  new Map(Object.entries(spec.paths).flatMap(([path, item]) => METHODS.filter((m) => item[m]).map((m) => [`${m.toUpperCase()} ${path}`, item[m]])));

function refsIn(node, out = new Set()) {
  if (Array.isArray(node)) node.forEach((x) => refsIn(x, out));
  else if (node && typeof node === 'object') {
    if (typeof node.$ref === 'string') out.add(node.$ref.split('/').pop());
    Object.values(node).forEach((x) => refsIn(x, out));
  }
  return out;
}

/** What differs between two maps of name to value: "added a", "removed b", "changed c". */
function changes(before, after, what) {
  const names = sorted(new Set([...before.keys(), ...after.keys()]));
  return names.flatMap((n) => {
    if (!before.has(n)) return [`added ${what} ${n}`];
    if (!after.has(n)) return [`removed ${what} ${n}`];
    return same(before.get(n), after.get(n)) ? [] : [`changed ${what} ${n}`];
  });
}

function operationChanges(a, b) {
  const params = (op) => new Map((op.parameters ?? []).map((p) => [p.name, p]));
  const out = [
    ...changes(params(a), params(b), 'parameter'),
    ...changes(new Map(Object.entries(a.responses ?? {})), new Map(Object.entries(b.responses ?? {})), 'response'),
  ];
  if (!same(a.requestBody ?? null, b.requestBody ?? null)) out.push('changed request body');
  if (!out.length && !same(a, b)) out.push('changed other details');
  return out;
}

function schemaChanges(a, b) {
  const out = changes(new Map(Object.entries(a.properties ?? {})), new Map(Object.entries(b.properties ?? {})), 'field');
  if (!same(sorted(a.required ?? []), sorted(b.required ?? []))) out.push('changed which fields are required');
  if (!same(a.enum ?? null, b.enum ?? null)) out.push('changed the allowed values');
  return out.length ? out : ['changed other details'];
}

/**
 * Returns { added, removed, changed, schemas, texts }. `changed` holds operations whose own entry
 * differs; `schemas` the shared types that differ, with the number of operations that use them.
 */
export function compareSpecs(before, after) {
  const a = operations(before);
  const b = operations(after);
  const common = [...b.keys()].filter((k) => a.has(k));
  const changed = common.filter((k) => !same(a.get(k), b.get(k))).map((k) => ({ operation: k, changes: operationChanges(a.get(k), b.get(k)) }));

  const old = before.components?.schemas ?? {};
  const now = after.components?.schemas ?? {};
  const users = new Map();
  for (const [key, op] of b) {
    const seen = new Set();
    const queue = [...refsIn(op)];
    while (queue.length) {
      const name = queue.pop();
      if (seen.has(name)) continue;
      seen.add(name);
      queue.push(...refsIn(now[name]));
    }
    for (const name of seen) users.set(name, [...(users.get(name) ?? []), key]);
  }
  const shared = Object.keys(now).filter((n) => old[n] !== undefined);
  const schemas = shared.filter((n) => !same(old[n], now[n]) && users.has(n)).map((n) => ({ schema: n, changes: schemaChanges(old[n], now[n]), usedBy: users.get(n).length }));
  const textOnly = (x, y) => same(x, y) && JSON.stringify(x) !== JSON.stringify(y);
  return {
    added: [...b.keys()].filter((k) => !a.has(k)),
    removed: [...a.keys()].filter((k) => !b.has(k)),
    changed,
    schemas,
    texts: common.filter((k) => textOnly(a.get(k), b.get(k))).length + shared.filter((n) => textOnly(old[n], now[n])).length,
  };
}
