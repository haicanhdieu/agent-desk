import { execFile } from 'node:child_process';
import { chmod, copyFile, mkdir, mkdtemp, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { describe, expect, it } from 'vitest';

const wrapper = join(import.meta.dirname, '..', 'bin', 'agentdesk-tool');
const stub = join(import.meta.dirname, 'stubs', 'glab');

// A home as install-tools.mjs leaves it: the tool, its token variable name, and a link named after the tool.
async function setup(tokenEnv = 'GITLAB_TOKEN') {
  const home = await mkdtemp(join(tmpdir(), 'tool-wrapper-'));
  const toolDir = join(home, '.agentdesk', 'tools', 'glab');
  await mkdir(toolDir, { recursive: true });
  await copyFile(stub, join(toolDir, 'glab'));
  await chmod(join(toolDir, 'glab'), 0o755);
  await writeFile(join(toolDir, 'token-env'), tokenEnv);
  await mkdir(join(home, '.agentdesk', 'bin'), { recursive: true });
  await symlink(wrapper, join(home, '.agentdesk', 'bin', 'glab'));
  const tokenFile = join(home, 'token');
  await writeFile(tokenFile, 'rotated-token\n');
  const run = (args: string[], extra: Record<string, string> = {}) =>
    new Promise<{ stdout: string; stderr: string; code: number }>((resolve, reject) => {
      execFile(
        'glab',
        args,
        {
          env: {
            PATH: `${join(home, '.agentdesk', 'bin')}:${dirname(process.execPath)}:/usr/bin:/bin`,
            HOME: home,
            AGENTDESK_TOKEN_FILE: tokenFile,
            ...extra,
          },
          timeout: 15_000,
        },
        (err, stdout, stderr) => {
          if (err && typeof err.code !== 'number') reject(err);
          else resolve({ stdout, stderr, code: typeof err?.code === 'number' ? err.code : 0 });
        },
      );
    });
  return { run, home };
}

describe('agentdesk-tool wrapper', () => {
  it('the wrapper exports GITLAB_TOKEN from the token file and runs the stub glab', async () => {
    const { run } = await setup();
    const r = await run(['mr', 'list']);
    expect(r.code).toBe(0);
    expect(r.stdout).toBe('glab-stub token=rotated-token args=mr list\n');
  });

  it('runs the tool without a token when no token file is set', async () => {
    const { run } = await setup();
    const r = await run(['version'], { AGENTDESK_TOKEN_FILE: '' });
    expect(r.code).toBe(0);
    expect(r.stdout).toBe('glab-stub token= args=version\n');
  });

  it('an invalid token variable name fails the call', async () => {
    const { run } = await setup('bad name; id');
    const r = await run(['version']);
    expect(r.code).toBe(1);
    expect(r.stdout).toBe('');
    expect(r.stderr).toContain('agentdesk: invalid tool token variable');
  });
});
