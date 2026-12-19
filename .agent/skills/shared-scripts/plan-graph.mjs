// The plan's task graph: parse "### Task N" blocks, what each task owns, and the waves they build in.
// Shared by dev-plan (its `graph` and `check` commands) and dev-build (waves.mjs).

/** Parse `### Task N: title` blocks with their "**Depends on:**" line and the files they touch. */
export function parseTasks(text) {
  const tasks = [];
  let current = null;
  let inFence = false;
  for (const line of text.split('\n')) {
    if (/^\s*(```|~~~)/.test(line)) inFence = !inFence;
    if (inFence) continue;
    const heading = line.match(/^### Task (\d+): (.+?)\s*$/);
    if (heading) {
      current = { id: Number(heading[1]), title: heading[2], dependsOn: null, files: new Set(), added: new Set() };
      tasks.push(current);
      continue;
    }
    if (/^#{1,2} /.test(line)) current = null;
    if (!current) continue;
    const depends = line.match(/^\*\*Depends on:\*\*\s*(.*)$/);
    if (depends) {
      const value = depends[1].trim();
      const listed = [...value.matchAll(/Task (\d+)/g)].map((match) => Number(match[1]));
      // Anything left over ("Task 1, 2", "the API task") would be dropped silently, so it is an error.
      const leftover = value.replace(/Task \d+/g, '').replace(/\band\b|[,\s.]/g, '');
      if (/^none\.?$/i.test(value)) current.dependsOn = [];
      else current.dependsOn = listed.length > 0 && leftover === '' ? listed : null;
      continue;
    }
    const listing = line.match(/^\s*- (Create|Modify|Test|Delete):/);
    if (listing) {
      for (const match of line.matchAll(/`([^`]+)`/g)) {
        const path = match[1].replace(/:\d+(-\d+)?$/, '');
        if (!path.includes('/') && !path.includes('.')) continue;
        current.files.add(path);
        // Creating or deleting a file changes generated or index files; modifying one does not.
        if (listing[1] === 'Create' || listing[1] === 'Delete') current.added.add(path);
      }
    }
  }
  return tasks;
}

const TOKEN_RULES = [
  ['@deps', (path) => /(^|\/)(package\.json|pnpm-lock\.yaml|pnpm-workspace\.yaml)$/.test(path), false],
  ['@migrations', (path) => path.startsWith('packages/db/migrations/'), false],
  [
    '@routeTree',
    (path, task) =>
      task.added?.has(path) &&
      path.startsWith('apps/web/src/app/routes/') &&
      !/\.(test|stories)\.[cm]?[jt]sx?$/.test(path),
    true,
  ],
  [
    '@storybook-registry',
    (path) => ['apps/web/src/screens/storyIds.ts', 'apps/web/scripts/parity.mjs'].includes(path),
    true,
  ],
];

/** Tokens that two parallel tasks may not share (the rest are packed into separate waves, or only warned about). */
const EXCLUSIVE_TOKENS = new Set(['@deps', '@migrations']);

/**
 * What a task owns: its listed files, the snapshot file of each listed test, and class tokens for
 * areas that share generated or index files (see the dev-build-waves design, "Computing waves").
 */
export function ownedPaths(task) {
  const files = new Set(task.files);
  for (const path of task.files) {
    const test = path.match(/^(.*\/)?([^/]+\.test\.[cm]?[jt]sx?)$/);
    if (test) files.add(`${test[1] ?? ''}__snapshots__/${test[2]}.snap`);
  }
  const tokens = [];
  for (const [token, claims] of TOKEN_RULES) {
    if ([...task.files].some((path) => claims(path, task))) tokens.push(token);
  }
  if (task.files.size === 0) tokens.push('@no-files');
  return { files: [...files], tokens };
}

/** Errors, warnings and the wave of every task. Wave 1 depends on nothing; wave n on something in wave n-1. */
export function analyzeGraph(tasks) {
  const errors = [];
  const warnings = [];
  const byId = new Map();
  for (const task of tasks) {
    if (byId.has(task.id)) errors.push(`Task ${task.id} is defined twice`);
    byId.set(task.id, task);
  }
  if (tasks.length === 0) errors.push('no "### Task N: <title>" heading found');
  for (const task of tasks) {
    if (task.dependsOn === null) {
      errors.push(`Task ${task.id} has no "**Depends on:** none" or "**Depends on:** Task <n>, ..." line`);
      task.dependsOn = [];
    }
    for (const dep of task.dependsOn) {
      if (dep === task.id) errors.push(`Task ${task.id} depends on itself`);
      else if (!byId.has(dep)) errors.push(`Task ${task.id} depends on Task ${dep}, which does not exist`);
    }
    task.dependsOn = [...new Set(task.dependsOn)]
      .filter((dep) => dep !== task.id && byId.has(dep))
      .sort((a, b) => a - b);
    if (task.files.size === 0)
      warnings.push(`Task ${task.id} lists no files under "**Files:**", so overlap cannot be checked`);
  }

  // Everything a task needs, directly or not. A task found on its own path is a cycle.
  const ancestors = new Map();
  const visiting = new Set();
  let cyclic = false;
  const collect = (id) => {
    if (ancestors.has(id)) return ancestors.get(id);
    if (visiting.has(id)) {
      cyclic = true;
      return new Set();
    }
    visiting.add(id);
    const all = new Set();
    for (const dep of byId.get(id).dependsOn) {
      all.add(dep);
      for (const further of collect(dep)) all.add(further);
    }
    visiting.delete(id);
    ancestors.set(id, all);
    return all;
  };
  for (const task of tasks) collect(task.id);
  if (cyclic) {
    errors.push('the dependencies form a cycle');
    return { errors, warnings, waves: [] };
  }

  const wave = new Map();
  const waveOf = (id) => {
    if (!wave.has(id)) wave.set(id, 1 + Math.max(0, ...byId.get(id).dependsOn.map(waveOf)));
    return wave.get(id);
  };
  for (const task of tasks) task.wave = waveOf(task.id);

  // Two tasks with no path between them may be built at the same time, so they must not share a file.
  for (let i = 0; i < tasks.length; i += 1) {
    for (let j = i + 1; j < tasks.length; j += 1) {
      const a = tasks[i];
      const b = tasks[j];
      if (ancestors.get(a.id).has(b.id) || ancestors.get(b.id).has(a.id)) continue;
      const ownA = ownedPaths(a);
      const ownB = ownedPaths(b);
      const shared = ownA.files.filter((file) => ownB.files.includes(file));
      const sharedTokens = ownA.tokens.filter((token) => token !== '@no-files' && ownB.tokens.includes(token));
      for (const token of sharedTokens) {
        const message = `Task ${a.id} and Task ${b.id} can run in parallel but both claim ${token}`;
        if (EXCLUSIVE_TOKENS.has(token)) {
          errors.push(`${message}: make one depend on the other`);
        } else {
          warnings.push(`${message}: they will be built in separate waves`);
        }
      }
      if (shared.length > 0) {
        errors.push(
          `Task ${a.id} and Task ${b.id} can run in parallel but both touch ${shared.join(', ')}: ` +
            'make one depend on the other, or move that change into one task',
        );
      }
    }
  }

  const waves = [];
  for (const task of tasks) (waves[task.wave - 1] ??= []).push(task.id);
  if (tasks.length > 2 && waves.every((ids) => ids.length === 1)) {
    warnings.push(
      'every task waits for the one before it: nothing can be built in parallel. Check each dependency is real',
    );
  }
  return { errors, warnings, waves };
}
