// Compares routes in hand-written pages with the routes a backend release serves.

/** Routes from the backend's route_inventory.txt: `route <METHOD> <path> <class> ...`. */
export function parseInventory(text) {
  const routes = [];
  const lines = text.split('\n').map((line) => line.trim().split(/\s+/));
  // A FALLBACK answers what no route matches: with 404, unless a real handler takes over (/v2).
  const handled = new Set(lines.filter(([kind, method, , fn]) => kind === 'dispatch' && method === 'FALLBACK' && fn !== '-' && !/not_found$/.test(fn)).map((l) => l[2]));
  for (const [kind, method, path] of lines) {
    if (kind !== 'route') continue;
    if (method !== 'FALLBACK') routes.push({ method, path });
    else if (handled.has(path)) routes.push({ method: 'ANY', path });
  }
  return routes;
}

export const specRoutes = (spec) =>
  Object.entries(spec.paths).flatMap(([path, item]) =>
    Object.keys(item).filter((m) => /^(get|post|put|patch|delete|head)$/.test(m)).map((m) => ({ method: m.toUpperCase(), path })));

const segments = (path) => path.replace(/\/+$/, '').split('/').slice(1);
const isParam = (s) => /^[:*]/.test(s) || /^\{.*\}$/.test(s);
const isRest = (s) => s.startsWith('*') || s.startsWith('{*');
/** A segment the reader fills in: {key}, :id, <name>, $REPO, YOUR_ID, "...". */
const isPlaceholder = (s) => /[{}<>$*]|^:|\.\.\./.test(s) || /^[A-Z][A-Z0-9_]*$/.test(s);

const keyOf = (list) => list.map((s) => (isParam(s) ? '*' : s)).join('/');

/** 2: the route serves the path. 1: only if a placeholder stands for a fixed word. 0: no. */
function match(doc, route, params) {
  let score = 2;
  for (let i = 0; i < route.length; i++) {
    if (isRest(route[i])) return doc.length > i ? score : 0;
    if (i >= doc.length) return 0;
    if (/^(\.\.\.|\*+)$/.test(doc[i]) && i === doc.length - 1) return score;
    if (isParam(route[i]) || route[i] === doc[i]) continue;
    // One segment can hold a parameter and fixed text: `:name.json`.
    if (/[:{]/.test(route[i])) continue;
    // `{action}` can stand for `enable`, but not where the API has a parameter of its own.
    if (!isPlaceholder(doc[i]) || params.has(keyOf(route.slice(0, i)))) return 0;
    score = 1;
  }
  return doc.length === route.length ? score : 0;
}

/**
 * 'ok', 'method' (the path exists, not with this method), 'missing', 'unsure' or 'other' (not a
 * path this can judge: the first segment belongs to no route, so it may be another server) or
 * 'prefix' (the start of routes, with no method given).
 */
export function checkRoute({ method, path }, routes) {
  const doc = segments(path);
  if (!doc.length || !routes.roots.has(doc[0])) return 'other';
  let best = 0;
  let bestWithMethod = 0;
  for (const r of routes.list) {
    const score = match(doc, r.segments, routes.params);
    if (score > best) best = score;
    const fits = !method || r.method === method || r.method === 'ANY' || (method === 'HEAD' && r.method === 'GET');
    if (fits && score > bestWithMethod) bestWithMethod = score;
  }
  if (bestWithMethod === 2) return 'ok';
  if (bestWithMethod === 1) return 'unsure';
  if (best) return best === 2 ? 'method' : 'unsure';
  // A path that ends early, such as `/api/v1/repositories/...`, or a shell variable with "/" in it.
  if (routes.list.some((r) => r.segments.length > doc.length && match(doc, r.segments.slice(0, doc.length), routes.params) === 2)) return method ? 'missing' : 'prefix';
  return /\$/.test(path) ? 'unsure' : 'missing';
}

export function indexRoutes(list) {
  const out = list.map((r) => ({ ...r, segments: segments(r.path) }));
  const params = new Set(out.flatMap((r) => r.segments.flatMap((s, i) => (isParam(s) && !isRest(s) ? [keyOf(r.segments.slice(0, i))] : []))));
  return { list: out, params, roots: new Set(out.map((r) => r.segments[0]).filter((s) => s && !isParam(s))) };
}
