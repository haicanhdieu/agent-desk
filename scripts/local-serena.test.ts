import { spawnSync } from 'node:child_process';
import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs';
import { createConnection, createServer, type Server } from 'node:net';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';

// Drives scripts/local-serena.sh with stub uv and claude on a controlled PATH and a tmp HOME. The "serena" it starts is a
// small Node process that listens on the port it is given, so starting, reusing, stopping and the port check run for real.
// The listener is on 127.0.0.1 only; nothing leaves the machine.
const script = resolve(__dirname, 'local-serena.sh');
const SERVER_ARGS =
  'start-mcp-server --transport streamable-http --host 127.0.0.1 --port PORT --context claude-code --agent-interface tools --project REPO --enable-web-dashboard false --open-web-dashboard false';

const SYSTEM_TOOLS = [
  'bash',
  'git',
  'grep',
  'cut',
  'cksum',
  'sed',
  'tail',
  'head',
  'tr',
  'cat',
  'sleep',
  'seq',
  'nohup',
  'nc',
  'ps',
  'pgrep',
  'mkdir',
  'rm',
  'dirname',
  'node',
];
const which = (tool: string): string =>
  spawnSync('bash', ['-c', `command -v ${tool}`], { encoding: 'utf8' }).stdout.trim();
const BASH = which('bash');

// Fake uv: reports the pinned serena-agent as installed, and puts the serena stub in $HOME/.local/bin.
const FAKE_UV = [
  '#!/bin/sh',
  'echo "uv $*" >> "$LOG"',
  'case "$1 $2" in',
  '  "tool list") echo "serena-agent v2.1.0" ;;',
  '  "tool dir") echo "$HOME/.local/bin" ;;',
  'esac',
].join('\n');

// Fake serena: `project create <path> ...` writes a project.yml; `start-mcp-server` becomes the fake server.
const FAKE_SERENA = [
  '#!/bin/sh',
  'echo "serena $*" >> "$LOG"',
  'case "$1" in',
  '  project) mkdir -p "$3/.serena"; echo "language_servers: [typescript]" > "$3/.serena/project.yml" ;;',
  '  start-mcp-server) exec node "$FAKE_SERVER" "$@" ;;',
  'esac',
].join('\n');

// Fake server: holds the --port it was given until it gets SIGTERM.
const FAKE_SERVER = [
  "const net = require('node:net');",
  "const port = Number(process.argv[process.argv.indexOf('--port') + 1]);",
  "const server = net.createServer().listen(port, '127.0.0.1');",
  "process.on('SIGTERM', () => { server.close(); process.exit(0); });",
].join('\n');

// Fake claude: `mcp get` prints the URL it was last added with (exit 1 when none); `add` stores the URL; `remove` clears
// it only for the local scope, as the real CLI does (the script also removes the user scope, which this stub keeps).
// Positions: $1 mcp, $2 get|add|remove; for add, the URL is $8 (`mcp add --transport http --scope local serena <url>`).
const FAKE_CLAUDE = [
  '#!/bin/sh',
  'echo "claude $*" >> "$LOG"',
  'reg="$STATE/registered"',
  'case "$2" in',
  '  get) [ -f "$reg" ] || exit 1; printf "serena:\\n  Scope: Local config (private to you in this project)\\n  Type: http\\n  URL: %s\\n" "$(cat "$reg")" ;;',
  '  add) echo "$8" > "$reg" ;;',
  '  remove) case "$*" in *"--scope user"*) ;; *) rm -f "$reg" ;; esac ;;',
  'esac',
].join('\n');

let dir: string;
let repo: string;
let bin: string;
let sys: string;
let home: string;
let log: string;
let state: string;
let fakeServer: string;

function stub(name: string, body: string): void {
  writeFileSync(join(bin, name), `${body}\n`);
  chmodSync(join(bin, name), 0o755);
}

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), 'local-serena-'));
  repo = join(realpathSync(dir), 'repo');
  bin = join(dir, 'bin');
  sys = join(dir, 'sys');
  home = join(dir, 'home');
  state = join(dir, 'state');
  log = join(dir, 'calls.log');
  fakeServer = join(dir, 'fake-server.js');
  for (const d of [repo, bin, sys, state, join(home, '.local', 'bin')]) mkdirSync(d, { recursive: true });
  writeFileSync(log, '');
  writeFileSync(fakeServer, `${FAKE_SERVER}\n`);
  for (const tool of SYSTEM_TOOLS) if (which(tool) !== '') symlinkSync(which(tool), join(sys, tool));
  spawnSync('git', ['init', '-q', repo]);
  stub('uv', FAKE_UV);
  stub('claude', FAKE_CLAUDE);
  writeFileSync(join(home, '.local', 'bin', 'serena'), `${FAKE_SERENA}\n`);
  chmodSync(join(home, '.local', 'bin', 'serena'), 0o755);
});

afterEach(() => {
  // Kill any fake server a test left behind, then remove the tree.
  const pidFile = join(repo, '.serena', 'server.pid');
  if (existsSync(pidFile)) {
    try {
      process.kill(Number(readFileSync(pidFile, 'utf8')), 'SIGKILL');
    } catch {
      // already gone
    }
  }
  rmSync(dir, { recursive: true, force: true });
});

function run(args: string[] = [], cwd = repo): { status: number | null; out: string; err: string } {
  const r = spawnSync(BASH, [script, ...args], {
    cwd,
    encoding: 'utf8',
    env: { PATH: `${bin}:${sys}`, HOME: home, LOG: log, STATE: state, FAKE_SERVER: fakeServer },
  });
  return { status: r.status, out: r.stdout, err: r.stderr };
}

// The port the script derives from the checkout path (24000 + cksum mod 1000), computed the same way.
function portFor(path: string): number {
  const cks = spawnSync('sh', ['-c', 'printf "%s" "$1" | cksum', 'x', path], { encoding: 'utf8' }).stdout.split(' ')[0];
  return 24000 + (Number(cks) % 1000);
}

const port = (): number => portFor(repo);
const calls = (): string[] =>
  readFileSync(log, 'utf8')
    .split('\n')
    .filter((l) => l !== '');
const pidOf = (): number => Number(readFileSync(join(repo, '.serena', 'server.pid'), 'utf8'));

function listening(p: number): Promise<boolean> {
  return new Promise((ok) => {
    const sock = createConnection({ host: '127.0.0.1', port: p });
    sock.once('connect', () => {
      sock.destroy();
      ok(true);
    });
    sock.once('error', () => ok(false));
  });
}

describe('local-serena.sh', () => {
  it('--stop says so and touches nothing when no server runs', () => {
    const r = run(['--stop']);
    expect(r.status).toBe(0);
    expect(r.out).toContain('no Serena server running for this checkout');
    expect(calls()).toEqual([]);
  });

  it('refuses to run outside a git checkout', () => {
    const plain = join(dir, 'plain');
    mkdirSync(plain);
    const r = run([], plain);
    expect(r.status).toBe(1);
    expect(r.err).toContain('not a git checkout');
    expect(calls()).toEqual([]);
  });

  it('starts a server for this checkout and registers it at local scope', async () => {
    const r = run();
    expect([r.status, r.err]).toEqual([0, '']);
    expect(r.out).toContain('started (pid');
    expect(calls()).toContain(`serena ${SERVER_ARGS.replace('PORT', String(port())).replace('REPO', repo)}`);
    expect(calls()).toContain(`claude mcp add --transport http --scope local serena http://127.0.0.1:${port()}/mcp`);
    expect(calls()).toContain('claude mcp remove --scope user serena');
    expect(await listening(port())).toBe(true);
    expect(() => process.kill(pidOf(), 0)).not.toThrow();
  });

  it('reuses the running server on the next run instead of starting another', () => {
    run();
    const first = pidOf();
    writeFileSync(log, '');
    const r = run();
    expect(r.status).toBe(0);
    expect(r.out).toContain(`already running (pid ${first})`);
    expect(r.out).toContain('already registered');
    expect(calls().filter((l) => l.startsWith('serena start-mcp-server'))).toEqual([]);
    expect(pidOf()).toBe(first);
  });

  it('--stop ends the server and frees its port', async () => {
    run();
    const r = run(['--stop']);
    expect(r.status).toBe(0);
    expect(r.out).toContain('stopped Serena server');
    expect(existsSync(join(repo, '.serena', 'server.pid'))).toBe(false);
    // The fake server exits on SIGTERM at once; poll briefly for the port to close.
    for (let i = 0; i < 20 && (await listening(port())); i++) await new Promise((t) => setTimeout(t, 100));
    expect(await listening(port())).toBe(false);
  });

  it('fails with a clear message when the port belongs to something else', async () => {
    const blocker: Server = createServer().listen(port(), '127.0.0.1');
    await new Promise((ok) => blocker.once('listening', ok));
    try {
      const r = run();
      expect(r.status).toBe(1);
      expect(r.err).toContain(`port ${port()} is taken by something else`);
      expect(existsSync(join(repo, '.serena', 'server.pid'))).toBe(false);
    } finally {
      await new Promise((ok) => blocker.close(ok));
    }
  });
});
