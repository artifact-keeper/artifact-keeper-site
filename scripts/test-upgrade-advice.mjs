#!/usr/bin/env node
// Tests for src/lib/upgrade-advice.ts. No dependencies:
//   node --experimental-strip-types scripts/test-upgrade-advice.mjs
// Runs against a frozen copy of the snapshot (scripts/fixtures/upgrade-snapshot-2026-12-09.json)
// so new releases do not change the expected answers. Pass --print to see each answer.
import { readFile } from 'node:fs/promises';
import assert from 'node:assert/strict';
import { advise, canStartOn, cmpV, isAffected, inRange, latestPatch, supportRows } from '../src/lib/upgrade-advice.ts';
import { supportedLines, webUi, helmChart } from '../src/data/support.ts';

const snap = JSON.parse(await readFile(new URL('./fixtures/upgrade-snapshot-2026-12-09.json', import.meta.url), 'utf8'));
const committed = JSON.parse(await readFile(new URL('../src/data/upgrade-snapshot.json', import.meta.url), 'utf8'));
const policy = { supportedLines, webUi, helmChart };
const now = new Date('2026-12-09T12:00:00Z');
const base = { install: '', replicas: '', formats: [], features: [] };
const print = process.argv.includes('--print');
let failed = 0;

function test(name, fn) {
  try {
    fn();
    console.log(`ok   ${name}`);
  } catch (e) {
    failed++;
    console.log(`FAIL ${name}\n     ${e.message.split('\n').join('\n     ')}`);
  }
}

function run(version, extra = {}) {
  const a = advise(snap, policy, { ...base, version, ...extra }, now);
  if (print) {
    console.log(`\n--- ${version} ${JSON.stringify(extra)}`);
    console.log(`verdict:   ${a.verdict.label}: ${a.verdict.summary}`);
    console.log(`target:    ${a.target.version}${a.target.minimum ? ` (or at minimum ${a.target.minimum})` : ''}${a.target.minimumNote ? ` [${a.target.minimumNote}]` : ''}`);
    console.log(`staying:   ${a.staying.level}: ${a.staying.reasons.join(' | ')}`);
    console.log(`upgrading: ${a.upgrading.level}: ${a.upgrading.reasons.join(' | ')}`);
    console.log(`bite:      ${a.bite.top.map((n) => `[${n.v}${n.match ? ' may affect you' : ''}] ${n.t.slice(0, 70)}`).join('\n           ')}`);
    console.log(`path:      ${a.path.map((p) => (p.notTested ? '(not tested) ' : '') + p.text).join('\n           ')}`);
  }
  return a;
}

// ---------- ranges and advisories ----------

test('range forms', () => {
  assert.ok(inRange('1.12.5', '<= 1.12.5'));
  assert.ok(!inRange('1.12.6', '<= 1.12.5'));
  assert.ok(inRange('1.12.6', '< 1.13.0'));
  assert.ok(inRange('1.11.3', '>= 1.11.2, < 1.11.4'));
  assert.ok(!inRange('1.11.4', '>= 1.11.2, < 1.11.4'));
  assert.ok(inRange('1.5.0', '>= 1.2.2, <= 1.5.7'));
  assert.ok(inRange('1.1.0', '>= 1.1.0-rc.4, < 1.11.0'));
});

test('patched on own line or at or above the highest patch', () => {
  const rx87 = { id: 'x', sev: 'high', sum: '', pub: '', ranges: [{ r: '<= 1.12.5', p: ['1.12.6', '1.13.0'] }] };
  assert.ok(isAffected('1.12.5', rx87));
  assert.ok(!isAffected('1.12.6', rx87));
  assert.ok(isAffected('1.11.14', rx87), '1.11 has no patch for it');
  assert.ok(!isAffected('1.13.0', rx87));
});

test('GHSA-p28r override: 1.11.1 and 1.11.4 not affected, 1.11.3 is', () => {
  const a = snap.advisories.find((x) => x.id === 'GHSA-p28r-8m4q-w9pg');
  assert.equal(a.ranges[0].r, '>= 1.11.2, < 1.11.4');
  assert.ok(!isAffected('1.11.1', a));
  assert.ok(isAffected('1.11.3', a));
  assert.ok(!isAffected('1.11.4', a));
});

test('semver order and the tag-only 1.12.0', () => {
  assert.equal(latestPatch(snap, '1.13').v, '1.13.0');
  assert.equal(latestPatch(snap, '1.12').v, '1.12.6');
  assert.equal(latestPatch(snap, '1.7').v, '1.7.8');
  assert.ok(snap.versions.some((x) => x.v === '1.12.0' && x.tagOnly));
});

test('support table: three lines', () => {
  const t = supportRows(snap, policy);
  assert.deepEqual(t.rows.map((r) => r.line), ['1.13.x', '1.12.x', '1.11.x']);
  assert.deepEqual(t.rows.map((r) => r.latest), ['1.13.0', '1.12.6', '1.11.14']);
  assert.equal(t.unsupported, '1.10.x and older');
});

// ---------- the six cases ----------

test('1.10.2: unsupported, upgrade now, stop every replica', () => {
  const a = run('1.10.2', { replicas: 'many', install: 'helm' });
  assert.equal(a.verdict.label, 'Upgrade now');
  assert.equal(a.target.version, '1.13.0');
  assert.equal(a.target.minimum, undefined);
  assert.equal(a.staying.level, 'High');
  assert.equal(a.upgrading.level, 'High');
  assert.match(a.path.map((p) => p.text).join(' '), /scale the backend to zero/);
  assert.match(a.path.map((p) => p.text).join(' '), /1\.11\.0 cannot be rolled back across/);
  assert.ok(a.bite.top[0].pinned, 'retention note first');
  assert.match(a.steps.join(' '), /chart 1\.9\.55/);
});

// The Helm step for a chart that deploys `backend` and `web`; the fixture's newest backend is 1.13.0.
const helmStep = (backend, web) => {
  const p = { ...policy, webUi: { ...webUi, recommended: '1.12.2' }, helmChart: { version: '1.9.99', backend, web } };
  const step = advise(snap, p, { ...base, version: '1.12.6', install: 'helm' }, now).steps.find((s) => s.startsWith('Deploy with Helm'));
  assert.ok(step, 'has a Helm step');
  return step;
};

test('Helm, chart behind the target: says which image tags to set', () => {
  const s = helmStep('1.12.6', '1.12.1');
  assert.match(s, /Chart 1\.9\.99 deploys backend 1\.12\.6 and web 1\.12\.1 by default/);
  assert.match(s, /set `backend\.image\.tag` to `1\.13\.0` and `web\.image\.tag` to `1\.12\.2`/);
  assert.match(s, /`scannerAdapter\.image\.tag`/);
  assert.match(s, /in your values file, and keep them there/);
  assert.match(s, /`--set` are lost at the next upgrade/);
});

test('Helm, chart current: no image tags to set', () => {
  const s = helmStep('1.13.0', '1.12.2');
  assert.match(s, /Chart 1\.9\.99 deploys backend 1\.13\.0 and web 1\.12\.2 by default/);
  assert.doesNotMatch(s, /image\.tag/);
});

test('Helm, chart has the target backend but an older web UI: only the web tag', () => {
  const s = helmStep('1.13.0', '1.12.1');
  assert.match(s, /set `web\.image\.tag` to `1\.12\.2`/);
  assert.doesNotMatch(s, /(backend|scannerAdapter)\.image\.tag/);
});

// ---------- releases that refuse to start on a newer patch's database ----------

test('canStartOn: 1.11.16, 1.11.17, 1.12.8 and 1.12.9 need a newer release on the next line', () => {
  const lowest = { '1.11.16': ['1.12.8', '1.13.2'], '1.11.17': ['1.12.9', '1.13.3'], '1.12.8': ['1.13.2'], '1.12.9': ['1.13.3'] };
  for (const [from, targets] of Object.entries(lowest)) {
    for (const to of targets) {
      const [maj, min, patch] = to.split('.').map(Number);
      assert.ok(canStartOn(from, to), `${from} to ${to}`);
      assert.ok(!canStartOn(from, `${maj}.${min}.${patch - 1}`), `${from} to the patch before ${to}`);
    }
    assert.ok(canStartOn(from, '1.14.0'));
  }
  assert.ok(canStartOn('1.12.7', '1.13.0'));
  assert.ok(canStartOn('1.11.15', '1.12.0'));
});

test('no version is ever sent to a release that refuses to start', () => {
  for (const { v } of committed.versions) {
    for (const replicas of ['one', 'many']) {
      const a = advise(committed, policy, { ...base, version: v, install: 'helm', replicas }, now);
      const stops = [a.target.version, a.target.minimum].filter(Boolean);
      const hop = a.path.map((p) => /roll in two hops, first to ([\d.]+), then to/.exec(p.text)?.[1]).find(Boolean);
      if (hop) stops.push(hop);
      for (const to of stops) if (cmpV(to, v) > 0) assert.ok(canStartOn(v, to), `${v} to ${to}`);
      if (hop) assert.ok(canStartOn(hop, a.target.version), `${hop} to ${a.target.version}`);
    }
  }
});

test('1.12.9 with Helm: do not deploy the default 1.13.0, set the tag', () => {
  const p = { ...policy, helmChart: { version: '1.9.55', backend: '1.13.0', web: '1.12.1' } };
  const ask = (version) => advise(committed, p, { ...base, version, install: 'helm', replicas: 'one' }, now);
  const a = ask('1.12.9');
  const step = a.steps.find((s) => s.startsWith('Deploy with Helm'));
  assert.ok(step.includes(`set \`backend.image.tag\` to \`${a.target.version}\``));
  assert.match(step, /backend 1\.13\.0 refuses to start on a database that 1\.12\.9 has migrated/);
  assert.match(a.path[0].text, /1\.13\.0, 1\.13\.1, 1\.13\.2 refuse to start/);
  const b = ask('1.12.7');
  assert.doesNotMatch([...b.steps, ...b.path.map((x) => x.text)].join(' '), /refuse/);
});

test('1.11.14: latest 1.11 patch but a high advisory, upgrade now', () => {
  const a = run('1.11.14', { replicas: 'many' });
  assert.equal(a.verdict.label, 'Upgrade now');
  assert.equal(a.target.version, '1.13.0');
  assert.equal(a.target.minimum, undefined, 'already on the latest 1.11 patch');
  assert.match(a.target.minimumNote ?? '', /does not fix/);
  assert.equal(a.staying.level, 'High');
  assert.equal(a.upgrading.level, 'High', 'crosses two minors');
  assert.ok(a.path.some((p) => p.notTested && /Rolling 1\.11 straight to 1\.13/.test(p.text)));
  assert.ok(a.path.some((p) => /1\.12\.6/.test(p.text)), 'two hops through the latest 1.12');
});

test('1.12.4: missing patches and high advisories, upgrade now, minimum 1.12.6', () => {
  const a = run('1.12.4');
  assert.equal(a.verdict.label, 'Upgrade now');
  assert.equal(a.target.version, '1.13.0');
  assert.equal(a.target.minimum, '1.12.6');
  assert.match(a.target.minimumNote ?? '', /GHSA-r9h6-3vp3-mpx9/);
  assert.ok(a.advisories.some((x) => x.id === 'GHSA-8jr5-m466-gr96'));
  assert.equal(a.staying.level, 'High');
  assert.equal(a.migrations, 22);
});

test('1.12.6: latest 1.12 patch, still one high advisory until 1.13', () => {
  const a = run('1.12.6', { replicas: 'many' });
  assert.equal(a.verdict.label, 'Upgrade now');
  assert.deepEqual(a.advisories.filter((x) => x.sev === 'high').map((x) => x.id), ['GHSA-r9h6-3vp3-mpx9']);
  assert.equal(a.target.version, '1.13.0');
  assert.equal(a.target.minimum, undefined);
  assert.equal(a.staying.level, 'High');
  assert.equal(a.upgrading.level, 'High', '1.13.0 is under 7 days old with no patch');
  assert.match(a.path.map((p) => p.text).join(' '), /SKIP_MIGRATIONS=true/);
  assert.match(a.path.map((p) => p.text).join(' '), /MIGRATIONS_IGNORE_MISSING=true/);
});

test('1.13.0: current', () => {
  const a = run('1.13.0');
  assert.equal(a.verdict.label, "You're current");
  assert.equal(a.target.version, '1.13.0');
  assert.equal(a.staying.level, 'Low');
  assert.equal(a.upgrading.level, 'Low');
  assert.equal(a.bite.top.length, 0);
});

test("unknown: find your version first, assume behind", () => {
  const a = run('unknown');
  assert.equal(a.verdict.label, 'Find your version first');
  assert.equal(a.target.version, '1.13.0');
  assert.equal(a.staying.level, 'High');
  assert.equal(a.upgrading.level, 'High');
});

// ---------- selections ----------

test('OSS selection matches the action-required note', () => {
  const a = run('1.12.6', { features: ['oss'] });
  assert.ok(a.bite.top.some((n) => n.a && n.match?.includes('oss')));
  assert.match(a.upgrading.reasons.join(' '), /Action required/);
});

test('at most five notes up front', () => {
  const a = run('1.10.2');
  assert.ok(a.bite.top.length <= 5);
  assert.ok(a.bite.rest.length > 0);
});

test('Generic selection surfaces the HTML download change', () => {
  const a = run('1.12.6', { features: ['generic'] });
  assert.ok(a.bite.top.some((n) => /Generic repositories download/.test(n.t)));
});

if (failed) {
  console.log(`\n${failed} failed`);
  process.exit(1);
}
console.log('\nall passed');
