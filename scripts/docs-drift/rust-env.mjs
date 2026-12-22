// Finds the environment variables a Rust source tree reads, without compiling it.
//
// Most reads don't name the variable at the call: the name is a constant, an argument of a
// helper (`env_parse("X", 5)`), or built at runtime (`format!("{name}_FILE")`). So this follows
// names through constants, helper functions, closures and format strings. What it can't follow is
// returned as `unresolved`, and a name it only sees in a string is `mentioned`: callers must
// treat both as "unsure", never as "not read".
import { readFileSync, readdirSync } from 'node:fs';
import { dirname, join, relative } from 'node:path';

/** An environment variable name. One word without "_" is only accepted at a certain read. */
export const ENV_NAME = /^[A-Z][A-Z0-9]*(?:_[A-Z0-9]+)*$/;
const NAMES_IN_TEXT = /(?<![A-Za-z0-9_])[A-Z][A-Z0-9]*(?:_[A-Z0-9]+)+(?![A-Za-z0-9_])/g;

// ---------------------------------------------------------------- lexer

const isWord = (c) => c !== undefined && /[A-Za-z0-9_]/.test(c);

/** Tokens without comments: { t: 'id' | 'str' | 'p', v, line }. */
export function lex(src) {
  const out = [];
  let i = 0;
  let line = 1;
  const push = (t, v, at) => out.push({ t, v, line: at });
  const skipTo = (end) => {
    for (; i < end; i++) if (src[i] === '\n') line++;
  };
  while (i < src.length) {
    const c = src[i];
    if (c === '\n') { line++; i++; continue; }
    if (/\s/.test(c)) { i++; continue; }
    if (c === '/' && src[i + 1] === '/') {
      const end = src.indexOf('\n', i);
      i = end < 0 ? src.length : end;
      continue;
    }
    if (c === '/' && src[i + 1] === '*') {
      let depth = 1;
      let j = i + 2;
      while (j < src.length && depth) {
        if (src[j] === '/' && src[j + 1] === '*') { depth++; j += 2; }
        else if (src[j] === '*' && src[j + 1] === '/') { depth--; j += 2; }
        else j++;
      }
      skipTo(j);
      continue;
    }
    const raw = /^b?r(#*)"/.exec(src.slice(i, i + 12));
    if (raw && !isWord(src[i - 1])) {
      const start = i + raw[0].length;
      const close = src.indexOf(`"${raw[1]}`, start);
      const end = close < 0 ? src.length : close;
      push('str', src.slice(start, end), line);
      skipTo(Math.min(src.length, end + 1 + raw[1].length));
      continue;
    }
    if (c === '"') {
      let j = i + 1;
      while (j < src.length && src[j] !== '"') j += src[j] === '\\' ? 2 : 1;
      push('str', src.slice(i + 1, j).replace(/\\\n\s*/g, ''), line);
      skipTo(j + 1);
      continue;
    }
    if (c === "'") {
      const char = /^'(?:\\(?:u\{[^}]*\}|x[0-9a-fA-F]{2}|.)|[^\\'])'/u.exec(src.slice(i, i + 14));
      i += char ? char[0].length : 1;
      continue;
    }
    if (isWord(c)) {
      let j = i;
      while (isWord(src[j])) j++;
      push('id', src.slice(i, j), line);
      i = j;
      continue;
    }
    push('p', c, line);
    i++;
  }
  return out;
}

const OPEN = { '(': ')', '[': ']', '{': '}' };
const is = (tok, v) => tok?.t === 'p' && tok.v === v;
const isId = (tok, v) => tok?.t === 'id' && (v === undefined || tok.v === v);

/** Index of the bracket that closes the one at `i`. */
function closing(toks, i) {
  let depth = 0;
  for (let j = i; j < toks.length; j++) {
    if (toks[j].t !== 'p') continue;
    if (OPEN[toks[j].v]) depth++;
    else if (toks[j].v === ')' || toks[j].v === ']' || toks[j].v === '}') {
      depth--;
      if (depth === 0) return j;
    }
  }
  return toks.length - 1;
}

/** True for #[test], #[cfg(test)], #[cfg(all(test, ...))], #[tokio::test]; not for any(test, ...) or not(test). */
function isTestAttribute(attr) {
  const words = attr.filter((x) => x.t === 'id').map((x) => x.v);
  if (words.includes('not') || words.includes('any')) return false;
  if (words[0] === 'cfg') return words.includes('test');
  return words.at(-1) === 'test' || (words.includes('test') && words[0] === 'tokio');
}

/** Drops test-only items. Returns the kept tokens and the names of test-only `mod x;` files. */
function dropTests(toks) {
  const kept = [];
  const testMods = [];
  let i = 0;
  while (i < toks.length) {
    if (is(toks[i], '#') && is(toks[i + 1], '!') && is(toks[i + 2], '[')) {
      const end = closing(toks, i + 2);
      if (isTestAttribute(toks.slice(i + 3, end))) return { kept: [], testMods };
      i = end + 1;
      continue;
    }
    if (!(is(toks[i], '#') && is(toks[i + 1], '['))) { kept.push(toks[i++]); continue; }
    let test = false;
    const attributes = i;
    while (is(toks[i], '#') && is(toks[i + 1], '[')) {
      const end = closing(toks, i + 1);
      test ||= isTestAttribute(toks.slice(i + 2, end));
      i = end + 1;
    }
    if (!test) { kept.push(...toks.slice(attributes, i)); continue; }
    // Skip the item: up to its `;`, or its body.
    const start = i;
    while (i < toks.length && !is(toks[i], ';') && !is(toks[i], '{') && !is(toks[i], '}') && !is(toks[i], ',')) {
      i = is(toks[i], '(') || is(toks[i], '[') ? closing(toks, i) + 1 : i + 1;
    }
    const mod = toks.slice(start, i).findIndex((x) => isId(x, 'mod'));
    if (mod >= 0 && is(toks[i], ';')) testMods.push(toks[start + mod + 1].v);
    if (is(toks[i], '{')) i = closing(toks, i);
    if (!is(toks[i], '}') || i > start) i++;
  }
  return { kept, testMods };
}

// ---------------------------------------------------------------- one file

/** Splits the tokens between two brackets on top-level commas. */
function splitArgs(toks) {
  const parts = [[]];
  for (let i = 0; i < toks.length; i++) {
    if (is(toks[i], ',')) { parts.push([]); continue; }
    if (toks[i].t === 'p' && OPEN[toks[i].v]) {
      const end = closing(toks, i);
      parts.at(-1).push(...toks.slice(i, end + 1));
      i = end;
      continue;
    }
    parts.at(-1).push(toks[i]);
  }
  return parts.filter((x) => x.length);
}

/** Splits parameters: commas inside <...> don't count. */
function splitParams(toks) {
  const parts = [];
  let angle = 0;
  let cur = [];
  for (let i = 0; i < toks.length; i++) {
    const x = toks[i];
    if (is(x, '<')) angle++;
    if (is(x, '>') && !is(toks[i - 1], '-')) angle--;
    if (x.t === 'p' && OPEN[x.v]) {
      const end = closing(toks, i);
      cur.push(...toks.slice(i, end + 1));
      i = end;
      continue;
    }
    if (is(x, ',') && angle <= 0) { parts.push(cur); cur = []; continue; }
    cur.push(x);
  }
  parts.push(cur);
  return parts.filter((x) => x.length);
}

const paramName = (toks) => {
  const colon = toks.findIndex((x) => is(x, ':'));
  return toks.slice(0, colon < 0 ? toks.length : colon).filter((x) => x.t === 'id' && x.v !== 'mut' && x.v !== 'ref').at(-1)?.v;
};
const isLookup = (toks, i) =>
  /^Fn(Mut|Once)?$/.test(toks[i]?.v ?? '') && is(toks[i + 1], '(') && is(toks[i + 2], '&') && toks.slice(i + 3, closing(toks, i + 1)).at(-1)?.v === 'str' &&
  toks.slice(closing(toks, i + 1) + 1, closing(toks, i + 1) + 10).some((x) => isId(x, 'String') || isId(x, 'OsString'));
/** A parameter that looks a variable up by name: `Fn(&str) -> Option<String>`, inline or as `F: Fn...`. */
function isCallable(param, signature) {
  if (param.some((x, i) => isLookup(param, i))) return true;
  const type = param.filter((x) => x.t === 'id').at(-1)?.v;
  return signature.some((x, i) => isId(x, type) && is(signature[i + 1], ':') && isLookup(signature, i + 2));
}

function parseFile(file, toks) {
  const consts = new Map();
  const fns = [];
  const add = (name, value) => consts.set(name, [...(consts.get(name) ?? []), value]);
  for (let i = 0; i < toks.length; i++) {
    if ((isId(toks[i], 'const') || isId(toks[i], 'static')) && isId(toks[i + 1]) && is(toks[i + 2], ':')) {
      let j = i + 3;
      while (j < toks.length && !is(toks[j], '=') && !is(toks[j], ';')) j = is(toks[j], '[') ? closing(toks, j) + 1 : j + 1;
      let end = j;
      while (end < toks.length && !is(toks[end], ';')) end = toks[end].t === 'p' && OPEN[toks[end].v] ? closing(toks, end) + 1 : end + 1;
      const value = toks.slice(j + 1, end);
      if (value.length === 1 && value[0].t === 'str') add(toks[i + 1].v, value[0].v);
      else if (value.some((x) => x.t === 'str')) for (const x of value) if (x.t === 'str' && ENV_NAME.test(x.v)) add(toks[i + 1].v, x.v);
    }
    if (isId(toks[i], 'fn') && isId(toks[i + 1])) {
      let open = i + 2;
      let angle = 0;
      while (open < toks.length && !(is(toks[open], '(') && angle === 0)) {
        if (is(toks[open], '<')) angle++;
        if (is(toks[open], '>') && !is(toks[open - 1], '-')) angle--;
        open = is(toks[open], '(') ? closing(toks, open) + 1 : open + 1;
      }
      const close = closing(toks, open);
      let body = close + 1;
      while (body < toks.length && !is(toks[body], '{') && !is(toks[body], ';')) body = is(toks[body], '(') || is(toks[body], '[') ? closing(toks, body) + 1 : body + 1;
      if (!is(toks[body], '{')) continue;
      const all = splitParams(toks.slice(open + 1, close));
      const params = all.filter((p) => !p.some((x) => isId(x, 'self')));
      const signature = toks.slice(i, body);
      fns.push({
        name: toks[i + 1].v, file, start: body, end: closing(toks, body),
        method: params.length < all.length,
        shared: toks.slice(Math.max(0, i - 8), i).some((x) => isId(x, 'pub')),
        params: params.map(paramName),
        callable: params.filter((p) => isCallable(p, signature)).map(paramName),
      });
    }
    // `let get = |key: &str| ...`: a local helper.
    if (isId(toks[i], 'let') && isId(toks[i + 1])) {
      let j = i + 2;
      if (!is(toks[j], '=')) continue;
      j++;
      if (isId(toks[j], 'move')) j++;
      if (!is(toks[j], '|')) continue;
      let k = j + 1;
      while (k < toks.length && !is(toks[k], '|')) k++;
      let end = k + 1;
      while (end < toks.length && !is(toks[end], ';')) end = toks[end].t === 'p' && OPEN[toks[end].v] ? closing(toks, end) + 1 : end + 1;
      fns.push({ name: toks[i + 1].v, file, start: k, end, params: splitParams(toks.slice(j + 1, k)).map(paramName), callable: [], local: true });
    }
  }
  return { file, toks, consts, fns };
}

// ---------------------------------------------------------------- resolution

const stripRef = (toks) => {
  let out = toks;
  while (is(out[0], '&') || is(out[0], '*')) out = out.slice(1);
  // x.as_str(), x.as_ref(), x.to_string(), x.clone(), x.into()
  while (out.length > 4 && is(out.at(-1), ')') && is(out.at(-2), '(') && /^(as_str|as_ref|to_string|to_owned|clone|into|borrow|deref)$/.test(out.at(-3).v) && is(out.at(-4), '.')) out = out.slice(0, -4);
  return out;
};

/** The parts of a format string: literal text, and the expressions between it. */
function formatParts(args) {
  if (args[0]?.length !== 1 || args[0][0].t !== 'str') return null;
  const rest = args.slice(1);
  const parts = [];
  let last = 0;
  const text = args[0][0].v;
  for (const m of text.matchAll(/\{([A-Za-z_]\w*)?(?::[^}]*)?\}/g)) {
    if (m.index > last) parts.push(text.slice(last, m.index));
    const named = rest.find((a) => isId(a[0], m[1]) && is(a[1], '='));
    parts.push(m[1] ? (named ? named.slice(2) : [{ t: 'id', v: m[1] }]) : rest.shift() ?? []);
    last = m.index + m[0].length;
  }
  if (last < text.length) parts.push(text.slice(last));
  return parts;
}

/** Is token `i` directly inside #[arg(...)] or #[clap(...)]? */
function inArgAttribute(toks, i) {
  let j = i - 1;
  for (let depth = 0; j > 0 && i - j < 80; j--) {
    if (toks[j].t !== 'p') continue;
    if (/^[)\]}]$/.test(toks[j].v)) depth++;
    else if (OPEN[toks[j].v] && depth-- === 0) break;
  }
  return is(toks[j], '(') && (isId(toks[j - 1], 'arg') || isId(toks[j - 1], 'clap')) && is(toks[j - 2], '[') && is(toks[j - 3], '#');
}

const CALLS_WITHOUT_NAME = new Set(['vars', 'vars_os']);

/**
 * Scans parsed files. Returns
 *   read        Map name -> [{ file, line }]
 *   mentioned   Map name -> { file, line }: only in strings, no read found
 *   patterns    [{ prefix, suffix, file, line }]: names partly built at runtime
 *   unresolved  [{ file, line, expr }]: reads of a name this can't follow
 */
export function scanFiles(files) {
  const read = new Map();
  const patterns = [];
  const unresolved = new Map();
  const globalConsts = new Map();
  const byName = new Map();
  const methods = new Map();
  const fieldNames = new Map();
  for (const f of files) {
    for (const [k, v] of f.consts) globalConsts.set(k, [...(globalConsts.get(k) ?? []), ...v]);
    for (const fn of f.fns) {
      fn.toks = f.toks;
      // Param index -> templates { prefix, suffix } that the function reads.
      fn.reads = new Map();
      if (!byName.has(fn.name)) byName.set(fn.name, []);
      byName.get(fn.name).push(fn);
      if (!fn.params.length) methods.set(fn.name, [...(methods.get(fn.name) ?? []), fn]);
    }
    // `env: "NAME"` in a struct value.
    f.toks.forEach((x, i) => {
      if (x.t === 'str' && ENV_NAME.test(x.v) && is(f.toks[i - 1], ':') && isId(f.toks[i - 2])) {
        const key = f.toks[i - 2].v;
        fieldNames.set(key, [...(fieldNames.get(key) ?? []), x.v]);
      }
    });
  }

  const note = (name, file, line) => {
    if (!ENV_NAME.test(name)) return;
    const at = read.get(name) ?? [];
    if (!at.some((x) => x.file === file && x.line === line)) at.push({ file, line });
    read.set(name, at);
  };
  const enclosing = (f, i) => f.fns.filter((fn) => fn.start <= i && i <= fn.end).sort((a, b) => (a.end - a.start) - (b.end - b.start));

  /**
   * What an argument stands for: a list of { value }, { param, fn } or { open: true }, each with a
   * prefix and suffix around it. `seen` stops cycles between local variables.
   */
  function resolve(f, at, expr, seen = new Set()) {
    const e = stripRef(expr);
    if (e.length === 1 && e[0].t === 'str') return [{ value: e[0].v }];
    if (is(e[0], '[') && closing(e, 0) === e.length - 1) return splitArgs(e.slice(1, -1)).flatMap((x) => resolve(f, at, x, seen));
    if (isId(e[0], 'format') && is(e[1], '!')) return resolveFormat(f, at, splitArgs(e.slice(3, closing(e, 2))), seen);
    if (isId(e[0], 'concat') && is(e[1], '!')) {
      const parts = splitArgs(e.slice(3, closing(e, 2)));
      if (parts.every((x) => x.length === 1 && x[0].t === 'str')) return [{ value: parts.map((x) => x[0].v).join('') }];
      return [{ open: true, prefix: '', suffix: '' }];
    }
    // A path or a plain name.
    if (e.length && e.every((x, i) => (i % 3 === 0 ? x.t === 'id' : is(x, ':')))) {
      const name = e.at(-1).v;
      if (e.length === 1 && !seen.has(name)) {
        const scopes = enclosing(f, at);
        for (const fn of scopes) {
          const index = fn.params.indexOf(name);
          const local = localValue(f, fn, at, name, seen);
          if (local) return local;
          if (index >= 0) return [{ param: index, fn }];
        }
      }
      const values = f.consts.get(name) ?? globalConsts.get(name);
      if (values) return [...new Set(values)].map((value) => ({ value }));
    }
    // x.name(): every name that a method called `name` can return.
    if (e.length > 3 && is(e.at(-1), ')') && is(e.at(-2), '(') && isId(e.at(-3)) && methods.has(e.at(-3).v)) {
      const names = methods.get(e.at(-3).v).flatMap((fn) => fn.toks.slice(fn.start, fn.end).filter((x) => x.t === 'str' && ENV_NAME.test(x.v)).map((x) => x.v));
      if (names.length) return [...new Set(names)].map((value) => ({ value }));
    }
    // x.field
    if (e.length >= 3 && isId(e.at(-1)) && is(e.at(-2), '.') && fieldNames.has(e.at(-1).v)) {
      return [...new Set(fieldNames.get(e.at(-1).v))].map((value) => ({ value }));
    }
    return [{ open: true, prefix: '', suffix: '' }];
  }

  function resolveFormat(f, at, args, seen) {
    const parts = formatParts(args);
    if (!parts) return [{ open: true, prefix: '', suffix: '' }];
    let out = [{ value: '' }];
    for (const part of parts) {
      const options = typeof part === 'string' ? [{ value: part }] : resolve(f, at, part, seen);
      out = out.flatMap((left) => options.map((right) => join2(left, right)));
    }
    return out;
  }
  /** Concatenates two resolved parts. At most one of them may be a parameter. */
  function join2(a, b) {
    if (a.value !== undefined && b.value !== undefined) return { value: a.value + b.value };
    if (a.value !== undefined) return { ...b, prefix: a.value + (b.prefix ?? '') };
    if (b.value !== undefined) return { ...a, suffix: (a.suffix ?? '') + b.value };
    return { open: true, prefix: a.prefix ?? '', suffix: b.suffix ?? '' };
  }

  /** `let name = expr;`, `for name in [..]` or `[..].iter().map(|name| ..)` before `at`. */
  function localValue(f, fn, at, name, seen) {
    const toks = f.toks;
    const next = new Set([...seen, name]);
    for (let i = at; i > fn.start; i--) {
      if (!isId(toks[i], name)) continue;
      if ((isId(toks[i - 1], 'let') || (isId(toks[i - 1], 'mut') && isId(toks[i - 2], 'let'))) && (is(toks[i + 1], '=') || is(toks[i + 1], ':'))) {
        let j = i + 1;
        while (j < at && !is(toks[j], '=')) j++;
        let end = j;
        while (end < fn.end && !is(toks[end], ';')) end = toks[end].t === 'p' && OPEN[toks[end].v] ? closing(toks, end) + 1 : end + 1;
        if (end > at) continue;
        return resolve(f, j, toks.slice(j + 1, end), next);
      }
      // Loop and closure variables: take the names in the list they walk over.
      const loop = isId(toks[i - 1], 'for') && isId(toks[i + 1], 'in');
      const closure = (is(toks[i - 1], '|') || (is(toks[i - 1], '&') && is(toks[i - 2], '|'))) && is(toks[i + 1], '|');
      let from;
      let to;
      if (loop) {
        from = i + 2;
        to = from;
        while (to < at && !is(toks[to], '{')) to = toks[to].t === 'p' && OPEN[toks[to].v] ? closing(toks, to) + 1 : to + 1;
      } else if (closure) {
        to = i - 1;
        from = to;
        while (from > fn.start && !is(toks[from], ';') && !is(toks[from], '{') && !is(toks[from], '=')) from--;
      } else continue;
      const list = toks.slice(from, to);
      const names = list.filter((x) => x.t === 'str').map((x) => x.v);
      for (const x of list) if (x.t === 'id') names.push(...(f.consts.get(x.v) ?? (/^[A-Z_0-9]+$/.test(x.v) ? globalConsts.get(x.v) : undefined) ?? []));
      if (names.length) return names.map((value) => ({ value }));
      // A list that is itself a parameter: the names are at the callers.
      const listed = list.map((x) => fn.params.indexOf(x.v)).find((x) => x >= 0);
      if (listed !== undefined) return [{ param: listed, fn }];
      // `from_lookup(|k| env::var(k).ok())`: the names are where from_lookup calls its parameter.
      if (closure && takesLookup(f, fn, i)) return [];
      return [{ open: true, prefix: '', suffix: '' }];
    }
    return null;
  }

  /** Is the closure at `i` an argument of a function that takes a lookup, or a lookup by itself? */
  function takesLookup(f, fn, i) {
    let depth = 0;
    for (let j = i - 1; j > fn.start; j--) {
      if (f.toks[j].t !== 'p') continue;
      if (/^[)\]}]$/.test(f.toks[j].v)) depth++;
      else if (OPEN[f.toks[j].v] && depth-- === 0) {
        return is(f.toks[j], '(') && (byName.get(f.toks[j - 1].v) ?? []).some((d) => d.callable.length);
      }
    }
    return false;
  }

  /** Records a read of `expr`. Returns true when a function gained a new parameter that it reads. */
  function readOf(f, at, expr, template = { prefix: '', suffix: '' }, via = 'env::var') {
    let changed = false;
    for (const r of resolve(f, at, expr)) {
      const prefix = template.prefix + (r.prefix ?? '');
      const suffix = (r.suffix ?? '') + template.suffix;
      const line = f.toks[at].line;
      if (r.value !== undefined) note(prefix + r.value + suffix, f.file, line);
      else if (r.fn) {
        const known = r.fn.reads.get(r.param) ?? [];
        if (!known.some((t) => t.prefix === prefix && t.suffix === suffix)) {
          r.fn.reads.set(r.param, [...known, { prefix, suffix }]);
          changed = true;
        }
      } else if (prefix || suffix) {
        if (!patterns.some((p) => p.prefix === prefix && p.suffix === suffix && p.file === f.file)) patterns.push({ prefix, suffix, file: f.file, line });
      } else {
        const text = expr.map((x) => (x.t === 'str' ? `"${x.v}"` : x.v)).join('');
        unresolved.set(`${f.file} ${text}`, { file: f.file, line, expr: text, via });
      }
    }
    return changed;
  }

  const calls = files.map((f) => {
    const list = [];
    for (let i = 0; i < f.toks.length; i++) {
      if (!isId(f.toks[i]) || isId(f.toks[i - 1], 'fn')) continue;
      let open = i + 1;
      // Turbofish: name::<T>(...)
      if (is(f.toks[open], ':') && is(f.toks[open + 1], ':') && is(f.toks[open + 2], '<')) {
        let depth = 1;
        open += 3;
        while (open < f.toks.length && depth) {
          if (is(f.toks[open], '<')) depth++;
          if (is(f.toks[open], '>') && !is(f.toks[open - 1], '-')) depth--;
          open++;
        }
      }
      if (is(f.toks[open], '(')) list.push({ i, open, end: closing(f.toks, open) });
    }
    return list;
  });

  for (let round = 0, changed = true; changed && round < 12; round++) {
    changed = false;
    files.forEach((f, n) => {
      for (const call of calls[n]) {
        const name = f.toks[call.i].v;
        const viaEnv = isId(f.toks[call.i - 3], 'env') && is(f.toks[call.i - 1], ':');
        const args = () => splitArgs(f.toks.slice(call.open + 1, call.end));
        if (viaEnv && (name === 'var' || name === 'var_os')) {
          changed = readOf(f, call.i, args()[0] ?? []) || changed;
          continue;
        }
        if (viaEnv && CALLS_WITHOUT_NAME.has(name)) continue;
        // A callback parameter that is asked for a name: get("NAME").
        const owner = enclosing(f, call.i).find((fn) => fn.callable.includes(name));
        if (owner && !is(f.toks[call.i - 1], '.')) {
          const first = args()[0];
          if (first) changed = readOf(f, call.i, first, undefined, name) || changed;
          continue;
        }
        const defs = byName.get(name);
        if (!defs) continue;
        const method = is(f.toks[call.i - 1], '.');
        const path = is(f.toks[call.i - 1], ':');
        const fits = defs.filter((d) => (d.file === f.file || d.shared) && (path || Boolean(d.method) === method));
        const here = fits.filter((d) => d.file === f.file);
        // A local closure only counts inside the function that declares it.
        const candidates = (here.length ? here : fits).filter((d) => !d.local || (d.file === f.file && enclosing(f, d.start).filter((x) => x !== d).some((x) => x.start <= call.i && call.i <= x.end)));
        for (const def of candidates) {
          if (!def.reads.size) continue;
          const list = args();
          for (const [index, templates] of def.reads) {
            // `Type::method(self, name)` has one more argument than the parameters without self.
            const arg = list[index + Math.max(0, list.length - def.params.length)] ?? list[index];
            if (!arg) continue;
            for (const t of templates) {
              const known = resolve(f, call.i, arg);
              // Another function with the same name: its argument is not a variable name.
              if (candidates.length > 1 && !known.some((r) => (r.value !== undefined && ENV_NAME.test(r.value)) || r.fn)) continue;
              changed = readOf(f, call.i, arg, t, name) || changed;
            }
          }
        }
      }
    });
  }

  for (const f of files) {
    f.toks.forEach((x, i) => {
      // clap: #[arg(long, env = "NAME")]. Without a value the name comes from the field.
      if (isId(x, 'env') && (is(f.toks[i - 1], ',') || is(f.toks[i - 1], '(')) && inArgAttribute(f.toks, i)) {
        if (is(f.toks[i + 1], '=') && f.toks[i + 2]?.t === 'str') note(f.toks[i + 2].v, f.file, x.line);
        else unresolved.set(`${f.file} #[arg(env)]`, { file: f.file, line: x.line, expr: '#[arg(env)]', via: 'clap' });
      }
      // tracing_subscriber's default filter variable.
      if (isId(x) && /^(try_)?from_default_env$/.test(x.v)) note('RUST_LOG', f.file, x.line);
    });
  }

  // `for (k, v) in env::vars()` with k.starts_with("PREFIX_").
  for (const f of files) {
    const walks = f.toks.findIndex((x, i) => isId(x) && CALLS_WITHOUT_NAME.has(x.v) && isId(f.toks[i - 3], 'env'));
    if (walks < 0) continue;
    let found = false;
    f.toks.forEach((x, i) => {
      const affix = /^(starts_with|strip_prefix|ends_with|strip_suffix)$/.exec(x.v)?.[1];
      const arg = f.toks[i + 2];
      if (x.t !== 'id' || !affix || arg?.t !== 'str' || !/^[A-Z0-9_]*_[A-Z0-9_]*$/.test(arg.v)) return;
      found = true;
      const start = affix.endsWith('with') ? affix === 'starts_with' : affix === 'strip_prefix';
      patterns.push({ prefix: start ? arg.v : '', suffix: start ? '' : arg.v, file: f.file, line: arg.line });
    });
    if (!found) unresolved.set(`${f.file} env::vars()`, { file: f.file, line: f.toks[walks].line, expr: 'env::vars()' });
  }

  const mentioned = new Map();
  for (const f of files) {
    for (const x of f.toks) {
      if (x.t !== 'str') continue;
      const names = ENV_NAME.test(x.v) ? [x.v] : x.v.match(NAMES_IN_TEXT) ?? [];
      for (const name of names) if (!read.has(name) && !mentioned.has(name)) mentioned.set(name, { file: f.file, line: x.line });
    }
  }
  return { read, mentioned, patterns, unresolved: [...unresolved.values()] };
}

/** Parses sources given as { path: text }. Leaves out tests, also those in files of their own. */
export function parseSources(sources) {
  const parsed = new Map();
  const testFiles = new Set();
  for (const [path, text] of Object.entries(sources)) {
    const { kept, testMods } = dropTests(lex(text));
    parsed.set(path, kept);
    const dir = dirname(path);
    const stem = path.replace(/\.rs$/, '');
    const base = /\/(mod|lib|main)\.rs$/.test(path) ? dir : stem;
    for (const m of testMods) testFiles.add(`${base}/${m}.rs`).add(`${base}/${m}/`);
  }
  const inTest = (path) => [...testFiles].some((t) => (t.endsWith('/') ? path.startsWith(t) : path === t));
  return [...parsed].filter(([path]) => !inTest(path)).map(([path, toks]) => parseFile(path, toks));
}

/** Scans the .rs files below `dirs`. Paths in the result are relative to `root`. */
export function scanTree(root, dirs) {
  const sources = {};
  const walk = (dir) => {
    for (const entry of readdirSync(dir, { withFileTypes: true })) {
      const path = join(dir, entry.name);
      if (entry.isDirectory()) {
        if (!['tests', 'benches', 'examples', 'target'].includes(entry.name)) walk(path);
      } else if (entry.isFile() && entry.name.endsWith('.rs') && entry.name !== 'build.rs') { // build.rs runs at compile time
        sources[relative(root, path)] = readFileSync(path, 'utf8');
      }
    }
  };
  for (const dir of dirs) walk(join(root, dir));
  return scanFiles(parseSources(sources));
}
