// Site-wide constants for the landing pages (/, /cloud/, /privacy/).
import snapshot from './upgrade-snapshot.json';
import { currentRelease } from './release';
import type { Snapshot } from '../lib/upgrade-advice';

/**
 * Release shown in the hero eyebrow, the proof row, the footer and the support policy.
 * Read from the build-time release list (src/data/release.ts); do not edit by hand.
 * public/og-image.png is a static file and does not follow it.
 */
export const release = currentRelease(snapshot as Snapshot);

/**
 * The release that ships the documented but unreleased features. Pages mark them with
 * <ComingIn /> (src/components/ComingIn.astro) and formats.ts gives them `since`.
 */
export const nextRelease = '1.14.0';

const parts = (v: string) => v.replace(/^v/, '').split('.').map((n) => parseInt(n, 10) || 0);

/** True once `release` above is `version` or newer: "Coming in" notices hide themselves. */
export function isReleased(version: string): boolean {
  const [have, want] = [parts(release.version), parts(version)];
  for (let i = 0; i < 3; i++) {
    if ((have[i] ?? 0) !== (want[i] ?? 0)) return (have[i] ?? 0) > (want[i] ?? 0);
  }
  return true;
}

/**
 * Contact points.
 * - `support`: community and product contact (footer, Cloud fallback card, privacy page).
 * - `enterprise`: address for enterprise support and services (OpenTeams). While it is
 *   null, enterprise calls to action show only the OpenTeams link. Set it to a string to
 *   render the address (selectable text, copy button, mailto) next to that link.
 * - `openteams`: enterprise support, migration and managed hosting are delivered by OpenTeams.
 */
export const contacts = {
  support: 'support@artifactkeeper.com',
  enterprise: 'connect@openteams.com' as string | null,
  openteams: 'https://openteams.com/artifact-keeper/',
};

/**
 * Artifact Keeper Cloud waitlist form (/cloud/). Switching provider means editing this one object.
 *
 * Provider: GetWaitlist (https://getwaitlist.com), with FormSubmit as the safety net.
 * - `getwaitlistId`: the waitlist ID from the waitlist's settings page on getwaitlist.com.
 *   While it still contains REPLACE_WITH_WAITLIST_ID, GetWaitlist is skipped and the form runs on
 *   FormSubmit alone (below).
 * - With JS and an ID set: the page POSTs JSON to https://api.getwaitlist.com/api/v1/signup
 *   ({ email, waitlist_id, metadata: { company, source } }) and shows "You're on the list. Check
 *   your inbox to confirm your spot." (GetWaitlist email verification is on; referrals are off).
 *   On a network error or a 5xx it falls back to FormSubmit, so a signup is never lost; a 4xx (address
 *   rejected or already registered) is shown inline instead. A filled `_honey` sends nothing.
 * - FormSubmit (https://formsubmit.co, no account): the first submission sends a one-time
 *   activation email to the target address; after that every signup is forwarded to it.
 *   Without JS the form always POSTs here and FormSubmit redirects to `_next` (/cloud/?joined=1),
 *   which shows the success state. With JS and no GetWaitlist ID, the page POSTs to the
 *   /ajax/ endpoint with Accept: application/json; on error it does the plain POST instead.
 *   `_honey` is FormSubmit's honeypot, rendered visually hidden and empty.
 *
 * Self-hosted alternative, for reference:
 *
 *   listmonk
 *     provider: 'listmonk'
 *     formsubmit → replace with action 'https://<host>/subscription/form'
 *     fields: { email: 'email', company: 'name' }, plus a hidden list input l=<list uuid>
 */
export type WaitlistProvider = 'getwaitlist' | 'formsubmit' | 'listmonk';

export const waitlist = {
  provider: 'getwaitlist' as WaitlistProvider,
  getwaitlistId: '33151',
  formsubmit: `https://formsubmit.co/${contacts.support}`,
  fields: { email: 'email', company: 'company' },
};

const getwaitlistReady = waitlist.provider === 'getwaitlist' && !waitlist.getwaitlistId.includes('REPLACE_WITH_WAITLIST_ID');

/** Derived settings the /cloud/ page renders. Edit `waitlist` above, not this. */
export const waitlistForm = {
  /** No-JS action: always FormSubmit. */
  action: waitlist.formsubmit,
  method: 'POST' as const,
  /** JS fallback endpoint (FormSubmit's JSON API). */
  ajaxAction: waitlist.formsubmit.replace('https://formsubmit.co/', 'https://formsubmit.co/ajax/'),
  /** Set only when a GetWaitlist ID is configured. */
  getwaitlist: getwaitlistReady
    ? { endpoint: 'https://api.getwaitlist.com/api/v1/signup', id: waitlist.getwaitlistId, source: 'artifactkeeper.com/cloud' }
    : null,
  fields: waitlist.fields,
  hidden: {
    _subject: 'Cloud waitlist signup',
    _template: 'table',
    _captcha: 'false',
    _next: 'https://artifactkeeper.com/cloud/?joined=1',
  } as Record<string, string>,
  honeypot: '_honey',
  successParam: 'joined',
};
