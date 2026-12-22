#!/usr/bin/env node
// Compares the docs with a backend release: settings, API operations and routes. It reports, it
// never fails on a finding. Runs weekly in .github/workflows/docs-drift.yml, not on pull requests,
// because a contributor can't help what the backend changed.
//
//   node --experimental-strip-types scripts/check-docs-drift.mjs --latest
//       prints the tag of the latest stable release
//   node --experimental-strip-types scripts/check-docs-drift.mjs --backend <dir> --version vX.Y.Z
//       [--spec <openapi.json>] [--json <file>]
//       checks against a checkout of artifact-keeper/artifact-keeper at that tag. Without --spec
//       the release's spec is downloaded.
//
// What it can't decide it reports as "unsure". Known exceptions: scripts/docs-drift/ignore.json.
import { existsSync, readFileSync, readdirSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { parseArgs } from 'node:util';
import { currentRelease } from '../src/data/release.ts';
import { cleanDocument } from './build-api-reference.mjs';
import { getAll } from './build-upgrade-data.mjs';
import { compareSpecs } from './docs-drift/api.mjs';
import { companionNames, compareRoutes, compareSettings, validateIgnore } from './docs-drift/compare.mjs';
import { readPages } from './docs-drift/docs.mjs';
import { report } from './docs-drift/report.mjs';
import { parseInventory, specRoutes } from './docs-drift/routes.mjs';
import { scanTree } from './docs-drift/rust-env.mjs';

const ROOT = join(dirname(fileURLToPath(import.meta.url)), '..');
const SPECS = 'https://raw.githubusercontent.com/artifact-keeper/artifact-keeper-api';
const readJson = (path) => JSON.parse(readFileSync(path, 'utf8'));

/** The latest stable release, from GitHub. Fails when GitHub doesn't answer: an old answer would mislead. */
export async function latestRelease(list = () => getAll('releases')) {
  const releases = (await list()).filter((r) => !r.draft && !r.prerelease);
  return currentRelease({ versions: releases.map((r) => ({ v: r.tag_name.replace(/^v/, ''), d: r.published_at.slice(0, 10) })) });
}

/** The release's published spec, or null if that release has none. */
export async function fetchSpec(version, get = fetch) {
  const url = `${SPECS}/${version}/openapi.json`;
  const res = await get(url, { signal: AbortSignal.timeout(60_000) });
  if (res.status === 404) return null;
  if (!res.ok) throw new Error(`${url}: HTTP ${res.status}`);
  return res.json();
}

/** Files that ship with the backend and read settings of their own. Test and CI scripts don't count. */
function companionFiles(backend) {
  const files = {};
  const add = (path) => {
    if (existsSync(join(backend, path))) files[path] = readFileSync(join(backend, path), 'utf8');
  };
  ['docker-compose.yml', 'docker/Caddyfile', 'docker/init-dtrack.sh', 'docker/init-pg-ssl.sh', 'scripts/backend-entrypoint.sh', 'scripts/install.sh'].forEach(add);
  const adapter = 'docker/scanner-adapter';
  if (existsSync(join(backend, adapter)))
    for (const f of readdirSync(join(backend, adapter), { recursive: true })) if (f.endsWith('.go') && !f.endsWith('_test.go')) add(join(adapter, f));
  return files;
}

export function check({ backend, version, spec, docs, storedSpec, ignore }) {
  const pages = readPages(docs);
  const scan = scanTree(backend, ['backend/src', 'backend/crates'].filter((d) => existsSync(join(backend, d))));
  // A moved source folder would make every documented setting look dead.
  if (!scan.read.has('DATABASE_URL')) throw new Error(`Found no read of DATABASE_URL in ${backend}: is this a checkout of the backend?`);
  const notChecked = [];
  if (!spec) notChecked.push(`The API: ${version} has no published spec.`);
  const inventory = join(backend, 'backend/src/api/route_inventory.txt');
  if (!existsSync(inventory)) notChecked.push(`Routes: ${version} has no route_inventory.txt.`);
  return report({
    version,
    notChecked,
    settings: compareSettings({ pages, scan, companions: companionNames(companionFiles(backend)), ignore }),
    api: spec ? compareSpecs(storedSpec, cleanDocument(spec)) : null,
    routes: existsSync(inventory) ? compareRoutes({ pages, routes: [...parseInventory(readFileSync(inventory, 'utf8')), ...specRoutes(spec ?? { paths: {} })], ignore }) : null,
  });
}

async function main() {
  const { values } = parseArgs({ options: { latest: { type: 'boolean' }, backend: { type: 'string' }, version: { type: 'string' }, spec: { type: 'string' }, json: { type: 'string' } } });
  if (values.latest) return console.log((await latestRelease()).version);
  if (!values.backend || !/^v\d+\.\d+\.\d+$/.test(values.version ?? '')) throw new Error('Needs --backend <dir> and --version vX.Y.Z, or --latest');
  const result = check({
    backend: values.backend,
    version: values.version,
    spec: values.spec ? readJson(values.spec) : await fetchSpec(values.version),
    docs: join(ROOT, 'src/content/docs/docs'),
    storedSpec: readJson(join(ROOT, 'src/data/openapi.json')),
    ignore: validateIgnore(readJson(join(ROOT, 'scripts/docs-drift/ignore.json'))),
  });
  if (values.json) writeFileSync(values.json, JSON.stringify(result));
  console.log(result.body);
}

if (process.argv[1] === fileURLToPath(import.meta.url)) await main();
