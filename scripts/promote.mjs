// Promotes commits of `main` onto `stable` by cherry-picking them, so a release can hold some merged work and not the
// rest (docs/runbooks/releases.md). Every commit that lands on `stable` this way carries git's
// "(cherry picked from commit <sha>)" trailer, which is how a later promotion knows what is already there.
//
// Two ways to choose what goes:
//   --commit <sha>   every main commit up to and including <sha> that is not on stable yet
//   --prs <n,n,...>  only the squash commits of those PRs (subject ends with "(#n)"); "all" means every commit
//
// Rules it enforces:
//   - Commits are picked in main's order, and one already on stable is skipped.
//   - A database migration never lands without the earlier migrations of main: drizzle's migrator only applies a
//     migration newer than the last one applied, so a skipped older one would later be skipped for good.
//   - release-please's own release commits ("chore: release X.Y.Z") are never picked.
//   - A conflict stops the promotion and names the earlier main commits, not yet on stable, that touched those files.
//
// CLI: node scripts/promote.mjs (--commit <sha> | --prs <list>) [--main <ref>] [--stable <ref>] [--branch <name>]
//      [--report <file>] [--picks <file>]
// With --branch, it creates that branch from stable and cherry-picks onto it; without, it only prints the plan.
import { execFileSync } from 'node:child_process';
import { writeFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const MIGRATIONS = 'packages/db/migrations/';
const RELEASE_COMMIT = /^chore(\([^)]*\))?: release \d+\.\d+\.\d+/;
const TRAILER = /\(cherry picked from commit ([0-9a-f]{40})\)/g;
const PR_SUFFIX = /\(#(\d+)\)\s*$/;
const OPTIONS = ['--commit', '--prs', '--main', '--stable', '--branch', '--report', '--picks'];

export class PromoteError extends Error {}

function git(cwd, args, opts = {}) {
  return execFileSync('git', args, { cwd, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'], ...opts }).trim();
}

function nonEmpty(text) {
  return text.split('\n').filter(Boolean);
}

function tryGit(cwd, args) {
  try {
    git(cwd, args);
    return true;
  } catch {
    return false;
  }
}

/** Main commits after the point where stable and main last shared history, oldest first, with what they touch. */
export function mainCommits(cwd, mainRef, stableRef) {
  const base = git(cwd, ['merge-base', mainRef, stableRef]);
  const shas = nonEmpty(git(cwd, ['rev-list', '--reverse', '--first-parent', `${base}..${mainRef}`]));
  return shas.map((sha) => {
    const subject = git(cwd, ['log', '-1', '--format=%s', sha]);
    const files = nonEmpty(git(cwd, ['diff-tree', '--no-commit-id', '--name-only', '-r', '-m', '--first-parent', sha]));
    const pr = PR_SUFFIX.exec(subject);
    return {
      sha,
      subject,
      pr: pr ? Number(pr[1]) : null,
      files,
      migration: files.some((f) => f.startsWith(MIGRATIONS)),
      release: RELEASE_COMMIT.test(subject),
    };
  });
}

/** Main commits already on stable: every cherry-pick trailer on stable since the shared base. */
export function promotedShas(cwd, mainRef, stableRef) {
  const base = git(cwd, ['merge-base', mainRef, stableRef]);
  const bodies = git(cwd, ['log', '--format=%B', `${base}..${stableRef}`]);
  return new Set([...bodies.matchAll(TRAILER)].map((m) => m[1]));
}

/**
 * Works out which commits a promotion takes. `choice` is { commit: sha } or { prs: number[] | 'all' }.
 * Returns { picks, leftOut } and throws PromoteError when the choice breaks a rule.
 */
export function plan(commits, promoted, choice) {
  const open = commits.filter((c) => !promoted.has(c.sha) && !c.release);
  let picks;
  if (choice.commit) {
    const matches = commits.filter((c) => c.sha.startsWith(choice.commit));
    if (matches.length > 1) {
      throw new PromoteError(`${choice.commit} matches more than one commit: give more of the sha`);
    }
    if (!matches.length) throw new PromoteError(`${choice.commit} is not a commit of main since stable's base`);
    const at = commits.indexOf(matches[0]);
    const upTo = new Set(commits.slice(0, at + 1).map((c) => c.sha));
    picks = open.filter((c) => upTo.has(c.sha));
  } else if (choice.prs === 'all') {
    picks = open;
  } else {
    const wanted = new Set(choice.prs);
    const already = commits.filter((c) => c.pr !== null && wanted.has(c.pr) && promoted.has(c.sha));
    const missing = [...wanted].filter((n) => !commits.some((c) => c.pr === n));
    if (missing.length) {
      const names = missing.map((n) => `#${n}`).join(', ');
      throw new PromoteError(`no commit on main since stable's base for PR ${names}`);
    }
    picks = open.filter((c) => c.pr !== null && wanted.has(c.pr));
    if (!picks.length && already.length) throw new PromoteError('every chosen PR is already on stable');
  }
  if (!picks.length) throw new PromoteError('nothing to promote: everything chosen is already on stable');

  const pickSet = new Set(picks.map((c) => c.sha));
  const migrationAt = picks.filter((c) => c.migration).map((c) => commits.indexOf(c));
  const lastMigration = Math.max(...migrationAt, -1);
  if (lastMigration >= 0) {
    const needed = open.filter((c) => c.migration && !pickSet.has(c.sha) && commits.indexOf(c) < lastMigration);
    if (needed.length) {
      const list = needed.map(label).join('; ');
      throw new PromoteError(`a chosen migration needs these earlier commits with migrations too: ${list}`);
    }
  }
  const leftOut = open.filter((c) => !pickSet.has(c.sha));
  return { picks, leftOut };
}

export function label(c) {
  return `${c.sha.slice(0, 8)} ${c.subject}`;
}

/**
 * Creates `branch` from stable and cherry-picks the plan onto it. A pick that turns out empty (its change is already
 * on stable) is dropped. On a conflict it aborts and throws, naming the earlier open commits that touched those files.
 */
export function apply(cwd, stableRef, branch, picks, open) {
  git(cwd, ['switch', '--create', branch, stableRef]);
  const applied = [];
  const empty = [];
  for (const c of picks) {
    if (tryGit(cwd, ['cherry-pick', '-x', c.sha])) {
      applied.push(c);
      continue;
    }
    const conflicted = nonEmpty(git(cwd, ['diff', '--name-only', '--diff-filter=U']));
    if (!conflicted.length) {
      // Nothing to commit: the change is already on stable (for example a fix promoted on its own earlier).
      git(cwd, ['cherry-pick', '--skip']);
      empty.push(c);
      continue;
    }
    git(cwd, ['cherry-pick', '--abort']);
    const before = open.slice(0, open.indexOf(c));
    const related = before.filter((o) => !picks.includes(o) && o.files.some((f) => conflicted.includes(f)));
    const hint = related.length
      ? ` Earlier commits not on stable that touched those files: ${related.map(label).join('; ')}.`
      : '';
    throw new PromoteError(`${label(c)} conflicts on stable in ${conflicted.join(', ')}.${hint}`);
  }
  return { applied, empty };
}

export function report({ applied, empty, leftOut }) {
  const lines = ['## Promoted to stable', '', ...applied.map((c) => `- ${label(c)}`)];
  if (empty.length) lines.push('', '## Already on stable (dropped as empty)', '', ...empty.map((c) => `- ${label(c)}`));
  if (leftOut.length) lines.push('', '## Still only on main', '', ...leftOut.map((c) => `- ${label(c)}`));
  lines.push('', 'Merge this PR with **Rebase and merge**, so each commit keeps its own title in the changelog.');
  return lines.join('\n');
}

export function parseArgs(argv) {
  const out = { main: 'origin/main', stable: 'origin/stable' };
  for (let i = 0; i < argv.length; i += 1) {
    const key = argv[i];
    const value = argv[i + 1];
    if (!OPTIONS.includes(key) || value === undefined) {
      throw new PromoteError(`unknown or incomplete option: ${key}`);
    }
    out[key.slice(2)] = value;
    i += 1;
  }
  if (Boolean(out.commit) === Boolean(out.prs)) throw new PromoteError('give exactly one of --commit or --prs');
  if (out.commit && !/^[0-9a-f]{7,40}$/.test(out.commit)) throw new PromoteError('--commit must be a commit sha');
  if (out.prs) {
    const text = out.prs.trim().toLowerCase();
    if (text === 'all') {
      out.prs = 'all';
    } else {
      const parts = text.split(/[\s,]+/).filter(Boolean);
      const nums = parts.map((s) => s.replace(/^#/, ''));
      if (!nums.length || nums.some((s) => !/^\d+$/.test(s))) {
        throw new PromoteError('--prs must be PR numbers separated by commas, or "all"');
      }
      out.prs = nums.map(Number);
    }
  }
  return out;
}

export function run(cwd, argv) {
  const args = parseArgs(argv);
  const commits = mainCommits(cwd, args.main, args.stable);
  const promoted = promotedShas(cwd, args.main, args.stable);
  const choice = args.commit ? { commit: args.commit } : { prs: args.prs };
  const { picks, leftOut } = plan(commits, promoted, choice);
  if (!args.branch) return { picks, leftOut, applied: [], empty: [] };
  const open = commits.filter((c) => !promoted.has(c.sha) && !c.release);
  const { applied, empty } = apply(cwd, args.stable, args.branch, picks, open);
  if (!applied.length) throw new PromoteError('every chosen change is already on stable');
  const result = { picks, leftOut, applied, empty };
  if (args.report) writeFileSync(args.report, report(result));
  if (args.picks) {
    const shas = applied.map((c) => c.sha);
    writeFileSync(args.picks, `${shas.join('\n')}\n`);
  }
  return result;
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  try {
    const { picks, leftOut, applied } = run(process.cwd(), process.argv.slice(2));
    for (const c of applied.length ? applied : picks) console.log(`pick ${label(c)}`);
    for (const c of leftOut) console.log(`left ${label(c)}`);
  } catch (err) {
    if (!(err instanceof PromoteError)) throw err;
    console.error(`promote: ${err.message}`);
    process.exit(1);
  }
}
