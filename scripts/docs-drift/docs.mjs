// Reads the docs pages: which settings they document, and which routes they tell people to call.
import { readFileSync, readdirSync } from 'node:fs';
import { join, relative } from 'node:path';

const NAME = '[A-Z][A-Z0-9]*(?:_[A-Z0-9]+)+';
const ANY_NAME = new RegExp(`(?<![A-Za-z0-9_-])${NAME}(?![A-Za-z0-9_])`, 'g');
const CONFIG = new Set(['env', 'dotenv', 'ini', 'properties', 'yaml', 'yml', 'toml', 'systemd', 'conf']);
const SHELL = new Set(['bash', 'sh', 'shell', 'console', 'zsh', 'powershell']);

/** Pages below `dir`: [{ page, text }], sorted. */
export function readPages(dir) {
  const out = [];
  const walk = (at) => {
    for (const entry of readdirSync(at, { withFileTypes: true })) {
      const path = join(at, entry.name);
      if (entry.isDirectory()) walk(path);
      else if (/\.mdx?$/.test(entry.name)) out.push({ page: relative(dir, path), text: readFileSync(path, 'utf8') });
    }
  };
  walk(dir);
  return out.sort((a, b) => (a.page < b.page ? -1 : 1));
}

/** Lines with the language of the code block they are in (null in prose). */
function* linesOf(text) {
  let fence = null;
  let lang = null;
  const lines = text.split('\n');
  for (let i = 0; i < lines.length; i++) {
    const mark = /^\s*(`{3,}|~{3,})\s*([\w-]*)/.exec(lines[i]);
    if (mark && (!fence || (mark[1].startsWith(fence) && !mark[2]))) {
      lang = fence ? null : mark[2].toLowerCase() || 'text';
      fence = fence ? null : mark[1];
      continue;
    }
    yield { text: lines[i], line: i + 1, lang };
  }
}

const inlineCode = (line) => [...line.matchAll(/`([^`]+)`/g)].map((m) => m[1]);
const cells = (line) => line.trim().replace(/^\||\|$/g, '').split(/(?<!\\)\|/).map((c) => c.trim());

/**
 * Settings on a page: [{ name, line, kind }].
 *   setting   in the first column of a settings table, or given a value in configuration
 *   mention   anywhere else: it may be an error code, a client's variable or a shell variable
 */
export function settingsIn(text) {
  const found = [];
  let table = null;
  for (const { text: line, line: at, lang } of linesOf(text)) {
    const settings = new Set();
    if (lang === null) {
      if (/^\s*\|/.test(line)) {
        const first = cells(line)[0];
        if (table === null) table = /variable|setting|parameter|^env/i.test(first);
        else if (table) for (const code of inlineCode(first)) for (const m of code.matchAll(ANY_NAME)) settings.add(m[0]);
      } else table = null;
      for (const code of inlineCode(line)) {
        const set = new RegExp(`^(${NAME})\\s?=(?!=)`).exec(code);
        if (set) settings.add(set[1]);
      }
    } else {
      table = null;
      const forms = CONFIG.has(lang)
        ? [new RegExp(`^\\s*#?\\s*(?:-\\s+)?(?:export\\s+)?["']?(?:Environment=)?["']?(${NAME})["']?\\s*[:=]`), new RegExp(`^\\s*-?\\s*name:\\s*["']?(${NAME})["']?\\s*$`)]
        : [];
      // In YAML, `NAME=value` is a setting only as a list item. Elsewhere it is a script in the file.
      if (/^ya?ml$/.test(lang) && !/^\s*#?\s*-\s/.test(line)) forms.splice(0, 1, new RegExp(`^\\s*#?\\s*["']?(${NAME})["']?\\s*:`));
      if (SHELL.has(lang)) forms.push(new RegExp(`(?:^|\\s)(?:-e|--env)[ =]["']?(${NAME})=`), new RegExp(`\\.env\\.(${NAME})=`));
      for (const form of forms) for (const m of line.matchAll(new RegExp(form.source, 'g'))) settings.add(m[1]);
    }
    for (const name of settings) found.push({ name, line: at, kind: 'setting' });
    for (const m of line.matchAll(ANY_NAME)) if (!settings.has(m[0])) found.push({ name: m[0], line: at, kind: 'mention', code: lang !== null });
  }
  return found;
}

// ---------------------------------------------------------------- routes

const METHODS = 'GET|POST|PUT|PATCH|DELETE|HEAD';

/** Cuts a path out of text: drops the query, and punctuation or quotes after it. */
const cutPath = (raw) => raw.replace(/["'`\\].*$/, '').replace(/[?#].*$/, '').replace(/(?<!\.)[),.;:]$/, '');
/** `<repository uuid>` holds a space: keep it one word. */
const joinPlaceholders = (line) => line.replace(/<[a-z][^<>/|="]*>/gi, (m) => m.replace(/\s+/g, '-'));

/** Shell lines with their continuations joined. */
function* commands(lines) {
  let text = '';
  let start = 0;
  for (const l of lines) {
    if (!text) start = l.line;
    text += l.text;
    if (/\\\s*$/.test(text)) { text = text.replace(/\\\s*$/, ' '); continue; }
    yield { text, line: start };
    text = '';
  }
  if (text) yield { text, line: start };
}

const URL = /(https?:\/\/[^\s/"'`]+|\$\{?[A-Za-z_]\w*\}?)(\/[^\s"'`|;]*)/g;

function curlMethod(command) {
  const given = /(?:-X\s*|--request[ =])["']?([A-Z]+)/.exec(command);
  if (given) return given[1];
  if (/\s(?:-T|--upload-file)[\s=]/.test(command)) return 'PUT';
  if (/\s(?:-I|--head)\b/.test(command)) return 'HEAD';
  if (/\s(?:-G|--get)\b/.test(command)) return 'GET';
  return /\s(?:-d|--data(?:-\w+)?|-F|--form(?:-string)?|--json)[\s=@'"]/.test(command) ? 'POST' : 'GET';
}

/** Routes on a page: [{ method, path, line, host }]. `method` and `host` are null when the page doesn't say. */
export function routesIn(text) {
  const found = [];
  const add = (method, raw, line, host = null) => {
    const path = cutPath(raw);
    if (path.length > 1 && !path.startsWith('//')) found.push({ method, path, line, host });
  };
  const lines = [...linesOf(text)].map((l) => ({ ...l, text: joinPlaceholders(l.text) }));
  for (const { text: line, line: at, lang } of lines) {
    if (lang === null) {
      const row = /^\s*\|/.test(line) ? cells(line) : [];
      const method = row.map((c) => new RegExp(`^\`?(${METHODS})\`?$`).exec(c)?.[1]).find(Boolean);
      for (const code of inlineCode(line)) {
        const m = new RegExp(`^(${METHODS})\\s+(?:https?://[^/\\s]+)?(/\\S*)`).exec(code);
        if (m) add(m[1], m[2], at);
        else if (/^\/api\/v\d/.test(code)) add(method ?? null, code.split(/\s/)[0], at);
      }
    } else {
      const m = new RegExp(`^\\s*(${METHODS})\\s+(?:https?://[^/\\s]+)?(/\\S*)`).exec(line);
      if (m) add(m[1], m[2], at);
    }
  }
  // Any code block: CI examples have curl commands in YAML.
  for (const { text: command, line } of commands(lines.filter((l) => l.lang))) {
    // `$(date +%F)` in a URL is a value; `$(curl ...)` is a command of its own.
    const flat = command.replace(/\$\((?!\s*curl\b)[^()]*\)/g, '$VALUE');
    for (const part of flat.split(/\s(?:\|\||&&|\|)\s|;\s|\$\(/)) {
      const curl = /(?:^|\s)curl(?:\.exe)?\s/.test(part);
      for (const m of part.matchAll(URL)) if (curl) add(curlMethod(part), m[2], line, m[1].replace(/^https?:\/\/([^@]*@)?/, ''));
    }
  }
  return found;
}
