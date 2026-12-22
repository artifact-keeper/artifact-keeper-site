// Puts the parts together: what the docs say against what a backend release does.
import { routesIn, settingsIn } from './docs.mjs';
import { checkRoute, indexRoutes } from './routes.mjs';

const byName = (a, b) => (a.name < b.name ? -1 : 1);
const skipped = (page, pages) => Object.keys(pages).some((prefix) => page.startsWith(prefix));
const escape = (s) => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');

/**
 * Names that other parts of the release use themselves: the installer, the init scripts, the
 * Compose file and the scanner adapter. A Compose line that only hands a variable on to a
 * container (`NAME: ${NAME:-x}`) doesn't count: that isn't a use.
 */
export function companionNames(files) {
  const names = new Set();
  for (const [path, text] of Object.entries(files)) {
    if (path.endsWith('.go')) {
      for (const m of text.matchAll(/(?:[Gg]etenv|LookupEnv)\w*\(\s*"([A-Z][A-Z0-9_]+)"/g)) names.add(m[1]);
      continue;
    }
    for (const line of text.split('\n')) {
      if (/^\s*#/.test(line)) continue;
      const own = /^\s*-?\s*([A-Z][A-Z0-9_]+)\s*[:=]/.exec(line)?.[1];
      for (const m of line.matchAll(/\$\{?([A-Z][A-Z0-9_]+)|\{\$([A-Z][A-Z0-9_]+)/g)) {
        const name = m[1] ?? m[2];
        if (!/\.ya?ml$/.test(path) || name !== own) names.add(name);
      }
    }
  }
  return names;
}

/** @returns {{ notRead, unsure, undocumented, stale }} each a list of { name, ... } */
export function compareSettings({ pages, scan, companions, ignore }) {
  const { read, mentioned, patterns, unresolved } = scan;
  const families = new Set([...read.keys()].filter((n) => n.includes('_')).map((n) => n.split('_')[0]));
  const documented = new Map();
  const everywhere = new Set();
  for (const { page, text } of pages) {
    for (const s of settingsIn(text)) {
      everywhere.add(s.name);
      if (skipped(page, ignore.settingPages)) continue;
      // A bare name counts if it looks like one of the backend's settings (S3_..., SCAN_...) and
      // isn't an error code or event name that the backend has as a string.
      const suspect = s.kind === 'setting' || (!s.code && families.has(s.name.split('_')[0]) && !mentioned.has(s.name));
      if (!suspect) continue;
      const at = documented.get(s.name) ?? [];
      at.push(`${page}:${s.line}`);
      documented.set(s.name, at);
    }
  }
  const prose = pages.map((p) => p.text).join('\n');
  // One word without "_", such as ENVIRONMENT, is only a setting as code.
  const isNamed = (name) => everywhere.has(name) || (!name.includes('_') && new RegExp(`\`${escape(name)}\``).test(prose));
  // The docs have one rule for secrets in files: "set `X_FILE=...` instead of `X`". It covers a name
  // that the backend reads together with X, through the same helper, if the docs have X.
  const fileRule = new RegExp('`([A-Z][A-Z0-9_]*)_FILE=[^`]*` instead of `\\1`').test(prose);
  const place = (r) => `${r.file}:${r.line}`;
  const coveredByRule = (name) => {
    const base = /^(.+)_FILE$/.exec(name)?.[1];
    if (!fileRule || !base || !read.has(base) || !isNamed(base)) return false;
    const places = new Set(read.get(base).map(place));
    return (read.get(name) ?? []).some((r) => places.has(place(r)));
  };
  const isDocumented = (name) => isNamed(name) || coveredByRule(name);

  const openReads = unresolved.filter((u) => !ignore.unresolvedReads[`${u.file} ${u.expr}`]);
  const why = (name) => {
    if (mentioned.has(name)) return `the backend has this name in a string (${mentioned.get(name).file}:${mentioned.get(name).line}), but no read was found`;
    const p = patterns.find((x) => name.startsWith(x.prefix) && name.endsWith(x.suffix) && name.length > x.prefix.length + x.suffix.length);
    if (p) return `the backend builds names like \`${p.prefix}...${p.suffix}\` at runtime (${p.file}:${p.line})`;
    if (openReads.length) return `the backend reads ${openReads.length} name(s) that could not be followed, see below`;
    return null;
  };

  const notRead = [];
  const unsure = [];
  for (const [name, where] of documented) {
    if (read.has(name) || companions.has(name) || ignore.notRead[name]) continue;
    const reason = why(name);
    (reason ? unsure : notRead).push({ name, where, ...(reason && { reason }) });
  }
  for (const u of openReads) unsure.push({ name: u.expr, where: [`${u.file}:${u.line}`], reason: 'the backend reads a variable whose name could not be followed' });

  const undocumented = [...read].filter(([name]) => !isDocumented(name) && !ignore.notDocumented[name]).map(([name, at]) => ({ name, where: [`${at[0].file}:${at[0].line}`] }));

  const stale = [
    ...Object.keys(ignore.notRead).filter((n) => read.has(n)).map((name) => ({ name, list: 'notRead', reason: 'the backend reads it now' })),
    ...Object.keys(ignore.notRead).filter((n) => !read.has(n) && !documented.has(n)).map((name) => ({ name, list: 'notRead', reason: 'no checked page mentions it now' })),
    ...Object.keys(ignore.notDocumented).filter((n) => !read.has(n)).map((name) => ({ name, list: 'notDocumented', reason: 'the backend does not read it now' })),
    ...Object.keys(ignore.notDocumented).filter((n) => read.has(n) && isDocumented(n)).map((name) => ({ name, list: 'notDocumented', reason: 'the docs mention it now' })),
  ];
  return { notRead: notRead.sort(byName), unsure: unsure.sort(byName), undocumented: undocumented.sort(byName), stale };
}

/** @returns {{ missing, unsure, checked, stale }} */
export function compareRoutes({ pages, routes, ignore }) {
  const index = indexRoutes(routes);
  const found = pages.filter((p) => !skipped(p.page, ignore.routePages)).flatMap((p) => routesIn(p.text).map((r) => ({ ...r, where: `${p.page}:${r.line}` })));
  const judged = found.map((r) => {
    let result = checkRoute(r, index);
    // Pages also write paths relative to /api/v1.
    if (result === 'other' && !r.host && checkRoute({ ...r, path: `/api/v1${r.path}` }, index) === 'ok') result = 'ok';
    return { ...r, result };
  });
  // A host that serves some known route is an Artifact Keeper server, so an unknown path on it is wrong.
  const ours = new Set(judged.filter((r) => r.result === 'ok' && r.host).map((r) => r.host));
  const missing = new Map();
  const unsure = new Map();
  const used = new Set();
  for (const r of judged) {
    const name = `${r.method ? `${r.method} ` : ''}${r.path}`;
    const wrong = r.result === 'missing' || r.result === 'method' || (r.result === 'other' && ours.has(r.host) && !/^\$/.test(r.host));
    if (!wrong && r.result !== 'unsure') continue;
    if (ignore.routes[name]) { used.add(name); continue; }
    const list = wrong ? missing : unsure;
    if (!list.has(name)) list.set(name, { name, where: [], ...(r.result === 'method' && { reason: 'the path exists, but not with this method' }) });
    list.get(name).where.push(r.where);
  }
  const stale = Object.keys(ignore.routes).filter((n) => !used.has(n)).map((name) => ({ name, list: 'routes', reason: 'no checked page has it, or the backend serves it now' }));
  return { missing: [...missing.values()].sort(byName), unsure: [...unsure.values()].sort(byName), checked: judged.filter((r) => r.result !== 'other').length, stale };
}

const LISTS = ['settingPages', 'routePages', 'notRead', 'notDocumented', 'routes', 'unresolvedReads'];
/** Throws unless every entry of the ignore list has a reason. */
export function validateIgnore(ignore) {
  const problems = LISTS.filter((l) => !ignore[l]).map((l) => `"${l}" is missing`);
  for (const [list, entries] of Object.entries(ignore)) {
    if (!LISTS.includes(list)) problems.push(`"${list}" is not a list this check knows`);
    else for (const [name, reason] of Object.entries(entries)) if (typeof reason !== 'string' || reason.trim().length < 10) problems.push(`${list}: ${name} needs a reason`);
  }
  if (problems.length) throw new Error(`scripts/docs-drift/ignore.json: ${problems.join('; ')}`);
  return ignore;
}
