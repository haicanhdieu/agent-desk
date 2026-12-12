#!/usr/bin/env node
// "Next stories": the next version of UI files, drawn in apps/web/design/next-stories/<slug>/ without touching the
// product. This script does every copy, import rewrite and move, so no agent retypes a file.
//
//   init <slug> --spec <path>          Create the folder and its manifest.json, based on HEAD.
//   chain <slug> <story> <file>...     Clone the story and every file between it and each <file> (plus sibling CSS).
//   clone <slug> <file>...             Clone single files.
//   add <slug> <product path>          Register a file that does not exist yet (you then write its next version).
//   remove <slug> <product path>       Register the deletion of a product file.
//   verify <slug> [--baseline] [--static]
//                                      --baseline: every clone equals the product apart from the recorded rewrites.
//                                      Without it: retarget imports and titles first. Then typecheck, lint and the
//                                      render/axe smoke run (--static skips those three).
//   urls <slug> --port <n>             One Storybook link per next story.
//   diff <slug>                        The design change: baseline against the next version.
//   files <slug>                       The plan "**Files:**" lines of the promote task.
//   status <slug>                      Which product files changed since init.
//   promote <slug> [--finish]          Move the next version into the product (three-way merge where the product
//                                      changed) and delete the folder. --finish after conflicts are resolved.
//
// Paths are repo-relative product paths under apps/web/src. Run it from inside the worktree. It needs git and the
// repo's own `typescript`. Exit 0 ok, 1 technical, 2 usage, 3 mismatch or conflict.
import { execFileSync, spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { tmpdir } from 'node:os';
import { dirname, join, posix } from 'node:path';
import { pathToFileURL } from 'node:url';

const ts = createRequire(import.meta.url)('typescript');
const WEB = 'apps/web';
const SRC = `${WEB}/src`;
const HOME = `${WEB}/design/next-stories`;
const STORY_IDS = `${SRC}/screens/storyIds.ts`;
const SLUG_RE = /^[a-z0-9]+(-[a-z0-9]+){0,4}$/;
const TITLE_RE = /(\btitle:\s*['"])((?:Foundations|Primitives|Components|Screens)\/[^'"]*)/;
const EXTENSIONS = ['', '.ts', '.tsx', '/index.ts', '/index.tsx'];

class Fail extends Error {
  constructor(message, code = 2) {
    super(message);
    this.code = code;
  }
}

const git = (args, options = {}) => execFileSync('git', args, { cwd: root, encoding: 'utf8', ...options });
let root = '';

const abs = (path) => join(root, path);
const read = (path) => readFileSync(abs(path), 'utf8');
const exists = (path) => existsSync(abs(path));
const write = (path, text) => {
  mkdirSync(dirname(abs(path)), { recursive: true });
  writeFileSync(abs(path), text);
};
const blobOf = (path) => git(['hash-object', '--', path]).trim();
const isCode = (path) => /\.tsx?$/.test(path);

const folder = (slug) => `${HOME}/${slug}`;
const nextOf = (slug, product) => `${folder(slug)}/src/${posix.relative(SRC, product)}`;

function load(slug) {
  const file = `${folder(slug)}/manifest.json`;
  if (!exists(file)) throw new Fail(`no manifest at ${file}: run init first`);
  return JSON.parse(read(file));
}

function save(manifest) {
  manifest.files.sort((a, b) => (a.product < b.product ? -1 : a.product > b.product ? 1 : 0));
  write(`${folder(manifest.slug)}/manifest.json`, `${JSON.stringify(manifest, null, 2)}\n`);
}

function productPath(path) {
  const clean = posix.normalize(path ?? '');
  if (!clean.startsWith(`${SRC}/`)) throw new Fail(`not a file under ${SRC}: ${path}`);
  return clean;
}

const parse = (path, text) =>
  ts.createSourceFile(
    path,
    text,
    ts.ScriptTarget.Latest,
    true,
    path.endsWith('.ts') ? ts.ScriptKind.TS : ts.ScriptKind.TSX,
  );

/** Every module specifier of import, export-from and import(), as { text, start, end, node }. */
function specifiers(path, text) {
  if (!isCode(path)) return [];
  const found = [];
  const visit = (node) => {
    let literal;
    if (ts.isImportDeclaration(node) || ts.isExportDeclaration(node)) literal = node.moduleSpecifier;
    else if (ts.isCallExpression(node) && node.expression.kind === ts.SyntaxKind.ImportKeyword)
      literal = node.arguments[0];
    if (literal && ts.isStringLiteral(literal))
      found.push({ text: literal.text, start: literal.getStart() + 1, end: literal.getEnd() - 1, node });
    ts.forEachChild(node, visit);
  };
  visit(parse(path, text));
  return found;
}

/** Replace specifiers by `change(text) ?? text`, from the end so positions hold. */
function replaceSpecifiers(path, text, change) {
  let out = text;
  for (const s of specifiers(path, text).reverse()) {
    const to = change(s.text);
    if (to !== undefined && to !== s.text) out = out.slice(0, s.start) + to + out.slice(s.end);
  }
  return out;
}

const bare = (spec) => !spec.startsWith('.') && !spec.startsWith('@/');
const splitQuery = (spec) => {
  const at = spec.indexOf('?');
  return at < 0 ? [spec, ''] : [spec.slice(0, at), spec.slice(at)];
};

/** The product file a specifier written in (the product position) `from` means, or undefined. */
function resolveSpec(from, spec, known = () => false) {
  if (bare(spec)) return undefined;
  const [path] = splitQuery(spec);
  const base = path.startsWith('@/') ? `${SRC}/${path.slice(2)}` : posix.join(posix.dirname(from), path);
  return EXTENSIONS.map((ext) => base + ext).find(
    (candidate) => posix.extname(candidate) !== '' && (exists(candidate) || known(candidate)),
  );
}

/** `target` as written from `from`, keeping the shape of `original` (folder import, extension, query). */
function specFor(target, original, from, alias) {
  const [path, query] = splitQuery(original);
  let out = isCode(target) ? target.replace(/\.tsx?$/, '') : target;
  if (/\/index\.tsx?$/.test(target) && !/(^|\/)index$/.test(path)) out = posix.dirname(out);
  if (alias) return `@/${posix.relative(SRC, out)}${query}`;
  const relative = posix.relative(posix.dirname(from), out);
  return `${relative.startsWith('.') ? relative : `./${relative}`}${query}`;
}

/** Point every next file's imports at the clones that exist, and everything else at the product. */
function retarget(manifest) {
  const local = new Map(manifest.files.filter((f) => f.op !== 'remove').map((f) => [f.product, f]));
  for (const entry of local.values()) {
    const path = nextOf(manifest.slug, entry.product);
    if (!exists(path)) continue;
    const text = read(path);
    const changed = replaceSpecifiers(entry.product, text, (spec) => {
      const target = resolveSpec(entry.product, spec, (candidate) => local.has(candidate));
      if (!target) return undefined;
      let to = spec;
      if (local.has(target)) {
        const logical = spec.startsWith('.') && resolveSpec(entry.product, spec) === target;
        if (!logical) to = specFor(target, spec, entry.product, false);
      } else if (spec.startsWith('.')) to = specFor(target, spec, entry.product, true);
      if (to !== spec) record(entry, spec, to);
      return to;
    });
    if (changed !== text) write(path, changed);
  }
}

/** Remember original -> current, so the rewrite can be replayed (verify) and undone (promote). */
function record(entry, from, to) {
  const earlier = entry.rewrites.find((r) => r.to === from);
  if (!earlier) entry.rewrites.push({ from, to });
  else if (earlier.from === to) entry.rewrites.splice(entry.rewrites.indexOf(earlier), 1);
  else earlier.to = to;
}

const titlePrefix = (slug) => `Next/${slug}/`;
const retitle = (text, slug) => text.replace(TITLE_RE, (_, head, title) => `${head}${titlePrefix(slug)}${title}`);
const isStory = (path) => path.endsWith('.stories.tsx');

function cloneFiles(manifest, paths) {
  for (const product of paths) {
    if (manifest.files.some((f) => f.product === product)) continue;
    if (!exists(product)) throw new Fail(`no such product file: ${product}`);
    const baseBlob = git(['rev-parse', `${manifest.base}:${product}`]).trim();
    if (blobOf(product) !== baseBlob)
      throw new Fail(`${product} differs from ${manifest.base}: clone from a clean tree`);
    const entry = { op: 'clone', product, baseBlob, rewrites: [] };
    let text = read(product);
    if (isStory(product)) {
      text = retitle(text, manifest.slug);
      entry.title = true;
    }
    write(nextOf(manifest.slug, product), text);
    manifest.files.push(entry);
    const css = product.replace(/\.tsx?$/, '.module.css');
    if (css !== product && exists(css)) cloneFiles(manifest, [css]);
  }
  retarget(manifest);
}

/** Names a module exports, following `export *`. */
function exportNames(file, seen = new Set()) {
  if (seen.has(file) || !isCode(file)) return new Set();
  seen.add(file);
  const names = new Set();
  for (const statement of parse(file, read(file)).statements) {
    const exported = statement.modifiers?.some((m) => m.kind === ts.SyntaxKind.ExportKeyword);
    if (ts.isExportDeclaration(statement)) {
      if (statement.exportClause && ts.isNamedExports(statement.exportClause))
        for (const e of statement.exportClause.elements) names.add(e.name.text);
      else if (statement.moduleSpecifier) {
        const target = resolveSpec(file, statement.moduleSpecifier.text);
        if (target) for (const n of exportNames(target, seen)) names.add(n);
      }
    } else if (exported && ts.isVariableStatement(statement)) {
      for (const d of statement.declarationList.declarations) if (ts.isIdentifier(d.name)) names.add(d.name.text);
    } else if (exported && statement.name) names.add(statement.name.text);
  }
  return names;
}

const isBarrel = (file) =>
  /\/index\.tsx?$/.test(file) &&
  parse(file, read(file)).statements.every((s) => ts.isExportDeclaration(s) && s.moduleSpecifier);

/** The file behind `name` of a barrel, and the barrels passed on the way. */
function throughBarrel(file, name, barrels = []) {
  if (!isBarrel(file)) return { file, barrels };
  for (const statement of parse(file, read(file)).statements) {
    const target = resolveSpec(file, statement.moduleSpecifier.text);
    if (!target) continue;
    const clause = statement.exportClause;
    if (clause && ts.isNamedExports(clause)) {
      const element = clause.elements.find((e) => e.name.text === name);
      if (element) return throughBarrel(target, (element.propertyName ?? element.name).text, [...barrels, file]);
    } else if (!clause && exportNames(target).has(name)) return throughBarrel(target, name, [...barrels, file]);
  }
  return { file, barrels };
}

/** What `file` uses: [{ to, barrels }]. A named import through a barrel leads only to the file that has the name. */
function edges(file) {
  if (!isCode(file)) return [];
  const out = [];
  for (const { text, node } of specifiers(file, read(file))) {
    const target = resolveSpec(file, text);
    if (!target) continue;
    if (ts.isImportDeclaration(node) && node.importClause?.isTypeOnly) continue;
    const bindings = ts.isImportDeclaration(node) ? node.importClause?.namedBindings : undefined;
    if (bindings && ts.isNamedImports(bindings) && isBarrel(target)) {
      for (const e of bindings.elements) {
        if (e.isTypeOnly) continue;
        const found = throughBarrel(target, (e.propertyName ?? e.name).text);
        out.push({ to: found.file, barrels: found.barrels });
      }
    } else out.push({ to: target, barrels: [] });
  }
  return out;
}

/** Every file on an import path from `story` to `target`, barrels included. Empty when there is none. */
function between(story, target) {
  const memo = new Map();
  const files = new Set();
  const reaches = (file) => {
    if (memo.has(file)) return memo.get(file);
    memo.set(file, false);
    let hit = file === target;
    for (const { to, barrels } of edges(file)) {
      if (barrels.includes(target) || reaches(to)) {
        hit = true;
        for (const barrel of barrels) files.add(barrel);
      }
    }
    if (hit) files.add(file);
    memo.set(file, hit);
    return hit;
  };
  return reaches(story) ? [...files].sort() : [];
}

function listFiles(dir) {
  if (!exists(dir)) return [];
  return readdirSync(abs(dir), { withFileTypes: true }).flatMap((d) =>
    d.isDirectory() ? listFiles(`${dir}/${d.name}`) : [`${dir}/${d.name}`],
  );
}

/** The base content with the recorded rewrites and title applied: what an untouched clone must be. */
function derived(manifest, entry) {
  let text = git(['show', `${manifest.base}:${entry.product}`]);
  if (entry.title) text = retitle(text, manifest.slug);
  return replaceSpecifiers(entry.product, text, (spec) => entry.rewrites.find((r) => r.from === spec)?.to);
}

/** The next version written as product code. */
function toProduct(manifest, entry) {
  const text = read(nextOf(manifest.slug, entry.product));
  const back = replaceSpecifiers(entry.product, text, (spec) => entry.rewrites?.find((r) => r.to === spec)?.from);
  return isStory(entry.product) ? back.split(titlePrefix(manifest.slug)).join('') : back;
}

function tool(args, env = {}) {
  const r = spawnSync('pnpm', ['--filter', '@agentdesk/web', 'exec', ...args], {
    cwd: root,
    stdio: 'inherit',
    env: { ...process.env, ...env },
  });
  if (r.status !== 0) throw new Fail(`failed: ${args.join(' ')}`, 3);
}

function verify(manifest, baseline, skipTools) {
  const bad = [];
  if (!baseline) {
    for (const entry of manifest.files.filter((f) => f.op === 'add' && isStory(f.product))) {
      const path = nextOf(manifest.slug, entry.product);
      if (exists(path) && !read(path).includes(titlePrefix(manifest.slug)))
        write(path, retitle(read(path), manifest.slug));
    }
    retarget(manifest);
    save(manifest);
  }
  const expected = new Set();
  for (const entry of manifest.files) {
    if (entry.op === 'remove') continue;
    const path = nextOf(manifest.slug, entry.product);
    expected.add(path);
    if (!exists(path)) bad.push(`MISSING=${entry.product}`);
    else if (baseline && entry.op === 'clone' && read(path) !== derived(manifest, entry))
      bad.push(`MISMATCH=${entry.product}`);
  }
  for (const path of listFiles(`${folder(manifest.slug)}/src`))
    if (!expected.has(path)) bad.push(`UNREGISTERED=${path}`);
  if (bad.length) throw new Fail(bad.join('\n'), 3);
  if (!skipTools) {
    tool(['tsc', '-p', 'design/next-stories/tsconfig.json']);
    tool(['eslint', `design/next-stories/${manifest.slug}`]);
    tool(['vitest', 'run', '--config', 'design/next-stories/vitest.config.ts'], { NEXT_STORIES_SLUG: manifest.slug });
  }
  console.log(
    `CHECK=${baseline ? 'baseline' : 'next'} clean, ${manifest.files.length} files${skipTools ? ' (static only)' : ''}`,
  );
}

/** Exported story names of a story file's text. */
function storyExports(path, text) {
  return parse(path, text)
    .statements.filter(
      (s) => ts.isVariableStatement(s) && s.modifiers?.some((m) => m.kind === ts.SyntaxKind.ExportKeyword),
    )
    .flatMap((s) => s.declarationList.declarations.map((d) => d.name.getText()))
    .filter((name) => /^[A-Z]/.test(name));
}

/** Screen story exports this change adds: they have no board, so coverage.test.ts needs them in screenStories. */
function newScreenStories(manifest) {
  const out = [];
  for (const entry of manifest.files) {
    if (entry.op === 'remove' || !/\/screens\/[^/]+\.stories\.tsx$/.test(entry.product)) continue;
    const text = toProduct(manifest, entry);
    const before =
      entry.op === 'clone' ? storyExports(entry.product, git(['show', `${manifest.base}:${entry.product}`])) : [];
    const title = text.match(TITLE_RE)?.[2];
    const group = posix.basename(entry.product, '.stories.tsx');
    for (const name of storyExports(entry.product, text))
      if (title && !before.includes(name)) out.push({ key: `${group}.${name}`, title, name });
  }
  return out;
}

function register(stories) {
  if (!stories.length) return;
  const text = read(STORY_IDS);
  const match = text.match(/export const screenStories = \{([\s\S]*?)\}( as const)/);
  if (!match) throw new Fail(`no screenStories object in ${STORY_IDS}`, 1);
  const lines = stories
    .filter((s) => !match[1].includes(`'${s.key}'`))
    .map((s) => `  '${s.key}': { title: '${s.title.replace(/'/g, "\\'")}', exportName: '${s.name}' },`);
  if (!lines.length) return;
  const body = [match[1].trim() && `  ${match[1].trim()}`, ...lines].filter(Boolean).join('\n');
  write(
    STORY_IDS,
    text.replace(match[0], () => `export const screenStories = {\n${body}\n}${match[2]}`),
  );
}

/** Three-way merge into the product file. Returns false when it left conflict markers. */
function merge(product, base, next) {
  const dir = mkdtempSync(join(tmpdir(), 'next-merge-'));
  try {
    writeFileSync(join(dir, 'base'), base);
    writeFileSync(join(dir, 'next'), next);
    const r = spawnSync(
      'git',
      ['merge-file', '-p', '--diff3', '-L', 'main', '-L', 'base', '-L', 'next', abs(product), 'base', 'next'],
      { cwd: dir, encoding: 'utf8' },
    );
    if (r.status === null || r.status < 0 || r.status > 127) throw new Fail(`git merge-file failed: ${r.stderr}`, 1);
    write(product, r.stdout);
    return r.status === 0;
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

function finish(manifest) {
  git(['rm', '-r', '-q', '-f', '--ignore-unmatch', '--', folder(manifest.slug)]);
  rmSync(abs(folder(manifest.slug)), { recursive: true, force: true });
  console.log(`PROMOTED=${manifest.files.length}`);
}

function promote(manifest, resume) {
  if (resume) {
    if (!manifest.promoting) throw new Fail('nothing to finish: run promote first');
    const marked = manifest.files
      .map((f) => f.product)
      .filter((p) => exists(p) && /^(<{7}|>{7}|\|{7})( |$)/m.test(read(p)));
    if (marked.length) throw new Fail(marked.map((p) => `CONFLICT=${p}`).join('\n'), 3);
    return finish(manifest);
  }
  if (manifest.promoting) throw new Fail('promote already ran: resolve the conflicts, then promote --finish');
  const stories = newScreenStories(manifest);
  const conflicts = [];
  for (const entry of manifest.files) {
    const { op, product } = entry;
    const unchanged = exists(product) && blobOf(product) === entry.baseBlob;
    if (op === 'remove') {
      if (unchanged) rmSync(abs(product));
      else if (exists(product)) conflicts.push(product);
      continue;
    }
    const next = toProduct(manifest, entry);
    if (op === 'add') {
      if (!exists(product)) write(product, next);
      else if (read(product) !== next && !merge(product, '', next)) conflicts.push(product);
    } else if (unchanged) write(product, next);
    else if (!exists(product)) {
      write(product, next);
      conflicts.push(product);
    } else if (!merge(product, git(['show', `${manifest.base}:${product}`]), next)) conflicts.push(product);
  }
  register(stories);
  if (conflicts.length) {
    manifest.promoting = true;
    save(manifest);
    throw new Fail(conflicts.map((p) => `CONFLICT=${p}`).join('\n'), 3);
  }
  return finish(manifest);
}

async function urls(manifest, port) {
  if (!/^\d+$/.test(port ?? '')) throw new Fail('urls needs --port <n>');
  const require = createRequire(abs(`${WEB}/package.json`));
  const { toId, storyNameFromExport } = await import(pathToFileURL(require.resolve('storybook/internal/csf')).href);
  for (const entry of manifest.files.filter((f) => f.op !== 'remove' && isStory(f.product))) {
    const text = read(nextOf(manifest.slug, entry.product));
    const title = text.match(new RegExp(`\\btitle:\\s*['"](${titlePrefix(manifest.slug)}[^'"]*)`))?.[1];
    if (!title) continue;
    for (const name of storyExports(entry.product, text))
      console.log(`${title}#${name} http://localhost:${port}/?path=/story/${toId(title, storyNameFromExport(name))}`);
  }
}

function diff(manifest) {
  const dir = mkdtempSync(join(tmpdir(), 'next-diff-'));
  try {
    for (const entry of manifest.files) {
      const before = entry.op === 'add' ? '' : derived(manifest, entry);
      const after = entry.op === 'remove' ? '' : read(nextOf(manifest.slug, entry.product));
      if (before === after) continue;
      const name = posix.relative(SRC, entry.product);
      for (const [side, text] of [
        ['baseline', before],
        ['next', after],
      ]) {
        mkdirSync(dirname(join(dir, side, name)), { recursive: true });
        writeFileSync(join(dir, side, name), text);
      }
    }
    if (!existsSync(join(dir, 'next'))) return console.log('no design change yet');
    const r = spawnSync('git', ['diff', '--no-index', '--stat', '--patch', 'baseline', 'next'], {
      cwd: dir,
      encoding: 'utf8',
      maxBuffer: 64 * 1024 * 1024,
    });
    process.stdout.write(r.stdout);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

async function main(argv) {
  const flags = {};
  const args = [];
  for (let i = 0; i < argv.length; i++) {
    if (argv[i] === '--spec' || argv[i] === '--port') flags[argv[i].slice(2)] = argv[++i];
    else if (argv[i].startsWith('--')) flags[argv[i].slice(2)] = true;
    else args.push(argv[i]);
  }
  const [command, slug, ...paths] = args;
  if (!command || !SLUG_RE.test(slug ?? '')) throw new Fail('usage: next-stories.mjs <command> <slug> [...]');
  root = execFileSync('git', ['rev-parse', '--show-toplevel'], { encoding: 'utf8' }).trim();

  if (command === 'init') {
    if (exists(`${folder(slug)}/manifest.json`)) throw new Fail(`${folder(slug)} already exists`);
    if (typeof flags.spec !== 'string') throw new Fail('init needs --spec <path>');
    save({ slug, spec: flags.spec, base: git(['rev-parse', 'HEAD']).trim(), files: [] });
    return console.log(`FOLDER=${folder(slug)}`);
  }

  const manifest = load(slug);
  switch (command) {
    case 'chain': {
      const [story, ...targets] = paths.map(productPath);
      if (!targets.length) throw new Fail('chain needs a story file and at least one changed file');
      const files = targets.flatMap((target) => {
        const chain = between(story, target);
        if (!chain.length) throw new Fail(`${story} does not import ${target}`);
        return chain;
      });
      cloneFiles(manifest, [...new Set(files)]);
      break;
    }
    case 'clone':
      cloneFiles(manifest, paths.map(productPath));
      break;
    case 'add': {
      const product = productPath(paths[0]);
      if (exists(product)) throw new Fail(`${product} exists: clone it instead`);
      if (!manifest.files.some((f) => f.product === product)) manifest.files.push({ op: 'add', product, rewrites: [] });
      mkdirSync(dirname(abs(nextOf(slug, product))), { recursive: true });
      retarget(manifest);
      console.log(`WRITE=${nextOf(slug, product)}`);
      break;
    }
    case 'remove': {
      const product = productPath(paths[0]);
      if (!exists(product)) throw new Fail(`no such product file: ${product}`);
      manifest.files = manifest.files.filter((f) => f.product !== product);
      manifest.files.push({
        op: 'remove',
        product,
        baseBlob: git(['rev-parse', `${manifest.base}:${product}`]).trim(),
      });
      rmSync(abs(nextOf(slug, product)), { force: true });
      retarget(manifest);
      break;
    }
    case 'verify':
      return verify(manifest, Boolean(flags.baseline), Boolean(flags.static));
    case 'urls':
      return urls(manifest, flags.port);
    case 'diff':
      return diff(manifest);
    case 'files': {
      const verb = { clone: 'Modify', add: 'Create', remove: 'Delete' };
      for (const f of manifest.files) console.log(`- ${verb[f.op]}: \`${f.product}\``);
      if (newScreenStories(manifest).length) console.log(`- Modify: \`${STORY_IDS}\``);
      return console.log(`- Delete: \`${folder(slug)}/\``);
    }
    case 'status':
      for (const f of manifest.files) {
        const moved = f.op === 'add' ? exists(f.product) : !exists(f.product) || blobOf(f.product) !== f.baseBlob;
        console.log(`${f.op} ${f.product} product-moved: ${moved ? 'yes' : 'no'}`);
      }
      return undefined;
    case 'promote':
      return promote(manifest, Boolean(flags.finish));
    default:
      throw new Fail(`unknown command: ${command}`);
  }
  save(manifest);
  console.log(`FILES=${manifest.files.length}`);
  return undefined;
}

try {
  await main(process.argv.slice(2));
} catch (error) {
  console.error(error.message);
  process.exit(error instanceof Fail ? error.code : 1);
}
