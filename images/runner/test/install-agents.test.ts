import { execFile } from 'node:child_process';
import { createHash } from 'node:crypto';
import { chmod, mkdir, mkdtemp, readFile, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';

const installer = join(import.meta.dirname, '..', 'install-agents.mjs');
const TARBALL = 'fake tarball bytes';
const TARBALL_SHA = createHash('sha256').update(TARBALL).digest('hex');
const BINARY = 'fake binary bytes';
const BINARY_SHA = createHash('sha256').update(BINARY).digest('hex');
const BINARY_PATH = 'lib/node_modules/cli-a/bin/tool';

// A stub npm: `pack` writes a tarball into --pack-destination and prints its name; every call is logged.
const STUB = `#!/usr/bin/env node
const { appendFileSync, mkdirSync, rmSync, writeFileSync } = require('node:fs');
const args = process.argv.slice(2);
appendFileSync(process.env.STUB_LOG, JSON.stringify(args) + '\\n');
if (args[0] === 'pack') {
  const dest = args[args.indexOf('--pack-destination') + 1];
  writeFileSync(dest + '/pkg.tgz', ${JSON.stringify(TARBALL)});
  console.log('pkg.tgz');
}
const prefix = args[args.indexOf('--prefix') + 1];
if (args[0] === 'install') {
  mkdirSync(prefix + '/lib/node_modules/cli-a/bin', { recursive: true });
  writeFileSync(prefix + '/${BINARY_PATH}', ${JSON.stringify(BINARY)});
}
if (args[0] === 'uninstall') rmSync(prefix + '/lib/node_modules/cli-a', { recursive: true, force: true });
`;

async function setup(runners: Record<string, object>) {
  const root = await mkdtemp(join(tmpdir(), 'install-agents-'));
  const plugins = join(root, 'plugins');
  for (const [name, spec] of Object.entries(runners)) {
    await mkdir(join(plugins, name), { recursive: true });
    await writeFile(join(plugins, name, 'runner.json'), JSON.stringify(spec));
  }
  const npm = join(root, 'npm-stub');
  await writeFile(npm, STUB);
  await chmod(npm, 0o755);
  const log = join(root, 'npm.log');
  await writeFile(log, '');
  return { plugins, out: join(root, 'out'), npm, log };
}

function run(ctx: { plugins: string; out: string; npm: string; log: string }) {
  return new Promise<{ stderr: string; code: number }>((resolve, reject) => {
    execFile(
      process.execPath,
      [installer, ctx.plugins, ctx.out],
      { env: { PATH: process.env.PATH ?? '', AGENTDESK_NPM: ctx.npm, STUB_LOG: ctx.log }, timeout: 15_000 },
      (err, _stdout, stderr) => {
        if (err && typeof err.code !== 'number') reject(err);
        else resolve({ stderr, code: typeof err?.code === 'number' ? err.code : 0 });
      },
    );
  });
}

const calls = async (log: string) =>
  (await readFile(log, 'utf8'))
    .split('\n')
    .filter(Boolean)
    .map((l) => JSON.parse(l) as string[]);

describe('install-agents', () => {
  it('installs each pinned version from every runner.json', async () => {
    const ctx = await setup({
      'a-agent': { install: { package: '@scope/cli-a', version: '1.2.3', bin: 'a' } },
      'b-agent': { install: { package: 'cli-b', version: '4.5.6', bin: 'b' } },
    });
    const { code } = await run(ctx);
    expect(code).toBe(0);
    const installs = (await calls(ctx.log)).filter((c) => c[0] === 'install');
    expect(installs.map((c) => c.at(-1))).toEqual(['@scope/cli-a@1.2.3', 'cli-b@4.5.6']);
    for (const c of installs) {
      expect(c).toContain('--global');
      expect(c).toContain(ctx.out);
    }
  });

  it('installs the packed tarball when the digest matches', async () => {
    const ctx = await setup({
      'a-agent': { install: { package: 'cli-a', version: '1.0.0', sha256: TARBALL_SHA, bin: 'a' } },
    });
    const { code } = await run(ctx);
    expect(code).toBe(0);
    const all = await calls(ctx.log);
    expect(all[0]).toEqual(expect.arrayContaining(['pack', 'cli-a@1.0.0']));
    expect(all[1]!.at(-1)).toMatch(/pkg\.tgz$/);
  });

  it('fails on a sha256 mismatch and installs nothing', async () => {
    const ctx = await setup({
      'a-agent': { install: { package: 'cli-a', version: '1.0.0', sha256: '0'.repeat(64), bin: 'a' } },
    });
    const { code, stderr } = await run(ctx);
    expect(code).not.toBe(0);
    expect(stderr).toContain('sha256');
    expect((await calls(ctx.log)).some((c) => c[0] === 'install')).toBe(false);
  });

  it('refuses a package name or version that is not plain', async () => {
    const ctx = await setup({
      'a-agent': { install: { package: 'cli-a; rm -rf /', version: '1.0.0', bin: 'a' } },
    });
    const { code } = await run(ctx);
    expect(code).not.toBe(0);
    expect(await calls(ctx.log)).toEqual([]);
  });

  it('skips a plugin folder that has no runner.json', async () => {
    const ctx = await setup({ 'a-agent': { install: { package: 'cli-a', version: '1.0.0', bin: 'a' } } });
    await mkdir(join(ctx.plugins, 'no-runner'), { recursive: true });
    const { code } = await run(ctx);
    expect(code).toBe(0);
    const installs = (await calls(ctx.log)).filter((c) => c[0] === 'install');
    expect(installs.map((c) => c.at(-1))).toEqual(['cli-a@1.0.0']);
  });

  it('fails on a runner.json that is not valid JSON and installs nothing', async () => {
    const ctx = await setup({ 'a-agent': { install: { package: 'cli-a', version: '1.0.0', bin: 'a' } } });
    await mkdir(join(ctx.plugins, 'b-agent'), { recursive: true });
    await writeFile(join(ctx.plugins, 'b-agent', 'runner.json'), '{ not json');
    const { code, stderr } = await run(ctx);
    expect(code).not.toBe(0);
    expect(stderr).toContain('b-agent');
    expect((await calls(ctx.log)).some((c) => c[0] === 'install')).toBe(false);
  });

  const withVerify = (verify: object[]) => ({
    'a-agent': { install: { package: 'cli-a', version: '1.0.0', bin: 'a', verify } },
  });

  it('passes when every post-install file matches its digest', async () => {
    const ctx = await setup(withVerify([{ path: BINARY_PATH, sha256: BINARY_SHA }]));
    const { code } = await run(ctx);
    expect(code).toBe(0);
    expect(await readFile(join(ctx.out, BINARY_PATH), 'utf8')).toBe(BINARY);
  });

  it('fails on a post-install file mismatch and leaves no partial install', async () => {
    const ctx = await setup(withVerify([{ path: BINARY_PATH, sha256: '0'.repeat(64) }]));
    const { code, stderr } = await run(ctx);
    expect(code).not.toBe(0);
    expect(stderr).toContain('a-agent');
    expect(stderr).toContain('verify');
    await expect(readFile(join(ctx.out, BINARY_PATH), 'utf8')).rejects.toThrow();
  });

  it('fails when a post-install file is missing', async () => {
    const ctx = await setup(withVerify([{ path: 'lib/node_modules/cli-a/bin/absent', sha256: BINARY_SHA }]));
    const { code, stderr } = await run(ctx);
    expect(code).not.toBe(0);
    expect(stderr).toContain('verify');
  });

  it('refuses a verify path that climbs out of the install prefix', async () => {
    const ctx = await setup(withVerify([{ path: '../etc/passwd', sha256: BINARY_SHA }]));
    const { code } = await run(ctx);
    expect(code).not.toBe(0);
    expect(await calls(ctx.log)).toEqual([]);
  });
});
