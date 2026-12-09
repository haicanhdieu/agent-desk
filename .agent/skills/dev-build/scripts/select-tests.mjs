#!/usr/bin/env node
// Picks the test files and e2e cases a change touches. It is the only place that decides what a gate runs.
//
//   node select-tests.mjs <checkout> <base> [--since <sha>] [--red <file>] [--e2e-ids <file>...] [--format log|jobs]
//
//   --since <sha>    scope = the fix: diff <sha>...HEAD. Without it, scope = the branch: diff <base>...HEAD.
//   --red <file>     one line per case that was red or had no result: "<test file>" or "<spec file>::<title>".
//   --e2e-ids <file> the ticket's E2E requirements; case ids are read from rows that start "| TC-".
//   --format log     the human list (default): SCOPE, SELECTED, UNCOVERED, LEFT TO CI, LIGHT lines.
//   --format jobs    one line per job: "<class>|<package>|<file> <file> ..." (whole files), and one line per e2e case
//                    "<class>|<package>|<spec>::<title>" (the title may hold spaces).
//   Exit: 0 ok (also with nothing selected), 2 bad input (unknown sha, missing checkout).
//
// Rules (one import level deep, never `vitest --changed`): a changed test file; the test beside a changed source
// file; the test files that import a changed source file directly (relative, path alias, workspace sub-path,
// vi.mock); every case that was red; the ticket's cases when product code changed; the tests that name a changed
// shell script, .mjs, .py, Dockerfile or nginx.conf. It only reads git and files and starts no test process.
//
// E2E is case-level only, never a whole spec file: the cases whose line range the diff touches (a changed or added
// line inside the test block); the cases that call, by name, an export a changed e2e helper file added or changed.
// Importing a changed helper selects nothing. A diff that cannot be mapped to a case (a line outside every test
// block, an unreadable spec, a helper line outside every export, a whole-file --red line) selects no case and prints
// "UNCOVERED: <file>".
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
  return f.startsWith('scripts/') ? 'scripts' : '.';
};
const isSource = (f) =>
  /^(apps|packages|images|plugins|scripts)\//.test(f) &&
  /\.(ts|tsx|mts|cts)$/.test(f) &&
  !isTest(f) &&
  !isE2eDir(f) &&
  !/\.d\.ts$/.test(f) &&
  !/\.config\.(ts|mts)$/.test(f) &&
  !/\.stories\.tsx$/.test(f);
const classOfTest = (f) =>
  isSpec(f) ? (f.includes('/e2e/mock/') ? 'e2e:mock' : 'e2e:local') : INT_RE.test(f) ? 'int' : 'unit';

// ---- picks ----
const picks = new Map(); // key -> { cls, pkg, file, title, line, reasons }
const covered = new Set(); // changed source files that produced a pick
const add = (cls, file, reason, { title = null, line = null, source = null } = {}) => {
  const key = `${cls}\0${file}\0${title ?? ''}`;
  const p = picks.get(key) ?? { cls, pkg: pkgOf(file), file, title, line, reasons: new Set() };
  if (line !== null && p.line === null) p.line = line;
  p.reasons.add(reason);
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

// ---- e2e case parsing ----
const CASE_RE = /\b(?:test|it)(?:\.(?:only|skip|fixme|fail|slow))?\s*\(\s*(['"`])((?:\\.|(?!\1).)*)\1/g;
const caseEnd = (text, openParen) => {
  let depth = 0;
  let quote = null;
  for (let i = openParen; i < text.length; i++) {
    const c = text[i];
    if (quote) {
      if (c === '\\') i++;
      else if (c === quote) quote = null;
    } else if (c === '/' && text[i + 1] === '/') i = text.indexOf('\n', i) < 0 ? text.length : text.indexOf('\n', i);
    else if (c === '/' && text[i + 1] === '*') i = text.indexOf('*/', i) < 0 ? text.length : text.indexOf('*/', i) + 1;
    else if (c === "'" || c === '"' || c === '`') quote = c;
    else if (c === '(') depth++;
    else if (c === ')' && --depth === 0) return i;
  }
  return -1;
};
const lineAt = (text, offset) => text.slice(0, offset).split('\n').length;
const parseSpec = (file) => {
  const text = read(file);
  const cases = [];
  for (const m of text.matchAll(CASE_RE)) {
    const open = text.indexOf('(', m.index);
    const end = caseEnd(text, open);
    if (end < 0) return { cases: [], text, unreadable: true };
    cases.push({ title: m[2], start: lineAt(text, m.index), end: lineAt(text, end) });
  }
  return { cases, text };
};
const uncoveredE2e = new Set(); // e2e files whose diff could not be mapped to a case
// exports of an e2e helper file with the line range each declaration spans (up to the next export)
const EXPORT_RE = /^export\s+(?:declare\s+)?(?:async\s+)?(?:function\*?|const|let|var|class|enum)\s+([A-Za-z_$][\w$]*)/;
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
for (const f of changed) {
  if (isSpec(f)) {
    const { cases, unreadable } = parseSpec(f);
    if (unreadable) uncoveredE2e.add(f);
    else
      for (const n of touchedLines(f)) {
        const c = cases.find((x) => n >= x.start && n <= x.end);
        if (c) add(classOfTest(f), f, 'changed e2e case', { title: c.title, line: c.start });
        else uncoveredE2e.add(f);
      }
  } else if (isE2eDir(f) && /\.ts$/.test(f)) {
    // a helper: the cases that call, by name, an export the diff added or changed
    const ranges = exportRanges(read(f));
    const names = new Set();
    for (const n of touchedLines(f)) {
      const r = ranges.find((x) => n >= x.start && n <= x.end);
      if (r) names.add(r.name);
      else uncoveredE2e.add(f);
    }
    for (const s of importersOf(f, isSpec)) {
      const { cases, text, unreadable } = parseSpec(s);
      if (unreadable) {
        uncoveredE2e.add(s);
        continue;
      }
      // blank out import statements (also multi-line ones), keeping the line numbers
      const body = text
        .replace(/^import\b[^;'"]*?from\s*['"][^'"\n]+['"];?/gm, (m) => m.replace(/[^\n]/g, ''))
        .split('\n');
      for (const name of names) {
        const re = new RegExp(`(?<![\\w$.])${name.replace(/\$/g, '\\$')}(?![\\w$])`);
        const used = body.map((l, i) => (re.test(l) ? i + 1 : 0)).filter(Boolean);
        for (const n of used) {
          const c = cases.find((x) => n >= x.start && n <= x.end);
          if (c) add(classOfTest(s), s, `calls changed e2e helper export ${name}`, { title: c.title, line: c.start });
          else uncoveredE2e.add(s);
        }
      }
    }
  } else if (isTest(f)) {
    add(classOfTest(f), f, 'changed test file');
  } else if (isSource(f)) {
    const stem = f.replace(/\.(ts|tsx|mts|cts)$/, '');
    for (const t of [`${stem}.test.ts`, `${stem}.test.tsx`, `${stem}.int.test.ts`, `${stem}.int.test.tsx`])
      if (tracked.has(t)) add(classOfTest(t), t, `test beside ${f}`, { source: f });
    for (const t of importersOf(f, isTest)) add(classOfTest(t), t, `imports ${f}`, { source: f });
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
    if (!isTest(t) || !(t.startsWith('scripts/') || t.startsWith('images/runner/test/'))) continue;
    if (read(t).includes(n)) add(classOfTest(t), t, `names ${n}`, { source: owners[0] });
  }
}

// --red: always selected
if (opt.red) {
  for (const line of lines(read2(opt.red))) {
    const [file, ...rest] = line.split('::');
    if (!tracked.has(file)) continue;
    if (rest.length > 0) add(classOfTest(file), file, 'red last time', { title: rest.join('::') });
    else if (isSpec(file))
      uncoveredE2e.add(file); // an e2e line without a case title is never a whole file
    else add(classOfTest(file), file, 'red last time');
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
    for (const c of parseSpec(s).cases) {
      const id = [...ids].find((x) => new RegExp(`${x.replace(/[.]/g, '\\.')}(?![\\w]|\\.\\d)`).test(c.title));
      if (id) add(classOfTest(s), s, `ticket case ${id}`, { title: c.title, line: c.start });
    }
}

// a whole-file pick covers its cases
for (const [key, p] of [...picks]) {
  if (p.title === null) continue;
  const whole = picks.get(`${p.cls}\0${p.file}\0`);
  if (whole) {
    for (const r of p.reasons) whole.reasons.add(r);
    picks.delete(key);
  }
}

// ---- report ----
const CLASS_ORDER = ['unit', 'int', 'e2e:mock', 'e2e:local'];
const sorted = [...picks.values()].sort(
  (a, b) =>
    CLASS_ORDER.indexOf(a.cls) - CLASS_ORDER.indexOf(b.cls) ||
    a.pkg.localeCompare(b.pkg) ||
    a.file.localeCompare(b.file) ||
    (a.title ?? '').localeCompare(b.title ?? ''),
);
const groups = new Map();
for (const p of sorted) {
  const k = `${p.cls}|${p.pkg}`;
  groups.set(k, [...(groups.get(k) ?? []), p]);
}
const light = [...new Set(branchAll.map(pkgOf).filter((p) => p !== '.'))].sort();

if (opt.format === 'jobs') {
  for (const [k, ps] of groups) {
    const whole = ps.filter((p) => p.title === null).map((p) => p.file);
    if (whole.length > 0) console.log(`${k}|${whole.join(' ')}`);
    for (const p of ps.filter((x) => x.title !== null)) console.log(`${k}|${p.file}::${p.title}`);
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
    const label = p.title === null ? p.file : `${p.file}::${p.title}${p.line ? ` (line ${p.line})` : ''}`;
    console.log(`  ${label}  [${[...p.reasons].sort().join('; ')}]`);
  }
}
for (const f of changed.filter((x) => isSource(x) && !covered.has(x))) console.log(`UNCOVERED: ${f}`);
for (const f of [...uncoveredE2e].sort()) console.log(`UNCOVERED: ${f}`);
for (const f of leftToCi) console.log(`LEFT TO CI: ${f} (config change)`);
console.log(`LIGHT: ${light.join(' ')}`);
