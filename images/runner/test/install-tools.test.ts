import { execFile } from 'node:child_process';
import { createHash } from 'node:crypto';
import {
  access,
  chmod,
  lstat,
  mkdir,
  mkdtemp,
  readdir,
  readFile,
  readlink,
  realpath,
  rm,
  symlink,
  writeFile,
} from 'node:fs/promises';
import { createServer } from 'node:http';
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

const exec = (file: string, args: string[], env: Record<string, string>) =>
  new Promise<{ stdout: string; code: number }>((resolve, reject) => {
    execFile(file, args, { env, timeout: 15_000 }, (err, stdout) => {
      if (err && typeof err.code !== 'number') reject(err);
      else resolve({ stdout, code: typeof err?.code === 'number' ? err.code : 0 });
    });
  });

const OLD_WRAPPER = '/usr/local/lib/agentdesk/bin/agentdesk-tool';

// A home as the old image left it: the tool under tools/<folder>/ and a link to the wrapper, which is gone now.
async function oldHome(folders: string[]) {
  const home = await mkdtemp(join(tmpdir(), 'relink-'));
  await mkdir(join(home, '.agentdesk', 'bin'), { recursive: true });
  for (const folder of folders) {
    const dir = join(home, '.agentdesk', 'tools', folder);
    await mkdir(dir, { recursive: true });
    await writeFile(join(dir, folder), `#!/bin/sh\necho "ran ${folder}"\n`);
    await chmod(join(dir, folder), 0o755);
    await symlink(OLD_WRAPPER, join(home, '.agentdesk', 'bin', folder));
  }
  return home;
}

// AGENTDESK_RUNNER_TOOLS is junk on purpose: a relink reads no list and downloads nothing.
const relink = (home: string) =>
  exec(process.execPath, [installer, '--relink'], {
    PATH: process.env.PATH ?? '/usr/bin:/bin',
    HOME: home,
    AGENTDESK_RUNNER_TOOLS: 'junk',
  });

const linkOf = (home: string, name: string) => readlink(join(home, '.agentdesk', 'bin', name));
const onPath = (home: string, name: string) =>
  exec(name, [], { PATH: `${join(home, '.agentdesk', 'bin')}:/usr/bin:/bin` });

describe('install-tools', () => {
  it('the installed tool on PATH is the verified binary itself', async () => {
    const r = await run(toolJson({ sha256: await sha256(fixtureFile) }));
    expect(r.code).toBe(0);
    const bin = join(r.home, '.agentdesk', 'tools', 'fixtool', 'fixtool');
    expect((await lstat(bin)).isFile()).toBe(true);
    expect(await linkOf(r.home, 'fixtool')).toBe('../tools/fixtool/fixtool');
    expect(await realpath(join(r.home, '.agentdesk', 'bin', 'fixtool'))).toBe(await realpath(bin));
    await expect(access(join(r.home, '.agentdesk', 'tools', 'fixtool', 'token-env'))).rejects.toThrow();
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

  it('relink: a link to the removed wrapper is replaced and the tool runs', async () => {
    const home = await oldHome(['glab', 'other-tool']);
    expect(await relink(home)).toEqual({ stdout: '', code: 0 });
    expect(await linkOf(home, 'glab')).toBe('../tools/glab/glab');
    expect(await linkOf(home, 'other-tool')).toBe('../tools/other-tool/other-tool');
    expect(await onPath(home, 'glab')).toEqual({ stdout: 'ran glab\n', code: 0 });
  });

  it('relink: a folder name with a slash or dots, and a link instead of a binary, are skipped', async () => {
    const home = await oldHome(['a.b', '.hidden', 'glab']);
    const tools = join(home, '.agentdesk', 'tools');
    // A slash can only mean a nested folder: only the first level is read.
    await mkdir(join(tools, 'outer', 'inner'), { recursive: true });
    await writeFile(join(tools, 'outer', 'inner', 'inner'), '#!/bin/sh\n', { mode: 0o755 });
    await mkdir(join(tools, 'linked'));
    await symlink(join(tools, 'glab', 'glab'), join(tools, 'linked', 'linked'));
    await mkdir(join(tools, 'plain'));
    await writeFile(join(tools, 'plain', 'plain'), 'not executable', { mode: 0o644 });
    expect((await relink(home)).code).toBe(0);
    expect(await linkOf(home, 'a.b')).toBe(OLD_WRAPPER);
    expect(await linkOf(home, '.hidden')).toBe(OLD_WRAPPER);
    for (const name of ['outer', 'inner', 'linked', 'plain']) await expect(linkOf(home, name)).rejects.toThrow();
    expect(await linkOf(home, 'glab')).toBe('../tools/glab/glab');
  });

  it('relink: a tool whose link cannot be replaced does not stop the others or fail', async () => {
    const home = await oldHome(['aaa', 'glab']);
    const blocked = join(home, '.agentdesk', 'bin', 'aaa');
    await rm(blocked);
    await mkdir(blocked);
    expect((await relink(home)).code).toBe(0);
    expect(await linkOf(home, 'glab')).toBe('../tools/glab/glab');
  });

  it('relink: a home with no tools exits 0', async () => {
    const home = await mkdtemp(join(tmpdir(), 'relink-'));
    expect(await relink(home)).toEqual({ stdout: '', code: 0 });
    await expect(access(join(home, '.agentdesk'))).rejects.toThrow();
  });

  it('fetches the pinned files and installs nothing', async () => {
    const root = await mkdtemp(join(tmpdir(), 'fetch-tools-'));
    const names = ['fixtool', 'othertool'];
    const tools: { name: string; version: string; tokenEnv: string; artifacts: Record<string, string>[] }[] = [];
    for (const name of names) {
      await writeFile(join(root, name), `#!/bin/sh\necho "ran ${name}"\n`, { mode: 0o755 });
      const archive = join(root, `${name}.tar.gz`);
      await exec('tar', ['-czf', archive, '-C', root, name], { PATH: '/usr/bin:/bin' });
      const url = `https://downloads.example.invalid/secret-path/${name}.tar.gz`;
      const digest = await sha256(archive);
      tools.push({
        name,
        version: '1.2.3',
        tokenEnv: 'FIX_TOKEN',
        artifacts: [
          { arch: 'amd64', url, sha256: digest },
          // The other machine's file is not there: fetching it would fail.
          { arch: 'arm64', url: `${url}.arm64`, sha256: digest },
        ],
      });
    }
    const server = createServer((req, res) => {
      readFile(join(root, (req.url ?? '').replace('/secret-path/', ''))).then(
        (bytes) => res.end(bytes),
        () => res.writeHead(404).end(),
      );
    });
    await new Promise<void>((ready) => server.listen(0, '127.0.0.1', ready));
    const address = server.address();
    const port = typeof address === 'object' && address ? address.port : 0;
    // The list takes https addresses only: the child's fetch is pointed at the loopback server instead.
    const preload = join(root, 'loopback.mjs');
    await writeFile(
      preload,
      `const real = globalThis.fetch;
globalThis.fetch = (url, init) =>
  real(String(url).replace('https://downloads.example.invalid', 'http://127.0.0.1:${port}'), init);
`,
    );
    const dir = join(root, 'cache');
    const env = { PATH: process.env.PATH ?? '/usr/bin:/bin', AGENTDESK_TOOLS_ARCH: 'x86_64' };
    // No HOME: the fetch needs no workspace.
    const fetchFiles = (list: unknown, into: string) =>
      exec(process.execPath, ['--import', preload, installer, '--fetch', into], {
        ...env,
        AGENTDESK_RUNNER_TOOLS: JSON.stringify(list),
      });
    try {
      expect(await fetchFiles(tools, dir)).toEqual({ stdout: '', code: 0 });
      expect((await readdir(dir)).sort()).toEqual(['fixtool.tar.gz', 'othertool.tar.gz']);
      for (const name of names) {
        expect(await sha256(join(dir, `${name}.tar.gz`))).toBe(await sha256(join(root, `${name}.tar.gz`)));
      }

      const wrong = tools.map((t) => ({ ...t, artifacts: t.artifacts.map((a) => ({ ...a, sha256: 'b'.repeat(64) })) }));
      const refused = join(root, 'refused');
      expect((await fetchFiles(wrong, refused)).code).toBe(86);
      expect(await readdir(refused)).toEqual([]);
    } finally {
      server.closeAllConnections();
      await new Promise((closed) => server.close(closed));
    }

    const home = join(root, 'home');
    const installed = await exec(process.execPath, [installer], {
      ...env,
      HOME: home,
      AGENTDESK_RUNNER_TOOLS: JSON.stringify(tools),
      AGENTDESK_TOOLS_LOCAL_DIR: dir,
    });
    expect(installed.code).toBe(0);
    for (const name of names) expect(await onPath(home, name)).toEqual({ stdout: `ran ${name}\n`, code: 0 });
  });
});
