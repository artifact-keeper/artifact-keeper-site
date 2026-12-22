// Keeps one tracking issue in line with the report. Called from .github/workflows/docs-drift.yml.
import { MARKER } from './report.mjs';

export const TITLE = 'Docs differ from the latest backend release';
const BOT = 'github-actions[bot]';

/**
 * Opens, edits, reopens or closes the issue; returns what it did. Only an issue that this workflow
 * opened counts: anybody can write the marker into an issue of their own. The marker may be anywhere
 * in it, because somebody may have added text above it.
 */
export async function syncIssue({ github, owner, repo, result }) {
  const { clean, complete, body } = result;
  if (typeof body !== 'string' || !body.startsWith(MARKER)) throw new Error('The report is missing or damaged');
  const all = await github.paginate(github.rest.issues.listForRepo, { owner, repo, state: 'all', creator: BOT, per_page: 100 });
  const ours = all.filter((i) => !i.pull_request && i.user?.login === BOT && i.body?.includes(MARKER)).sort((a, b) => b.number - a.number);
  const issue = ours.find((i) => i.state === 'open') ?? ours[0];
  const target = { owner, repo, issue_number: issue?.number };

  if (clean) {
    if (issue?.state !== 'open') return 'nothing to do';
    // Part of the check didn't run, so what the issue says may still be true.
    if (!complete) return `left #${issue.number} as it is: the check was incomplete`;
    await github.rest.issues.update({ ...target, body, state: 'closed', state_reason: 'completed' });
    return `closed #${issue.number}`;
  }
  if (!issue) {
    const { data } = await github.rest.issues.create({ owner, repo, title: TITLE, body });
    return `opened #${data.number}`;
  }
  // GitHub may store the text with other line ends.
  const same = issue.body.replace(/\r\n/g, '\n').trim() === body.trim();
  if (issue.state === 'open' && same) return `#${issue.number} is up to date`;
  await github.rest.issues.update({ ...target, body, state: 'open' });
  return `${issue.state === 'open' ? 'updated' : 'reopened'} #${issue.number}`;
}
