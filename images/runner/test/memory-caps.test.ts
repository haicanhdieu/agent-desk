import { cpSync, mkdirSync, mkdtempSync, realpathSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { runEntrypoint } from './harness.js';

// entrypoint.sh exports memory caps from the pod's cgroup v2 limits before setup and tmux, so every shell the agent
// opens has them (a bare `pnpm` there sources nothing). The setup script prints what it inherited: the agent's tmux
// session inherits the same environment.
const runnerRoot = join(import.meta.dirname, '..');
const MiB = 1048576;

/** A lib dir with one agent kind whose session does nothing. */
const lib = (() => {
  let made: string | undefined;
  return (): string => {
    if (made) return made;
    made = realpathSync(mkdtempSync(join(tmpdir(), 'caps-lib-')));
    cpSync(join(runnerRoot, 'entrypoint.sh'), join(made, 'entrypoint.sh'));
    for (const d of ['bin', 'hooks', 'shell']) symlinkSync(join(runnerRoot, d), join(made, d));
    mkdirSync(join(made, 'agents', 'fake'), { recursive: true });
    writeFileSync(join(made, 'agents', 'fake', 'commands.sh'), "AGENT_START_CMD='true'\nAGENT_RESUME_CMD='true'\n");
    return made;
  };
})();

const PRINT =
  'printf "%s\\n" "NODE_OPTIONS=${NODE_OPTIONS-}" "VITEST_MAX_WORKERS=${VITEST_MAX_WORKERS-}" "UV_THREADPOOL_SIZE=${UV_THREADPOOL_SIZE-}"';

/** Runs the entrypoint with a fake cgroup and returns the caps its setup script saw. */
const capsSeen = async (
  files: Record<string, string> | null,
  env: Record<string, string> = {},
): Promise<Record<string, string>> => {
  const cg = mkdtempSync(join(tmpdir(), 'caps-cg-'));
  for (const [name, content] of Object.entries(files ?? {})) writeFileSync(join(cg, name), content);
  const r = await runEntrypoint(
    { AGENTDESK_LIB_DIR: lib(), AGENT: 'fake', AGENTDESK_CGROUP_DIR: cg, SETUP_SCRIPT: PRINT, ...env },
    {},
  );
  expect(r.stdout).toContain('agentdesk: setup passed');
  return Object.fromEntries(
    r.stdout
      .filter((l) => l.startsWith('setup| '))
      .map((l) => l.slice('setup| '.length))
      .map((l) => [l.slice(0, l.indexOf('=')), l.slice(l.indexOf('=') + 1)]),
  );
};

describe('entrypoint memory caps', () => {
  it('a 4 GiB pod with 2 CPUs gets a 2560 MiB heap, one vitest worker and a libuv pool of 2', async () => {
    expect(await capsSeen({ 'memory.max': `${4096 * MiB}\n`, 'cpu.max': '200000 100000\n' })).toEqual({
      NODE_OPTIONS: '--max-old-space-size=2560',
      VITEST_MAX_WORKERS: '1',
      UV_THREADPOOL_SIZE: '2',
    });
  });

  it('a 16 GiB pod with 8 CPUs gets the largest heap and 4 workers', async () => {
    expect(await capsSeen({ 'memory.max': `${16384 * MiB}\n`, 'cpu.max': '800000 100000\n' })).toEqual({
      NODE_OPTIONS: '--max-old-space-size=4096',
      VITEST_MAX_WORKERS: '4',
      UV_THREADPOOL_SIZE: '4',
    });
  });

  it('caps the workers by the CPU limit, not the host CPUs', async () => {
    expect(await capsSeen({ 'memory.max': `${16384 * MiB}\n`, 'cpu.max': '100000 100000\n' })).toMatchObject({
      VITEST_MAX_WORKERS: '1',
      UV_THREADPOOL_SIZE: '2',
    });
  });

  it('no limit ("max", or no cgroup files) changes nothing', async () => {
    const none = { NODE_OPTIONS: '', VITEST_MAX_WORKERS: '', UV_THREADPOOL_SIZE: '' };
    expect(await capsSeen({ 'memory.max': 'max\n', 'cpu.max': 'max 100000\n' })).toEqual(none);
    expect(await capsSeen(null)).toEqual(none);
  });

  it('keeps what the job set, and adds the heap cap next to other Node options', async () => {
    const files = { 'memory.max': `${4096 * MiB}\n`, 'cpu.max': '200000 100000\n' };
    expect(await capsSeen(files, { VITEST_MAX_WORKERS: '3', UV_THREADPOOL_SIZE: '8' })).toMatchObject({
      VITEST_MAX_WORKERS: '3',
      UV_THREADPOOL_SIZE: '8',
    });
    expect((await capsSeen(files, { NODE_OPTIONS: '--no-warnings' }))['NODE_OPTIONS']).toBe(
      '--no-warnings --max-old-space-size=2560',
    );
    expect((await capsSeen(files, { NODE_OPTIONS: '--max-old-space-size=3000' }))['NODE_OPTIONS']).toBe(
      '--max-old-space-size=3000',
    );
  });

  it('ignores a cgroup file that is not plain digits', async () => {
    expect(await capsSeen({ 'memory.max': '$(touch /x)\n', 'cpu.max': '2e5 1e5\n' })).toEqual({
      NODE_OPTIONS: '',
      VITEST_MAX_WORKERS: '',
      UV_THREADPOOL_SIZE: '',
    });
  });
});
