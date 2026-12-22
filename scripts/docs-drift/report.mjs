// The report, as Markdown. It becomes the body of the tracking issue, so it holds no date of the
// run: the same findings always give the same text.

export const MARKER = '<!-- docs-drift-check -->';
/** GitHub refuses an issue body above 65,536 characters. */
export const LIMIT = 60_000;

/** Inline code: names and paths come from pages and source files, so nothing in them may act as Markdown. */
const code = (s) => `\`${String(s).replace(/[`\r\n]+/g, ' ').slice(0, 200)}\``;
/** A sentence that may quote source code: `code` in it stays code, the rest can't act as Markdown. */
const prose = (s) =>
  String(s).slice(0, 500).replace(/[\r\n]+/g, ' ').split('`').map((part, i) => (i % 2 ? code(part) : part.replace(/[\\*_~[\]<>&#|!]/g, '\\$&').replace(/@/g, '@\u200b'))).join('');
/** The changes of one operation or type, at most ten. */
const some = (changes) => `${changes.slice(0, 10).map(code).join(', ')}${changes.length > 10 ? ` and ${changes.length - 10} more` : ''}`;
const at = (where) => (where?.length ? ` (${where.slice(0, 3).map(code).join(', ')}${where.length > 3 ? ` and ${where.length - 3} more` : ''})` : '');
const item = (x) => `- ${code(x.name)}${at(x.where)}${x.reason ? `: ${prose(x.reason)}` : ''}`;

function section(title, help, lines, max) {
  if (!lines.length) return '';
  const shown = lines.slice(0, max);
  if (lines.length > max) shown.push(`- ... and ${lines.length - max} more. Run the check locally to see all of them.`);
  const list = shown.join('\n');
  return `### ${title} (${lines.length})\n\n${help}\n\n${lines.length > 15 ? `<details><summary>Show the list</summary>\n\n${list}\n\n</details>` : list}`;
}

/**
 * `settings`, `api` and `routes` come from the compare functions; `api` or `routes` is null if it
 * could not be checked, and `notChecked` says why.
 * @returns {{ version, clean, complete, body }}
 */
export function report({ version, settings, api, routes, notChecked = [] }) {
  const apiLines = api
    ? [
        ...api.added.map((o) => `- added ${code(o)}`),
        ...api.removed.map((o) => `- removed ${code(o)}`),
        ...api.changed.map((c) => `- changed ${code(c.operation)}: ${some(c.changes)}`),
        ...api.schemas.map((s) => `- changed type ${code(s.schema)}, used by ${s.usedBy} operation${s.usedBy === 1 ? '' : 's'}: ${some(s.changes)}`),
        ...(api.texts ? [`- ${api.texts} operation${api.texts === 1 ? '' : 's'} or types with a changed description only`] : []),
      ]
    : [];
  const unsure = [...settings.unsure, ...(routes?.unsure ?? [])];
  const stale = [...settings.stale, ...(routes?.stale ?? [])];
  const count = settings.notRead.length + settings.undocumented.length + apiLines.length + (routes?.missing.length ?? 0) + unsure.length;
  const clean = count === 0;
  const complete = notChecked.length === 0;

  const render = (max) =>
    [
      MARKER,
      `This compares the docs with backend release **${version}**. ${clean ? 'Nothing to fix.' : 'Fix the page, or add the entry with a reason to `scripts/docs-drift/ignore.json`.'}`,
      ...(complete ? [] : [`**Not checked:** ${notChecked.join(' ')}`]),
      section('Documented settings the backend does not read', 'No read was found in the backend, the installer, the Compose file or the scanner adapter.', settings.notRead.map(item), max),
      section('Routes that do not exist', 'Pages tell readers to call these, but the release does not serve them.', (routes?.missing ?? []).map(item), max),
      section('API changes since `src/data/openapi.json`', "Import the release's spec with `node scripts/build-api-reference.mjs --import <openapi.json>`.", apiLines, max),
      section('Settings the docs do not mention', 'The backend reads these. The location is the first read.', settings.undocumented.map(item), max),
      section('Unsure', 'The check could not decide these. Look at them by hand; do not treat them as dead.', unsure.map(item), max),
      section('Ignore list entries that are no longer needed', 'These do not keep this issue open.', stale.map((x) => `- ${code(x.name)} in ${code(x.list)}: ${prose(x.reason)}`), max),
      '---',
      'The [docs drift workflow](https://github.com/artifact-keeper/artifact-keeper-site/actions/workflows/docs-drift.yml) updates this text weekly and closes the issue when nothing is left. Edits to the text are overwritten.',
    ].filter(Boolean).join('\n\n');

  let max = 1000;
  let body = render(max);
  while (body.length > LIMIT && max > 1) body = render((max = Math.floor(max * 0.8)));
  return { version, clean, complete, body };
}
