#!/usr/bin/env node
// Tests for scripts/check-docs-drift.mjs, against fixtures only: nothing here depends on the live
// docs or on a backend release, so a backend change can't fail a pull request. No dependencies:
//   node --experimental-strip-types scripts/test-docs-drift.mjs
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { check, fetchSpec, latestRelease } from './check-docs-drift.mjs';
import { compareSpecs } from './docs-drift/api.mjs';
import { validateIgnore } from './docs-drift/compare.mjs';
import { TITLE, syncIssue } from './docs-drift/issue.mjs';
import { LIMIT, MARKER, report } from './docs-drift/report.mjs';
import { parseSources, scanFiles, scanTree } from './docs-drift/rust-env.mjs';

const FIXTURES = fileURLToPath(new URL('./fixtures/docs-drift', import.meta.url));
const read = (path) => readFileSync(new URL(path, import.meta.url), 'utf8');
let failed = 0;

async function test(name, fn) {
  try {
    await fn();
    console.log(`ok   ${name}`);
  } catch (e) {
    failed++;
    console.log(`FAIL ${name}\n     ${e.message.split('\n').join('\n     ')}`);
  }
}

const op = (extra = {}) => ({ responses: { 200: { description: 'OK' } }, ...extra });
const makeSpec = (paths = {}, schemas = {}) => ({ openapi: '3.1.0', info: { title: 'x', version: '1.0.0' }, paths, components: { schemas }, tags: [] });
const emptyIgnore = () => ({ settingPages: {}, routePages: {}, notRead: {}, notDocumented: {}, routes: {}, unresolvedReads: {} });
const run = (over = {}) => check({ backend: `${FIXTURES}/backend`, docs: `${FIXTURES}/docs`, version: 'v1.0.0', spec: makeSpec(), storedSpec: makeSpec(), ignore: emptyIgnore(), ...over });
/** The entry names below a heading of the report. */
const under = (body, heading) => [...(body.split(`### ${heading}`)[1] ?? '').split(/\n### |\n---/)[0].matchAll(/^- `([^`]+)`/gm)].map((m) => m[1]);

const DEAD = 'Documented settings the backend does not read';
const UNDOCUMENTED = 'Settings the docs do not mention';
const ROUTES = 'Routes that do not exist';

// ---------- settings ----------

await test('Rust: names from constants, helpers, closures, loops and format!', () => {
  const { read: names, patterns, unresolved } = scanTree(`${FIXTURES}/backend`, ['backend/src']);
  assert.deepEqual([...names.keys()].sort(), ['ADAPTER_CERT', 'ADAPTER_CERT_FILE', 'ADAPTER_TOKEN', 'ADAPTER_TOKEN_FILE', 'DATABASE_URL', 'DATABASE_URL_FILE', 'HTTP_LISTEN_PORT', 'PROXY_HOST', 'PROXY_PORT', 'SIGNING_KEY', 'SIGNING_KEY_FILE', 'SYNC_HIDDEN_LIMIT', 'SYNC_INTERNAL_TICKS', 'SYNC_TIMEOUT_SECS']);
  assert.deepEqual(patterns.map((p) => p.prefix), ['SANDBOX_VAR_']);
  assert.deepEqual(unresolved, []);
});

await test('Rust: a name that cannot be followed is reported, not dropped', () => {
  const { read: names, unresolved } = scanFiles(parseSources({ 'a.rs': 'pub fn f() { let n = load_from_disk(); let _ = std::env::var(n); }' }));
  assert.equal(names.size, 0);
  assert.equal(unresolved.length, 1);
});

await test('Rust: clap arguments and the default log filter', () => {
  const { read: names } = scanFiles(parseSources({ 'a.rs': 'struct A { #[arg(long, env = "MY_CLI_TOKEN", hide_env_values = true)] t: String }\nfn f() { EnvFilter::try_from_default_env(); }' }));
  assert.deepEqual([...names.keys()].sort(), ['MY_CLI_TOKEN', 'RUST_LOG']);
});

await test('settings: dead, undocumented and unsure', () => {
  const { body, clean } = run();
  assert.equal(clean, false);
  // Not SYNC_FAILED, QUOTA_EXCEEDED (codes), SHELL_THING (script), SCANNER_OFFLINE or WEB_PORT (read elsewhere).
  assert.deepEqual(under(body, DEAD), ['CLIENT_ONLY_TOKEN', 'SYNC_DEAD_SETTING', 'SYNC_GONE_LIMIT']);
  // Not ADAPTER_TOKEN_FILE: the docs have ADAPTER_TOKEN and the rule for files.
  assert.deepEqual(under(body, UNDOCUMENTED), ['ADAPTER_CERT_FILE', 'PROXY_PORT', 'SIGNING_KEY', 'SIGNING_KEY_FILE', 'SYNC_HIDDEN_LIMIT', 'SYNC_INTERNAL_TICKS']);
  const unsure = under(body, 'Unsure');
  assert.ok(unsure.includes('SYNC_OLD_MODE') && unsure.includes('SANDBOX_VAR_COLOR') && !unsure.includes('SYNC_FAILED'), unsure.join());
});

await test('ignore list: hides entries, and old entries are listed', () => {
  const ignore = emptyIgnore();
  ignore.notRead = { CLIENT_ONLY_TOKEN: 'A client variable.', NEVER_MENTIONED: 'An old entry here.' };
  ignore.notDocumented = { SYNC_INTERNAL_TICKS: 'Internal tuning.' };
  const { body } = run({ ignore });
  assert.ok(!under(body, DEAD).includes('CLIENT_ONLY_TOKEN'));
  assert.ok(!under(body, UNDOCUMENTED).includes('SYNC_INTERNAL_TICKS'));
  assert.deepEqual(under(body, 'Ignore list entries'), ['NEVER_MENTIONED']);
});

await test('ignore.json: every entry has a reason', () => {
  validateIgnore(JSON.parse(read('./docs-drift/ignore.json')));
  assert.throws(() => validateIgnore({ ...emptyIgnore(), notRead: { SOME_NAME: '' } }), /SOME_NAME needs a reason/);
});

await test('a folder without the backend fails instead of calling everything dead', () => {
  assert.throws(() => run({ backend: `${FIXTURES}/docs` }), /is this a checkout/);
});

// ---------- routes ----------

await test('routes: missing, wrong method, another server and unsure', () => {
  const { body } = run();
  assert.deepEqual(under(body, ROUTES), ['DELETE /api/v1/repositories/{key}', 'GET /api/v1/nothing', 'GET /api/v1/sbom/{id}/cves', 'GET /gone/in/subshell', 'GET /gone/main/file', 'GET /npm/main/pkg/extra/deep', 'POST /api/artifacts']);
  assert.ok(under(body, 'Unsure').includes('POST /api/v1/repositories/{key}/{action}'));
  assert.match(body, /DELETE .*the path exists, but not with this method/);
});

await test('routes: an operation in the spec counts, also if the inventory lacks it', () => {
  const { body } = run({ spec: makeSpec({ '/api/v1/nothing': { get: op() } }) });
  assert.ok(!under(body, ROUTES).includes('GET /api/v1/nothing'));
});

// ---------- API ----------

await test('API: added, removed and changed operations', () => {
  const field = (type) => ({ type: 'object', properties: { size: { type } } });
  const uses = op({ requestBody: { content: { 'application/json': { schema: { $ref: '#/components/schemas/Item' } } } } });
  const before = makeSpec({ '/a': { get: op(), post: uses }, '/b': { get: op({ parameters: [{ name: 'q', in: 'query' }] }) }, '/c': { get: op({ summary: 'old' }) } }, { Item: field('string') });
  const after = makeSpec({ '/a': { post: uses }, '/b': { get: op({ parameters: [{ name: 'r', in: 'query' }] }) }, '/c': { get: op({ summary: 'new' }) }, '/d': { put: op() } }, { Item: field('integer') });
  assert.deepEqual(compareSpecs(before, after), {
    added: ['PUT /d'],
    removed: ['GET /a'],
    changed: [{ operation: 'GET /b', changes: ['removed parameter q', 'added parameter r'] }],
    schemas: [{ schema: 'Item', changes: ['changed field size'], usedBy: 1 }],
    texts: 1,
  });
});

await test('API: a field called "description" is a field, not a text', () => {
  const uses = { '/a': { get: op({ x: { $ref: '#/components/schemas/T' } }) } };
  const t = (type) => ({ T: { type: 'object', properties: { description: { type } } } });
  assert.deepEqual(compareSpecs(makeSpec(uses, t('string')), makeSpec(uses, t('integer'))).schemas[0].changes, ['changed field description']);
});

await test('API: a release without a spec is "not checked"; another error stops the run', async () => {
  assert.equal(await fetchSpec('v1.0.0', async () => ({ status: 404, ok: false })), null);
  await assert.rejects(fetchSpec('v1.0.0', async () => ({ status: 500, ok: false })), /HTTP 500/);
  const result = run({ spec: null });
  assert.equal(result.complete, false);
  assert.match(result.body, /\*\*Not checked:\*\* The API: v1\.0\.0 has no published spec/);
});

await test('latest release: the highest stable one, without drafts and prereleases', async () => {
  const r = (tag_name, extra = {}) => ({ tag_name, published_at: '2026-12-01T00:00:00Z', draft: false, prerelease: false, ...extra });
  const list = [r('v1.12.9'), r('v1.13.3'), r('v1.14.0', { draft: true }), r('v1.14.0-rc.1', { prerelease: true })];
  assert.equal((await latestRelease(async () => list)).version, 'v1.13.3');
});

// ---------- report and issue ----------

const settings = (over = {}) => ({ notRead: [], unsure: [], undocumented: [], stale: [], ...over });
const noApi = { added: [], removed: [], changed: [], schemas: [], texts: 0 };
const make = (over = {}, rest = {}) => report({ version: 'v1.0.0', settings: settings(over), api: noApi, routes: { missing: [], unsure: [], stale: [] }, ...rest });

await test('report: clean, and old ignore entries alone stay clean', () => {
  assert.equal(make().clean, true);
  assert.equal(make({ stale: [{ name: 'A_B', list: 'notRead', reason: 'gone' }] }).clean, true);
  assert.equal(make({ unsure: [{ name: 'A_B', where: [], reason: 'x' }] }).clean, false);
});

await test('report: text from pages cannot act as Markdown, and the size stays below the limit', () => {
  const { body } = make({ notRead: [{ name: 'X`\n@someone <!-- y', where: ['a.mdx:1'] }] });
  assert.ok(body.includes('- `X @someone <!-- y` (`a.mdx:1`)'), body);
  const reason = make({ unsure: [{ name: 'A_B', where: [], reason: 'built like `X_...` from **bold** @team [l](http://x) `@code`' }] }).body;
  assert.ok(reason.includes('built like `X_...` from \\*\\*bold\\*\\* @\u200bteam \\[l\\](http://x) `@code`'), reason);
  const many = Array.from({ length: 5000 }, (_, i) => ({ name: `SETTING_NUMBER_${i}`, where: ['some/long/path/to/a/page.mdx:123'] }));
  const long = make({ notRead: many, undocumented: many });
  assert.ok(long.body.length <= LIMIT, `${long.body.length}`);
  assert.match(long.body, /and \d+ more/);
  // One operation with a great many changes, and entries that are all as long as they can be.
  const changes = Array.from({ length: 900 }, (_, i) => `changed parameter ${'x'.repeat(200)}${i}`);
  const wide = Array.from({ length: 300 }, (_, i) => ({ operation: `GET /${i}`, changes }));
  const huge = make({ unsure: many.map((x) => ({ ...x, reason: 'y'.repeat(5000) })) }, { api: { ...noApi, changed: wide } });
  assert.ok(huge.body.length <= LIMIT, `${huge.body.length}`);
  assert.match(huge.body, /and 890 more/);
});

/** A GitHub client that keeps issues in memory. */
function fakeGithub(issues = []) {
  const calls = [];
  const rest = {
    issues: {
      listForRepo: 'list',
      create: async (p) => { calls.push('create'); const data = { number: issues.length + 1, state: 'open', user: { login: 'github-actions[bot]' }, title: p.title, body: p.body }; issues.push(data); return { data }; },
      update: async (p) => { calls.push('update'); Object.assign(issues.find((i) => i.number === p.issue_number), { body: p.body, state: p.state }); },
    },
  };
  return { issues, calls, github: { rest, paginate: async () => issues.map((i) => ({ ...i })) } };
}
const sync = (fake, result) => syncIssue({ github: fake.github, owner: 'o', repo: 'r', result });
const dirty = make({ notRead: [{ name: 'A_B', where: ['a.mdx:1'] }] });
const other = make({ notRead: [{ name: 'C_D', where: ['a.mdx:1'] }] });

await test('issue: open, leave, edit, close and reopen the same one', async () => {
  const fake = fakeGithub();
  assert.equal(await sync(fake, make()), 'nothing to do');
  assert.equal(await sync(fake, dirty), 'opened #1');
  assert.equal(fake.issues[0].title, TITLE);
  assert.equal(await sync(fake, dirty), '#1 is up to date');
  assert.equal(await sync(fake, other), 'updated #1');
  assert.equal(await sync(fake, make()), 'closed #1');
  assert.equal(await sync(fake, dirty), 'reopened #1');
  assert.equal(fake.issues.length, 1);
  assert.equal(fake.issues[0].state, 'open');
  assert.deepEqual(fake.calls, ['create', 'update', 'update', 'update']);
});

await test('issue: text that somebody added above the marker does not lead to a second one', async () => {
  const fake = fakeGithub();
  await sync(fake, dirty);
  fake.issues[0].body = `Working on this.\n\n${fake.issues[0].body}`;
  assert.equal(await sync(fake, dirty), 'updated #1');
  assert.equal(fake.issues.length, 1);
});

await test('issue: an incomplete check never closes it', async () => {
  const fake = fakeGithub();
  await sync(fake, dirty);
  const partial = make({}, { api: null, notChecked: ['The API: no spec.'] });
  assert.equal(partial.clean, true);
  assert.match(await sync(fake, partial), /left #1/);
  assert.equal(fake.issues[0].state, 'open');
});

await test("issue: other people's issues and pull requests are never touched", async () => {
  const body = `${MARKER} copied`;
  const fake = fakeGithub([
    { number: 1, state: 'open', user: { login: 'someone' }, body },
    { number: 2, state: 'open', user: { login: 'github-actions[bot]' }, body, pull_request: {} },
    { number: 3, state: 'open', user: { login: 'github-actions[bot]' }, body: 'another bot issue' },
  ]);
  assert.equal(await sync(fake, make()), 'nothing to do');
  assert.equal(await sync(fake, dirty), 'opened #4');
  assert.deepEqual(fake.issues.slice(0, 3).map((i) => i.body), [body, body, 'another bot issue']);
});

await test('issue: a missing report stops the run', async () => {
  await assert.rejects(sync(fakeGithub(), { clean: true, complete: true }), /missing or damaged/);
});

if (failed) {
  console.log(`\n${failed} failed`);
  process.exit(1);
}
console.log('\nall passed');
