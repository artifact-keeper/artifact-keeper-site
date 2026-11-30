// The latest Artifact Keeper release, fetched at build time from the GitHub releases API
// (drafts and prereleases are excluded by /releases/latest). Any network or shape failure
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

const LATEST_URL = 'https://api.github.com/repos/artifact-keeper/artifact-keeper/releases/latest';
const SNAPSHOT_PATH = join(process.cwd(), 'src/data/release-snapshot.json');

export function normalizeRelease(json: unknown): Release {
  const r = json as { tag_name?: unknown; published_at?: unknown };
  if (typeof r?.tag_name !== 'string' || !/^v?\d+\.\d+\.\d+$/.test(r.tag_name)) {
    throw new Error(`unexpected tag_name: ${JSON.stringify(r?.tag_name)}`);
  }
  if (typeof r.published_at !== 'string' || !/^\d{4}-\d{2}-\d{2}T/.test(r.published_at)) {
    throw new Error(`unexpected published_at: ${JSON.stringify(r.published_at)}`);
  }
  const version = r.tag_name.startsWith('v') ? r.tag_name : `v${r.tag_name}`;
  return { version, date: r.published_at.slice(0, 10) };
}

async function load(): Promise<Release> {
  try {
    const headers: Record<string, string> = { Accept: 'application/vnd.github+json' };
    // CI passes GITHUB_TOKEN to avoid the unauthenticated rate limit; it is optional.
    if (process.env.GITHUB_TOKEN) headers.Authorization = `Bearer ${process.env.GITHUB_TOKEN}`;
    const res = await fetch(LATEST_URL, { headers, signal: AbortSignal.timeout(10_000) });
    if (!res.ok) throw new Error(`${LATEST_URL}: HTTP ${res.status}`);
    const fresh = normalizeRelease(await res.json());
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
