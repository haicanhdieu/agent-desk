import { execFile } from 'node:child_process';
import { lstat, mkdir, mkdtemp, rm, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { PluginError, isSkillLinkTarget } from '@agentdesk/plugin-sdk';

/** Runs `git <args>` in `cwd` with exactly `env`. Resolves with stdout; rejects with the process's stderr as `stderr`. */
export type GitRunner = (
  args: readonly string[],
  opts: { cwd: string; env: Record<string, string> },
) => Promise<string>;

/** One path of a commit: a regular file, a symlink (git mode 120000) to a relative target, or a path to remove. */
export type GitChange =
  /** `create`: the file must not exist yet; a file already there (taken since the caller looked) is a conflict. */
  | { path: string; content: string; symlink?: false; create?: true }
  | { path: string; symlink: true; target: string }
  | { path: string; remove: true };

const GIT_TIMEOUT_MS = 60_000;
/** The only environment git inherits besides its own settings: where its TLS trust and proxy come from. */
const NETWORK_ENV = [
  'GIT_SSL_CAINFO',
  'GIT_SSL_CAPATH',
  'SSL_CERT_FILE',
  'SSL_CERT_DIR',
  'HTTPS_PROXY',
  'https_proxy',
  'HTTP_PROXY',
  'http_proxy',
  'ALL_PROXY',
  'all_proxy',
  'NO_PROXY',
  'no_proxy',
] as const;
const MAX_OUTPUT = 1024 * 1024;
const PATH_SEGMENT = /^[A-Za-z0-9._-]+$/;
/** The commit author. A bot identity: the person behind the change is in the commit message and the audit log. */
const IDENTITY = ['-c', 'user.name=Agent Desk', '-c', 'user.email=agent-desk@users.noreply.invalid'] as const;

export const execGit: GitRunner = (args, { cwd, env }) =>
  new Promise((resolve, reject) => {
    execFile('git', [...args], { cwd, env, timeout: GIT_TIMEOUT_MS, maxBuffer: MAX_OUTPUT }, (err, stdout, stderr) => {
      if (err) reject(Object.assign(new Error('git failed'), { stderr: String(stderr) }));
      else resolve(String(stdout));
    });
  });

/** A repo-relative path made only of plain segments: no `..`, no absolute path, nothing git or a shell would read. */
function assertSafePath(path: string): void {
  const parts = path.split('/');
  if (!parts.every((p) => PATH_SEGMENT.test(p) && p !== '.' && p !== '..' && p !== '.git')) {
    throw new PluginError('not_found');
  }
}

/**
 * Refuses a path whose parent folders, inside the clone, are anything but real directories (a committed symlink such as
 * `.agent -> /etc` would send the write outside the clone). A folder that does not exist yet is fine: it is created fresh.
 * With `file`, an existing target that is a symlink is refused too, because writing a file follows it.
 */
async function assertNoLinkedAncestor(repo: string, path: string, file: boolean): Promise<void> {
  const parts = path.split('/');
  let at = repo;
  for (const [n, part] of parts.entries()) {
    at = join(at, part);
    const last = n === parts.length - 1;
    if (last && !file) return;
    let info;
    try {
      info = await lstat(at);
    } catch (e) {
      if (e instanceof Error && 'code' in e && e.code === 'ENOENT') return;
      throw new PluginError('unavailable');
    }
    if (info.isSymbolicLink() || (!last && !info.isDirectory())) throw new PluginError('not_found');
  }
}

/** Git's own wording for a push the remote turned down because the branch moved, or a ref that already exists. */
const MOVED = /non-fast-forward|fetch first|stale info|already exists|failed to update ref/i;
/** A credential the host refused. */
const REFUSED =
  /^fatal: authentication failed|^remote: .*(?:invalid credentials|http basic: access denied|not allowed|denied|protected branch)|returned error: 40[13]\b/im;

function failure(e: unknown, stage: 'clone' | 'push'): PluginError {
  const stderr = e instanceof Error && 'stderr' in e ? String(e.stderr) : '';
  // Git's text never travels on: it can name the remote and the repo. Only the kind of failure does.
  if (stage === 'push' && MOVED.test(stderr)) return new PluginError('conflict');
  if (REFUSED.test(stderr)) return new PluginError('unavailable', { upstreamStatus: 403 });
  return new PluginError('unavailable');
}

/**
 * Commits `changes` on top of `base` in a throwaway clone and pushes them to `branch` (a new branch when `base` differs).
 * The token travels only in the environment of the git process, as an HTTP header: never in an argument, a URL, a file
 * or the clone's config. Returns the new commit's sha. A push never forces, so a branch that moved is a conflict.
 */
export async function commitAndPush(
  git: GitRunner,
  i: {
    url: string;
    username: string;
    token: string;
    base: string;
    branch: string;
    message: string;
    changes: readonly GitChange[];
  },
): Promise<string> {
  for (const c of i.changes) {
    assertSafePath(c.path);
    if ('symlink' in c && c.symlink) {
      // A link is `<folder>/<name>` and points at exactly `.agent/skills/<name>`: nothing else is ever linked.
      if (!isSkillLinkTarget(c.path, c.target)) throw new PluginError('not_found');
    }
  }
  const work = await mkdtemp(join(tmpdir(), 'agent-desk-skill-'));
  const repo = join(work, 'repo');
  const header = `Authorization: Basic ${Buffer.from(`${i.username}:${i.token}`).toString('base64')}`;
  const env: Record<string, string> = {
    PATH: process.env.PATH ?? '/usr/bin:/bin',
    HOME: work,
    GIT_TERMINAL_PROMPT: '0',
    GIT_CONFIG_NOSYSTEM: '1',
    GIT_CONFIG_GLOBAL: '/dev/null',
    GIT_CONFIG_COUNT: '2',
    GIT_CONFIG_KEY_0: 'http.extraHeader',
    GIT_CONFIG_VALUE_0: header,
    // The Authorization header must never follow a redirect to another host.
    GIT_CONFIG_KEY_1: 'http.followRedirects',
    GIT_CONFIG_VALUE_1: 'false',
  };
  // A self-hosted GitLab behind a private CA or a proxy works over REST only if git sees the same settings.
  for (const key of NETWORK_ENV) {
    const value = process.env[key];
    if (value) env[key] = value;
  }
  const run = (args: readonly string[], cwd: string): Promise<string> => git(args, { cwd, env });
  try {
    try {
      await run(['clone', '--quiet', '--depth', '1', '--single-branch', '--branch', i.base, '--', i.url, repo], work);
    } catch (e) {
      throw failure(e, 'clone');
    }
    if (i.branch !== i.base) await run(['checkout', '--quiet', '-b', i.branch], repo);
    for (const c of i.changes) {
      const file = join(repo, c.path);
      // The clone is the repo's own content: a committed symlink must never steer a write or delete out of it.
      await assertNoLinkedAncestor(repo, c.path, !('remove' in c) && !('symlink' in c && c.symlink));
      if ('remove' in c) {
        await rm(file, { force: true, recursive: false });
        continue;
      }
      await mkdir(dirname(file), { recursive: true });
      if ('symlink' in c && c.symlink) await symlink(c.target, file);
      else {
        try {
          // `wx` fails on an existing path, so a skill that appeared after the caller's check is never overwritten.
          await writeFile(file, c.content, { encoding: 'utf8', flag: c.create ? 'wx' : 'w' });
        } catch (e) {
          if (c.create && e instanceof Error && 'code' in e && e.code === 'EEXIST') throw new PluginError('conflict');
          throw e;
        }
      }
    }
    // `--force`: a repo may ignore the agent folders (`.claude/`, `.agents/`), and an ignored link would be skipped
    // silently, leaving a push that succeeds without its links.
    await run(['-c', 'core.symlinks=true', 'add', '--force', '--all'], repo);
    await run([...IDENTITY, 'commit', '--quiet', '--no-gpg-sign', '-m', i.message], repo);
    const sha = (await run(['rev-parse', 'HEAD'], repo)).trim();
    try {
      await run(['push', '--quiet', 'origin', `HEAD:refs/heads/${i.branch}`], repo);
    } catch (e) {
      throw failure(e, 'push');
    }
    return sha;
  } catch (e) {
    if (e instanceof PluginError) throw e;
    throw new PluginError('unavailable');
  } finally {
    await rm(work, { recursive: true, force: true });
  }
}
