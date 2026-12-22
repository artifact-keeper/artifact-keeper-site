// Upgrade advice for /should-i-upgrade/: pure functions over the build-time snapshot
// (src/data/upgrade-snapshot.json, written by scripts/build-upgrade-data.mjs).
//
// No imports and only erasable TypeScript, so scripts/test-upgrade-advice.mjs runs it with plain
// Node (--experimental-strip-types). Everything runs in the reader's browser: nothing they
// select is sent anywhere.
//
// Text may contain `code` and [links](/path/); the page renders those two forms only.

// ---------- data ----------

export interface SnapshotVersion { v: string; d: string; tagOnly?: number }
export interface SnapshotRange { r: string; p: string[] }
export interface SnapshotAdvisory { id: string; sev: string; sum: string; pub: string; ranges: SnapshotRange[]; fixed?: number }
/** s: m migrations, b behaviour, s settings, i image, k known issue. d: changed default. a: action required. */
export interface SnapshotNote { s: string; t: string; d?: number; a?: number; r?: number[]; g?: string[] }
export interface Snapshot {
  generatedAt: string;
  source: 'live' | 'snapshot';
  versions: SnapshotVersion[];
  advisories: SnapshotAdvisory[];
  migrations: Record<string, number>;
  noteSource?: Record<string, string>;
  notes: Record<string, SnapshotNote[]>;
}

export interface Policy {
  supportedLines: number;
  webUi: { minimum: string; recommended: string; neededFromBackend: string };
  helmChart: { version: string; backend: string; web: string };
}

export type Install = 'helm' | 'compose' | 'binary' | 'unsure' | '';
export type Replicas = 'one' | 'many' | '';
export interface Inputs {
  /** A released version, "unknown" for "I don't know", or "" when nothing is chosen yet. */
  version: string;
  install: Install;
  replicas: Replicas;
  /** Format keys from src/data/formats.ts. */
  formats: string[];
  /** tokens, remote, generic, redis, oss */
  features: string[];
}

export const FEATURES: { key: string; label: string }[] = [
  { key: 'tokens', label: 'CI or scripts use API tokens' },
  { key: 'remote', label: 'Remote (proxy) or Virtual repositories' },
  { key: 'generic', label: 'Docs or reports hosted in a Generic repository' },
  { key: 'redis', label: 'Redis over TLS' },
  { key: 'oss', label: 'Alibaba Cloud OSS storage' },
];

// ---------- versions ----------

type V = [number, number, number, number];
/** [major, minor, patch, pre]: pre is -1 for a prerelease such as 1.1.0-rc.4, else 0. */
export function parseV(s: string): V | null {
  const m = /^v?(\d+)\.(\d+)\.(\d+)(-[0-9A-Za-z.]+)?$/.exec(s.trim());
  return m ? [Number(m[1]), Number(m[2]), Number(m[3]), m[4] ? -1 : 0] : null;
}
export function cmpV(a: string, b: string): number {
  const x = parseV(a), y = parseV(b);
  if (!x || !y) throw new Error(`not a version: ${!x ? a : b}`);
  for (let i = 0; i < 4; i++) if (x[i] !== y[i]) return x[i] - y[i];
  return 0;
}
export const lineOf = (v: string) => v.split('.').slice(0, 2).join('.');
const minorIndex = (v: string) => { const p = parseV(v)!; return p[0] * 1000 + p[1]; };

/**
 * Migrations that were added to several lines at once: the first patch of each line that has them.
 * A release refuses to start (VersionMissing) on a database with a migration it does not have, so
 * 1.12.9 cannot move to 1.13.0. Add a row when a patch to an older line ships new migrations.
 */
const SHARED_MIGRATIONS: Record<string, number>[] = [
  { '1.11': 16, '1.12': 8, '1.13': 2 }, // 479, 480
  { '1.11': 17, '1.12': 9, '1.13': 3 }, // 483 to 485
];
const hasShared = (v: string, first: Record<string, number>) => {
  const patch = first[lineOf(v)];
  return patch === undefined ? cmpV(v, '1.14.0') >= 0 : parseV(v)![2] >= patch;
};

/** False when `to` is known to refuse to start on a database that `from` has migrated. */
export function canStartOn(from: string, to: string): boolean {
  return SHARED_MIGRATIONS.every((m) => !hasShared(from, m) || hasShared(to, m));
}

/** Minor lines, newest first. */
export function lines(s: Snapshot): string[] {
  const out: string[] = [];
  for (const x of [...s.versions].sort((a, b) => cmpV(b.v, a.v))) if (!out.includes(lineOf(x.v))) out.push(lineOf(x.v));
  return out;
}

/** Latest patch on a line: published releases first, a bare tag only if the line has nothing else. */
export function latestPatch(s: Snapshot, line: string): SnapshotVersion | null {
  const on = s.versions.filter((x) => lineOf(x.v) === line).sort((a, b) => cmpV(b.v, a.v));
  return on.find((x) => !x.tagOnly) ?? on[0] ?? null;
}

export function supportedLineList(s: Snapshot, p: Policy): string[] {
  return lines(s).slice(0, p.supportedLines);
}

/** Rows for the support table: newest line first, then the older supported lines, then the rest. */
export function supportRows(s: Snapshot, p: Policy) {
  const sup = supportedLineList(s, p);
  const rows = sup.map((line, i) => ({
    line: `${line}.x`,
    latest: latestPatch(s, line)?.v ?? '',
    support: i === 0 ? 'Yes: every fix' : 'Security fixes and severe (S1/S2) bug fixes',
    newest: i === 0,
  }));
  const firstOff = lines(s)[p.supportedLines];
  return { rows, unsupported: firstOff ? `${firstOff}.x and older` : '' };
}

// ---------- advisories ----------

/** True if `v` satisfies a range such as "< 1.13.0", ">= 1.11.2, <= 1.11.3". */
export function inRange(v: string, range: string): boolean {
  const parts = range.split(',').map((x) => x.trim()).filter(Boolean);
  if (!parts.length) return false;
  return parts.every((c) => {
    const m = /^(<=|>=|<|>|=)?\s*(\S+)$/.exec(c);
    if (!m || !parseV(m[2])) return false;
    const d = cmpV(v, m[2]);
    switch (m[1]) {
      case '<': return d < 0;
      case '<=': return d <= 0;
      case '>': return d > 0;
      case '>=': return d >= 0;
      default: return d === 0;
    }
  });
}

/**
 * Affected if in a vulnerable range, unless at or above a patched version on its own minor
 * line, or at or above the highest patched version.
 */
export function isAffected(v: string, a: SnapshotAdvisory): boolean {
  return a.ranges.some((r) => {
    if (!inRange(v, r.r)) return false;
    const patched = r.p.filter((x) => parseV(x));
    if (patched.some((x) => lineOf(x) === lineOf(v) && cmpV(v, x) >= 0)) return false;
    const top = [...patched].sort(cmpV).pop();
    return !(top && cmpV(v, top) >= 0);
  });
}

const SEV_ORDER: Record<string, number> = { critical: 0, high: 1, medium: 2, moderate: 2, low: 3 };
const isHigh = (a: SnapshotAdvisory) => a.sev === 'high' || a.sev === 'critical';

export function affecting(s: Snapshot, v: string): SnapshotAdvisory[] {
  return s.advisories.filter((a) => isAffected(v, a)).sort((a, b) => (SEV_ORDER[a.sev] ?? 9) - (SEV_ORDER[b.sev] ?? 9));
}

// ---------- notes ----------

export interface Note extends SnapshotNote {
  v: string;
  /** Matched one of the reader's selections (keyword heuristic: "may affect you"). */
  match?: string[];
  pinned?: boolean;
}

/** Notes that always apply to a hop, whatever was selected. */
const ALWAYS: { crosses: string; note: SnapshotNote }[] = [
  {
    crosses: '1.13.0',
    note: {
      s: 'b',
      t: 'Retention passes run on the first start of 1.13: health logs older than 30 days and metric snapshots older than 400 days are deleted, unless `HEALTH_LOG_RETENTION_DAYS=0` and `METRICS_SNAPSHOT_RETENTION_DAYS=0` are set before you upgrade.',
      r: [6656, 6659],
      a: 1,
    },
  },
];

/** Notes for every release after `from`, up to and including `to`, oldest first. */
export function notesBetween(s: Snapshot, from: string, to: string): Note[] {
  const out: Note[] = [];
  const vs = Object.keys(s.notes).filter((v) => parseV(v) && cmpV(v, from) > 0 && cmpV(v, to) <= 0).sort(cmpV);
  for (const v of vs) for (const n of s.notes[v]) out.push({ ...n, v });
  return out;
}

function selectionTags(i: Inputs): { strong: string[]; weak: string[] } {
  const strong = [...i.formats.map((f) => `f:${f}`), ...i.features];
  const weak: string[] = [];
  if (i.replicas === 'many') weak.push('replicas');
  if (i.install && i.install !== 'unsure') weak.push(i.install);
  return { strong, weak };
}

// ---------- advice ----------

export type Level = 'Low' | 'Medium' | 'High';
export type VerdictCode = 'upgrade-now' | 'patch-now' | 'recommended' | 'current' | 'find-version' | 'choose';
export interface Gauge { level: Level; reasons: string[] }
export interface PathStep { text: string; notTested?: boolean }
export interface Advice {
  verdict: { code: VerdictCode; label: string; summary: string };
  from: string | null;
  line: { line: string; status: 'newest' | 'older' | 'unsupported' | 'unknown' };
  target: { version: string; date: string; minimum?: string; minimumNote?: string };
  advisories: SnapshotAdvisory[];
  staying: Gauge;
  upgrading: Gauge;
  bite: { top: Note[]; rest: Note[]; hiddenOtherFormats: number; total: number };
  path: PathStep[];
  steps: string[];
  migrations: number | null;
}

const VERDICT_LABEL: Record<VerdictCode, string> = {
  'upgrade-now': 'Upgrade now',
  'patch-now': 'Patch now, then plan',
  recommended: 'Upgrade recommended',
  current: "You're current",
  'find-version': 'Find your version first',
  choose: 'Choose your version',
};

const DAY = 86_400_000;
const link = {
  policy: '/docs/getting-started/support-policy/',
  rn: (line: string) => `/docs/release-notes/v${line.replace('.', '-')}-0/${UPGRADING_ANCHOR.has(line) ? '#upgrading' : ''}`,
  helm: '/docs/deployment/helm/#upgrading',
  docker: '/docs/deployment/docker/',
  windows: '/docs/deployment/windows/#upgrading',
  backup: '/docs/advanced/backup/',
  env: '/docs/reference/environment/',
  pq: '/docs/security/post-quantum/',
  meili: '/docs/deployment/migration-meili-to-opensearch/',
};
/** Release-notes pages with an "Upgrading" section. */
const UPGRADING_ANCHOR = new Set(['1.13', '1.12', '1.11', '1.10', '1.9', '1.8']);
/** Release-notes pages that exist on this site, by line. */
const NOTES_PAGES = new Set(['1.13', '1.12', '1.11', '1.10', '1.9', '1.8']);
const plural = (n: number, one: string, many = `${one}s`) => `${n} ${n === 1 ? one : many}`;
const advList = (as: SnapshotAdvisory[]) => as.slice(0, 3).map((a) => a.id).join(', ') + (as.length > 3 ? ` and ${as.length - 3} more` : '');

export function advise(s: Snapshot, p: Policy, i: Inputs, now: Date = new Date()): Advice {
  const all = lines(s);
  const newest = all[0];
  const latest = latestPatch(s, newest)!;
  const supported = supportedLineList(s, p);
  const firstOff = all[p.supportedLines];
  const known = !!i.version && i.version !== 'unknown' && !!parseV(i.version);
  const from = known ? i.version : null;

  // With no version, assume the reader is behind: on the newest unsupported line.
  const assumed = from ?? (firstOff ? latestPatch(s, firstOff)!.v : latestPatch(s, all[all.length - 1])!.v);
  const fromLine = lineOf(assumed);
  const status: Advice['line']['status'] = !from ? 'unknown' : fromLine === newest ? 'newest' : supported.includes(fromLine) ? 'older' : 'unsupported';
  const lineLatest = latestPatch(s, fromLine)!;
  const advs = from ? affecting(s, from) : [];
  const high = advs.filter(isHigh);
  const current = !!from && cmpV(from, latest.v) >= 0;

  // Verdict.
  let code: VerdictCode;
  if (!i.version) code = 'choose';
  else if (!from) code = 'find-version';
  else if (current) code = 'current';
  else if (status === 'unsupported' || high.length) code = 'upgrade-now';
  else if (status === 'older' && cmpV(from, lineLatest.v) < 0) code = 'patch-now';
  else code = 'recommended';

  const summaries: Record<VerdictCode, string> = {
    choose: 'Pick the server version you run to see what an upgrade involves.',
    'find-version': `Without the version, assume you are behind. ${firstOff ? `${firstOff}.x and older get no fixes. ` : ''}Find the Server version, then come back.`,
    current: `${latest.v} is the latest release. Nothing to do.`,
    'upgrade-now':
      status === 'unsupported'
        ? `${fromLine}.x is no longer supported: it gets no fixes, security fixes included.`
        : `${plural(high.length, 'high-severity advisory', 'high-severity advisories')} ${high.length === 1 ? 'affects' : 'affect'} ${from}.`,
    'patch-now': `${from} is on a supported line but is missing fixes. Move to ${lineLatest.v} now, then plan the move to ${newest}.`,
    recommended:
      status === 'newest'
        ? `${from} is on the newest line. ${latest.v} has fixes you do not have yet.`
        : `${from} is the latest ${fromLine} patch and still supported for security and severe fixes. Plan the move to ${newest}: the newest line gets every fix.`,
  };

  // Target.
  const target: Advice['target'] = { version: latest.v, date: latest.d };
  if (from && status === 'older') {
    if (cmpV(from, lineLatest.v) < 0) {
      target.minimum = lineLatest.v;
      const still = affecting(s, lineLatest.v).filter(isHigh);
      if (still.length) target.minimumNote = `${lineLatest.v} still has ${plural(still.length, 'high-severity advisory', 'high-severity advisories')} open (${advList(still)}); only ${latest.v} fixes ${still.length === 1 ? 'it' : 'them'}.`;
    } else if (advs.length) {
      target.minimumNote = `${from} is the latest ${fromLine} patch and does not fix ${advList(advs)}.`;
    }
  }

  // Risk of staying.
  const staying: Gauge = { level: 'Low', reasons: [] };
  const behind = minorIndex(latest.v) - minorIndex(assumed);
  if (!from) {
    staying.level = 'High';
    staying.reasons.push('Version unknown: assume an unsupported version with open advisories until you check.');
  } else {
    if (status === 'unsupported') staying.reasons.push(`${fromLine}.x is out of support: no fixes of any kind.`);
    if (high.length) staying.reasons.push(`${plural(high.length, 'high-severity advisory', 'high-severity advisories')}: ${advList(high)}.`);
    const lesser = advs.filter((a) => !isHigh(a));
    if (lesser.length) staying.reasons.push(`${plural(lesser.length, 'medium or low advisory', 'medium or low advisories')}: ${advList(lesser)}.`);
    if (behind > 1) staying.reasons.push(`${plural(behind, 'minor line')} behind ${newest}.`);
    if (status === 'unsupported' || high.length) staying.level = 'High';
    else if (lesser.length || behind > 1) staying.level = 'Medium';
    else staying.reasons.push(current ? 'You run the latest release.' : `Supported line with no published advisory affecting ${from}.`);
  }

  // Notes and matches.
  const sel = selectionTags(i);
  const hop = from && !current ? notesBetween(s, from, latest.v) : !from ? notesBetween(s, assumed, latest.v) : [];
  for (const n of hop) {
    const m = (n.g ?? []).filter((t) => sel.strong.includes(t) || sel.weak.includes(t));
    if (m.length) n.match = m;
  }
  const pinned: Note[] = !current
    ? ALWAYS.filter((x) => cmpV(assumed, x.crosses) < 0 && cmpV(latest.v, x.crosses) >= 0).map((x) => ({ ...x.note, v: x.crosses, pinned: true }))
    : [];
  const strongMatch = (n: Note) => (n.match ?? []).some((t) => sel.strong.includes(t));
  const formatOnlyOther = (n: Note) => {
    if (!i.formats.length) return false;
    const fs = (n.g ?? []).filter((t) => t.startsWith('f:'));
    return fs.length > 0 && !fs.some((t) => sel.strong.includes(t)) && !strongMatch(n) && !n.match;
  };
  const visible = hop.filter((n) => !formatOnlyOther(n));
  const rank = (n: Note) =>
    (n.a && strongMatch(n) ? 0 : n.a ? 2 : strongMatch(n) ? 1 : n.match ? 3 : 4) * 10 + ({ b: 0, m: 1, s: 2, i: 3, k: 4 }[n.s] ?? 5);
  const anySelection = sel.strong.length > 0;
  const candidates = anySelection ? visible.filter((n) => n.match || n.a) : visible.filter((n) => n.s === 'b' || n.s === 'm' || n.a);
  const ordered = [...candidates].sort((a, b) => rank(a) - rank(b) || cmpV(b.v, a.v));
  const top = [...pinned, ...ordered].slice(0, 5);
  const rest = visible.filter((n) => !top.includes(n));

  // Migrations.
  const mt = s.migrations[latest.v], mf = s.migrations[assumed];
  const migrations = typeof mt === 'number' && typeof mf === 'number' ? Math.max(0, mt - mf) : null;

  // Risk of upgrading.
  const upgrading: Gauge = { level: 'Low', reasons: [] };
  if (current) {
    upgrading.reasons.push('Nothing to upgrade.');
  } else {
    const crosses = minorIndex(latest.v) - minorIndex(assumed);
    const defaults = hop.filter((n) => n.d).length;
    const behaviour = hop.filter((n) => n.s === 'b').length;
    const actionHit = hop.filter((n) => n.a && strongMatch(n));
    const matched = hop.filter(strongMatch);
    const age = (now.getTime() - Date.parse(`${latest.d}T00:00:00Z`)) / DAY;
    let level: Level = 'Low';
    const bump = (l: Level) => { if (l === 'High' || (l === 'Medium' && level === 'Low')) level = l; };
    if (!from) { bump('High'); upgrading.reasons.push('Version unknown: from 1.10.x or older the upgrade needs every replica stopped and cannot be rolled back.'); }
    if (actionHit.length) { bump('High'); upgrading.reasons.push(`An "Action required" note matches your selections: ${actionHit[0].t.split(/[.:]/)[0]}.`); }
    if (crosses >= 2) { bump('High'); upgrading.reasons.push(`The hop crosses ${crosses} minor lines (${fromLine} to ${newest}).`); }
    if (parseV(latest.v)![2] === 0 && age < 7) { bump('High'); upgrading.reasons.push(`${latest.v} is ${Math.max(0, Math.floor(age))} ${Math.floor(age) === 1 ? 'day' : 'days'} old and has no patch release yet.`); }
    if (migrations) { bump('Medium'); upgrading.reasons.push(`About ${plural(migrations, 'database migration')} run on first start.`); }
    else if (migrations === 0) upgrading.reasons.push('No database migrations.');
    if (defaults > 3) { bump('Medium'); upgrading.reasons.push(`${defaults} changed defaults.`); }
    if (matched.length && !actionHit.length) { bump('Medium'); upgrading.reasons.push(`${plural(matched.length, 'note')} may affect the formats or features you selected.`); }
    if (crosses === 0 && behaviour) { bump('Medium'); upgrading.reasons.push(`${plural(behaviour, 'behaviour change')} in the notes.`); }
    if (level === 'Low') upgrading.reasons.push(crosses === 0 ? 'Patch release on your line.' : 'One minor line, no notes matched your selections.');
    if (crosses === 1 && behaviour && level !== 'High') upgrading.reasons.push(`${plural(behaviour, 'behaviour change')} in the notes.`);
    upgrading.level = level;
  }

  return {
    verdict: { code, label: VERDICT_LABEL[code], summary: summaries[code] },
    from,
    line: { line: fromLine, status },
    target,
    advisories: advs,
    staying,
    upgrading,
    bite: { top, rest, hiddenOtherFormats: hop.length - visible.length, total: hop.length + pinned.length },
    path: current ? [] : upgradePath(s, p, i, assumed, latest.v, !from),
    steps: current ? [] : upgradeSteps(p, i, assumed, latest.v),
    migrations,
  };
}

// ---------- path and steps ----------
// The path rules below were written for 1.13 as the newest line. A newer line adds a caution.

const RULES_FOR = '1.13';

export function upgradePath(s: Snapshot, p: Policy, i: Inputs, from: string, to: string, unknown = false): PathStep[] {
  const out: PathStep[] = [];
  const many = i.replicas === 'many';
  const fromLine = lineOf(from);
  const toLine = lineOf(to);
  const latest112 = latestPatch(s, '1.12')?.v ?? '1.12.x';
  const web = cmpV(to, p.webUi.neededFromBackend) >= 0 ? ` Upgrade the web UI to ${p.webUi.minimum} or later at the same time (${p.webUi.recommended} recommended).` : '';
  if (unknown) {
    out.push({ text: 'Find the Server version first (see the help under the version field). The path depends on it:' });
    out.push({ text: `From 1.10.x or older: stop every replica, upgrade straight to ${to}, then start again. Rollback means restoring the backup.` });
    out.push({ text: `From 1.11.x: upgrade directly with one replica; with several, stop them or roll through ${latest112}.` });
    out.push({ text: `From 1.12.x: upgrade directly; rolling is supported.` });
    return out;
  }
  const refusing = s.versions.filter((x) => cmpV(x.v, from) > 0 && cmpV(x.v, to) < 0 && lineOf(x.v) !== fromLine && !canStartOn(from, x.v)).map((x) => x.v).sort(cmpV);
  if (refusing.length) out.push({ text: `Do not stop at an older release on the way: ${refusing.join(', ')} ${refusing.length === 1 ? 'refuses' : 'refuse'} to start on a database that ${from} has migrated.` });
  if (toLine !== RULES_FOR) out.push({ text: `These path rules were written for 1.13. Read the [${toLine} upgrade notes](${link.rn(toLine)}) before you plan.` });
  const p0 = parseV(from)!;
  if (p0[0] === 1 && p0[1] <= 1) {
    out.push({ text: `First migrate search from Meilisearch to OpenSearch: [Meilisearch to OpenSearch migration](${link.meili}). 1.2 and later do not run with Meilisearch.` });
  }
  if (cmpV(from, '1.11.0') < 0) {
    out.push({ text: `Stop every replica first (scale the backend to zero). Migration 233 in 1.11.0 cannot run while an older replica is up.` });
    out.push({ text: `Upgrade straight to ${to}; there is no need to stop at each minor line.${web}` });
    out.push({ text: 'Scale back up once the first replica reports healthy.' });
    out.push({ text: 'Rollback means restoring the database backup: 1.11.0 cannot be rolled back across.' });
    return out;
  }
  if (fromLine === '1.11') {
    if (!many) {
      out.push({ text: `One replica: upgrade directly to ${to}.${web}` });
    } else {
      out.push({ text: `Several replicas, option 1: stop every replica, upgrade to ${to}, start again.${web}` });
      out.push({ text: `Several replicas, option 2: roll in two hops, first to ${latest112}, then to ${to} (rolling from 1.12 is supported, see below).` });
    }
    if (i.replicas !== 'one') out.push({ text: `Rolling 1.11 straight to ${toLine}: not tested. Do not count on it.`, notTested: true });
    return out;
  }
  if (fromLine === '1.12') {
    out.push({ text: `Upgrade directly to ${to}.${web}` });
    if (many) out.push({ text: 'Rolling upgrade is supported: set `SKIP_MIGRATIONS=true` on the old (1.12) ReplicaSet so a restarting 1.12 pod does not fail, and `MIGRATIONS_IGNORE_MISSING=true` on the 1.13 deployment.' });
    return out;
  }
  out.push({ text: `Upgrade directly to ${to}${fromLine === toLine ? ' (patch release on your line)' : ''}.${web}` });
  if (many) out.push({ text: 'Rolling upgrade: keep `MIGRATIONS_IGNORE_MISSING=true` on deployments that roll.' });
  return out;
}

/** The Helm deploy step. A chart can trail the backend release; then its default image tags are too old. */
function helmStep(p: Policy, from: string, to: string): string {
  const { version, backend, web } = p.helmChart;
  const tags: string[] = [];
  if (backend !== to) tags.push(`\`backend.image.tag\` to \`${to}\``);
  if (cmpV(web, p.webUi.recommended) < 0) tags.push(`\`web.image.tag\` to \`${p.webUi.recommended}\``);
  const deploy = `Deploy with Helm: run \`helm repo update\`, then \`helm upgrade\` your release to chart ${version} or later.`;
  const defaults = `Chart ${version} deploys backend ${backend} and web ${web} by default`;
  const set = tags.length
    ? `${defaults}, so set ${tags.join(' and ')} in your values file, and keep them there. Tags passed with \`--set\` are lost at the next upgrade that passes values, and Helm then deploys the chart's default images.`
    : `${defaults}. If your values pin image tags, update both the backend and web tags.`;
  const adapter = backend !== to ? ' The scanner adapter has its own tag, `scannerAdapter.image.tag`; set the version that belongs to the backend release.' : '';
  const refuses = canStartOn(from, backend) ? '' : ` Do not deploy the chart's default: backend ${backend} refuses to start on a database that ${from} has migrated.`;
  return `${deploy} ${set}${refuses}${adapter} See [Helm upgrading](${link.helm}).`;
}

export function upgradeSteps(p: Policy, i: Inputs, from: string, to: string): string[] {
  const toLine = lineOf(to);
  const steps: string[] = [];
  steps.push(`Back up the database before you start ([backup and recovery](${link.backup})). For most hops the backup is the only way back.`);
  // The release-notes page of every minor line the hop enters, oldest first; a patch hop reads its own line.
  const entered = [...NOTES_PAGES].filter((l) => cmpV(from, `${l}.0`) < 0 && cmpV(to, `${l}.0`) >= 0).sort((a, b) => cmpV(`${a}.0`, `${b}.0`));
  const pages = entered.length ? entered : NOTES_PAGES.has(toLine) ? [toLine] : [];
  steps.push(`Read the upgrade notes: ${pages.map((l) => `[${l}](${link.rn(l)})`).join(', ') || 'the GitHub release notes'}.`);
  steps.push(`Set any new settings before you deploy ([environment variables](${link.env})).${cmpV(from, '1.13.0') < 0 && cmpV(to, '1.13.0') >= 0 ? ' To keep old health logs and metric snapshots, set `HEALTH_LOG_RETENTION_DAYS=0` and `METRICS_SNAPSHOT_RETENTION_DAYS=0` first.' : ''}${i.features.includes('redis') ? ` With Redis over TLS, know the fallback: \`AK_TLS_PQ=off\` if the \`rediss://\` handshake fails ([post-quantum TLS](${link.pq})).` : ''}${i.features.includes('oss') ? ' On Alibaba Cloud OSS with the bucket host as `S3_ENDPOINT`, move objects to the bucket root or set `S3_VIRTUAL_HOSTED_STYLE=false` first.' : ''}`);
  if (cmpV(to, p.webUi.neededFromBackend) >= 0) steps.push(`Upgrade the web UI together with the backend: backend ${lineOf(p.webUi.neededFromBackend)} and later needs web ${p.webUi.minimum} or later; use web ${p.webUi.recommended}.`);
  switch (i.install) {
    case 'helm':
      steps.push(helmStep(p, from, to));
      break;
    case 'compose':
      steps.push(`Deploy with Docker Compose: set the backend image to \`${to}\` and the web image to \`${p.webUi.recommended}\` (or later) in your compose file, then \`docker compose pull\` and \`docker compose up -d\` ([Docker Compose](${link.docker})).`);
      break;
    case 'binary':
      steps.push(`Deploy the binary: stop the service, install the ${to} MSI or replace the binary, start the service; migrations run on startup ([Windows upgrading](${link.windows})).`);
      break;
    default:
      steps.push(`Deploy: [Helm](${link.helm}), [Docker Compose](${link.docker}) or [binary and Windows](${link.windows}).`);
  }
  steps.push(`Check the result: \`curl -s https://YOUR-HOST/health | jq -r .version\` should print ${to}, and the web UI should read Server ${to}.`);
  return steps;
}
