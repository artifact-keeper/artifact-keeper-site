// The newest Artifact Keeper release, fetched at build time from the GitHub releases API: the
// highest version among published, non-prerelease releases. Not /releases/latest, which is the
// most recently published one, so a patch to an older line (say 1.12.5 after 1.13.0) would win
// there. Any network or shape failure
// falls back to the committed snapshot so the build never fails offline. A successful
// production build refreshes the snapshot on disk so the committed fallback stays current.
// The daily scheduled deploy (.github/workflows/deploy.yml) picks up a new release within a day.
import { writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import snapshotJson from './release-snapshot.json';

export interface Release {
  /** Tag, e.g. "v1.12.4". */
  version: string;
  /** Publication date, YYYY-MM-DD (UTC). */
  date: string;
}

const RELEASES_URL = 'https://api.github.com/repos/artifact-keeper/artifact-keeper/releases?per_page=100';
const SNAPSHOT_PATH = join(process.cwd(), 'src/data/release-snapshot.json');

const TAG = /^v?(\d+)\.(\d+)\.(\d+)$/;

/** Compare two [major, minor, patch] triples. */
function compare(a: number[], b: number[]): number {
  for (let i = 0; i < 3; i++) if (a[i] !== b[i]) return a[i] - b[i];
  return 0;
}

/** The highest-versioned published, non-prerelease release in a GitHub releases list. */
export function pickRelease(json: unknown): Release {
  if (!Array.isArray(json)) throw new Error('releases response is not a list');
  let best: { key: number[]; release: Release } | undefined;
  for (const r of json as Array<Record<string, unknown>>) {
    if (r?.draft || r?.prerelease) continue;
    const m = typeof r?.tag_name === 'string' ? TAG.exec(r.tag_name) : null;
    if (!m || typeof r.published_at !== 'string' || !/^\d{4}-\d{2}-\d{2}T/.test(r.published_at)) continue;
    const key = [m[1], m[2], m[3]].map(Number);
    if (!best || compare(key, best.key) > 0) best = { key, release: { version: `v${key.join('.')}`, date: r.published_at.slice(0, 10) } };
  }
  if (!best) throw new Error('no published release with a vX.Y.Z tag');
  return best.release;
}

async function load(): Promise<Release> {
  try {
    const headers: Record<string, string> = { Accept: 'application/vnd.github+json' };
    // CI passes GITHUB_TOKEN to avoid the unauthenticated rate limit; it is optional.
    if (process.env.GITHUB_TOKEN) headers.Authorization = `Bearer ${process.env.GITHUB_TOKEN}`;
    const res = await fetch(RELEASES_URL, { headers, signal: AbortSignal.timeout(10_000) });
    if (!res.ok) throw new Error(`${RELEASES_URL}: HTTP ${res.status}`);
    const fresh = pickRelease(await res.json());
    if (import.meta.env.PROD) {
      try {
        const text = JSON.stringify(fresh, null, 2) + '\n';
        if (text !== JSON.stringify(snapshotJson, null, 2) + '\n') await writeFile(SNAPSHOT_PATH, text);
      } catch {
        /* read-only checkout: the in-memory value is still fresh */
      }
    }
    return fresh;
  } catch (e) {
    console.warn(`[release] using committed snapshot (${(snapshotJson as Release).version}): ${(e as Error).message}`);
    return snapshotJson as Release;
  }
}

// Astro can evaluate this module more than once per build; fetch (and log) only once per process.
const g = globalThis as typeof globalThis & { __akRelease?: Release };
let data = g.__akRelease;
if (!data?.version) {
  data = await load();
  g.__akRelease = data;
}

export const latestRelease: Release = data;
