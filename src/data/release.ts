// The current Artifact Keeper release: the highest stable version with a published GitHub Release.
// Not the most recently published one: a patch to an older line (1.12.9 after 1.13.2) ships later.
//
// The release list comes from src/data/upgrade-snapshot.json, which the prebuild step
// (scripts/build-upgrade-data.mjs) refreshes from GitHub before every build. When GitHub is
// unreachable the build uses the committed copy. The daily scheduled deploy picks up new releases.
import { cmpV, type Snapshot } from '../lib/upgrade-advice.ts';

export interface Release {
  /** Tag, e.g. "v1.13.3". */
  version: string;
  /** Publication date, YYYY-MM-DD (UTC). */
  date: string;
}

const STABLE = /^\d+\.\d+\.\d+$/;

/** The highest stable release in the snapshot. A tag without a GitHub Release does not count. */
export function currentRelease(snapshot: Pick<Snapshot, 'versions'>): Release {
  const released = snapshot.versions.filter((x) => !x.tagOnly && STABLE.test(x.v));
  if (!released.length) throw new Error('upgrade-snapshot.json lists no stable release');
  const top = released.reduce((best, x) => (cmpV(x.v, best.v) > 0 ? x : best), released[0]);
  return { version: `v${top.v}`, date: top.d };
}
