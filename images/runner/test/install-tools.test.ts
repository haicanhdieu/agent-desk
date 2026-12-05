import { execFile } from 'node:child_process';
import { createHash } from 'node:crypto';
import { access, lstat, mkdtemp, readFile, readlink } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';

const installer = join(import.meta.dirname, '..', 'install-tools.mjs');
const fixtureDir = join(import.meta.dirname, 'fixtures');
const fixtureFile = join(fixtureDir, 'tool-fixture.tar.gz');
const URL = 'https://downloads.example.invalid/secret-path/tool-fixture.tar.gz';

const sha256 = async (file: string) =>
  createHash('sha256')
    .update(await readFile(file))
    .digest('hex');

const toolJson = (over: { sha256: string; name?: string }) =>
  JSON.stringify([
    {
      name: over.name ?? 'fixtool',
      version: '1.2.3',
      tokenEnv: 'FIX_TOKEN',
      artifacts: [
        { arch: 'amd64', url: URL, sha256: over.sha256 },
        { arch: 'arm64', url: URL, sha256: over.sha256 },
      ],
    },
  ]);

async function run(tools: string) {
  const home = await mkdtemp(join(tmpdir(), 'install-tools-'));
  const result = await new Promise<{ stdout: string; stderr: string; code: number }>((resolve, reject) => {
    execFile(
      process.execPath,
      [installer],
      {
        env: {
          PATH: process.env.PATH ?? '/usr/bin:/bin',
          HOME: home,
          AGENTDESK_RUNNER_TOOLS: tools,
          AGENTDESK_TOOLS_ARCH: 'x86_64',
          // Test seam: artifact files are read from this folder by file name instead of downloaded.
          AGENTDESK_TOOLS_LOCAL_DIR: fixtureDir,
          AGENTDESK_TOOL_WRAPPER: '/usr/local/lib/agentdesk/bin/agentdesk-tool',
        },
        timeout: 15_000,
      },
      (err, stdout, stderr) => {
        if (err && typeof err.code !== 'number') reject(err);
        else resolve({ stdout, stderr, code: typeof err?.code === 'number' ? err.code : 0 });
      },
    );
  });
  return { ...result, home };
}

describe('install-tools', () => {
  it('installs a tool from a local fixture file with a matching sha256', async () => {
    const r = await run(toolJson({ sha256: await sha256(fixtureFile) }));
    expect(r.code).toBe(0);
    const bin = join(r.home, '.agentdesk', 'tools', 'fixtool', 'fixtool');
    expect((await lstat(bin)).isFile()).toBe(true);
    await access(bin);
    expect(await readFile(join(r.home, '.agentdesk', 'tools', 'fixtool', 'token-env'), 'utf8')).toBe('FIX_TOKEN');
    expect(await readlink(join(r.home, '.agentdesk', 'bin', 'fixtool'))).toBe(
      '/usr/local/lib/agentdesk/bin/agentdesk-tool',
    );
  });

  it('a bad sha256 is refused with exit 86 and no URL in output', async () => {
    const r = await run(toolJson({ sha256: 'b'.repeat(64) }));
    expect(r.code).toBe(86);
    expect(r.stdout + r.stderr).toContain('agentdesk: tool fixtool failed');
    expect(r.stdout + r.stderr).not.toContain('downloads.example.invalid');
    expect(r.stdout + r.stderr).not.toContain('secret-path');
    await expect(access(join(r.home, '.agentdesk', 'tools', 'fixtool', 'fixtool'))).rejects.toThrow();
  });

  it('does nothing for an empty list', async () => {
    const r = await run('[]');
    expect(r.code).toBe(0);
    expect(r.stdout + r.stderr).toBe('');
  });
});
