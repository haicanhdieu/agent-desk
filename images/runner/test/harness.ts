import { execFile } from 'node:child_process';
import { cp, mkdir, mkdtemp, readdir, readFile, realpath, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';

const runnerDir = join(import.meta.dirname, '..');
const pluginsDir = join(runnerDir, '..', '..', 'plugins');

// The lib dir the Dockerfile lays out: the runner files, agents/ with the neutral files, and each plugin's runner dir
// as agents/<id>/. A test that passes no AGENTDESK_LIB_DIR gets this layout, built once per test process; the entrypoint
// rejects the agent kind when agents/<kind>/commands.sh is missing, which is the case in the bare images/runner folder.
let imageLibDir: Promise<string> | undefined;
export function defaultLibDir(): Promise<string> {
  imageLibDir ??= (async () => {
    // realpath: the scripts compare import.meta.url with argv[1], so a lib dir under macOS's /var symlink never runs.
    const lib = await realpath(await mkdtemp(join(tmpdir(), 'lib-')));
    for (const e of await readdir(runnerDir, { withFileTypes: true })) {
      if (e.name === 'agents' || e.name === 'node_modules' || e.name === 'test') continue;
      if (e.isDirectory()) await symlink(join(runnerDir, e.name), join(lib, e.name));
      else await cp(join(runnerDir, e.name), join(lib, e.name));
    }
    await cp(join(runnerDir, 'agents'), join(lib, 'agents'), { recursive: true });
    for (const e of await readdir(pluginsDir, { withFileTypes: true })) {
      const kind = /^([a-z][a-z0-9-]*)-agent$/.exec(e.name)?.[1];
      if (!e.isDirectory() || kind === undefined) continue;
      const runner = join(pluginsDir, e.name, 'runner');
      if (!(await readdir(runner).catch((): string[] => [])).includes('runner.json')) continue;
      await mkdir(join(lib, 'agents', kind), { recursive: true });
      await cp(runner, join(lib, 'agents', kind), { recursive: true, filter: (src) => !src.endsWith('/test') });
    }
    return lib;
  })();
  return imageLibDir;
}

export interface EntrypointResult {
  stdout: string[];
  exitCode: number;
  calls: { cmd: string; argv: string[]; setupScript?: string | null }[];
}

/**
 * Runs images/runner/entrypoint.sh with git/claude/tmux/timeout replaced by stubs that log their argv to $STUB_LOG.
 * `repoFixture` maps repo-relative paths to file contents; the git stub's clone writes them. No network is used.
 */
export async function runEntrypoint(
  env: Record<string, string>,
  repoFixture: Record<string, string>,
  opts: { signalAfterMs?: number; signalAfterLine?: string; signalDelayAfterLineMs?: number } = {},
): Promise<EntrypointResult> {
  const dir = await mkdtemp(join(tmpdir(), 'entrypoint-'));
  const stubLog = join(dir, 'stub.log');
  const fixture = join(dir, 'fixture.json');
  await writeFile(stubLog, '');
  await writeFile(fixture, JSON.stringify(repoFixture));
  const fullEnv: Record<string, string> = {
    PATH: [join(import.meta.dirname, 'stubs'), dirname(process.execPath), '/usr/bin', '/bin'].join(':'),
    HOME: dir,
    STUB_LOG: stubLog,
    STUB_FIXTURE: fixture,
    AGENTDESK_REPO_DIR: join(dir, 'repo'),
    AGENTDESK_LIB_DIR: await defaultLibDir(),
    AGENTDESK_RUN_DIR: join(dir, 'run'), // the stop and agent-exit files; a test passes its own to pre-create them
    AGENTDESK_CGROUP_DIR: join(dir, 'cgroup'), // none: the memory caps never follow the machine that runs the test
    REPO_CLONE_URL: 'https://example.invalid/o/r.git',
    PROMPT: 'do the thing',
    AGENTDESK_GUARD_RESOLVE: JSON.stringify({ '*': ['93.184.216.34'] }), // every name resolves to a public address: no DNS
    ...env,
  };
  const { stdout, exitCode } = await new Promise<{ stdout: string; exitCode: number }>((resolve, reject) => {
    const child = execFile(
      'bash',
      [join(runnerDir, 'entrypoint.sh')],
      { env: fullEnv, timeout: 30_000 },
      (err, out) => {
        if (timer) clearTimeout(timer);
        if (err && typeof err.code !== 'number') reject(err);
        else resolve({ stdout: out, exitCode: typeof err?.code === 'number' ? err.code : 0 });
      },
    );
    const timer =
      opts.signalAfterMs === undefined ? undefined : setTimeout(() => child.kill('SIGTERM'), opts.signalAfterMs);
    // Send SIGTERM once the child has printed this line, so slow setup phases cannot race the TERM trap.
    if (opts.signalAfterLine !== undefined) {
      const wanted = opts.signalAfterLine;
      let seen = '';
      let sent = false;
      child.stdout?.on('data', (chunk: string | Buffer) => {
        if (sent) return;
        seen += chunk.toString();
        if (seen.split('\n').includes(wanted)) {
          sent = true;
          if (opts.signalDelayAfterLineMs === undefined) child.kill('SIGTERM');
          else setTimeout(() => child.kill('SIGTERM'), opts.signalDelayAfterLineMs);
        }
      });
    }
  });
  const calls = (await readFile(stubLog, 'utf8'))
    .split('\n')
    .filter((l) => l !== '')
    .map((l) => JSON.parse(l) as { cmd: string; argv: string[]; setupScript?: string | null });
  return { stdout: stdout.split('\n').filter((l) => l !== ''), exitCode, calls };
}
