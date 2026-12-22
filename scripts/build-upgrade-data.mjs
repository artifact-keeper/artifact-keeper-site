#!/usr/bin/env node
// Builds src/data/upgrade-snapshot.json for /should-i-upgrade/. Runs as the prebuild step.
//
// Sources (artifact-keeper/artifact-keeper):
// - releases and tags: every stable vX.Y.Z (v1.12.0 is a tag without a GitHub Release),
//   ordered by semver, never by date (v1.7.8 was published after v1.8.0)
// - published security advisories (unauthenticated works)
// - upgrade notes: .github/release-notes/X.Y.Z.md, else the GitHub Release body; lead
//   sentences only, tagged to formats and features by keyword (a heuristic)
// - migration counts: backend/migrations/*.sql at each tag
//
// Any failure to read releases, tags or advisories keeps the committed snapshot (the build
// never fails); notes and migration counts fall back per version to the committed values.
// GITHUB_TOKEN is optional and only raises the API rate limit. Each request times out after 10s.
import { readFile, writeFile } from 'node:fs/promises';
import { fileURLToPath } from 'node:url';
import { dirname, join } from 'node:path';

const ROOT = join(dirname(fileURLToPath(import.meta.url)), '..');
const OUT = join(ROOT, 'src/data/upgrade-snapshot.json');
const FORMATS_TS = join(ROOT, 'src/data/formats.ts');
const REPO = 'artifact-keeper/artifact-keeper';
const API = `https://api.github.com/repos/${REPO}`;
const RAW = `https://raw.githubusercontent.com/${REPO}/main`;
const NOTES_FROM = '1.7.0';
const TIMEOUT_MS = 10_000;

/** Known bad advisory data, fixed here until the advisory itself is corrected. */
const ADVISORY_OVERRIDES = {
  // Published as ">= 1.11.2" with 1.11.4 patched; the bug existed only in 1.11.2 and 1.11.3.
  'GHSA-p28r-8m4q-w9pg': { range: '>= 1.11.2, < 1.11.4' },
};

const SEMVER = /^v?(\d+)\.(\d+)\.(\d+)$/;
const parse = (v) => SEMVER.exec(v)?.slice(1, 4).map(Number) ?? null;
const cmp = (a, b) => {
  const [x, y] = [parse(a), parse(b)];
  for (let i = 0; i < 3; i++) if (x[i] !== y[i]) return x[i] - y[i];
  return 0;
};

let token = process.env.GITHUB_TOKEN || '';
let calls = 0;

async function get(url, { json = true, auth = true } = {}) {
  const headers = { 'User-Agent': 'artifact-keeper-site-build' };
  if (json) headers.Accept = 'application/vnd.github+json';
  if (auth && token && url.startsWith('https://api.github.com/')) headers.Authorization = `Bearer ${token}`;
  calls++;
  const res = await fetch(url, { headers, signal: AbortSignal.timeout(TIMEOUT_MS) });
  if ((res.status === 401 || res.status === 403) && headers.Authorization) {
    // A token without access to this endpoint: published data is public, so try without it.
    return get(url, { json, auth: false });
  }
  if (!res.ok) {
    const err = new Error(`${url}: HTTP ${res.status}`);
    err.status = res.status;
    throw err;
  }
  return json ? res.json() : res.text();
}

export async function getAll(path) {
  const out = [];
  for (let page = 1; page <= 10; page++) {
    const sep = path.includes('?') ? '&' : '?';
    const batch = await get(`${API}/${path}${sep}per_page=100&page=${page}`);
    if (!Array.isArray(batch)) throw new Error(`${path}: not a list`);
    out.push(...batch);
    if (batch.length < 100) break;
  }
  return out;
}

// ---------- tagging ----------

/** Format keyword patterns, read from src/data/formats.ts so the formats stay in one place. */
async function formatPatterns() {
  const src = await readFile(FORMATS_TS, 'utf8');
  const re = /\{\s*name:\s*'([^']+)',\s*key:\s*'([^']+)',\s*category:\s*'[^']+',\s*clients:\s*\[([^\]]*)\]/g;
  const stop = new Set(['r', 'pod', 'mix', 'curl', 'wget', 'go mod', 'any http client', 'generic model storage', 'cursor', 'vs code', 'github copilot', 'codex', 'claude code', 'windsurf', 'kiro']);
  const special = {
    go: /\bgo modules?\b|\bgo mod\b|\bgoproxy\b|\bsumdb\b|\bgo proxy\b/i,
    docker: /\bdocker(?! compose)\b|\boci\b|\/v2\b|\bpodman\b|\bcontainer images?\b/i,
    pub: /\bdart\b|\bpub\.dev\b|\bflutter\b/i,
    generic: /\bgeneric\b(?! model)/i,
    mlmodel: /\bml model\b|\bmlmodel\b/i,
    conda_native: /\bconda\b|\bmamba\b|\bmicromamba\b/i,
    p2: /\bp2\b|\beclipse\b/i,
    vscode: /\bvs ?code\b|\bvsix\b|\bopen vsx\b/i,
    mcp: /\bmcp\b/i,
    agentplugins: /\bagent plugins?\b/i,
    swift: /\bswift package\b|\bswiftpm\b|\bswift registry\b/i,
    protobuf: /\bprotobuf\b|\bbsr\b|\bbuf\b/i,
    huggingface: /\bhugging ?face\b/i,
    gitlfs: /\bgit lfs\b|\blfs\b/i,
  };
  const esc = (s) => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  const pats = {};
  for (const m of src.matchAll(re)) {
    const [, name, key, clientList] = m;
    if (special[key]) { pats[key] = special[key]; continue; }
    const words = new Set([key, ...name.split('/').map((s) => s.trim())]);
    for (const c of clientList.matchAll(/'([^']+)'/g)) {
      const w = c[1].replace(/\(.*?\)/g, '').trim();
      if (w.length >= 3 && !stop.has(w.toLowerCase())) words.add(w);
    }
    pats[key] = new RegExp([...words].map((w) => `\\b${esc(w)}\\b`).join('|'), 'i');
  }
  if (Object.keys(pats).length < 30) throw new Error('could not read the formats from formats.ts');
  return pats;
}

/** Feature keyword patterns. These match the page's checkboxes and install inputs. */
const FEATURES = {
  tokens: /\bapi tokens?\b|\btokens?\b|\bx-api-key\b|\bservice accounts?\b|\bscopes?\b|authorization: basic|\bbasic credentials\b|\bsession cookie\b|x-requested-with/i,
  remote: /\bremotes?\b|\bvirtuals?\b|\bproxy\b|\bproxied\b|\bupstreams?\b|\bpull-through\b/i,
  generic: /\bgeneric repositor|\bhtml\b|\bsvg\b|hosted documentation|coverage reports/i,
  redis: /\bredis\b|rediss:/i,
  oss: /\balibaba\b|aliyuncs|\boss\b/i,
  replicas: /\brolling\b|\breplicas?\b|\bskip_migrations\b|\bmigrations_ignore_missing\b|\breplicaset\b/i,
  helm: /\bhelm chart\b|\bvalues\.yaml\b|\bkubernetes\b|\bpods?\b/i,
  compose: /\bdocker compose\b|\bcompose file\b|\bdocker-compose\b/i,
  binary: /\bwindows\b|\bbinar(y|ies)\b|\bsystemd\b/i,
};

function tagsFor(text, fmt) {
  const tags = [];
  for (const [k, re] of Object.entries(fmt)) if (re.test(text)) tags.push(`f:${k}`);
  for (const [k, re] of Object.entries(FEATURES)) if (re.test(text)) tags.push(k);
  return tags;
}

// ---------- upgrade notes ----------

const clean = (s) =>
  s.replace(/\[([^\]]+)\]\([^)]+\)/g, '$1').replace(/\*\*/g, '').replace(/\s*\u2014\s*/g, ', ').replace(/\s+/g, ' ').trim();

function truncate(s, n) {
  if (s.length <= n) return s;
  const cut = s.slice(0, n);
  const sp = cut.lastIndexOf(' ');
  return `${cut.slice(0, sp > n * 0.6 ? sp : n).replace(/[,;:]$/, '')}...`;
}

/** The note's lead: its bold opening, or its first sentence, with short labels extended. */
function leadOf(text) {
  const bold = /^\*\*(.+?)\*\*/.exec(text);
  let lead;
  if (bold) {
    lead = clean(bold[1]);
    if (lead.length < 45) {
      const rest = clean(text.slice(bold[0].length));
      lead = /^[,.;:)]/.test(rest) ? lead + rest : `${lead} ${rest}`.trim();
    }
  } else {
    const plain = clean(text);
    lead = (/^(.+?[.!?])(\s|$)/.exec(plain)?.[1] ?? plain);
  }
  return truncate(lead, 180);
}

const sectionOf = (heading) => {
  const h = heading.toLowerCase();
  if (/migration/.test(h)) return 'm';
  if (/setting/.test(h)) return 's';
  if (/image/.test(h)) return 'i';
  if (/known issue/.test(h)) return 'k';
  return 'b';
};

const RELEVANT_H2 = /upgrad|read this|before you|known issues|am i affected/i;

/** Extracts upgrade-relevant notes from one release's markdown. */
export function parseNotes(md, fmt) {
  const items = [];
  let inRel = false;
  let h2 = '';
  let section = 'b';
  let group = '';
  let cur = null;
  const flush = () => {
    if (!cur) return;
    const text = cur.text;
    const lead = leadOf(text);
    if (lead && !/^none\b/i.test(lead)) {
      let s = cur.section;
      if (s === 'b' && /^\*\*migrations?\b/i.test(text)) s = 'm';
      const item = { s, t: lead };
      if (cur.group.includes('default')) item.d = 1;
      if (/action required/i.test(text)) item.a = 1;
      const refs = [...new Set([...text.matchAll(/(?<![\w/])#(\d{2,5})\b/g)].map((m) => Number(m[1])))].slice(0, 6);
      if (refs.length) item.r = refs;
      const tags = tagsFor(clean(text), fmt);
      if (tags.length) item.g = tags;
      items.push(item);
    }
    cur = null;
  };
  for (const raw of md.split(/\r?\n/)) {
    const line = raw.replace(/\s+$/, '');
    const h = /^(#{2,4})\s+(.*)$/.exec(line);
    if (h) {
      flush();
      if (h[1] === '##') {
        h2 = h[2];
        inRel = RELEVANT_H2.test(h2);
        section = /known issues/i.test(h2) ? 'k' : /migration/i.test(h2) ? 'm' : 'b';
      } else if (inRel) {
        section = sectionOf(h[2]);
      }
      group = '';
      continue;
    }
    if (!inRel) continue;
    if (!line.trim()) { flush(); continue; }
    if (/^- /.test(line)) {
      flush();
      cur = { text: line.slice(2), section: group.includes('setting') ? 's' : section, group };
      continue;
    }
    if (/^\s+(- |\S)/.test(line) && cur) { cur.text += ' ' + line.trim().replace(/^- /, ''); continue; }
    if (cur) { cur.text += ' ' + line.trim(); continue; }
    // A short plain line ending in ":" labels the bullets under it ("Default changes:").
    if (/^[^*`-][^:]{0,60}:$/.test(line)) { group = line.toLowerCase(); continue; }
    // A paragraph counts when it opens with bold text (for example "**None.** ...").
    if (/^\*\*/.test(line)) cur = { text: line, section, group };
  }
  flush();
  // Drop duplicates (1.12.1 repeats 1.12.0's notes).
  const seen = new Set();
  return items.filter((i) => (seen.has(i.t) ? false : (seen.add(i.t), true)));
}

// ---------- advisories ----------

function normAdvisories(list) {
  return list
    .filter((a) => a.state === 'published' || a.published_at)
    .map((a) => {
      const o = ADVISORY_OVERRIDES[a.ghsa_id] ?? {};
      const vulns = a.vulnerabilities ?? [];
      return {
        id: a.ghsa_id,
        sev: a.severity,
        sum: truncate(clean(a.summary ?? ''), 160),
        pub: (a.published_at ?? '').slice(0, 10),
        ranges: vulns.map((v) => ({
          r: o.range ?? (v.vulnerable_version_range ?? '').trim(),
          p: String(o.patched ?? v.patched_versions ?? '').split(',').map((s) => s.trim()).filter((s) => parse(s)),
        })),
        ...(o.range ? { fixed: 1 } : {}),
      };
    })
    .filter((a) => a.ranges.some((r) => r.r));
}

// ---------- main ----------

/** Newest version first, so the committed file diffs cleanly. */
const sortKeys = (o) => Object.fromEntries(Object.entries(o).sort(([a], [b]) => cmp(b, a)));

export async function build(prev) {
  const fmt = await formatPatterns();
  const [releases, tags, advisories] = await Promise.all([getAll('releases'), getAll('tags'), getAll('security-advisories?state=published')]);

  const byVersion = new Map();
  for (const r of releases) {
    if (r.draft || r.prerelease || !parse(r.tag_name)) continue;
    const v = r.tag_name.replace(/^v/, '');
    byVersion.set(v, { v, d: (r.published_at ?? '').slice(0, 10), body: r.body ?? '' });
  }
  const prevVersions = new Map((prev?.versions ?? []).map((x) => [x.v, x]));
  for (const t of tags) {
    if (!parse(t.name)) continue;
    const v = t.name.replace(/^v/, '');
    if (byVersion.has(v)) continue;
    let d = prevVersions.get(v)?.d;
    if (!d) {
      try {
        const c = await get(`${API}/commits/${t.name}`);
        d = (c.commit?.committer?.date ?? '').slice(0, 10);
      } catch { d = ''; }
    }
    byVersion.set(v, { v, d, tagOnly: true, body: '' });
  }
  if (byVersion.size < 10) throw new Error('too few releases found');
  // Tags alone name no release: src/data/release.ts would find none and stop the build.
  if (![...byVersion.values()].some((x) => !x.tagOnly)) throw new Error('no releases found');
  const versions = [...byVersion.values()].sort((a, b) => cmp(b.v, a.v));

  // Upgrade notes.
  let noteFiles = new Set();
  try {
    const list = await get(`${API}/contents/.github/release-notes`);
    noteFiles = new Set(list.map((f) => f.name.replace(/\.md$/, '')));
  } catch (e) {
    console.warn(`[upgrade-data] release-notes listing failed: ${e.message}`);
  }
  const notes = {};
  const noteSource = {};
  await Promise.all(versions.filter((x) => cmp(x.v, NOTES_FROM) >= 0).map(async (x) => {
    try {
      let md = '';
      if (noteFiles.has(x.v)) {
        md = await get(`${RAW}/.github/release-notes/${x.v}.md`, { json: false });
        noteSource[x.v] = 'file';
      } else if (x.body) {
        md = x.body;
        noteSource[x.v] = 'release';
      }
      if (!md) return;
      const parsed = parseNotes(md, fmt);
      if (parsed.length) notes[x.v] = parsed;
    } catch (e) {
      if (prev?.notes?.[x.v]) { notes[x.v] = prev.notes[x.v]; noteSource[x.v] = prev.noteSource?.[x.v]; }
      console.warn(`[upgrade-data] notes for ${x.v}: ${e.message}`);
    }
  }));
  // A later release often repeats an earlier one's notes (1.12.1 repeats 1.12.0): keep the first.
  const seenNotes = new Set();
  for (const x of [...versions].reverse()) {
    if (!notes[x.v]) continue;
    notes[x.v] = notes[x.v].filter((n) => (seenNotes.has(n.t) ? false : (seenNotes.add(n.t), true)));
    if (!notes[x.v].length) delete notes[x.v];
  }

  // Migration counts: a tag never changes, so a count already in the snapshot is reused.
  const migrations = {};
  for (const x of versions) {
    const old = prev?.migrations?.[x.v];
    if (typeof old === 'number') { migrations[x.v] = old; continue; }
    try {
      const tree = await get(`${API}/git/trees/v${x.v}:backend/migrations`);
      migrations[x.v] = tree.tree.filter((e) => e.path.endsWith('.sql')).length;
    } catch (e) {
      if (e.status === 404) migrations[x.v] = 0;
      else console.warn(`[upgrade-data] migrations at v${x.v}: ${e.message}`);
    }
  }

  return {
    generatedAt: new Date().toISOString(),
    source: 'live',
    versions: versions.map(({ v, d, tagOnly }) => (tagOnly ? { v, d, tagOnly: 1 } : { v, d })),
    advisories: normAdvisories(advisories),
    migrations,
    noteSource: sortKeys(noteSource),
    notes: sortKeys(notes),
  };
}

async function main() {
  let prev = null;
  try { prev = JSON.parse(await readFile(OUT, 'utf8')); } catch { /* first run */ }
  try {
    const fresh = await build(prev);
    await writeFile(OUT, JSON.stringify(fresh) + '\n');
    const kb = (JSON.stringify(fresh).length / 1024).toFixed(0);
    console.log(`[upgrade-data] live: ${fresh.versions.length} versions, ${fresh.advisories.length} advisories, ${Object.keys(fresh.notes).length} note sets, ${kb} KB, ${calls} requests`);
  } catch (e) {
    if (!prev) {
      console.error(`[upgrade-data] no committed snapshot and GitHub unreachable: ${e.message}`);
      process.exitCode = 0;
      return;
    }
    if (prev.source !== 'snapshot') {
      prev.source = 'snapshot';
      await writeFile(OUT, JSON.stringify(prev) + '\n');
    }
    console.warn(`[upgrade-data] using committed snapshot from ${prev.generatedAt}: ${e.message}`);
  }
}

if (process.argv[1] === fileURLToPath(import.meta.url)) await main();
