import { spawn } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:http';
import { isBuiltin } from 'node:module';
import { connect, type AddressInfo, type Socket } from 'node:net';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { createSecureContext, TLSSocket } from 'node:tls';
import { afterEach, describe, expect, it } from 'vitest';
import { createRunCa, issueLeaf } from '../packages/core/src/broker/ca';
// @ts-expect-error plain ESM module without types
import { assembleRunnerContext } from './runner-context.mjs';

function repo() {
  const root = mkdtempSync(join(tmpdir(), 'runner-context-'));
  const put = (rel: string, body: string) => {
    const p = join(root, rel);
    mkdirSync(join(p, '..'), { recursive: true });
    writeFileSync(p, body);
  };
  put('images/runner/Dockerfile', 'FROM x');
  put('images/runner/entrypoint.sh', 'echo hi');
  put('images/runner/node_modules/dep/index.js', 'skip me');
  put('images/runner/test/a.test.ts', 'skip me too');
  put('plugins/a-agent/runner/runner.json', '{}');
  put('plugins/a-agent/runner/hook.mjs', 'one');
  put('plugins/a-agent/src/manifest.ts', 'not runner code');
  put('plugins/a-agent/runner/fake/fake-a-log.mjs', 'the fake pod runs this, the image does not');
  put('plugins/b-agent/runner/runner.json', '{}');
  put('plugins/not-an-agent-dir/runner/runner.json', '{}');
  return { root, put };
}

const out = () => join(mkdtempSync(join(tmpdir(), 'runner-ctx-out-')), 'ctx');
// The fake repo has no gateway source: a stub stands for the bundle.
const stub =
  (body = 'gateway') =>
  async (outFile: string) =>
    writeFileSync(outFile, body);
const realRepo = resolve(__dirname, '..');
// Bundling the gateway takes seconds, more on a loaded CI machine.
const BUNDLE_TIMEOUT = 120_000;

const cleanups: (() => unknown)[] = [];
afterEach(async () => {
  for (const cleanup of cleanups.splice(0).reverse()) await cleanup();
});

/** A broker that ends TLS for any tunnel with a leaf of its own CA. */
async function broker() {
  const clock = { now: () => new Date() };
  const ca = await createRunCa({ clock, validForMs: 3_600_000 });
  const sockets: Socket[] = [];
  const server = createServer();
  server.on('connect', (req, socket: Socket) => {
    sockets.push(socket);
    socket.on('error', () => {});
    void issueLeaf(ca, (req.url ?? '').split(':')[0] ?? '', { clock }).then((leaf) => {
      socket.write('HTTP/1.1 200 Connection Established\r\n\r\n');
      const secureContext = createSecureContext({ key: leaf.keyPem, cert: leaf.certPem });
      new TLSSocket(socket, { isServer: true, secureContext }).on('error', () => {});
    });
  });
  await new Promise<void>((done) => server.listen(0, '127.0.0.1', done));
  cleanups.push(() => {
    server.close();
    for (const s of sockets) s.destroy();
  });
  return { ca, url: `http://grant:key@127.0.0.1:${(server.address() as AddressInfo).port}` };
}

async function until(done: () => boolean, what: () => string): Promise<void> {
  for (let i = 0; i < 400 && !done(); i++) await new Promise((r) => setTimeout(r, 50));
  expect(done(), what()).toBe(true);
}

describe('runner-context', () => {
  it('copies images/runner and each plugin runner dir into one context', async () => {
    const { root } = repo();
    const dest = out();
    await assembleRunnerContext({ repoRoot: root, outDir: dest, bundleGateway: stub() });
    expect(readFileSync(join(dest, 'Dockerfile'), 'utf8')).toBe('FROM x');
    expect(readFileSync(join(dest, 'plugins/a-agent/hook.mjs'), 'utf8')).toBe('one');
    expect(readFileSync(join(dest, 'plugins/b-agent/runner.json'), 'utf8')).toBe('{}');
    expect(existsSync(join(dest, 'node_modules'))).toBe(false);
    expect(existsSync(join(dest, 'test'))).toBe(false);
    expect(existsSync(join(dest, 'plugins/a-agent/src'))).toBe(false);
    expect(existsSync(join(dest, 'plugins/a-agent/fake'))).toBe(false);
    expect(existsSync(join(dest, 'plugins/not-an-agent-dir'))).toBe(false);
  });

  it('returns a stable hash that changes when a plugin file changes', async () => {
    const { root, put } = repo();
    const assemble = () => assembleRunnerContext({ repoRoot: root, outDir: out(), bundleGateway: stub() });
    const first = await assemble();
    const again = await assemble();
    expect(again.hash).toBe(first.hash);
    expect(first.hash).toMatch(/^[0-9a-f]{64}$/);
    put('plugins/a-agent/runner/hook.mjs', 'two');
    const changed = await assemble();
    expect(changed.hash).not.toBe(first.hash);
  });

  it('the hash changes with the gateway', async () => {
    const { root } = repo();
    const first = await assembleRunnerContext({ repoRoot: root, outDir: out(), bundleGateway: stub('one') });
    const changed = await assembleRunnerContext({ repoRoot: root, outDir: out(), bundleGateway: stub('two') });
    expect(changed.hash).not.toBe(first.hash);
  });

  it(
    'bundles the gateway into the context',
    async () => {
      const dest = out();
      await assembleRunnerContext({ repoRoot: realRepo, outDir: dest });
      const bundle = readFileSync(join(dest, 'gateway.mjs'), 'utf8');
      const imported = [
        /^(?:import|export)\b[^;'"]*?\bfrom\s*["']([^"']+)["']/gm,
        /^import\s*["']([^"']+)["']/gm,
        /\b(?:import|require|__require)\(\s*["']([^"']+)["']\s*\)/g,
      ].flatMap((pattern) => [...bundle.matchAll(pattern)].map((m) => m[1] ?? ''));
      expect(imported.length).toBeGreaterThan(0);
      expect(imported.filter((name) => !isBuiltin(name))).toEqual([]);
      expect(bundle).not.toContain('node_modules');
    },
    BUNDLE_TIMEOUT,
  );

  it(
    'the bundle starts',
    async () => {
      const dest = out();
      await assembleRunnerContext({ repoRoot: realRepo, outDir: dest });
      const dir = mkdtempSync(join(tmpdir(), 'gw-'));
      cleanups.push(() => rmSync(dir, { recursive: true, force: true }));
      const b = await broker();
      writeFileSync(
        join(dir, 'policy.json'),
        JSON.stringify({
          version: 2,
          profiles: {
            agent: { rules: [], always: [{ host: 'code.test', port: 443, paths: ['/**'], via: 'broker' }] },
          },
        }),
      );
      writeFileSync(join(dir, 'broker-ca.crt'), b.ca.certPem);
      const env = {
        GATEWAY_POLICY_FILE: join(dir, 'policy.json'),
        GATEWAY_SHARED_DIR: dir,
        GATEWAY_STATE_DIR: dir,
        GATEWAY_BROKER_URL: b.url,
        GATEWAY_BROKER_CA_FILE: join(dir, 'broker-ca.crt'),
      };
      // From the context folder, where no package can be resolved.
      const child = spawn(process.execPath, [join(dest, 'gateway.mjs')], { cwd: dest, env });
      cleanups.push(() => child.kill('SIGKILL'));
      let stdout = '';
      let stderr = '';
      child.stdout.on('data', (c: Buffer) => (stdout += c.toString()));
      child.stderr.on('data', (c: Buffer) => (stderr += c.toString()));
      const probe = () =>
        new Promise<number | null>((done) => {
          spawn(process.execPath, [join(dest, 'gateway.mjs'), '--probe'], { cwd: dest, env }).on('close', done);
        });
      const socketPath = join(dir, 'agent', 'proxy.sock');
      // The socket's mode is set last, once it listens.
      await until(
        () => (existsSync(socketPath) && (statSync(socketPath).mode & 0o777) === 0o666) || child.exitCode !== null,
        () => stderr,
      );
      expect(child.exitCode, stderr).toBeNull();
      expect(await probe()).toBe(0);
      await new Promise<void>((done) => {
        const socket = connect(socketPath);
        socket.on('close', () => done()).resume();
        socket.write('GET http://blocked.test/x HTTP/1.1\r\nHost: blocked.test\r\nConnection: close\r\n\r\n');
      });
      await until(
        () => stdout.includes('\n'),
        () => stderr,
      );
      expect(stdout).toBe('{"blocked":{"host":"blocked.test","kind":"site","profile":"agent"}}\n');
      expect(stderr).toBe('');
    },
    BUNDLE_TIMEOUT,
  );
});
