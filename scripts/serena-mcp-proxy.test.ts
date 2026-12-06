import { type ChildProcess, spawn, spawnSync } from 'node:child_process';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { createInterface } from 'node:readline';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

// Drives scripts/serena-mcp-proxy.mjs and scripts/serena-power.sh the way Claude Code does (JSON lines on stdio), with a
// fake MCP server in place of Serena. The point under test: Serena can be stopped, crashes or is killed and the client
// connection survives, which Claude Code itself never repairs for a stdio server (dev-build run 220, issue #423).
vi.setConfig({ testTimeout: 30_000 });
const proxy = resolve(__dirname, 'serena-mcp-proxy.mjs');
const power = resolve(__dirname, 'serena-power.sh');

// Fake Serena: answers initialize, tools/list and tools/call (returns its own pid), logs every start and every method.
const FAKE = `
const fs = require('node:fs');
const log = (l) => fs.appendFileSync(process.env.FAKE_LOG, l + '\\n');
log('start ' + process.pid);
let initialized = false;
require('node:readline').createInterface({ input: process.stdin }).on('line', (line) => {
  const m = JSON.parse(line);
  log('got ' + m.method);
  if (m.method === 'initialize') return console.log(JSON.stringify({ jsonrpc: '2.0', id: m.id, result: { serverInfo: { name: 'fake' } } }));
  if (m.method === 'notifications/initialized') { initialized = true; return; }
  if (m.method === 'subscriptions/listen') return; // a stream that never ends, as Claude Code opens it
  if (m.method === 'tools/list') return console.log(JSON.stringify({ jsonrpc: '2.0', id: m.id, result: { tools: [{ name: 'find_symbol' }] } }));
  if (m.method === 'tools/call') {
    if (!initialized) return console.log(JSON.stringify({ jsonrpc: '2.0', id: m.id, error: { code: -32002, message: 'not initialized' } }));
    if (m.params.arguments.crashLs) console.error('tsserver reported an abnormal exit: Exited. Code: null');
    const delay = Number(m.params.arguments.delayMs || 0);
    return setTimeout(() => console.log(JSON.stringify({ jsonrpc: '2.0', id: m.id, result: { pid: process.pid } })), delay);
  }
});
`;

type Msg = {
  id: number;
  result?: { pid: number; tools: unknown[]; serverInfo: { name: string } };
  error?: unknown;
};
let dir: string;
let child: ChildProcess;
let seq: number;
const waiters = new Map<number, (m: Msg) => void>();

const started = (): string[] =>
  readFileSync(join(dir, 'fake.log'), 'utf8')
    .split('\n')
    .filter((l) => l.startsWith('start '));
const rpc = (method: string, params: unknown = {}): Promise<Msg> =>
  new Promise((res) => {
    const id = ++seq;
    waiters.set(id, res);
    child.stdin!.write(`${JSON.stringify({ jsonrpc: '2.0', id, method, params })}\n`);
  });
const callTool = (delayMs = 0): Promise<Msg> => rpc('tools/call', { name: 'find_symbol', arguments: { delayMs } });
const powerCmd = (arg: string): { status: number | null; out: string } => {
  const r = spawnSync('bash', [power, arg], {
    encoding: 'utf8',
    env: { ...process.env, SERENA_PROXY_DIR: join(dir, 'state') },
  });
  return { status: r.status, out: (r.stdout + r.stderr).trim() };
};

beforeEach(async () => {
  dir = mkdtempSync(join(tmpdir(), 'serena-proxy-'));
  writeFileSync(join(dir, 'fake.log'), '');
  writeFileSync(join(dir, 'fake.cjs'), FAKE);
  seq = 0;
  child = spawn('node', [proxy, 'node', join(dir, 'fake.cjs')], {
    stdio: ['pipe', 'pipe', 'ignore'],
    env: { ...process.env, FAKE_LOG: join(dir, 'fake.log'), SERENA_PROXY_DIR: join(dir, 'state') },
  });
  createInterface({ input: child.stdout! }).on('line', (l) => {
    const m = JSON.parse(l);
    waiters.get(m.id)?.(m);
    waiters.delete(m.id);
  });
  expect((await rpc('initialize', { protocolVersion: '2025-06-18' })).result.serverInfo.name).toBe('fake');
  child.stdin!.write(`${JSON.stringify({ jsonrpc: '2.0', method: 'notifications/initialized' })}\n`);
});

afterEach(() => {
  child.kill('SIGKILL');
  rmSync(dir, { recursive: true, force: true });
});

describe('serena-mcp-proxy.mjs', () => {
  it('passes calls through to one Serena', async () => {
    expect((await callTool()).result.pid).toBeGreaterThan(0);
    expect(started()).toHaveLength(1);
  });

  it('stops Serena on request, keeps the tools listed, and starts it again on the next call', async () => {
    const first = (await callTool()).result.pid;
    expect(powerCmd('down')).toEqual({ status: 0, out: 'serena: down' });
    expect(powerCmd('status').out).toBe('down');
    expect(() => process.kill(first, 0)).toThrow(); // the Serena process is really gone
    expect((await rpc('tools/list')).result.tools).toEqual([{ name: 'find_symbol' }]); // answered from the cache
    expect(started()).toHaveLength(1); // listing tools did not wake it
    const second = (await callTool()).result;
    expect(second.pid).not.toBe(first); // a call starts a new one, already initialized
    expect(powerCmd('status').out).toBe('up');
    expect(started()).toHaveLength(2);
  });

  it('starts Serena again with `up`, and `down` twice is harmless', async () => {
    expect(powerCmd('down').status).toBe(0);
    expect(powerCmd('down').status).toBe(0);
    expect(powerCmd('up')).toEqual({ status: 0, out: 'serena: up' });
    expect(started()).toHaveLength(2);
    expect((await callTool()).result.pid).toBeGreaterThan(0);
  });

  it('recovers when Serena is killed from outside (a crash or an OOM kill)', async () => {
    const pid = (await callTool()).result.pid;
    process.kill(pid, 'SIGKILL');
    await new Promise((r) => setTimeout(r, 500));
    expect((await callTool()).result.pid).not.toBe(pid);
  });

  it('stops even with a never-ending subscriptions/listen stream open (Claude Code opens one)', async () => {
    child.stdin!.write(
      `${JSON.stringify({ jsonrpc: '2.0', id: 'listen:0', method: 'subscriptions/listen', params: {} })}\n`,
    );
    await new Promise((r) => setTimeout(r, 200));
    expect(powerCmd('down')).toEqual({ status: 0, out: 'serena: down' });
  });

  it('lets a call in flight finish before it stops Serena', async () => {
    const slow = callTool(1500);
    await new Promise((r) => setTimeout(r, 200));
    const down = Promise.resolve().then(() => powerCmd('down'));
    expect((await slow).result.pid).toBeGreaterThan(0);
    expect((await down).status).toBe(0);
  });

  it('answers ping while Serena is stopped without starting it', async () => {
    powerCmd('down');
    expect((await rpc('ping')).result).toEqual({});
    expect(started()).toHaveLength(1);
  });
});

describe('dead language server', () => {
  it('starts a fresh Serena before the next call when the language server died', async () => {
    const first = (await rpc('tools/call', { name: 'find_symbol', arguments: { crashLs: true } })).result!.pid;
    await new Promise((r) => setTimeout(r, 300)); // the stderr line reaches the proxy
    const second = (await callTool()).result!.pid;
    expect(second).not.toBe(first);
    expect(() => process.kill(first, 0)).toThrow();
    expect((await callTool()).result!.pid).toBe(second); // and only once
  });
});

describe('serena-power.sh', () => {
  it('restart gives a fresh Serena', async () => {
    const first = (await callTool()).result!.pid;
    expect(powerCmd('restart').status).toBe(0);
    expect((await callTool()).result!.pid).not.toBe(first);
  });

  it('fails clearly when no proxy is running', () => {
    child.kill('SIGKILL');
    const r = spawnSync('bash', [power, 'status'], {
      encoding: 'utf8',
      env: { ...process.env, SERENA_PROXY_DIR: join(dir, 'nothing') },
    });
    expect(r.status).toBe(1);
    expect(r.stderr).toContain('no Serena proxy is running');
  });

  it('rejects an unknown word', () => {
    expect(powerCmd('reboot').status).toBe(64);
  });
});
