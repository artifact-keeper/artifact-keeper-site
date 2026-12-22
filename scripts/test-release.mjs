#!/usr/bin/env node
// Tests for src/data/release.ts. No dependencies:
//   node --experimental-strip-types scripts/test-release.mjs
import { readFile } from 'node:fs/promises';
import assert from 'node:assert/strict';
import { currentRelease } from '../src/data/release.ts';
import { build } from './build-upgrade-data.mjs';

const read = async (path) => JSON.parse(await readFile(new URL(path, import.meta.url), 'utf8'));
const frozen = await read('./fixtures/upgrade-snapshot-2026-12-09.json');
const committed = await read('../src/data/upgrade-snapshot.json');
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

await test('frozen snapshot: version and date', () => {
  assert.deepEqual(currentRelease(frozen), { version: 'v1.13.0', date: '2026-12-08' });
});

await test('the highest version wins, not the latest published or the first listed', () => {
  const versions = [
    { v: '1.12.9', d: '2026-12-21' },
    { v: '1.9.1', d: '2026-09-11' },
    { v: '1.13.2', d: '2026-12-15' },
    { v: '1.11.17', d: '2026-12-21' },
  ];
  assert.deepEqual(currentRelease({ versions }), { version: 'v1.13.2', date: '2026-12-15' });
});

await test('tags without a GitHub Release and prereleases do not count', () => {
  const versions = [
    { v: '1.14.0', d: '2027-01-10', tagOnly: 1 },
    { v: '1.14.0-rc.1', d: '2027-01-05' },
    { v: '1.13.3', d: '2026-12-21' },
  ];
  assert.equal(currentRelease({ versions }).version, 'v1.13.3');
});

await test('no stable release is an error, not a blank version', () => {
  assert.throws(() => currentRelease({ versions: [] }), /no stable release/);
});

await test('the committed snapshot (the offline fallback) yields a release', () => {
  const r = currentRelease(committed);
  assert.match(r.version, /^v\d+\.\d+\.\d+$/);
  assert.match(r.date, /^\d{4}-\d{2}-\d{2}$/);
});

await test('an empty release list with working tags keeps the committed snapshot', async () => {
  const realFetch = globalThis.fetch;
  globalThis.fetch = async (url) => {
    const list = String(url).includes('/tags?') ? committed.versions.map((x) => ({ name: `v${x.v}` })) : [];
    return new Response(JSON.stringify(list), { status: 200 });
  };
  try {
    // main() keeps the committed file when build() rejects.
    await assert.rejects(build(committed), /no releases found/);
  } finally {
    globalThis.fetch = realFetch;
  }
});

if (failed) {
  console.log(`\n${failed} failed`);
  process.exit(1);
}
console.log('\nall passed');
