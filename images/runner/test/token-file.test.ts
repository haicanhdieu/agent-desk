import { execFile } from 'node:child_process';
import { chmod, mkdir, mkdtemp, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { defaultLibDir, runEntrypoint } from './harness.js';

const runnerDir = join(import.meta.dirname, '..');
const helper = join(runnerDir, 'git-credential-agentdesk');
const tokenEnv = join(runnerDir, 'shell', 'token-env.sh');

interface Out {
  stdout: string;
  stderr: string;
  code: number;
}

function run(cmd: string, args: string[], env: Record<string, string>, stdin = ''): Promise<Out> {
  return new Promise((resolve, reject) => {
    const child = execFile(cmd, args, { env, timeout: 10_000 }, (err, stdout, stderr) => {
      if (err && typeof err.code !== 'number') reject(err);
      else resolve({ stdout, stderr, code: typeof err?.code === 'number' ? err.code : 0 });
    });
    // A child that reads no stdin may be gone before the pipe is closed: that is not a failure of the call.
    child.stdin?.on('error', () => undefined);
    child.stdin?.end(stdin);
  });
}

async function tokenFile(content: string): Promise<{ dir: string; file: string }> {
  const dir = await mkdtemp(join(tmpdir(), 'token-'));
  const file = join(dir, 'token');
  await writeFile(file, content);
  return { dir, file };
}

describe('git credential helper', () => {
  const baseEnv = (file: string) => ({
    PATH: `${dirname(process.execPath)}:/usr/bin:/bin`,
    AGENTDESK_TOKEN_FILE: file,
    AGENTDESK_GIT_HOST: 'github.com',
  });
  const ask = 'protocol=https\nhost=github.com\n\n';

  it('answers `get` with the username and the token read from the file', async () => {
    const { file } = await tokenFile('tok-one\n');
    const r = await run(helper, ['get'], baseEnv(file), 'protocol=https\nhost=github.com\n\n');
    expect(r.code).toBe(0);
    expect(r.stdout).toBe('username=x-access-token\npassword=tok-one\n');
  });

  it('reads the file on every call, so a refreshed token is used without a restart', async () => {
    const { file } = await tokenFile('tok-one');
    await run(helper, ['get'], baseEnv(file), ask);
    await writeFile(file, 'tok-two');
    const r = await run(helper, ['get'], baseEnv(file), ask);
    expect(r.stdout).toBe('username=x-access-token\npassword=tok-two\n');
  });

  it('takes the username from AGENTDESK_GIT_USERNAME', async () => {
    const { file } = await tokenFile('tok');
    const r = await run(helper, ['get'], { ...baseEnv(file), AGENTDESK_GIT_USERNAME: 'oauth2' }, ask);
    expect(r.stdout).toBe('username=oauth2\npassword=tok\n');
  });

  it('prints nothing for store and erase', async () => {
    const { file } = await tokenFile('tok');
    for (const action of ['store', 'erase']) {
      const r = await run(helper, [action], baseEnv(file), 'protocol=https\n\n');
      expect(r).toEqual({ stdout: '', stderr: '', code: 0 });
    }
  });

  it('prints nothing for a host other than AGENTDESK_GIT_HOST (a foreign fetch or submodule URL)', async () => {
    const { file } = await tokenFile('tok');
    const r = await run(helper, ['get'], baseEnv(file), 'protocol=https\nhost=evil.example\n\n');
    expect(r).toEqual({ stdout: '', stderr: '', code: 0 });
    const sub = await run(helper, ['get'], baseEnv(file), 'protocol=https\nhost=github.com.evil.example\n\n');
    expect(sub).toEqual({ stdout: '', stderr: '', code: 0 });
  });

  it('prints nothing for a non-https protocol, even on the right host', async () => {
    const { file } = await tokenFile('tok');
    const r = await run(helper, ['get'], baseEnv(file), 'protocol=http\nhost=github.com\n\n');
    expect(r).toEqual({ stdout: '', stderr: '', code: 0 });
  });

  it('compares the host case-insensitively and tolerates CRLF input', async () => {
    const { file } = await tokenFile('tok');
    const r = await run(helper, ['get'], baseEnv(file), 'protocol=https\r\nhost=GitHub.COM\r\n\r\n');
    expect(r.stdout).toBe('username=x-access-token\npassword=tok\n');
  });

  it('prints nothing when the request names no host or no protocol', async () => {
    const { file } = await tokenFile('tok');
    expect(await run(helper, ['get'], baseEnv(file), 'protocol=https\n\n')).toEqual({
      stdout: '',
      stderr: '',
      code: 0,
    });
    expect(await run(helper, ['get'], baseEnv(file), '')).toEqual({ stdout: '', stderr: '', code: 0 });
  });

  it('fails closed: prints nothing when AGENTDESK_GIT_HOST is unset or empty', async () => {
    const { file } = await tokenFile('tok');
    const { AGENTDESK_GIT_HOST: _unused, ...unset } = baseEnv(file);
    expect(await run(helper, ['get'], unset, ask)).toEqual({ stdout: '', stderr: '', code: 0 });
    expect(await run(helper, ['get'], { ...unset, AGENTDESK_GIT_HOST: '' }, ask)).toEqual({
      stdout: '',
      stderr: '',
      code: 0,
    });
  });

  it('fails without printing a token when the file is missing or empty', async () => {
    const missing = await run(helper, ['get'], baseEnv('/nonexistent/token'), ask);
    expect(missing.code).not.toBe(0);
    expect(missing.stdout).toBe('');
    const { file } = await tokenFile('\n');
    const empty = await run(helper, ['get'], baseEnv(file), ask);
    expect(empty.code).not.toBe(0);
    expect(empty.stdout).toBe('');
  });
});

describe('token env', () => {
  // A CLI that prints its token variables, run by absolute path: a login shell rebuilds PATH from /etc/profile.
  async function stubCli(): Promise<string> {
    const cli = join(await mkdtemp(join(tmpdir(), 'cli-')), 'cli');
    await writeFile(cli, '#!/bin/sh\nprintf "one=%s two=%s\\n" "${ONE_TOKEN-unset}" "${TWO_TOKEN-unset}"\n');
    await chmod(cli, 0o755);
    return cli;
  }
  // HOME's rc files stand in for /etc/profile.d and /etc/bash.bashrc, which only the image has.
  async function home(): Promise<string> {
    const dir = await mkdtemp(join(tmpdir(), 'home-'));
    for (const rc of ['.bash_profile', '.bashrc']) await writeFile(join(dir, rc), `. '${tokenEnv}'\n`);
    return dir;
  }
  const podEnv = async (file: string, names: string) => ({
    PATH: '/usr/bin:/bin',
    HOME: await home(),
    AGENTDESK_TOKEN_FILE: file,
    AGENTDESK_CLI_TOKEN_ENV: names,
  });

  it.each(['-c', '-lc', '-ic'])('token env: a new bash %s shell sees the rotated token', async (flag) => {
    const cli = await stubCli();
    const { file } = await tokenFile('tok-one\n');
    // The variable the shell inherits is the one from the pod's start.
    const env = {
      ...(await podEnv(file, 'ONE_TOKEN')),
      ONE_TOKEN: 'tok-start',
      // Only the plain shell goes through BASH_ENV, so the other two prove the rc file alone.
      ...(flag === '-c' ? { BASH_ENV: tokenEnv } : {}),
    };
    expect((await run('bash', [flag, cli], env)).stdout).toBe('one=tok-one two=unset\n');
    await writeFile(file, 'tok-two\r\n');
    expect((await run('bash', [flag, cli], env)).stdout).toBe('one=tok-two two=unset\n');
  });

  it('token env: two names both get the token', async () => {
    const cli = await stubCli();
    const { file } = await tokenFile('tok-x');
    const env = { ...(await podEnv(file, 'ONE_TOKEN,TWO_TOKEN')), BASH_ENV: tokenEnv };
    expect((await run('bash', ['-c', cli], env)).stdout).toBe('one=tok-x two=tok-x\n');
  });

  // Sourced the way a strict script would: nothing but the script's own last line may show.
  const source = `set -eu; . '${tokenEnv}'; echo "alive one=\${ONE_TOKEN-unset} two=\${TWO_TOKEN-unset}"`;

  it('token env: a bad name, a missing file or an empty file prints nothing and does not stop the shell', async () => {
    const { file } = await tokenFile('tok-x');
    for (const shell of ['bash', 'sh']) {
      const bad = await podEnv(file, '1BAD,A-B,A B,A=B,A;id,$(id),*,,ONE_TOKEN');
      expect(await run(shell, ['-c', source], bad)).toEqual({
        stdout: 'alive one=tok-x two=unset\n',
        stderr: '',
        code: 0,
      });
      const empty = (await tokenFile('\n')).file;
      for (const path of ['/nonexistent/token', empty, dirname(file)]) {
        const env = await podEnv(path, 'ONE_TOKEN,TWO_TOKEN');
        expect(await run(shell, ['-c', source], env)).toEqual({
          stdout: 'alive one=unset two=unset\n',
          stderr: '',
          code: 0,
        });
      }
      const { AGENTDESK_CLI_TOKEN_ENV: _none, ...unnamed } = bad;
      expect((await run(shell, ['-c', source], unnamed)).stdout).toBe('alive one=unset two=unset\n');
    }
  });

  it('token env: the token is never traced, and tracing stays on afterwards', async () => {
    const { file } = await tokenFile('tok-secret');
    const env = await podEnv(file, 'ONE_TOKEN');
    const r = await run('bash', ['-c', `set -x; . '${tokenEnv}'; : after`], env);
    expect(r.stderr).not.toContain('tok-secret');
    expect(r.stderr).toContain('+ : after');
  });

  // /etc/profile resets PATH in a login shell, and /etc/profile.d (where the image links the script) runs after it.
  it('token env: a login shell keeps the installed tools on PATH, once', async () => {
    const env = await podEnv('/nonexistent/token', 'ONE_TOKEN');
    const bin = join(env.HOME, '.agentdesk', 'bin');
    await mkdir(bin, { recursive: true });
    for (const shell of ['bash', 'sh']) {
      const r = await run(shell, ['-c', `set -eu; . '${tokenEnv}'; . '${tokenEnv}'; printf %s "$PATH"`], env);
      expect(r).toEqual({ stdout: `${bin}:/usr/bin:/bin`, stderr: '', code: 0 });
    }
    const without = await podEnv('/nonexistent/token', 'ONE_TOKEN');
    expect((await run('sh', ['-c', `. '${tokenEnv}'; printf %s "$PATH"`], without)).stdout).toBe('/usr/bin:/bin');
  });

  it('token env: a placeholder in the file leaves the same placeholder in the variable', async () => {
    const cli = await stubCli();
    const { file } = await tokenFile('agentdesk-placeholder-0123abcd');
    const env = {
      ...(await podEnv(file, 'ONE_TOKEN')),
      ONE_TOKEN: 'agentdesk-placeholder-0123abcd',
      BASH_ENV: tokenEnv,
    };
    expect((await run('bash', ['-c', cli], env)).stdout).toBe('one=agentdesk-placeholder-0123abcd two=unset\n');
  });
});

describe('entrypoint token file', () => {
  it('registers the credential helper before cloning when AGENTDESK_TOKEN_FILE is set', async () => {
    const r = await runEntrypoint({ AGENTDESK_TOKEN_FILE: '/var/run/agentdesk/workspace-token/token' }, {});
    const git = r.calls.filter((c) => c.cmd === 'git').map((c) => c.argv);
    const configIdx = git.findIndex((a) => a[0] === 'config' && a.includes('credential.helper'));
    const cloneIdx = git.findIndex((a) => a[0] === 'clone');
    expect(configIdx).toBeGreaterThan(-1);
    expect(git[configIdx]).toEqual([
      'config',
      '--global',
      'credential.helper',
      join(await defaultLibDir(), 'git-credential-agentdesk'),
    ]);
    expect(configIdx).toBeLessThan(cloneIdx);
  });

  it('does not touch credential config without a token file (env-token runs are unchanged)', async () => {
    const r = await runEntrypoint({}, {});
    const git = r.calls.filter((c) => c.cmd === 'git').map((c) => c.argv);
    expect(git.some((a) => a.includes('credential.helper'))).toBe(false);
  });
});
