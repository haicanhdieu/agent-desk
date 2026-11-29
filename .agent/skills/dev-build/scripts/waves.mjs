#!/usr/bin/env node
// Computes the dev-build waves and each task's file ownership from a plan.
//
//   node waves.mjs <plan> --max <K> [--out <dir>]
//       Prints `WAVE <w>: Task <a> Task <b>` per wave, `K=<k>` and `OWNERSHIP: <path>`, and writes
//       ownership.json ({ "<t>": [paths and class tokens] }) to --out
//       (default: $(git rev-parse --git-path dev-build)/waves). Exit 1 with the graph errors on a plan defect.
//   node waves.mjs --serial <count>
//       No plan (issue body or bug run): one wave per task.
//
// Packing (dev-build-waves design, "Computing waves"): level = dev-plan wave. In a level, solo tasks
// (@deps, @migrations, @no-files) go first, each alone; the rest are packed greedily in task order
// into the current wave while their files and tokens stay disjoint, else they open the next wave. A task's
// files include the generated files its tokens stand for (GENERATED), in ownership.json and in packing.
// --max is printed back as K and does not change the waves. Plain Node, no dependencies.

import { spawnSync } from 'node:child_process';
import { mkdirSync, readFileSync, realpathSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { analyzeGraph, ownedPaths, parseTasks } from '../../dev-plan/scripts/dev-plan.mjs';

const SOLO = new Set(['@deps', '@migrations', '@no-files']);

/**
 * The committed generated files each class token stands for. The claiming task owns them in ownership.json (so
 * commit-task.sh lets it commit them) and in packing (so no parallel task that names one shares its wave).
 * dev-plan's ownedPaths stays as it is; only the build adds these.
 */
export const GENERATED = {
  '@routeTree': ['apps/web/src/app/routeTree.gen.ts'],
  '@migrations': ['packages/db/migrations/meta/'], // _journal.json and the *_snapshot.json files
  '@deps': ['pnpm-lock.yaml'],
};

/** ownedPaths(task) plus the generated files of its tokens (deduplicated, tokens kept). */
export function buildOwnership(own) {
  const files = [...own.files];
  for (const token of own.tokens) {
    for (const path of GENERATED[token] ?? []) if (!files.includes(path)) files.push(path);
  }
  return { files, tokens: [...own.tokens] };
}

function fail(message, code = 2) {
  console.error(`waves: ${message}`);
  process.exit(code);
}

function option(args, name) {
  const index = args.indexOf(name);
  if (index === -1) return undefined;
  const value = args[index + 1];
  if (value === undefined || value.startsWith('--')) fail(`${name} needs a value`);
  return value;
}

/** Packs tasks (with .level, .own) into waves of task ids. */
export function pack(tasks) {
  const waves = [];
  const levels = [...new Set(tasks.map((task) => task.level))].sort((a, b) => a - b);
  for (const level of levels) {
    const inLevel = tasks.filter((task) => task.level === level).sort((a, b) => a.id - b.id);
    const isSolo = (task) => task.own.tokens.some((token) => SOLO.has(token));
    for (const task of inLevel.filter(isSolo)) waves.push([task.id]);
    let current = null; // { ids, files, tokens }
    for (const task of inLevel.filter((candidate) => !isSolo(candidate))) {
      const fits =
        current !== null &&
        !task.own.files.some((file) => current.files.has(file)) &&
        !task.own.tokens.some((token) => current.tokens.has(token));
      if (!fits) {
        current = { ids: [], files: new Set(), tokens: new Set() };
        waves.push(current.ids);
      }
      current.ids.push(task.id);
      for (const file of task.own.files) current.files.add(file);
      for (const token of task.own.tokens) current.tokens.add(token);
    }
  }
  return waves;
}

const printWaves = (waves) =>
  waves.forEach((ids, index) => console.log(`WAVE ${index + 1}: ${ids.map((id) => `Task ${id}`).join(' ')}`));

function main(args) {
  const serial = option(args, '--serial');
  if (serial !== undefined) {
    const count = Number(serial);
    if (!Number.isInteger(count) || count < 1) fail('--serial needs a positive integer');
    printWaves(Array.from({ length: count }, (_, index) => [index + 1]));
    return;
  }
  const max = Number(option(args, '--max') ?? 1);
  if (!Number.isInteger(max) || max < 1) fail('--max needs a positive integer');
  const valueOptions = new Set(['--max', '--out', '--serial']);
  const [file] = args.filter((arg, i) => !arg.startsWith('--') && !valueOptions.has(args[i - 1]));
  if (!file) fail('usage: waves.mjs <plan> --max <K> [--out <dir>] | --serial <count>');
  let text;
  try {
    text = readFileSync(file, 'utf8');
  } catch {
    fail(`no such file: ${file}`);
  }
  const tasks = parseTasks(text);
  const { errors } = analyzeGraph(tasks);
  if (errors.length > 0) {
    for (const error of errors) console.log(`error: ${error}`);
    console.log(`waves: ${errors.length} error(s).`);
    process.exitCode = 1;
    return;
  }
  for (const task of tasks) {
    task.level = task.wave;
    task.own = buildOwnership(ownedPaths(task));
  }
  let out = option(args, '--out');
  if (!out) {
    const git = spawnSync('git', ['rev-parse', '--git-path', 'dev-build'], { encoding: 'utf8' });
    if (git.status !== 0) fail('not in a git repository; pass --out <dir>');
    out = join(resolve(git.stdout.trim()), 'waves');
  }
  mkdirSync(out, { recursive: true });
  const ownership = {};
  for (const task of tasks.slice().sort((a, b) => a.id - b.id)) {
    ownership[String(task.id)] = [...task.own.files, ...task.own.tokens];
  }
  const target = resolve(out, 'ownership.json');
  writeFileSync(target, `${JSON.stringify(ownership, null, 2)}\n`);
  printWaves(pack(tasks));
  console.log(`K=${max}`);
  console.log(`OWNERSHIP: ${target}`);
}

// Entry check on real paths: .claude/skills is a symlink to ../.agent/skills, and argv[1] keeps the symlink path.
const isEntry = () => {
  try {
    return Boolean(process.argv[1]) && realpathSync(process.argv[1]) === realpathSync(fileURLToPath(import.meta.url));
  } catch {
    return false;
  }
};
if (isEntry()) {
  main(process.argv.slice(2));
}
