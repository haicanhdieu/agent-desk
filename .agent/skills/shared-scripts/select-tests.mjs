#!/usr/bin/env node
// Picks the test cases a change touches. It is the only place that decides what a gate runs. A gate runs cases, never a
// whole test file, folder or suite: every job names the file and a name pattern (vitest -t, playwright -g).
//
//   node select-tests.mjs <checkout> <base> [--since <sha>] [--red <file>] [--e2e-ids <file>...] [--format log|jobs]
//
//   --since <sha>    scope = the fix: diff <sha>...HEAD. Without it, scope = the branch: diff <base>...HEAD.
//   --red <file>     one line per case that was red or had no result: "<test or spec file>::<title>".
//   --e2e-ids <file> the ticket's E2E requirements; case ids are read from rows that start "| TC-".
//   --format log     the human list (default): SCOPE, SELECTED, UNCOVERED, LEFT TO CI, LIGHT lines.
//   --format jobs    one line per test file: "<class>|<package>|<file>::<pattern>". <pattern> is the ready-made
//                    -t / -g regex of the file's selected cases; it holds no quote, backtick or literal "$", so it can
//                    go between quotes in a shell command as it is.
//   Exit: 0 ok (also with nothing selected), 2 bad input (unknown sha, missing checkout).
//
// Rules (one import level deep, never `vitest --changed`): in a changed test or spec file, the cases whose line range
// the diff touches; in the test beside a changed source file and in the tests that import it directly (relative, path
// alias, workspace sub-path, vi.mock), the cases that use, by name, an export the diff added or changed (the same for a
// changed e2e helper); in the scripts tests, the cases that name a changed shell script, .mjs, .py, Dockerfile or
// nginx.conf; every case that was red; the ticket's cases when product code changed (with --since, only the mock ones); and, in a serial group, the
// cases before a selected one. A diff that cannot be mapped to a case selects nothing and prints "UNCOVERED: <file>":
// CI covers it, never a whole-file run here. It only reads git and files and starts no test process.
// Plain Node, no dependencies.

import { spawnSync } from 'node:child_process';
import { existsSync, readFileSync, statSync } from 'node:fs';
import { posix } from 'node:path';

const die = (msg) => {
  process.stderr.write(`select-tests: ${msg}\n`);
  process.exit(2);
};

const args = process.argv.slice(2);
const positional = [];
const opt = { since: null, red: null, e2eIds: [], format: 'log' };
for (let i = 0; i < args.length; i++) {
  const a = args[i];
  if (a === '--since') opt.since = args[++i];
  else if (a === '--red') opt.red = args[++i];
  else if (a === '--e2e-ids') {
    while (args[i + 1] && !args[i + 1].startsWith('--')) opt.e2eIds.push(args[++i]);
  } else if (a === '--format') opt.format = args[++i];
  else positional.push(a);
}
const [checkout, base] = positional;
if (!checkout || !base)
  die(
    'usage: select-tests.mjs <checkout> <base> [--since <sha>] [--red <file>] [--e2e-ids <file>...] [--format log|jobs]',
  );
if (!existsSync(checkout) || !statSync(checkout).isDirectory()) die(`checkout not found: ${checkout}`);
if (!['log', 'jobs'].includes(opt.format)) die(`unknown --format: ${opt.format}`);

const git = (...a) => spawnSync('git', ['-C', checkout, ...a], { encoding: 'utf8', maxBuffer: 256 * 1024 * 1024 });
const gitOut = (...a) => {
  const r = git(...a);
  return r.status === 0 ? r.stdout : null;
};
const lines = (s) => (s ?? '').split('\n').filter(Boolean);
const commitOk = (ref) => git('cat-file', '-e', `${ref}^{commit}`).status === 0;

if (!commitOk(base)) die(`unknown base: ${base}`);
if (opt.since !== null && !commitOk(opt.since)) die(`unknown --since sha: ${opt.since}`);
for (const f of [opt.red, ...opt.e2eIds]) if (f && !existsSync(f)) die(`file not found: ${f}`);

const scopeRef = opt.since ?? base;
const notVendored = (f) => !f.split('/').includes('node_modules');
const changed = lines(gitOut('diff', '--name-only', '--diff-filter=d', `${scopeRef}...HEAD`))
  .filter(notVendored)
  .sort();
const branchAll = lines(gitOut('diff', '--name-only', `${base}...HEAD`)).sort();
const tracked = new Set(lines(gitOut('ls-files')).filter(notVendored));
const read = (f) => readFileSync(`${checkout}/${f}`, 'utf8');
const read2 = (f) => readFileSync(f, 'utf8');

const TEST_RE = /\.test\.tsx?$/;
const INT_RE = /\.int\.test\.tsx?$/;
const isE2eDir = (f) => f.startsWith('apps/web/e2e/');
const isSpec = (f) => isE2eDir(f) && /\.spec\.ts$/.test(f);
const isTest = (f) => TEST_RE.test(f);
const pkgOf = (f) => {
  const m = /^(apps|packages|images|plugins)\/([^/]+)\//.exec(f);
  if (m) return `${m[1]}/${m[2]}`;
  if (f.startsWith('.agent/skills/')) return '.agent/skills';
  return f.startsWith('scripts/') ? 'scripts' : '.';
};
const isSource = (f) =>
  /^(apps|packages|images|plugins|scripts|\.agent\/skills)\//.test(f) &&
  /\.(ts|tsx|mts|cts)$/.test(f) &&
  !isTest(f) &&
  !isE2eDir(f) &&
  !/\.d\.ts$/.test(f) &&
  !/\.config\.(ts|mts)$/.test(f) &&
  !/\.stories\.tsx$/.test(f);
const classOfTest = (f) =>
  isSpec(f) ? (f.includes('/e2e/mock/') ? 'e2e:mock' : 'e2e:local') : INT_RE.test(f) ? 'int' : 'unit';

// ---- picks ----
const picks = new Map(); // key -> { cls, pkg, file, title, pattern, line, reasons }
const covered = new Set(); // changed source files that produced a pick
const add = (file, c, reason, source = null) => {
  const cls = classOfTest(file);
  const key = `${cls}\0${file}\0${c.title}`;
  const p = picks.get(key) ?? {
    cls,
    pkg: pkgOf(file),
    file,
    title: c.title,
    pattern: c.pattern,
    line: c.start ?? null,
    reasons: new Set(),
  };
  if (reason !== 'earlier case of a serial group' || p.reasons.size === 0) p.reasons.add(reason);
  picks.set(key, p);
  if (source) covered.add(source);
};

// ---- import resolution ----
const EXTS = ['.ts', '.tsx', '.mts', '.js', '.mjs'];
const resolveFile = (p) => {
  const noJs = p.replace(/\.(m?js|jsx)$/, '');
  for (const c of [p, ...EXTS.map((e) => noJs + e), ...EXTS.map((e) => `${p}/index${e}`)]) if (tracked.has(c)) return c;
  return null;
};
const readJson = (f) => {
  try {
    return JSON.parse(
      read(f)
        .replace(/\/\*[\s\S]*?\*\//g, '')
        .replace(/^\s*\/\/.*$/gm, ''),
    );
  } catch {
    return null;
  }
};
const workspaces = new Map(); // package name -> { dir, exports, entry }
for (const f of tracked) {
  if (!/^(apps|packages|images|plugins)\/[^/]+\/package\.json$/.test(f)) continue;
  const json = readJson(f);
  if (!json?.name) continue;
  const dir = posix.dirname(f);
  const exp = json.exports;
  const root = typeof exp === 'string' ? exp : exp?.['.'];
  const rootPath =
    typeof root === 'string'
      ? root
      : root && typeof root === 'object'
        ? Object.values(root).find((v) => typeof v === 'string')
        : null;
  const entry = resolveFile(posix.normalize(posix.join(dir, rootPath ?? json.main ?? 'src/index.ts')));
  workspaces.set(json.name, { dir, exports: exp && typeof exp === 'object' ? exp : {}, entry });
}
const aliasCache = new Map();
const aliasesOf = (pkgDir) => {
  if (!aliasCache.has(pkgDir)) {
    const co = readJson(`${pkgDir}/tsconfig.json`)?.compilerOptions ?? {};
    aliasCache.set(
      pkgDir,
      Object.entries(co.paths ?? {}).map(([k, v]) => [
        k,
        (Array.isArray(v) ? v : [v]).map((x) => posix.normalize(posix.join(pkgDir, co.baseUrl ?? '.', x))),
      ]),
    );
  }
  return aliasCache.get(pkgDir);
};
const resolveSpec = (from, spec) => {
  if (spec.startsWith('.')) return resolveFile(posix.normalize(posix.join(posix.dirname(from), spec)));
  const pkgDir = pkgOf(from);
  for (const [pattern, targets] of aliasesOf(pkgDir)) {
    const star = pattern.indexOf('*');
    const hit =
      star < 0 ? spec === pattern : spec.startsWith(pattern.slice(0, star)) && spec.endsWith(pattern.slice(star + 1));
    if (!hit) continue;
    const mid = star < 0 ? '' : spec.slice(star, spec.length - (pattern.length - star - 1));
    for (const t of targets) {
      const r = resolveFile(t.replace('*', mid));
      if (r) return r;
    }
  }
  const name = [...workspaces.keys()]
    .filter((n) => spec === n || spec.startsWith(`${n}/`))
    .sort((a, b) => b.length - a.length)[0];
  if (!name) return null;
  const ws = workspaces.get(name);
  if (spec === name) return ws.entry;
  const sub = spec.slice(name.length + 1);
  const key = `./${sub}`;
  const direct = ws.exports[key];
  if (typeof direct === 'string') return resolveFile(posix.normalize(posix.join(ws.dir, direct)));
  for (const [k, v] of Object.entries(ws.exports)) {
    const star = k.indexOf('*');
    if (star < 0 || typeof v !== 'string' || !key.startsWith(k.slice(0, star)) || !key.endsWith(k.slice(star + 1)))
      continue;
    return resolveFile(
      posix.normalize(posix.join(ws.dir, v.replace('*', key.slice(star, key.length - (k.length - star - 1))))),
    );
  }
  return resolveFile(`${ws.dir}/src/${sub}`) ?? resolveFile(`${ws.dir}/${sub}`);
};
const SPEC_RE =
  /(?:\bfrom\s*|\bimport\s*\(\s*|\bimport\s+|\bvi\.(?:mock|doMock|importActual|importMock|unmock)\s*\(\s*|\brequire\s*\(\s*)(['"`])([^'"`\n]+)\1/g;
let importGraph = null; // test or spec file -> Set of resolved files
const importersOf = (target, filter) => {
  if (!importGraph) {
    importGraph = new Map();
    for (const f of [...tracked].sort()) {
      if (!(isTest(f) || isSpec(f))) continue;
      const set = new Set();
      for (const m of read(f).matchAll(SPEC_RE)) {
        const r = resolveSpec(f, m[2]);
        if (r) set.add(r);
      }
      importGraph.set(f, set);
    }
  }
  return [...importGraph].filter(([f, set]) => set.has(target) && filter(f)).map(([f]) => f);
};

// ---- case parsing (vitest and playwright) ----
const CASE_RE =
  /(?<![\w$.])(?:test|it)((?:\.(?:only|skip|fixme|fail|fails|slow|concurrent|sequential|each|for))*)\s*(?=[(`])/g;
const SERIAL_BLOCK_RE = /\bdescribe(?:\.\w+)*\.serial(?:\.\w+)*\s*\(/g;
const SERIAL_FILE_RE = /\bdescribe\.configure\(\s*\{[^}]*\bmode\s*:\s*['"`]serial['"`]/g;
/**
 * The source with the inside of strings, templates, comments and regex literals blanked (same length, same lines), so a
 * case is only found in code and brackets in text do not count.
 */
const codeOf = (text) => {
  const out = text.split('');
  const blank = (from, to) => {
    for (let k = from; k < to; k++) if (out[k] !== '\n') out[k] = ' ';
  };
  // the index of the closing quote or slash on the same line, else -1 (an apostrophe in JSX text is not a string)
  const closing = (i, q) => {
    let inClass = false;
    for (let k = i + 1; k < text.length && text[k] !== '\n'; k++) {
      if (text[k] === '\\') k++;
      else if (q === '/' && text[k] === '[') inClass = true;
      else if (q === '/' && text[k] === ']') inClass = false;
      else if (text[k] === q && !inClass) return k;
    }
    return -1;
  };
  const templates = []; // brace depth of each `${` that is open
  const template = (i) => {
    // from a backtick or a closing `}`: to the closing backtick or the next `${`
    for (let k = i + 1; k < text.length; k++) {
      if (text[k] === '\\') k++;
      else if (text[k] === '`') {
        blank(i + 1, k);
        return k;
      } else if (text[k] === '$' && text[k + 1] === '{') {
        blank(i + 1, k);
        templates.push(0);
        return k + 1;
      }
    }
    blank(i + 1, text.length);
    return text.length;
  };
  let last = ''; // the last code character that is not a space
  for (let i = 0; i < text.length; i++) {
    const c = text[i];
    if (c === '/' && text[i + 1] === '/') {
      const end = text.indexOf('\n', i);
      blank(i, end < 0 ? text.length : end);
      i = end < 0 ? text.length : end;
      continue;
    }
    if (c === '/' && text[i + 1] === '*') {
      const end = text.indexOf('*/', i + 2);
      blank(i, end < 0 ? text.length : end + 2);
      i = end < 0 ? text.length : end + 1;
      continue;
    }
    const regex = c === '/' && text[i + 1] !== '>' && (last === '' || '(,=:[!&|?{};+-*%~^'.includes(last));
    if (c === "'" || c === '"' || regex) {
      const end = closing(i, c);
      if (end >= 0) {
        blank(i + 1, end);
        i = end;
      }
    } else if (c === '`') i = template(i);
    else if (c === '{' && templates.length) templates[templates.length - 1]++;
    else if (c === '}' && templates.length) {
      if (templates[templates.length - 1] === 0) {
        templates.pop();
        i = template(i);
      } else templates[templates.length - 1]--;
    }
    if (c !== ' ' && c !== '\n' && c !== '\t' && c !== '\r') last = c;
  }
  return out.join('');
};
const caseEnd = (code, openParen) => {
  let depth = 0;
  for (let i = openParen; i < code.length; i++) {
    if (code[i] === '(') depth++;
    else if (code[i] === ')' && --depth === 0) return i;
  }
  return -1;
};
const lineAt = (text, offset) => text.slice(0, offset).split('\n').length;
// Quotes, backticks, "$" and backslashes become ".", so a pattern can sit between shell quotes (titles are repo text).
const literal = (s) =>
  s
    .replace(/['"`$\\]/g, '\0')
    .replace(/[.*+?^{}()|[\]]/g, '\\$&')
    .replace(/\0/g, '.');
/** The -t / -g regex of one title: `${...}` in a template and the %s / $name slots of a table title match anything. */
const patternOf = (title, { template = false, table = false } = {}) => {
  const slots = [];
  if (template) slots.push('\\$\\{[^}]*\\}');
  if (table) slots.push('%[sdifjoOp#%$]', '\\$[A-Za-z_#][\\w.]*');
  const parts = slots.length ? title.split(new RegExp(slots.join('|'))) : [title];
  return parts.map(literal).join('.*');
};
const TITLE_RE = /^\s*(['"`])((?:\\.|(?!\1)[^\\])*)\1/;
const parseCases = (file) => {
  const text = read(file);
  const code = codeOf(text);
  const cases = [];
  for (const m of code.matchAll(CASE_RE)) {
    let open = m.index + m[0].length;
    const table = /\.(each|for)\b/.test(m[1]);
    if (table) {
      // skip the table: `.each(rows)(` or `.each`rows`(`
      const end = code[open] === '`' ? code.indexOf('`', open + 1) : caseEnd(code, open);
      if (end < 0) return { cases: [], serial: [], text, unreadable: true };
      open = code.indexOf('(', end + 1);
    }
    const t = open < 0 || code[open] !== '(' ? null : TITLE_RE.exec(text.slice(open + 1, open + 2000));
    if (!t) continue;
    const end = caseEnd(code, open);
    if (end < 0) return { cases: [], serial: [], text, unreadable: true };
    const title = t[2].replace(/\\(['"`\\])/g, '$1');
    cases.push({
      title,
      pattern: patternOf(title, { template: t[1] === '`', table }),
      start: lineAt(text, m.index),
      end: lineAt(text, end),
    });
  }
  // the word "serial" is inside a string, so match the source and check that the call itself is code
  const fileSerial = [...text.matchAll(SERIAL_FILE_RE)].some((m) => code[m.index] === 'd');
  const serial = fileSerial ? [{ start: 1, end: Infinity }] : [];
  for (const m of code.matchAll(SERIAL_BLOCK_RE)) {
    const end = caseEnd(code, m.index + m[0].length - 1);
    if (end >= 0) serial.push({ start: lineAt(text, m.index), end: lineAt(text, end) });
  }
  return { cases, serial, text };
};
/** The cases of a test file that use one of `names` in their body (import statements do not count). */
const casesUsing = ({ cases, text }, names) => {
  // blank out import statements (also multi-line ones), keeping the line numbers
  const body = text.replace(/^import\b[^;'"]*?from\s*['"][^'"\n]+['"];?/gm, (m) => m.replace(/[^\n]/g, '')).split('\n');
  const hits = [];
  const outside = [];
  for (const name of names) {
    const re = new RegExp(`(?<![\\w$])${name.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}(?![\\w$])`);
    body.forEach((l, i) => {
      if (!re.test(l)) return;
      const c = cases.find((x) => i + 1 >= x.start && i + 1 <= x.end);
      if (c) hits.push({ c, name });
      else outside.push({ name });
    });
  }
  return { hits, outside };
};
const uncoveredE2e = new Set(); // e2e files whose diff could not be mapped to a case
// exports of a source or e2e helper file with the line range each declaration spans (up to the next export)
const EXPORT_RE =
  /^export\s+(?:default\s+)?(?:declare\s+)?(?:abstract\s+)?(?:async\s+)?(?:function\*?|const|let|var|class|enum)\s+([A-Za-z_$][\w$]*)/;
const exportRanges = (text) => {
  const ls = text.split('\n');
  const starts = [];
  ls.forEach((l, i) => {
    const m = EXPORT_RE.exec(l);
    if (m) starts.push({ name: m[1], start: i + 1 });
    const list = /^export\s*\{([^}]*)\}/.exec(l);
    if (list)
      for (const part of list[1].split(','))
        if (part.trim())
          starts.push({
            name: part
              .trim()
              .split(/\s+as\s+/)
              .pop(),
            start: i + 1,
          });
  });
  return starts.map((x, i) => ({ ...x, end: (starts[i + 1]?.start ?? ls.length + 1) - 1 }));
};
const touchedLines = (file) => {
  const out = [];
  for (const l of lines(gitOut('diff', '-U0', `${scopeRef}...HEAD`, '--', file))) {
    const m = /^@@ -\d+(?:,\d+)? \+(\d+)(?:,(\d+))? @@/.exec(l);
    if (!m) continue;
    const start = Number(m[1]);
    const count = m[2] === undefined ? 1 : Number(m[2]);
    if (count === 0) out.push(start + 1); // a pure deletion touches the line that now follows
    for (let k = 0; k < count; k++) out.push(start + k);
  }
  return out;
};

// ---- rules ----
const changedExports = (file, onOutside = () => {}) => {
  const ranges = exportRanges(read(file));
  const names = new Set();
  for (const n of touchedLines(file)) {
    const r = ranges.find((x) => n >= x.start && n <= x.end);
    if (r) names.add(r.name);
    else onOutside();
  }
  return names;
};
const addTouched = (file, reason) => {
  const { cases, unreadable } = parseCases(file);
  let outside = unreadable;
  let hit = false;
  if (!unreadable)
    for (const n of touchedLines(file)) {
      const c = cases.find((x) => n >= x.start && n <= x.end);
      if (c) {
        add(file, c, reason);
        hit = true;
      } else outside = true;
    }
  // a spec reports every change outside its cases; a unit test file only when it yields no case at all
  if (isSpec(file) ? outside : !hit) uncoveredE2e.add(file);
};
for (const f of changed) {
  if (isSpec(f)) addTouched(f, 'changed e2e case');
  else if (isE2eDir(f) && /\.ts$/.test(f)) {
    // a helper: the cases that call, by name, an export the diff added or changed
    const names = changedExports(f, () => uncoveredE2e.add(f));
    for (const s of importersOf(f, isSpec)) {
      const parsed = parseCases(s);
      if (parsed.unreadable) {
        uncoveredE2e.add(s);
        continue;
      }
      const { hits, outside } = casesUsing(parsed, names);
      for (const { c, name } of hits) add(s, c, `calls changed e2e helper export ${name}`);
      if (outside.length > 0) uncoveredE2e.add(s);
    }
  } else if (isTest(f)) addTouched(f, 'changed test case');
  else if (isSource(f)) {
    const names = changedExports(f);
    const stem = f.replace(/\.(ts|tsx|mts|cts)$/, '');
    const beside = [`${stem}.test.ts`, `${stem}.test.tsx`, `${stem}.int.test.ts`, `${stem}.int.test.tsx`];
    for (const t of new Set([...beside.filter((x) => tracked.has(x)), ...importersOf(f, isTest)])) {
      const parsed = parseCases(t);
      for (const { c, name } of casesUsing(parsed, names).hits) add(t, c, `uses ${name} of ${f}`, f);
    }
  }
}

const leftToCi = changed.filter(
  (f) => /(^|\/)package\.json$/.test(f) || /(^|\/)vitest\.(config|workspace)[^/]*$/.test(f),
);

// shell scripts, .mjs, .py and image files have no import graph: the tests that name the file
const names = [
  ...new Set(
    changed.filter((f) => /(\.(sh|mjs|py)|(^|\/)(Dockerfile|nginx\.conf))$/.test(f)).map((f) => posix.basename(f)),
  ),
];
for (const n of names) {
  const owners = changed.filter((f) => posix.basename(f) === n);
  for (const t of [...tracked].sort()) {
    if (
      !isTest(t) ||
      !(t.startsWith('scripts/') || t.startsWith('.agent/skills/') || t.startsWith('images/runner/test/'))
    )
      continue;
    const parsed = parseCases(t);
    const lineList = parsed.text.split('\n');
    for (const c of parsed.cases)
      if (lineList.slice(c.start - 1, c.end).some((l) => l.includes(n))) add(t, c, `names ${n}`, owners[0]);
  }
}

// --red: always selected. A line without a case title is never a whole file.
if (opt.red) {
  for (const line of lines(read2(opt.red))) {
    const [file, ...rest] = line.split('::');
    if (!tracked.has(file)) continue;
    if (rest.length === 0) {
      uncoveredE2e.add(file);
      continue;
    }
    // a reporter prints "describe > title": the case is the last part
    const title = rest
      .join('::')
      .split(/ [>›] /)
      .pop();
    const known = parseCases(file).cases.find((c) => c.title === title || new RegExp(`^${c.pattern}$`).test(title));
    add(file, known ?? { title, pattern: literal(title) }, 'red last time');
  }
}

// the ticket's cases when product code changed
if (opt.e2eIds.length > 0 && changed.some((f) => /^(apps|packages)\//.test(f) && !isTest(f) && !isE2eDir(f))) {
  const ids = new Set();
  for (const f of opt.e2eIds)
    for (const l of lines(read2(f))) {
      const m = /^\|\s*(TC-[\d.]*\d)/.exec(l);
      if (m) ids.add(m[1]);
    }
  const branchSpecs = lines(gitOut('diff', '--name-only', '--diff-filter=d', `${base}...HEAD`)).filter(isSpec);
  for (const s of branchSpecs.sort())
    for (const c of parseCases(s).cases) {
      // between fixes (--since) only the mock ticket cases are the net: a local one runs when red or touched, and
      // all of them again in the branch scope (the final gate run)
      if (opt.since && classOfTest(s) === 'e2e:local') break;
      const id = [...ids].find((x) => new RegExp(`${x.replace(/[.]/g, '\\.')}(?![\\w]|\\.\\d)`).test(c.title));
      if (id) add(s, c, `ticket case ${id}`);
    }
}

// a serial group: a case needs the ones before it, so they run with it (still cases, in one command)
for (const file of new Set([...picks.values()].filter((p) => isSpec(p.file)).map((p) => p.file))) {
  const { cases, serial } = parseCases(file);
  for (const group of serial) {
    const inGroup = cases.filter((c) => c.start >= group.start && c.end <= group.end);
    const last = inGroup.findLastIndex((c) => picks.has(`${classOfTest(file)}\0${file}\0${c.title}`));
    for (const c of inGroup.slice(0, last + 1)) add(file, c, 'earlier case of a serial group');
  }
}

// ---- report ----
const CLASS_ORDER = ['unit', 'int', 'e2e:mock', 'e2e:local'];
const sorted = [...picks.values()].sort(
  (a, b) =>
    CLASS_ORDER.indexOf(a.cls) - CLASS_ORDER.indexOf(b.cls) ||
    a.pkg.localeCompare(b.pkg) ||
    a.file.localeCompare(b.file) ||
    (a.line ?? 0) - (b.line ?? 0) ||
    a.title.localeCompare(b.title),
);
const groups = new Map();
for (const p of sorted) {
  const k = `${p.cls}|${p.pkg}`;
  groups.set(k, [...(groups.get(k) ?? []), p]);
}
const light = [...new Set(branchAll.map(pkgOf).filter((p) => p !== '.'))].sort();

if (opt.format === 'jobs') {
  for (const [k, ps] of groups) {
    for (const file of new Set(ps.map((p) => p.file))) {
      const patterns = [...new Set(ps.filter((p) => p.file === file).map((p) => p.pattern))];
      // "$" anchors the end of the name, so "TC-5.1" does not also run "TC-5.10"
      console.log(`${k}|${file}::${patterns.length === 1 ? `${patterns[0]}$` : `(${patterns.join('|')})$`}`);
    }
  }
  process.exit(0);
}

console.log(`SCOPE: ${opt.since ? `since=${opt.since}` : 'branch'} base=${base}`);
const zero = light.filter((p) => !groups.has(`unit|${p}`) && !/^images\//.test(p));
const headers = [
  ...[...groups].map(([k, ps]) => [k, `${ps.length}`, ps]),
  ...zero.map((p) => [`unit|${p}`, '0 selected', []]),
].sort((a, b) => {
  const [ca, pa] = a[0].split('|');
  const [cb, pb] = b[0].split('|');
  return CLASS_ORDER.indexOf(ca) - CLASS_ORDER.indexOf(cb) || pa.localeCompare(pb);
});
for (const [k, n, ps] of headers) {
  const [cls, pkg] = k.split('|');
  console.log(`SELECTED ${cls} ${pkg}: ${n}`);
  for (const p of ps) {
    const label = `${p.file}::${p.title}${p.line ? ` (line ${p.line})` : ''}`;
    console.log(`  ${label}  [${[...p.reasons].sort().join('; ')}]`);
  }
}
for (const f of changed.filter((x) => isSource(x) && !covered.has(x))) console.log(`UNCOVERED: ${f}`);
for (const f of [...uncoveredE2e].sort()) console.log(`UNCOVERED: ${f}`);
for (const f of leftToCi) console.log(`LEFT TO CI: ${f} (config change)`);
console.log(`LIGHT: ${light.join(' ')}`);
