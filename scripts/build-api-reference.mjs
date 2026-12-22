// Writes the REST API reference pages in src/content/docs/docs/reference/api/,
// one page per tag, from two committed files:
//
//   src/data/openapi.json          a cleaned copy of the backend's OpenAPI spec
//   src/data/api-corrections.json  what the spec leaves out or gets wrong: the
//                                  access each operation needs, plain titles and
//                                  notes, fixed parameters and status codes, and
//                                  the release that added it, if after 1.11.0.
//                                  "fields" replaces the text of a schema,
//                                  field, parameter, body or response
//
// Usage:
//   node scripts/build-api-reference.mjs                  write the pages
//   node scripts/build-api-reference.mjs --check          fail if they are out of date
//   node scripts/build-api-reference.mjs --import <file>  replace the spec, then write
//
// To move to a new release, run --import with the spec of that release. The
// script stops on an operation that has no access entry and on a correction
// for an operation that is gone, so check those against the backend code.
import { mkdirSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';

const root = fileURLToPath(new URL('..', import.meta.url));
const SPEC = join(root, 'src/data/openapi.json');
const CORRECTIONS = join(root, 'src/data/api-corrections.json');
const OUT = join(root, 'src/content/docs/docs/reference/api');
const METHODS = ['get', 'post', 'put', 'patch', 'delete'];

// ---------------------------------------------------------------- spec import

// The spec's texts come from code comments. Drop issue and advisory numbers,
// and any sentence that only makes sense next to the code.
const REF = String.raw`(?:[\w-]+)?#\d+|GHSA-[\w-]+|T0\d\d|PR ?\d+ of #\d+`;
const REFS_IN_PARENS = new RegExp(String.raw`\s*\((?:(?:see|since|issue|epic|web|fixes)\s+)?(?:${REF})(?:(?:\s*[,/;&]\s*|\s+)(?:(?:issue|epic|and)\s+)?(?:${REF}))*\)`, 'gi');
const LEADING_REF = new RegExp(String.raw`(^|\s)(?:${REF}):\s*`, 'g');
// Never shown.
const CODE_ONLY = [REF, String.raw`\[\x60`, '::', String.raw`\bPR\b`, 'serde', 'utoipa', 'clippy', 'ToSchema', 'axum', 'sqlx',
  String.raw`migration \d`, 'deseriali[sz]', String.raw`\bstruct\b`, String.raw`\bSELECT\b`, String.raw`\bCTE\b`,
  String.raw`\x60(?:Option|Vec|Some|Self|Path|Uuid)\b`, String.raw`\bCHECK constraint`, String.raw`\bmodule note\b`,
  String.raw`State parameter`, String.raw`\blockstep\b`, String.raw`docs/[\w-]+\.md`, String.raw`\bv1\.\d+\.\d+ SDK`, String.raw`\bpre-138\b`];
// Dropped too, except in the first sentence, which says what the thing is.
const BACKGROUND = ['openapi', String.raw`\bissue\b`, String.raw`\bhandlers?\b`, String.raw`\bfrontend\b`, String.raw`\bround-trip`,
  String.raw`\bmodule\b`, String.raw`\brow\b`, String.raw`\bcolumns?\b`, String.raw`join table`];
const FIRST = new RegExp(CODE_ONLY.join('|'), 'i');
const INTERNAL = new RegExp([...CODE_ONLY, ...BACKGROUND].join('|'), 'i');

const TRAILING_REF = new RegExp(String.raw`[,:]\s*(?:${REF})(?=\))`, 'g');
const dropRefs = (text) => text.replace(/\s*\((?:see )?migration \d+[^)]*\)/gi, '').replaceAll('`None`', '`null`').replace(REFS_IN_PARENS, '').replace(LEADING_REF, '$1').replace(TRAILING_REF, '');

// Returns null when the first sentence has to go. What is left could mislead
// without it, so such a text needs an entry in "fields" of the corrections.
function cleanText(text) {
  const paragraph = dropRefs(text).split(/\n\s*\n/)[0];
  const sentences = paragraph
    .replace(/\s*\n\s*/g, ' ')
    .trim()
    .split(/(?<=[.!?])(?<!\be\.g\.|\bi\.e\.)\s+(?=[A-Z`"])/);
  const balanced = (sentence) => (sentence.match(/`/g) ?? []).length % 2 === 0;
  if (FIRST.test(sentences[0]) || !balanced(sentences[0])) return null;
  // The rest is background. Two sentences are enough.
  return sentences
    .filter((sentence, i) => i === 0 || (!INTERNAL.test(sentence) && balanced(sentence)))
    .slice(0, 2)
    .join(' ')
    .replace(/\s*(?:[—–]|--)\s*/g, ' - ')
    .trim();
}

function cleanSpec(node, key, insideProperties = false) {
  if (Array.isArray(node)) return node.map((item) => cleanSpec(item));
  if (!node || typeof node !== 'object') return node;
  const out = {};
  for (const [name, value] of Object.entries(node)) {
    if (!insideProperties && name === 'summary') {
      out.summary = dropRefs(value).replace(/\s+/g, ' ').trim();
    } else if (!insideProperties && name === 'description' && typeof value === 'string') {
      const text = cleanText(value);
      if (text === null) out['x-dropped'] = true;
      if (text || /^\d{3}$/.test(key)) out[name] = text ?? '';
    } else if (!insideProperties && (name === 'example' || name === 'examples')) {
      continue;
    } else {
      out[name] = cleanSpec(value, name, name === 'properties' && !insideProperties);
    }
  }
  return out;
}

/** The part of the backend's spec that src/data/openapi.json keeps. Also used by check-docs-drift.mjs. */
export function cleanDocument({ openapi, info, paths, components, tags }) {
  return {
    openapi,
    info: { title: info.title, version: info.version },
    tags: cleanSpec(tags),
    paths: cleanSpec(paths),
    components: { schemas: cleanSpec(components.schemas, 'schemas', true) },
  };
}

function importSpec(file) {
  writeFileSync(SPEC, `${JSON.stringify(cleanDocument(JSON.parse(readFileSync(file, 'utf8'))), null, 1)}\n`);
}

// ------------------------------------------------------------------ rendering

let fields = {};
const usedFields = new Set();
const undescribed = new Set();

/** The text of a schema, field, parameter, body or response. `key` names it in "fields". */
function describe(node, key) {
  if (fields[key]) {
    usedFields.add(key);
    return fields[key];
  }
  // A field that can be null has its text on the other half of the union.
  const source = node?.description ? node : (node?.oneOf ?? []).find((part) => part.description || part['x-dropped']) ?? node;
  if (source?.['x-dropped']) undescribed.add(key);
  return source?.description ?? '';
}

const PAGES = {
  Curation: ['curation', 'Curation'], 'age-gate': ['age-gate', 'Age gate'], sso: ['sso', 'Single sign-on'],
  sbom: ['sbom', 'SBOM'], mcp: ['mcp', 'MCP servers'], pypi: ['pypi', 'PyPI'], admin: ['admin', 'Administration'],
  auth: ['auth', 'Authentication'], holds: ['holds', 'Download holds'], quality: ['quality', 'Quality gates and health'],
  peers: ['peers', 'Peers and sync policies'], health: ['health', 'Health checks and metrics'],
};
const pageOf = (tag) => {
  const [slug, title] = PAGES[tag] ?? [];
  const words = tag.replace(/[_-]/g, ' ');
  return { slug: slug ?? tag.toLowerCase().replaceAll('_', '-'), title: title ?? words[0].toUpperCase() + words.slice(1) };
};

const ACCESS = {
  public: 'None. No credentials are needed.',
  optional: 'Optional. Without credentials you can reach public repositories only.',
  user: 'Any signed-in user or API token.',
  self: 'The user themselves, or an admin.',
  'repo-read': 'A signed-in user or API token. You only get data from repositories you can read.',
  'repo-write': 'Write permission on the repository.',
  'repo-delete': 'Delete permission on the repository.',
  'repo-admin': 'Admin permission on the repository.',
  'project-admin': 'An admin of the project, or an instance admin.',
  'group-admin': 'An instance admin, or a user with admin permission on the group.',
  admin: 'Instance admin.',
  special: '', // the note says it all
  'admin-or-token': 'An instance admin, or an API token with the scope below and access to the repository.',
};

const escapeText = (text) =>
  text.split(/(`[^`]*`|\]\([^)]*\))/).map((part, i) => (i % 2 ? part : part.replaceAll('<', '&lt;').replaceAll('*', '\\*'))).join('');
const cell = (text) => escapeText(text).replaceAll('|', '\\|').replace(/\s+/g, ' ');
const refName = (ref) => ref.split('/').pop();
const sentence = (text) => (/[.!?:`)]$/.test(text) ? text : `${text}.`);
const code = (value) => `\`${value}\``;

function typeOf(schema, used) {
  if (!schema || Object.keys(schema).length === 0) return 'any';
  if (schema.$ref) {
    const name = refName(schema.$ref);
    used.add(name);
    return `[${name}](#${name.toLowerCase()})`;
  }
  const union = schema.oneOf ?? schema.anyOf;
  if (union) {
    const parts = union.map((part) => (part.type === 'null' ? 'null' : typeOf(part, used)));
    return [...new Set(parts)].join(' or ');
  }
  if (schema.allOf) return schema.allOf.map((part) => typeOf(part, used)).join(' and ');
  if (schema.enum) return schema.enum.map((value) => code(value)).join(', ');
  const types = [schema.type ?? 'any'].flat();
  return types
    .map((type) => {
      if (type === 'array') return `array of ${typeOf(schema.items, used)}`;
      if (type === 'object' && schema.additionalProperties && typeof schema.additionalProperties === 'object')
        return `map of string to ${typeOf(schema.additionalProperties, used)}`;
      if (type === 'object' && schema.properties) return `object (${Object.keys(schema.properties).map(code).join(', ')})`;
      return schema.format && type !== 'null' ? `${type} (${schema.format})` : type;
    })
    .join(' or ');
}

function limits(schema) {
  const notes = [];
  if (schema?.default !== undefined && schema.default !== null) notes.push(`Default: ${code(JSON.stringify(schema.default))}.`);
  if (schema?.maximum !== undefined) notes.push(`Maximum: ${schema.maximum}.`);
  if (schema?.maxLength !== undefined) notes.push(`Maximum length: ${schema.maxLength}.`);
  return notes;
}

const table = (head, rows) =>
  [`| ${head.join(' | ')} |`, `|${head.map(() => '---').join('|')}|`, ...rows.map((row) => `| ${row.join(' | ')} |`)].join('\n');

function renderSchema(name, schema, used) {
  const out = [`### ${name}`];
  const about = describe(schema, name);
  if (about) out.push(escapeText(sentence(about)));
  const parts = schema.allOf ?? [schema];
  const included = parts.filter((part) => part.$ref).map((part) => typeOf(part, used));
  if (included.length) out.push(`Has every field of ${included.join(' and ')}${parts.some((part) => part.properties) ? ', and these' : ''}.`);
  const rows = parts.flatMap((part) =>
    Object.entries(part.properties ?? {}).map(([field, value]) => [
      code(field),
      typeOf(value, used).replaceAll('|', '\\|'),
      part.required?.includes(field) ? 'Yes' : 'No',
      cell([describe(value, `${name}.${field}`), ...limits(value)].map((text) => text && sentence(text)).filter(Boolean).join(' ')),
    ]),
  );
  if (rows.length) out.push(table(['Field', 'Type', 'Required', 'Description'], rows));
  else if (schema.enum) out.push(`One of: ${schema.enum.map(code).join(', ')}.`);
  else if (!included.length) out.push(`Type: ${typeOf(schema, used)}.`);
  return out.join('\n\n');
}

function renderBody(content, used) {
  return Object.entries(content ?? {})
    .map(([mime, { schema }]) => {
      const type = schema ? typeOf(schema, used) : '';
      if (mime === 'application/json') return type || 'JSON';
      return type && !/^(string|any)/.test(type) ? `${code(mime)}: ${type}` : code(mime);
    })
    .join(' or ');
}

function renderOperation(op, used) {
  const out = [`## ${escapeText(op.title)}`, `\`\`\`http\n${op.method} ${op.path}\n\`\`\``];
  if (op.deprecated) out.push('**Deprecated.**');
  if (op.since) out.push(`*Added in ${op.since}.*`);
  if (op.text) out.push(escapeText(sentence(op.text)));
  const { kind, scope, note } = op.access;
  const access = ACCESS[kind] ? [ACCESS[kind]] : [];
  if (scope) access.push(`API tokens need the ${code(scope)} scope.`);
  if (note) access.push(note);
  out.push(`**Access:** ${access.join(' ')}`);
  if (op.parameters.length) {
    out.push(
      table(
        ['Parameter', 'In', 'Type', 'Required', 'Description'],
        op.parameters.map((p) => [
          code(p.name), p.in, typeOf(p.schema, used).replace(/ or null$/, '').replaceAll('|', '\\|'), p.required ? 'Yes' : 'No',
          cell([describe(p, `${op.key}#${p.name}`), ...limits(p.schema)].map((text) => text && sentence(text)).filter(Boolean).join(' ')),
        ]),
      ),
    );
  }
  if (op.requestBody) {
    const { required, content } = op.requestBody;
    const description = describe(op.requestBody, `${op.key}#body`);
    const body = renderBody(content, used) || 'see the description';
    out.push(`**Request body${required ? '' : ' (optional)'}:** ${sentence(body)}${description ? ` ${escapeText(sentence(description))}` : ''}`);
  }
  out.push(
    table(
      ['Status', 'Description', 'Body'],
      Object.entries(op.responses)
        .sort(([a], [b]) => a.localeCompare(b))
        .map(([status, response]) => [status, cell(describe(response, `${op.key}#${status}`)), renderBody(response.content, used)]),
    ),
  );
  return out.join('\n\n');
}

function renderPage(tag, description, version, ops, schemas) {
  const { title } = pageOf(tag);
  const used = new Set();
  const body = ops.map((op) => renderOperation(op, used));
  // Rendering a schema can add the schemas it refers to.
  const done = new Map();
  for (let next; (next = [...used].find((name) => !done.has(name))); ) {
    if (!schemas[next]) throw new Error(`${tag}: schema ${next} is not in the spec`);
    done.set(next, renderSchema(next, schemas[next], used));
  }
  const list = [...done.keys()].sort((a, b) => a.localeCompare(b)).map((name) => done.get(name));
  const intro = description ? `${sentence(description)} ` : '';
  return [
    `---\ntitle: ${JSON.stringify(`${title} API`)}\ndescription: ${JSON.stringify(`REST API operations of Artifact Keeper: ${title.toLowerCase()}.`)}\ntableOfContents:\n  maxHeadingLevel: 2\nsidebar:\n  label: ${JSON.stringify(title)}\n---`,
    '<!-- Generated by scripts/build-api-reference.mjs. Do not edit it by hand. -->',
    `${escapeText(intro)}This page is for version ${version}. See the [REST API overview](/docs/reference/api/) for authentication, pagination and errors.`,
    ...body,
    ...(list.length ? ['## Schemas', ...list] : []),
  ].join('\n\n') + '\n';
}

// ----------------------------------------------------------------------- main

function loadOperations(spec, corrections) {
  const { access, text, statuses, parameters, since, extra } = corrections;
  const known = new Set();
  const problems = [];
  const ops = [];
  const paths = structuredClone(spec.paths);
  for (const [path, item] of Object.entries(extra)) paths[path] = { ...paths[path], ...item };

  for (const [path, item] of Object.entries(paths)) {
    for (const method of METHODS.filter((name) => item[name])) {
      const raw = item[method];
      const key = `${method.toUpperCase()} ${path}`;
      known.add(key);
      if (!access[key]) problems.push(`no access entry for ${key}`);
      const [kind, scope, note] = [access[key] ?? 'admin'].flat();
      if (!(kind in ACCESS)) problems.push(`unknown access kind "${kind}" for ${key}`);
      const [title, body] = text[key] ?? [];
      const responses = { ...raw.responses };
      for (const [status, value] of Object.entries(statuses[key] ?? {})) {
        if (value === null) delete responses[status];
        else responses[status] = typeof value === 'string' ? { ...responses[status], description: value } : { ...responses[value.from], ...value.set };
      }
      // Any operation can fail with 500. The overview page says so once.
      if (/internal|server error/i.test(responses[500]?.description)) delete responses[500];
      if (kind !== 'public' && kind !== 'optional') {
        responses[401] ??= { description: 'Credentials are missing or not valid' };
        if (kind !== 'user' && kind !== 'special') responses[403] ??= { description: 'You are not allowed to do this' };
      }
      const own = raw.parameters ?? [];
      const added = (parameters[key] ?? []).filter((p) => !own.some((o) => o.name === p.name));
      ops.push({
        key, path, tag: raw.tags[0], method: method.toUpperCase(), deprecated: raw.deprecated,
        title: (title ?? raw.summary ?? '').replace(/\s*\((?:GET|POST|PUT|PATCH|DELETE) \/[^)]*\)/, '').replace(/[ .]*\(?admin[- ]only\)?/i, '').replace(/\.$/, ''),
        text: title ? body : describe(raw, key),
        since: since[key],
        access: { kind, scope, note },
        parameters: [...own, ...added],
        requestBody: raw.requestBody,
        responses,
      });
    }
  }
  for (const op of ops) if (!op.title || /^(GET|POST|PUT|PATCH|DELETE) \//.test(op.title)) problems.push(`no title for ${op.key}`);
  for (const [name, section] of Object.entries({ access, text, statuses, parameters, since }))
    for (const key of Object.keys(section)) if (!known.has(key)) problems.push(`${name}: ${key} is not in the spec`);
  if (problems.length) throw new Error(`Fix src/data/api-corrections.json:\n  ${problems.join('\n  ')}`);
  return ops;
}

function build() {
  const spec = JSON.parse(readFileSync(SPEC, 'utf8'));
  const corrections = JSON.parse(readFileSync(CORRECTIONS, 'utf8'));
  fields = corrections.fields;
  const descriptions = { ...Object.fromEntries((spec.tags ?? []).map((tag) => [tag.name, tag.description])), ...corrections.tags };
  const byTag = Map.groupBy(loadOperations(spec, corrections), (op) => op.tag);
  const pages = new Map();
  for (const [tag, ops] of byTag)
    pages.set(`${pageOf(tag).slug}.md`, renderPage(tag, descriptions[tag], spec.info.version, ops, spec.components.schemas));
  const problems = [
    ...[...undescribed].map((key) => `fields: ${key} needs a text, its first sentence was dropped`),
    ...Object.keys(fields).filter((key) => !usedFields.has(key)).map((key) => `fields: ${key} is not on any page`),
  ];
  if (problems.length) throw new Error(`Fix src/data/api-corrections.json:\n  ${problems.join('\n  ')}`);
  return pages;
}

function main() {
  const args = process.argv.slice(2);
  if (args[0] === '--import') {
    if (!args[1]) throw new Error('--import needs the path of a spec file');
    importSpec(args[1]);
  }
  const pages = build();
  mkdirSync(OUT, { recursive: true });
  const current = readdirSync(OUT);
  if (args[0] === '--check') {
    const stale = [...pages].filter(([file, text]) => !current.includes(file) || readFileSync(join(OUT, file), 'utf8') !== text).map(([file]) => file);
    stale.push(...current.filter((file) => !pages.has(file)));
    if (stale.length) {
      console.error(`Out of date: ${stale.join(', ')}. Run: npm run api-reference`);
      process.exit(1);
    }
    console.log(`${pages.size} API reference pages are up to date.`);
  } else {
    for (const file of current) if (!pages.has(file)) rmSync(join(OUT, file));
    for (const [file, text] of pages) writeFileSync(join(OUT, file), text);
    console.log(`Wrote ${pages.size} API reference pages.`);
  }
}

if (process.argv[1] === fileURLToPath(import.meta.url)) main();
