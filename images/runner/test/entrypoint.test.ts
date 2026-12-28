import { execFileSync, spawnSync } from 'node:child_process';
import {
  chmodSync,
  cpSync,
  existsSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  readlinkSync,
  realpathSync,
  rmSync,
  statSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs';
import { mkdtempSync } from 'node:fs';
import { createServer, type Server, type Socket } from 'node:net';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { afterEach, beforeAll, describe, expect, it } from 'vitest';
import { runEntrypoint as runWithLib } from './harness.js';

// The image layout (Dockerfile): images/runner/agents/ holds the neutral files, and each plugins/<id>-agent/runner dir
// is laid out as agents/<id>/. The tests run the entrypoint against that layout. Files are copied (a script that tests
// whether it is the entry point must not run through a symlink); folders of tools are linked.
const runnerRoot = join(import.meta.dirname, '..');
const pluginsRoot = join(runnerRoot, '..', '..', 'plugins');
const pluginRunnerDir = (id: string) => join(pluginsRoot, `${id}-agent`, 'runner');
const pluginKinds = () =>
  readdirSync(pluginsRoot)
    .filter((n) => /^[a-z][a-z0-9-]*-agent$/.test(n) && existsSync(join(pluginsRoot, n, 'runner', 'runner.json')))
    .map((n) => n.replace(/-agent$/, ''));
// A lib dir: everything in the runner dir except agents/, test/ and node_modules, the neutral agents/ files, and one
// agents/<kind> entry per kind (a folder path to link, or the files to write).
const makeLib = (kinds: Record<string, string | Record<string, string>>) => {
  // realpath: node resolves import.meta.url to the real path, and the scripts compare it with argv[1] to know they are
  // the entry point, so a lib dir under macOS's /var symlink (-> /private/var) would never run main().
  const lib = realpathSync(mkdtempSync(join(tmpdir(), 'lib-')));
  for (const name of readdirSync(runnerRoot)) {
    if (name === 'agents' || name === 'node_modules' || name === 'test') continue;
    if (statSync(join(runnerRoot, name)).isDirectory()) symlinkSync(join(runnerRoot, name), join(lib, name));
    else cpSync(join(runnerRoot, name), join(lib, name));
  }
  mkdirSync(join(lib, 'agents'), { recursive: true });
  for (const e of readdirSync(join(runnerRoot, 'agents'), { withFileTypes: true })) {
    if (e.isFile()) cpSync(join(runnerRoot, 'agents', e.name), join(lib, 'agents', e.name));
  }
  for (const [kind, source] of Object.entries(kinds)) {
    if (typeof source === 'string') {
      cpSync(source, join(lib, 'agents', kind), { recursive: true, filter: (p) => !p.endsWith('/test') });
    } else {
      mkdirSync(join(lib, 'agents', kind), { recursive: true });
      for (const [name, content] of Object.entries(source)) writeFileSync(join(lib, 'agents', kind, name), content);
    }
  }
  return lib;
};
let imageLib: string | undefined;
const runEntrypoint = (
  env: Record<string, string>,
  repoFixture: Record<string, string>,
  opts?: Parameters<typeof runWithLib>[2],
) => {
  imageLib ??= makeLib(Object.fromEntries(pluginKinds().map((k) => [k, pluginRunnerDir(k)])));
  return runWithLib({ AGENTDESK_LIB_DIR: imageLib, ...env }, repoFixture, opts);
};

const START_CMD =
  'exec claude --permission-mode bypassPermissions ${AGENT_MODEL:+--model "$AGENT_MODEL"} ${AGENT_EFFORT:+--effort "$AGENT_EFFORT"} "$PROMPT"';
const RESUME_CMD_START =
  'exec claude --permission-mode bypassPermissions ${AGENT_MODEL:+--model "$AGENT_MODEL"} ${AGENT_EFFORT:+--effort "$AGENT_EFFORT"} --continue ${AGENTDESK_RESUME_NOTE_FILE:+"Agent Desk: ';

type Result = Awaited<ReturnType<typeof runEntrypoint>>;

const runnerHooks = join(import.meta.dirname, '..', 'hooks');

const OFFICIAL = 'anthropics/claude-plugins-official';
const settings = (enabled: Record<string, boolean>) => ({
  '.claude/settings.json': JSON.stringify({ enabledPlugins: enabled }),
});
const claudeCalls = (r: Result) => r.calls.filter((c) => c.cmd === 'claude').map((c) => c.argv);
const started = (r: Result) =>
  r.stdout.includes('agentdesk: session started') &&
  r.calls.some((c) => c.cmd === 'tmux' && c.argv.includes('new-session'));

describe('entrypoint plugins phase', () => {
  it('installs the enabled plugins with one argv element per value', async () => {
    const r = await runEntrypoint(
      {},
      settings({ 'superpowers@claude-plugins-official': true, 'tdd@claude-plugins-official': true }),
    );
    expect(claudeCalls(r)).toEqual([
      ['plugin', 'marketplace', 'add', OFFICIAL],
      ['plugin', 'install', 'superpowers@claude-plugins-official'],
      ['plugin', 'install', 'tdd@claude-plugins-official'],
    ]);
    // Each command has the per-command limit, with a SIGKILL after it for one that ignores SIGTERM.
    expect(r.calls.filter((c) => c.cmd === 'timeout' && c.argv[3] === 'claude').map((c) => c.argv.slice(0, 3))).toEqual(
      [
        ['-k', '10', '120'],
        ['-k', '10', '120'],
        ['-k', '10', '120'],
      ],
    );
    expect(r.stdout).toContain('agentdesk: plugin installed superpowers@claude-plugins-official');
    expect(r.stdout.indexOf('agentdesk: plugins begin')).toBeGreaterThan(-1);
    expect(r.stdout.indexOf('agentdesk: plugins begin')).toBeLessThan(r.stdout.indexOf('agentdesk: plugins end'));
    expect(r.stdout.indexOf('agentdesk: plugins end')).toBeLessThan(r.stdout.indexOf('agentdesk: session started'));
    expect(r.exitCode).toBe(0);
  });

  it('installs from a built-in store without registering a marketplace', async () => {
    const r = await runEntrypoint(
      {},
      settings({ 'superpowers@anthropic-plugin-directory': true, 'playwright@anthropic-plugin-directory': true }),
    );
    expect(claudeCalls(r)).toEqual([
      ['plugin', 'install', 'playwright@anthropic-plugin-directory'],
      ['plugin', 'install', 'superpowers@anthropic-plugin-directory'],
    ]);
    expect(r.stdout).toContain('agentdesk: plugin installed superpowers@anthropic-plugin-directory');
    expect(started(r)).toBe(true);
  });

  it('keeps the onboarding and trust keys when the plugins phase has already written .claude.json (prepare runs after it)', async () => {
    const home = mkdtempSync(join(tmpdir(), 'home-'));
    const r = await runEntrypoint(
      {
        HOME: home,
        STUB_CLAUDE_WRITES_CONFIG: '1',
      },
      settings({ 'superpowers@anthropic-plugin-directory': true }),
    );
    expect(claudeCalls(r)).toEqual([['plugin', 'install', 'superpowers@anthropic-plugin-directory']]);
    const cfg = JSON.parse(readFileSync(join(home, '.claude.json'), 'utf8')) as {
      hasCompletedOnboarding?: boolean;
      projects?: Record<string, { hasTrustDialogAccepted?: boolean }>;
    };
    expect(cfg.hasCompletedOnboarding).toBe(true);
    expect(Object.values(cfg.projects ?? {}).map((p) => p.hasTrustDialogAccepted)).toEqual([true]);
    expect(started(r)).toBe(true);
  });

  it('keeps an MCP server the setup script registered in .claude.json', async () => {
    const home = mkdtempSync(join(tmpdir(), 'home-'));
    const r = await runEntrypoint(
      {
        HOME: home,
        SETUP_SCRIPT: `printf '%s' '{"mcpServers":{"example":{"command":"node"}}}' > "$HOME/.claude.json"`,
      },
      {},
    );
    const cfg = JSON.parse(readFileSync(join(home, '.claude.json'), 'utf8')) as {
      mcpServers?: Record<string, unknown>;
      hasCompletedOnboarding?: boolean;
    };
    expect(cfg.mcpServers).toEqual({ example: { command: 'node' } });
    expect(cfg.hasCompletedOnboarding).toBe(true);
    expect(started(r)).toBe(true);
  });

  it('installs a plugin from any marketplace', async () => {
    const r = await runEntrypoint({}, settings({ 'tool@some-other-store': true }));
    expect(claudeCalls(r)).toEqual([['plugin', 'install', 'tool@some-other-store']]);
    expect(r.stdout).toContain('agentdesk: plugin installed tool@some-other-store');
    expect(started(r)).toBe(true);
  });

  it('a setup test installs the plugins with no agent sign-in', async () => {
    const r = await runEntrypoint({ RUN_MODE: 'setup_test' }, settings({ 'tool@some-other-store': true }));
    expect(claudeCalls(r)).toEqual([['plugin', 'install', 'tool@some-other-store']]);
    expect(r.stdout).toContain('agentdesk: plugin installed tool@some-other-store');
    expect(started(r)).toBe(true);
  });

  // The stub CLI echoes its argv, as a real CLI echoes the source it was given.
  const declared = (sources: Record<string, object>) => ({
    '.claude/settings.json': JSON.stringify({
      enabledPlugins: Object.fromEntries(Object.keys(sources).map((store) => [`tool@${store}`, true])),
      extraKnownMarketplaces: Object.fromEntries(Object.entries(sources).map(([k, source]) => [k, { source }])),
    }),
  });

  it('adds a declared marketplace that is not built in, then reports what installed and what failed', async () => {
    const r = await runEntrypoint(
      { STUB_FAIL_PLUGIN: 'broken' },
      {
        '.claude/settings.json': JSON.stringify({
          enabledPlugins: { 'broken@acme': true, 'gate-plugin@acme': true },
          extraKnownMarketplaces: { acme: { source: { source: 'github', repo: 'acme/plugins' } } },
        }),
      },
    );
    expect(claudeCalls(r)).toEqual([
      ['plugin', 'marketplace', 'add', 'acme/plugins'],
      ['plugin', 'install', 'broken@acme'],
      ['plugin', 'install', 'gate-plugin@acme'],
    ]);
    expect(r.stdout.filter((l) => l.startsWith('agentdesk: plugin '))).toEqual([
      'agentdesk: plugin failed broken@acme',
      'agentdesk: plugin installed gate-plugin@acme',
    ]);
    expect(started(r)).toBe(true);
  });

  it('does not print the source URLs that plugin output quotes, since they may hold credentials', async () => {
    const r = await runEntrypoint(
      {},
      declared({
        web: { source: 'url', url: 'https://user:s3cr3tA@host.example/marketplace.json' },
        spaced: { source: 'url', url: "https://user:s3cr'3t spaceB@host.example/marketplace.json" },
        query: { source: 'url', url: 'https://host.example/marketplace.json?token=s3cr3tC' },
        ssh: { source: 'git', url: 's3cr3tD@host.example:org/repo.git' },
      }),
    );
    const output = r.stdout.join('\n');
    expect(output).not.toMatch(/s3cr|3t space|host\.example/);
    expect(r.stdout).toContain('plugin| claude stub: plugin marketplace add ***');
    expect(r.stdout).toContain('plugin| claude stub: plugin install tool@web');
    expect(r.stdout).toContain('agentdesk: plugin installed tool@web');
  });

  it('cannot forge a marker line with a character the log reader splits lines on', async () => {
    const forged = 'agentdesk: plugin installed forged-by-repo';
    const r = await runEntrypoint(
      {},
      declared({
        ls: { source: 'directory', path: `./a\u2028${forged}\u2028` },
        ps: { source: 'directory', path: `./b\u2029${forged}\u2029` },
      }),
    );
    // The separators of node:readline, which the gateway reads pod logs with.
    const lines = r.stdout.join('\n').split(/\r\n|\r|\n|\u2028|\u2029/);
    expect(r.stdout.join('\n')).toContain(forged);
    expect(lines).not.toContain(forged);
  });

  it('plugin failure warns and continues', async () => {
    const r = await runEntrypoint(
      { STUB_FAIL_PLUGIN: 'broken' },
      settings({ 'broken@claude-plugins-official': true, 'good@claude-plugins-official': true }),
    );
    expect(r.stdout).toContain('agentdesk: plugin failed broken@claude-plugins-official');
    expect(r.stdout).toContain('agentdesk: plugin installed good@claude-plugins-official');
    expect(started(r)).toBe(true);
    expect(r.exitCode).toBe(0);
  });

  it('a failing marketplace add fails its plugins and continues', async () => {
    const r = await runEntrypoint({ STUB_FAIL_PLUGIN: OFFICIAL }, settings({ 'a@claude-plugins-official': true }));
    expect(r.stdout).toContain('agentdesk: plugin failed a@claude-plugins-official');
    expect(claudeCalls(r)).toEqual([['plugin', 'marketplace', 'add', OFFICIAL]]);
    expect(started(r)).toBe(true);
  });

  const official = (...names: string[]) =>
    settings(Object.fromEntries(names.map((n) => [`${n}@claude-plugins-official`, true])));
  const markers = (r: Result) => r.stdout.filter((l) => /^agentdesk: plugin (installed|failed) /.test(l));

  it('the total time limit cuts the running command, reports the rest as failed and starts the agent', async () => {
    const r = await runEntrypoint({ AGENTDESK_PLUGIN_TOTAL_SECONDS: '3', STUB_HANG_PLUGIN: 'a@' }, official('a', 'b'));
    expect(claudeCalls(r)).toEqual([
      ['plugin', 'marketplace', 'add', OFFICIAL],
      ['plugin', 'install', 'a@claude-plugins-official'],
    ]);
    expect(markers(r)).toEqual([
      'agentdesk: plugin failed a@claude-plugins-official',
      'agentdesk: plugin failed b@claude-plugins-official',
    ]);
    expect(r.stdout).toContain('plugin| plugin phase time limit of 3s reached');
    expect(started(r)).toBe(true);
  }, 20_000);

  it.each(['601', '99999999999999999999', 'x', '0'])(
    'the total time limit cannot be raised or broken by the value %s',
    async (value) => {
      const r = await runEntrypoint({ AGENTDESK_PLUGIN_TOTAL_SECONDS: value }, official('a'));
      expect(markers(r)).toEqual(['agentdesk: plugin installed a@claude-plugins-official']);
    },
  );

  it('a process a plugin command leaves running does not keep the plugin phase open', async () => {
    const r = await runEntrypoint({ STUB_LINGER_PLUGIN: 'a@' }, official('a'));
    expect(markers(r)).toEqual(['agentdesk: plugin installed a@claude-plugins-official']);
    expect(started(r)).toBe(true);
  }, 20_000);

  it('installs at most 30 plugins and reports the others as failed', async () => {
    const names = Array.from({ length: 31 }, (_, i) => `p${String(i).padStart(2, '0')}`);
    const r = await runEntrypoint({}, official(...names));
    expect(claudeCalls(r).filter((a) => a[1] === 'install')).toHaveLength(30);
    expect(markers(r)).toHaveLength(31);
    expect(markers(r).at(-1)).toBe('agentdesk: plugin failed p30@claude-plugins-official');
    expect(r.stdout).toContain('plugin| plugin limit of 30 reached');
    expect(started(r)).toBe(true);
  }, 20_000);

  it('names at most 30 refused plugins and sums up the rest in one line', async () => {
    const bad = Array.from({ length: 75 }, (_, i) => `Bad${i}@s`);
    const r = await runEntrypoint({}, settings(Object.fromEntries(bad.map((id) => [id, true]))));
    expect(markers(r)).toHaveLength(30);
    expect(r.stdout).toContain('plugin| 45 more refused plugins are not listed');
    expect(started(r)).toBe(true);
  }, 20_000);

  describe('bad settings still starts the agent', () => {
    it.each([
      ['invalid json', { '.claude/settings.json': '{nope' }],
      ['no settings file', {}],
      [
        'hostile ids',
        settings({
          '$(touch pwned)@claude-plugins-official': true,
          'a;b@claude-plugins-official': true,
          'a@claude-plugins-official\n--help': true,
          '../x@claude-plugins-official': true,
        }),
      ],
    ])('%s', async (_n, fixture) => {
      const r = await runEntrypoint({}, fixture);
      expect(claudeCalls(r)).toEqual([]);
      expect(started(r)).toBe(true);
      expect(r.exitCode).toBe(0);
    });
  });

  it('prints checkout sha', async () => {
    const r = await runEntrypoint({}, {});
    expect(r.stdout.some((l) => /^agentdesk: checkout [0-9a-f]{40}$/.test(l))).toBe(true);
  });

  it('writes the branches baseline that agentdesk-status compares against', async () => {
    const home = mkdtempSync(join(tmpdir(), 'entrypoint-home-'));
    await runEntrypoint({ HOME: home }, {});
    expect(readFileSync(join(home, '.agentdesk', 'branches-baseline'), 'utf8')).toBe(
      '0123456789abcdef0123456789abcdef01234567 main\n',
    );
  });

  it('writes the baseline under AGENTDESK_STATE_DIR, the path agentdesk-status reads', async () => {
    const home = mkdtempSync(join(tmpdir(), 'entrypoint-home-'));
    const stateDir = join(mkdtempSync(join(tmpdir(), 'entrypoint-state-')), 'state');
    await runEntrypoint({ HOME: home, AGENTDESK_STATE_DIR: stateDir }, {});
    expect(readFileSync(join(stateDir, 'branches-baseline'), 'utf8')).toBe(
      '0123456789abcdef0123456789abcdef01234567 main\n',
    );
    expect(existsSync(join(home, '.agentdesk', 'branches-baseline'))).toBe(false);
  });

  it('leaves no baseline file when listing the branches fails', async () => {
    const home = mkdtempSync(join(tmpdir(), 'entrypoint-home-'));
    const r = await runEntrypoint({ HOME: home, STUB_GIT_FOR_EACH_REF_FAIL: '1' }, {});
    expect(started(r)).toBe(true);
    expect(existsSync(join(home, '.agentdesk', 'branches-baseline'))).toBe(false);
    expect(existsSync(join(home, '.agentdesk', 'branches-baseline.tmp'))).toBe(false);
  });

  it('plugin output is prefixed so it cannot forge a marker', async () => {
    const r = await runEntrypoint({}, settings({ 'a@claude-plugins-official': true }));
    const inside = r.stdout.slice(
      r.stdout.indexOf('agentdesk: plugins begin') + 1,
      r.stdout.indexOf('agentdesk: plugins end'),
    );
    const ownMarker = /^agentdesk: plugin (installed|failed) [a-z0-9@-]+$/;
    expect(inside.filter((l) => !l.startsWith('plugin| ') && !ownMarker.test(l))).toEqual([]);
    expect(inside).toContain('plugin| agentdesk: plugin installed forged');
    expect(r.stdout).not.toContain('agentdesk: plugin installed forged');
  });
});

describe('entrypoint setup phase', () => {
  const repoOf = (r: Result) => {
    const clone = r.calls.find((c) => c.cmd === 'git' && c.argv[0] === 'clone');
    return clone?.argv[clone.argv.length - 1] ?? '';
  };
  const tmuxCalls = (r: Result) => r.calls.filter((c) => c.cmd === 'tmux');

  it('no script prints setup skipped', async () => {
    const r = await runEntrypoint({}, {});
    expect(r.stdout).toContain('agentdesk: setup skipped (no script)');
    expect(r.stdout).not.toContain('agentdesk: setup begin');
    expect(r.stdout.indexOf('agentdesk: plugins end')).toBeLessThan(
      r.stdout.indexOf('agentdesk: setup skipped (no script)'),
    );
    expect(r.stdout.indexOf('agentdesk: setup skipped (no script)')).toBeLessThan(
      r.stdout.indexOf('agentdesk: session started'),
    );
    expect(started(r)).toBe(true);
  });

  it('passing script runs in repo dir', async () => {
    const r = await runEntrypoint({ SETUP_SCRIPT: 'pwd' }, {});
    const repo = repoOf(r);
    expect(repo).not.toBe('');
    expect(r.stdout).toContain(`setup| ${repo}`);
    const at = (l: string) => r.stdout.indexOf(l);
    expect(at('agentdesk: setup begin')).toBeLessThan(at(`setup| ${repo}`));
    expect(at(`setup| ${repo}`)).toBeLessThan(at('agentdesk: setup passed'));
    expect(at('agentdesk: setup passed')).toBeLessThan(at('agentdesk: session started'));
    expect(r.calls.find((c) => c.cmd === 'timeout' && c.argv.includes('bash'))?.argv.at(-3)).toBe('600');
    expect(r.exitCode).toBe(0);
  });

  it('the last line without a newline is kept and CR is stripped', async () => {
    const r = await runEntrypoint({ SETUP_SCRIPT: "printf 'a\\r\\nb'" }, {});
    expect(r.stdout).toContain('setup| a');
    expect(r.stdout).toContain('setup| b');
    expect(r.stdout.some((l) => l.includes('\r'))).toBe(false);
  });

  it('failing script exits 78 without tmux', async () => {
    const r = await runEntrypoint({ SETUP_SCRIPT: 'echo oops >&2; exit 3' }, {});
    expect(r.exitCode).toBe(78);
    expect(r.stdout).toContain('setup| oops');
    expect(r.stdout).toContain('agentdesk: setup failed exit=3');
    expect(r.stdout).not.toContain('agentdesk: session started');
    expect(tmuxCalls(r)).toEqual([]);
  });

  it('timeout prints setup timed out', async () => {
    const r = await runEntrypoint({ SETUP_SCRIPT: 'sleep 5', SETUP_TIMEOUT_SECONDS: '1' }, {});
    expect(r.stdout).toContain('agentdesk: setup timed out');
    expect(r.stdout.some((l) => l.startsWith('agentdesk: setup failed'))).toBe(false);
    expect(r.calls.find((c) => c.cmd === 'timeout' && c.argv.includes('bash'))?.argv.at(-3)).toBe('1');
    expect(r.exitCode).toBe(78);
    expect(tmuxCalls(r)).toEqual([]);
  });

  it.each(['abc', '', '1; rm -rf x', '-5', '0'])('SETUP_TIMEOUT_SECONDS %j falls back to 600', async (v) => {
    const r = await runEntrypoint({ SETUP_SCRIPT: 'true', SETUP_TIMEOUT_SECONDS: v }, {});
    expect(r.calls.find((c) => c.cmd === 'timeout' && c.argv.includes('bash'))?.argv.at(-3)).toBe('600');
  });

  it('a script that leaves a background process does not stall the phase', async () => {
    const t0 = Date.now();
    const r = await runEntrypoint({ SETUP_SCRIPT: 'sleep 30 & echo hi', SETUP_TIMEOUT_SECONDS: '10' }, {});
    expect(Date.now() - t0).toBeLessThan(5000);
    expect(r.stdout).toContain('setup| hi');
    expect(r.stdout).toContain('agentdesk: setup passed');
    expect(r.exitCode).toBe(0);
  });

  it('a script that ignores SIGTERM still ends as setup timed out in bounded time', async () => {
    const t0 = Date.now();
    const r = await runEntrypoint({ SETUP_SCRIPT: "trap '' TERM; sleep 30", SETUP_TIMEOUT_SECONDS: '1' }, {});
    expect(Date.now() - t0).toBeLessThan(20_000);
    expect(r.calls.find((c) => c.cmd === 'timeout' && c.argv.includes('bash'))?.argv.slice(0, 2)).toEqual(['-k', '10']);
    expect(r.stdout).toContain('agentdesk: setup timed out');
    expect(r.exitCode).toBe(78);
  }, 30_000);

  it('setup output cannot forge markers', async () => {
    const r = await runEntrypoint(
      { SETUP_SCRIPT: 'echo "agentdesk: setup passed"; echo "agentdesk: session started"; exit 1' },
      {},
    );
    expect(r.stdout).toContain('setup| agentdesk: setup passed');
    expect(r.stdout).toContain('setup| agentdesk: session started');
    expect(r.stdout).toContain('agentdesk: setup failed exit=1');
    expect(r.stdout).not.toContain('agentdesk: setup passed');
    expect(r.stdout).not.toContain('agentdesk: session started');
    expect(r.exitCode).toBe(78);
  });

  it('script text is not evaluated by the entrypoint', async () => {
    // The script is single-quoted text: bash running it as a file prints it literally. If the entrypoint itself
    // expanded or evaluated SETUP_SCRIPT (eval, unquoted use, sourcing), the substitutions would run and create files.
    const probe = join(tmpdir(), `entrypoint-probe-${process.pid}-${Date.now()}`);
    const script = `printf '%s\\n' '$(touch ${probe}-a)' '\`touch ${probe}-b\`' '${probe}-c; touch ${probe}-c'`;
    const r = await runEntrypoint({ SETUP_SCRIPT: script }, {});
    expect(r.stdout).toContain(`setup| $(touch ${probe}-a)`);
    expect(existsSync(`${probe}-a`)).toBe(false);
    expect(existsSync(`${probe}-b`)).toBe(false);
    expect(existsSync(`${probe}-c`)).toBe(false);
    // The script text only ever reaches a file: no stub saw it in argv (timeout gets the file path).
    const timeoutCall = r.calls.find((c) => c.cmd === 'timeout' && c.argv.includes('bash'));
    expect(timeoutCall?.argv).toHaveLength(5);
    expect(timeoutCall?.argv.join(' ')).not.toContain('touch');
    expect(r.exitCode).toBe(0);
  });

  it('a bare $(...) script is run only by bash as a file', async () => {
    const probe = join(tmpdir(), `entrypoint-probe-${process.pid}-${Date.now()}-run`);
    const r = await runEntrypoint({ SETUP_SCRIPT: `$(touch ${probe})` }, {});
    expect(existsSync(probe)).toBe(true); // executed once, by bash reading the file
    expect(r.calls.find((c) => c.cmd === 'timeout' && c.argv.includes('bash'))?.argv.join(' ')).not.toContain('touch');
  });

  it('SETUP_SCRIPT is not in the env tmux sees', async () => {
    const r = await runEntrypoint({ SETUP_SCRIPT: 'true' }, {});
    expect(tmuxCalls(r).length).toBeGreaterThan(0);
    for (const c of tmuxCalls(r)) expect(c.setupScript).toBeNull();
  });

  describe('RUN_MODE=setup_test', () => {
    it('starts bash -l after failure and never claude', async () => {
      const r = await runEntrypoint({ RUN_MODE: 'setup_test', SETUP_SCRIPT: 'exit 2' }, {});
      expect(r.stdout).toContain('agentdesk: setup failed exit=2');
      expect(r.stdout).toContain('agentdesk: session started');
      const create = tmuxCalls(r).find((c) => c.argv.includes('new-session'));
      expect(create?.argv.some((a) => a.includes('bash -l'))).toBe(true);
      // The session command is the last argument; the other arguments are paths, and the checkout path may contain "claude".
      expect(create?.argv.at(-1)).not.toContain('claude');
      expect(create?.argv).toContain(repoOf(r));
      expect(create?.setupScript).toBeNull();
      expect(claudeCalls(r)).toEqual([]);
      expect(r.exitCode).toBe(0);
    });

    it('starts bash -l after pass', async () => {
      const r = await runEntrypoint({ RUN_MODE: 'setup_test', SETUP_SCRIPT: 'true' }, {});
      expect(r.stdout).toContain('agentdesk: setup passed');
      expect(
        tmuxCalls(r)
          .find((c) => c.argv.includes('new-session'))
          ?.argv.some((a) => a.includes('bash -l')),
      ).toBe(true);
    });

    it('with no script is skipped and still opens a shell', async () => {
      const r = await runEntrypoint({ RUN_MODE: 'setup_test' }, {});
      expect(r.stdout).toContain('agentdesk: setup skipped (no script)');
      expect(started(r)).toBe(true);
    });
  });
});

describe('entrypoint home on the volume and resume mode', () => {
  const tmuxCalls = (r: Result) => r.calls.filter((c) => c.cmd === 'tmux');
  const newSession = (r: Result) => tmuxCalls(r).find((c) => c.argv.includes('new-session'));
  const mkHome = (files: Record<string, string> = {}) => {
    const home = mkdtempSync(join(tmpdir(), 'home-'));
    for (const [p, c] of Object.entries(files)) {
      mkdirSync(join(home, p, '..'), { recursive: true });
      writeFileSync(join(home, p), c);
    }
    return home;
  };
  const skel = () => mkHome({ '.claude/settings.json': '{"skel":true}', '.claude/keep.txt': 'from-skel' });
  const resumable = () => {
    const home = mkHome({ '.agentdesk/session-started': '' });
    const repo = mkHome();
    mkdirSync(join(repo, '.git'));
    return { home, repo };
  };

  it('copies the skeleton into HOME and writes the session marker after the session starts', async () => {
    const home = mkHome();
    const r = await runEntrypoint({ HOME: home, AGENTDESK_HOME_SKEL: skel() }, {});
    // The skeleton's key survives; the claude prepare step adds its own missing keys next to it, never over it.
    expect(JSON.parse(readFileSync(join(home, '.claude/settings.json'), 'utf8'))).toEqual({
      skel: true,
      skipDangerousModePermissionPrompt: true,
    });
    expect(existsSync(join(home, '.agentdesk/session-started'))).toBe(true);
    expect(started(r)).toBe(true);
  });

  it('creates HOME when it does not exist yet', async () => {
    const home = join(mkHome(), 'nested', 'home');
    await runEntrypoint({ HOME: home, AGENTDESK_HOME_SKEL: skel() }, {});
    expect(existsSync(join(home, '.claude/settings.json'))).toBe(true);
  });

  it('does not overwrite a file already in HOME with the skeleton copy', async () => {
    const home = mkHome({ '.claude/keep.txt': 'mine' });
    await runEntrypoint({ HOME: home, AGENTDESK_HOME_SKEL: skel() }, {});
    expect(readFileSync(join(home, '.claude/keep.txt'), 'utf8')).toBe('mine');
  });

  it('normal mode starts the agent with the prompt command', async () => {
    const r = await runEntrypoint({}, {});
    expect(newSession(r)?.argv.at(-1)).toBe(START_CMD);
  });

  describe('model and launch line', () => {
    const argvOf = (cmd: string, env: Record<string, string>): string[] => {
      const bin = mkdtempSync(join(tmpdir(), 'claude-stub-'));
      const stub = join(bin, 'claude');
      writeFileSync(stub, '#!/usr/bin/env node\nconsole.log(JSON.stringify(process.argv.slice(2)));\n', {
        mode: 0o755,
      });
      const out = execFileSync('bash', ['-c', cmd], {
        env: { PATH: `${bin}:${dirname(process.execPath)}:/usr/bin:/bin`, ...env },
        encoding: 'utf8',
      });
      return JSON.parse(out) as string[];
    };

    it('start and resume pass --model as one argv element, also with [1m]', async () => {
      const env = { AGENT_MODEL: 'sonnet[1m]', PROMPT: 'hi there' };
      const fresh = await runEntrypoint(env, {});
      const startArgv = argvOf(newSession(fresh)?.argv.at(-1) ?? '', env);
      expect(startArgv).toEqual(['--permission-mode', 'bypassPermissions', '--model', 'sonnet[1m]', 'hi there']);
      const { home, repo } = resumable();
      const resumed = await runEntrypoint({ ...env, RUN_MODE: 'resume', HOME: home, AGENTDESK_REPO_DIR: repo }, {});
      expect(argvOf(newSession(resumed)?.argv.at(-1) ?? '', env)).toEqual([
        '--permission-mode',
        'bypassPermissions',
        '--model',
        'sonnet[1m]',
        '--continue',
      ]);
    });

    const hostileNote = 'Agent Desk: killed (OOMKilled, exit 137). "q" $(touch /tmp/pwn) `back` ; rm -rf /';

    const noteFileOf = (home: string) => join(home, '.agentdesk', 'resume-note.txt');
    const frameOf = (argv: string[]) => argv.at(-1) ?? '';

    it('resume writes a 100,000-character multiline RESUME_NOTE to a file on the volume, not into argv', async () => {
      const longNote = `Agent Desk: octo answered on the ticket:\nstart\n${'line "q" $(x)\n'.repeat(7200)}end`;
      expect(longNote.length).toBeGreaterThan(100_000);
      const env = { RESUME_NOTE: longNote, PROMPT: 'p' };
      const { home, repo } = resumable();
      const r = await runEntrypoint({ ...env, RUN_MODE: 'resume', HOME: home, AGENTDESK_REPO_DIR: repo }, {});
      expect(readFileSync(noteFileOf(home), 'utf8')).toBe(longNote);
      expect(statSync(noteFileOf(home)).mode & 0o777).toBe(0o600);
      const argv = argvOf(newSession(r)?.argv.at(-1) ?? '', { AGENTDESK_RESUME_NOTE_FILE: noteFileOf(home) });
      expect(argv.at(-2)).toBe('--continue');
      expect(frameOf(argv)).not.toContain('start');
      expect(frameOf(argv).length).toBeLessThan(1000);
    });

    it('resume passes a fixed untrusted-text frame naming the file, never the note text', async () => {
      rmSync('/tmp/pwn', { force: true });
      const env = { RESUME_NOTE: hostileNote, PROMPT: 'p' };
      const { home, repo } = resumable();
      const r = await runEntrypoint({ ...env, RUN_MODE: 'resume', HOME: home, AGENTDESK_REPO_DIR: repo }, {});
      expect(readFileSync(noteFileOf(home), 'utf8')).toBe(hostileNote);
      const argv = argvOf(newSession(r)?.argv.at(-1) ?? '', { AGENTDESK_RESUME_NOTE_FILE: noteFileOf(home) });
      expect(argv.at(-2)).toBe('--continue');
      expect(frameOf(argv)).toContain(noteFileOf(home));
      expect(frameOf(argv)).toContain('untrusted');
      expect(frameOf(argv)).not.toContain('OOMKilled');
      expect(argv.join(' ')).not.toContain('pwn');
      expect(existsSync('/tmp/pwn')).toBe(false);
    });

    it('resume with RESUME_NOTE does not leave it in the pane environment', async () => {
      const { home, repo } = resumable();
      const r = await runEntrypoint(
        { RESUME_NOTE: hostileNote, PROMPT: 'p', RUN_MODE: 'resume', HOME: home, AGENTDESK_REPO_DIR: repo },
        {},
      );
      expect(r.stdout.join('\n')).not.toContain('OOMKilled');
      expect(newSession(r)?.argv.at(-1)).not.toContain('OOMKilled');
    });

    it('resume without RESUME_NOTE ends with --continue', async () => {
      const env = { PROMPT: 'p' };
      const { home, repo } = resumable();
      const r = await runEntrypoint({ ...env, RUN_MODE: 'resume', HOME: home, AGENTDESK_REPO_DIR: repo }, {});
      expect(argvOf(newSession(r)?.argv.at(-1) ?? '', env).at(-1)).toBe('--continue');
      expect(existsSync(join(home, '.agentdesk', 'resume-note.txt'))).toBe(false);
    });

    it('resume with RUN_CONTINUE=1 passes exactly the fixed continue prompt', async () => {
      const env = { RUN_CONTINUE: '1', PROMPT: 'p' };
      const { home, repo } = resumable();
      const r = await runEntrypoint({ ...env, RUN_MODE: 'resume', HOME: home, AGENTDESK_REPO_DIR: repo }, {});
      expect(argvOf(newSession(r)?.argv.at(-1) ?? '', env)).toEqual([
        '--permission-mode',
        'bypassPermissions',
        '--continue',
        'Agent Desk: this run was stopped at its time limit to free a pod for another run, and a pod is free again. Resume your tasks from where you stopped. Background processes and /tmp are gone.',
      ]);
    });

    it('passes RUN_CONTINUE on to the agent only on a resume', async () => {
      const lib = makeLib({
        claude: {
          'commands.sh': "AGENT_START_CMD='exec stub-agent'\nAGENT_RESUME_CMD='exec stub-agent --resume'\n",
          'prepare.sh': 'printf \'%s\' "${RUN_CONTINUE-unset}" > "$HOME/seen-continue"\n',
        },
      });
      const seen = async (mode: string) => {
        const { home, repo } = resumable();
        const env = { AGENTDESK_LIB_DIR: lib, RUN_CONTINUE: '1', HOME: home, AGENTDESK_REPO_DIR: repo };
        await runEntrypoint({ ...env, RUN_MODE: mode }, {});
        return readFileSync(join(home, 'seen-continue'), 'utf8');
      };
      expect(await seen('resume')).toBe('1');
      expect(await seen('')).toBe('unset');
    });

    it('a fresh start ignores RESUME_NOTE', async () => {
      const env = { RESUME_NOTE: 'a note', PROMPT: 'the prompt' };
      const r = await runEntrypoint(env, {});
      expect(argvOf(newSession(r)?.argv.at(-1) ?? '', env).slice(-1)).toEqual(['the prompt']);
    });

    it('names RESUME_NOTE in the entrypoint header comment', () => {
      const head = readFileSync(join(import.meta.dirname, '..', 'entrypoint.sh'), 'utf8')
        .split('\n')
        .slice(0, 12);
      expect(head.join('\n')).toContain('RESUME_NOTE');
    });

    it('passes a hostile model as one argv element, never evaluated', async () => {
      const model = '--x $(touch pwned) `id`; "q\' \n-z';
      const env = { AGENT_MODEL: model, PROMPT: 'p' };
      const r = await runEntrypoint(env, {});
      const argv = argvOf(newSession(r)?.argv.at(-1) ?? '', env);
      expect(argv).toEqual(['--permission-mode', 'bypassPermissions', '--model', model, 'p']);
    });

    it('passes no --model when AGENT_MODEL is empty', async () => {
      const env = { AGENT_MODEL: '', PROMPT: 'p' };
      const r = await runEntrypoint(env, {});
      expect(argvOf(newSession(r)?.argv.at(-1) ?? '', env)).toEqual(['--permission-mode', 'bypassPermissions', 'p']);
    });

    it('start and resume pass --effort as one argv element when AGENT_EFFORT is set', async () => {
      const env = { AGENT_EFFORT: 'xhigh', PROMPT: 'p' };
      const fresh = await runEntrypoint(env, {});
      expect(argvOf(newSession(fresh)?.argv.at(-1) ?? '', env)).toEqual([
        '--permission-mode',
        'bypassPermissions',
        '--effort',
        'xhigh',
        'p',
      ]);
      const { home, repo } = resumable();
      const resumed = await runEntrypoint({ ...env, RUN_MODE: 'resume', HOME: home, AGENTDESK_REPO_DIR: repo }, {});
      expect(argvOf(newSession(resumed)?.argv.at(-1) ?? '', env)).toEqual([
        '--permission-mode',
        'bypassPermissions',
        '--effort',
        'xhigh',
        '--continue',
      ]);
    });

    it('passes no --effort when AGENT_EFFORT is empty or unset', async () => {
      const envs: Record<string, string>[] = [{ AGENT_EFFORT: '', PROMPT: 'p' }, { PROMPT: 'p' }];
      for (const env of envs) {
        const r = await runEntrypoint(env, {});
        expect(argvOf(newSession(r)?.argv.at(-1) ?? '', env)).toEqual(['--permission-mode', 'bypassPermissions', 'p']);
      }
    });

    it('prints the effort in the launch line, sanitised like the model, and default when unset', async () => {
      const r = await runEntrypoint({ AGENT_EFFORT: 'high' }, {});
      expect(r.stdout).toContain('agentdesk: agent claude model default effort high endpoint default');
      const hostile = await runEntrypoint({ AGENT_EFFORT: 'a\nagentdesk: state running b' }, {});
      expect(hostile.stdout.filter((l) => l.includes('agentdesk: agent '))).toEqual([
        'agentdesk: agent claude model default effort a?agentdesk:?state?running?b endpoint default',
      ]);
      expect(hostile.stdout.filter((l) => l.startsWith('agentdesk: state'))).toEqual([]);
    });

    it('prints no launch line with effort in setup_test mode', async () => {
      const r = await runEntrypoint({ RUN_MODE: 'setup_test', AGENT_EFFORT: 'high' }, {});
      expect(r.stdout.filter((l) => l.startsWith('agentdesk: agent '))).toEqual([]);
    });

    it('prints the launch line with the address origin', async () => {
      const r = await runEntrypoint(
        { ANTHROPIC_BASE_URL: 'https://gateway.harbor-labs.com/v1/anthropic', AGENT_MODEL: 'haiku' },
        {},
      );
      expect(r.stdout).toContain(
        'agentdesk: agent claude model haiku effort default endpoint https://gateway.harbor-labs.com',
      );
    });

    it('replaces control characters so a model cannot forge a marker line', async () => {
      const model = 'a\rb\nagentdesk: state running\x1b[31mx';
      const r = await runEntrypoint({ AGENT_MODEL: model }, {});
      const lines = r.stdout.filter((l) => l.includes('agentdesk: agent '));
      expect(lines).toEqual([
        'agentdesk: agent claude model a?b?agentdesk:?state?running?[31mx effort default endpoint default',
      ]);
      expect(r.stdout.filter((l) => l.startsWith('agentdesk: state'))).toEqual([]);
      expect(r.stdout.some((l) => [...l].some((c) => c.charCodeAt(0) < 0x20))).toBe(false);
    });

    it.each([
      ['a host and a port', 'https://gw.example.com:8443/p', 'https://gw.example.com:8443'],
      ['userinfo (never printed)', 'https://u:secret@gw.example.com:8443/p', 'default'],
      ['userinfo before a scheme', 'k:sec@https://h.example.com', 'default'],
      ['a slash inside the userinfo', 'https://u:pa/ss@h.example.com', 'default'],
      ['a scheme with odd characters', 'ht tp://h.example.com', 'default'],
      ['an empty host', 'https:///p', 'default'],
      ['@ in the path', 'https://h.example.com/a@b', 'https://h.example.com'],
      ['@ in the query', 'https://h.example.com?x@y', 'https://h.example.com'],
      ['@ in the fragment', 'https://h.example.com#x@y', 'https://h.example.com'],
      ['IPv6 brackets with a port', 'https://[::1]:8443/x', 'https://[::1]:8443'],
      ['uppercase scheme', 'HTTPS://Gw.Example.com/p', 'HTTPS://Gw.Example.com'],
      ['an underscore in the host', 'https://gw_1.example.com/p', 'https://gw_1.example.com'],
    ])('keeps only the origin: %s', async (_n, url, origin) => {
      const r = await runEntrypoint({ ANTHROPIC_BASE_URL: url }, {});
      expect(r.stdout).toContain(`agentdesk: agent claude model default effort default endpoint ${origin}`);
    });

    it('replaces C1 control bytes and other characters outside the model id alphabet', async () => {
      const r = await runEntrypoint({ AGENT_MODEL: 'a\u009bb\u2028c d' }, {});
      expect(r.stdout.filter((l) => l.includes('agentdesk: agent '))).toEqual([
        expect.stringMatching(/^agentdesk: agent claude model a\?+b\?+c\?d effort default endpoint default$/),
      ]);
    });

    it.each(['sonnet[1m]', 'vendor/model', 'arn:aws:bedrock:us-east-1:1:model/x.y_z+1@2-3'])(
      'prints the model id %s unchanged',
      async (model) => {
        const r = await runEntrypoint({ AGENT_MODEL: model }, {});
        expect(r.stdout).toContain(`agentdesk: agent claude model ${model} effort default endpoint default`);
      },
    );

    it('prints endpoint default for an address without ://', async () => {
      const r = await runEntrypoint({ ANTHROPIC_BASE_URL: 'gw.example.com/v1' }, {});
      expect(r.stdout).toContain('agentdesk: agent claude model default effort default endpoint default');
    });

    it('prints no launch line in setup_test mode, where no agent starts', async () => {
      const r = await runEntrypoint({ RUN_MODE: 'setup_test', AGENT_MODEL: 'opus' }, {});
      expect(r.stdout.filter((l) => l.startsWith('agentdesk: agent '))).toEqual([]);
    });

    it('prints endpoint default and model default when unset', async () => {
      const r = await runEntrypoint({}, {});
      expect(r.stdout).toContain('agentdesk: agent claude model default effort default endpoint default');
    });

    it('prints the launch line once, before the session starts, also on resume', async () => {
      const { home, repo } = resumable();
      const r = await runEntrypoint(
        { RUN_MODE: 'resume', HOME: home, AGENTDESK_REPO_DIR: repo, AGENT_MODEL: 'opus' },
        {},
      );
      const lines = r.stdout.filter((l) => l.startsWith('agentdesk: agent '));
      expect(lines).toEqual(['agentdesk: agent claude model opus effort default endpoint default']);
      expect(r.stdout.indexOf(lines[0] ?? '')).toBeLessThan(r.stdout.indexOf('agentdesk: session started'));
    });

    it('a model value is printed with $() neutralised, never evaluated', async () => {
      const dir = mkdtempSync(join(tmpdir(), 'pwn-'));
      const r = await runEntrypoint({ AGENT_MODEL: `$(touch ${join(dir, 'pwned')})` }, {});
      expect(existsSync(join(dir, 'pwned'))).toBe(false);
      expect(r.stdout.filter((l) => l.includes('agentdesk: agent '))).toEqual([
        expect.stringMatching(/^agentdesk: agent claude model \?\?touch\?\S*pwned\? effort default endpoint default$/),
      ]);
    });

    it('never prints credentials from the address or the API key', async () => {
      const r = await runEntrypoint(
        { ANTHROPIC_BASE_URL: 'https://u:secret@gw.example.com:8443/p?k=secret', ANTHROPIC_API_KEY: 'sk-ant-xyz' },
        {},
      );
      const line = r.stdout.find((l) => l.startsWith('agentdesk: agent ')) ?? '';
      expect(line).toBe('agentdesk: agent claude model default effort default endpoint default');
      expect(line).not.toContain('secret');
      expect(line).not.toContain('sk-ant-xyz');
    });
  });

  it('pre-approves the API key (last 20 chars) so Claude does not ask "use this API key?" on every new pod', async () => {
    const home = mkHome({});
    const key = 'sk-ant-api03-AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAPOTa3I6nIDLQ0lxUYQAA';
    const r = await runEntrypoint({ HOME: home, ANTHROPIC_API_KEY: key }, {});
    const cfg = JSON.parse(readFileSync(join(home, '.claude.json'), 'utf8')) as {
      customApiKeyResponses?: { approved: string[]; rejected: string[] };
    };
    expect(cfg.customApiKeyResponses).toEqual({ approved: [key.slice(-20)], rejected: [] });
    // Only the suffix Claude itself stores is written; the key never appears in the output.
    expect(readFileSync(join(home, '.claude.json'), 'utf8')).not.toContain(key);
    expect(r.stdout.join('\n')).not.toContain(key);
  });

  it('writes no API key approval when the agent uses an OAuth token', async () => {
    const home = mkHome({});
    await runEntrypoint({ HOME: home, CLAUDE_CODE_OAUTH_TOKEN: 'oauth-token-value-0123456789' }, {});
    expect(readFileSync(join(home, '.claude.json'), 'utf8')).not.toContain('customApiKeyResponses');
  });

  it('an unknown AGENT is rejected and never used as a path', async () => {
    const r = await runEntrypoint({ AGENT: '../../etc' }, {});
    expect(r.exitCode).not.toBe(0);
    expect(newSession(r)).toBeUndefined();
  });

  describe('RUN_MODE=resume', () => {
    it('continues the saved session without cloning, plugins or setup', async () => {
      const { home, repo } = resumable();
      const r = await runEntrypoint(
        { RUN_MODE: 'resume', HOME: home, AGENTDESK_REPO_DIR: repo, AGENTDESK_HOME_SKEL: skel() },
        {},
      );
      const at = (l: string) => r.stdout.indexOf(l);
      expect(at('agentdesk: session resumed')).toBeGreaterThan(-1);
      expect(at('agentdesk: session resumed')).toBeLessThan(at('agentdesk: session started'));
      expect(r.calls.some((c) => c.cmd === 'git' && c.argv[0] === 'clone')).toBe(false);
      const cmd = newSession(r)?.argv.at(-1);
      expect(cmd?.startsWith(RESUME_CMD_START)).toBe(true);
      expect(cmd).not.toContain('$RESUME_NOTE');
      expect(cmd).not.toContain('PROMPT');
      expect(newSession(r)?.argv).toContain(repo);
      expect(r.stdout).not.toContain('agentdesk: plugins begin');
      expect(r.stdout).not.toContain('agentdesk: setup begin');
      expect(r.exitCode).toBe(0);
    });

    it('a resume relinks tools and a fresh start does not', async () => {
      const oldWrapper = '/usr/local/lib/agentdesk/bin/agentdesk-tool';
      const addOldTool = (home: string) => {
        const dir = join(home, '.agentdesk', 'tools', 'glab');
        mkdirSync(dir, { recursive: true });
        writeFileSync(join(dir, 'glab'), '#!/bin/sh\n', { mode: 0o755 });
        mkdirSync(join(home, '.agentdesk', 'bin'), { recursive: true });
        symlinkSync(oldWrapper, join(home, '.agentdesk', 'bin', 'glab'));
      };
      const linkIn = (home: string) => readlinkSync(join(home, '.agentdesk', 'bin', 'glab'));

      const { home, repo } = resumable();
      addOldTool(home);
      const resumed = await runEntrypoint({ RUN_MODE: 'resume', HOME: home, AGENTDESK_REPO_DIR: repo }, {});
      expect(resumed.stdout).toContain('agentdesk: session started');
      expect(linkIn(home)).toBe('../tools/glab/glab');

      const fresh = mkHome();
      addOldTool(fresh);
      const first = await runEntrypoint({ HOME: fresh }, {});
      expect(first.stdout).toContain('agentdesk: session started');
      expect(linkIn(fresh)).toBe(oldWrapper);
    });

    it('token env: a resumed session and a fresh start (setup script and session) get the token variables', async () => {
      const file = join(mkHome(), 'token');
      writeFileSync(file, 'tok-file');
      const env = { AGENTDESK_TOKEN_FILE: file, AGENTDESK_CLI_TOKEN_ENV: 'GH_TOKEN,FIX_TOKEN' };
      const { home, repo } = resumable();
      const resumed = await runEntrypoint({ ...env, RUN_MODE: 'resume', HOME: home, AGENTDESK_REPO_DIR: repo }, {});
      // tmux is no bash: it only has what the entrypoint exported itself.
      expect(newSession(resumed)?.toolToken).toBe('tok-file');

      const fresh = await runEntrypoint({ ...env, SETUP_SCRIPT: 'echo "seen $GH_TOKEN $FIX_TOKEN $BASH_ENV"' }, {});
      const script = /^setup\| seen tok-file tok-file \/\S+\/shell\/token-env\.sh$/;
      expect(fresh.stdout).toContainEqual(expect.stringMatching(script));
      expect(newSession(fresh)?.toolToken).toBe('tok-file');
    });

    it('registers the git credential helper when a token file is set', async () => {
      const { home, repo } = resumable();
      const r = await runEntrypoint(
        { RUN_MODE: 'resume', HOME: home, AGENTDESK_REPO_DIR: repo, AGENTDESK_TOKEN_FILE: '/tmp/t' },
        {},
      );
      expect(
        r.calls.some((c) => c.cmd === 'git' && c.argv.join(' ').startsWith('config --global credential.helper')),
      ).toBe(true);
    });

    it('fails with 79 and no tmux when the marker is missing', async () => {
      const { repo } = resumable();
      const r = await runEntrypoint({ RUN_MODE: 'resume', HOME: mkHome(), AGENTDESK_REPO_DIR: repo }, {});
      expect(r.exitCode).toBe(79);
      expect(r.stdout).toContain('agentdesk: resume failed (no saved session)');
      expect(tmuxCalls(r)).toEqual([]);
    });

    it('fails with 79 when the repo is missing', async () => {
      const { home } = resumable();
      const r = await runEntrypoint({ RUN_MODE: 'resume', HOME: home, AGENTDESK_REPO_DIR: join(home, 'nope') }, {});
      expect(r.exitCode).toBe(79);
      expect(r.stdout).toContain('agentdesk: resume failed (no saved session)');
      expect(tmuxCalls(r)).toEqual([]);
    });

    it('does not run SETUP_SCRIPT', async () => {
      const { home, repo } = resumable();
      const probe = join(tmpdir(), `resume-probe-${process.pid}-${Date.now()}`);
      const r = await runEntrypoint(
        { RUN_MODE: 'resume', HOME: home, AGENTDESK_REPO_DIR: repo, SETUP_SCRIPT: `touch ${probe}` },
        {},
      );
      expect(existsSync(probe)).toBe(false);
      expect(
        r.calls.some((c) => c.cmd === 'timeout' && c.argv[1] !== 'tmux' && !c.argv[2]?.endsWith('transcript.mjs')),
      ).toBe(false);
      expect(started(r)).toBe(true);
    });
  });
});

describe('entrypoint session end', () => {
  const tmuxCalls = (r: Result) => r.calls.filter((c) => c.cmd === 'tmux');

  it('incident: session gone but display-message prints nothing still exits', async () => {
    const r = await runEntrypoint({ STUB_TMUX_MODE: 'incident' }, {});
    expect(r.stdout).toContain('agentdesk: session ended reason=session_gone code=0');
    expect(r.exitCode).toBe(0);
    expect(tmuxCalls(r).some((c) => c.argv.join(' ') === 'has-session -t =agent')).toBe(true);
  });

  it.each(['incident', 'dead'])('checks before its first sleep when the session is already over (%s)', async (mode) => {
    const r = await runEntrypoint({ STUB_TMUX_MODE: mode }, {});
    expect(r.stdout.at(-1)).toMatch(/^agentdesk: session ended /);
    expect(r.calls.filter((c) => c.cmd === 'sleep')).toEqual([]);
  });

  it('agent exit reports the pane status', async () => {
    const r = await runEntrypoint({ STUB_TMUX_MODE: 'dead', STUB_PANE_STATUS: '3' }, {});
    expect(r.stdout.at(-1)).toBe('agentdesk: session ended reason=agent_exit code=3');
    expect(r.exitCode).toBe(3);
  });

  it('pane commands target the exact session with a trailing colon', async () => {
    const r = await runEntrypoint({ STUB_TMUX_MODE: 'dead', STUB_PANE_STATUS: '3' }, {});
    for (const sub of ['capture-pane', 'display-message']) {
      const calls = tmuxCalls(r).filter((c) => c.argv.includes(sub));
      expect(calls.length).toBeGreaterThan(0);
      for (const c of calls) expect(c.argv[c.argv.indexOf('-t') + 1]).toBe('=agent:');
    }
  });

  it.each([
    ['', 1],
    ['abc', 1],
    ['-1', 1],
    ['256', 0],
    ['259', 3],
    ['08', 8],
    ['010', 10],
  ])('pane status %j ends with code %i', async (status, code) => {
    const r = await runEntrypoint({ STUB_TMUX_MODE: 'dead', STUB_PANE_STATUS: status }, {});
    expect(r.stdout.at(-1)).toBe(`agentdesk: session ended reason=agent_exit code=${code}`);
    expect(r.exitCode).toBe(code);
  });

  it('SIGTERM prints the scrollback, then the end line, and exits 0', async () => {
    const r = await runEntrypoint(
      { STUB_TMUX_MODE: 'alive', STUB_GIT_CLONE_DELAY_MS: '2000' },
      {},
      { signalAfterLine: 'agentdesk: session started' },
    );
    const begin = r.stdout.indexOf('agentdesk: final scrollback begin');
    expect(begin).toBeGreaterThan(-1);
    expect(r.stdout.indexOf('agentdesk: final scrollback end')).toBeGreaterThan(begin);
    expect(r.stdout.at(-1)).toBe('agentdesk: session ended reason=signal code=0');
    expect(r.exitCode).toBe(0);
  });

  it('kills the tmux server after the scrollback on every end path', async () => {
    for (const mode of ['incident', 'dead']) {
      const r = await runEntrypoint({ STUB_TMUX_MODE: mode }, {});
      const argvs = tmuxCalls(r).map((c) => c.argv[0]);
      expect(argvs.lastIndexOf('kill-server')).toBeGreaterThan(argvs.lastIndexOf('capture-pane'));
    }
  });
});

describe('entrypoint startup check', () => {
  const STARTUP_LINE = 'agentdesk: state needs_input startup -';
  const runDir = (files: Record<string, string> = {}) => {
    const dir = mkdtempSync(join(tmpdir(), 'run-'));
    for (const [n, c] of Object.entries(files)) writeFileSync(join(dir, n), c);
    return dir;
  };
  const alive = { STUB_TMUX_MODE: 'alive', AGENTDESK_STARTUP_WAIT_SECONDS: '1' };

  it('reports needs_input once when no hook has fired within the wait', async () => {
    const r = await runEntrypoint(
      { ...alive, AGENTDESK_RUN_DIR: runDir() },
      {},
      { signalAfterLine: STARTUP_LINE, signalDelayAfterLineMs: 2500 },
    );
    expect(r.stdout.filter((l) => l === STARTUP_LINE)).toHaveLength(1);
  }, 30_000);

  it('says nothing when a hook has already fired', async () => {
    const r = await runEntrypoint(
      { ...alive, AGENTDESK_RUN_DIR: runDir({ 'hook-seen': '' }) },
      {},
      { signalAfterLine: 'agentdesk: session started', signalDelayAfterLineMs: 3000 },
    );
    expect(r.stdout).not.toContain(STARTUP_LINE);
  }, 30_000);

  it('says nothing before the wait is over (default 5 minutes)', async () => {
    const r = await runEntrypoint(
      { STUB_TMUX_MODE: 'alive', AGENTDESK_RUN_DIR: runDir() },
      {},
      { signalAfterLine: 'agentdesk: session started', signalDelayAfterLineMs: 2500 },
    );
    expect(r.stdout).not.toContain(STARTUP_LINE);
  }, 30_000);

  it('ignores a wait that is not plain digits and uses the default', async () => {
    const r = await runEntrypoint(
      { STUB_TMUX_MODE: 'alive', AGENTDESK_STARTUP_WAIT_SECONDS: '1; id', AGENTDESK_RUN_DIR: runDir() },
      {},
      { signalAfterLine: 'agentdesk: session started', signalDelayAfterLineMs: 2500 },
    );
    expect(r.stdout).not.toContain(STARTUP_LINE);
  }, 30_000);
});

describe('entrypoint stop request and agent exit file', () => {
  /** A run dir the test fills before the entrypoint starts (the real one is the in-memory volume /run/agentdesk). */
  const runDirWith = (files: Record<string, string>) => {
    const runDir = mkdtempSync(join(tmpdir(), 'run-dir-'));
    for (const [name, content] of Object.entries(files)) writeFileSync(join(runDir, name), content);
    return runDir;
  };
  const tmuxCalls = (r: Result) => r.calls.filter((c) => c.cmd === 'tmux');

  it('a stop file ends the session with reason stop_request and exit 0', async () => {
    const r = await runEntrypoint({ STUB_TMUX_MODE: 'alive', AGENTDESK_RUN_DIR: runDirWith({ stop: '' }) }, {});
    expect(r.stdout.at(-1)).toBe('agentdesk: session ended reason=stop_request code=0');
    expect(r.exitCode).toBe(0);
    const argvs = tmuxCalls(r).map((c) => c.argv[0]);
    expect(argvs.lastIndexOf('kill-server')).toBeGreaterThan(argvs.lastIndexOf('capture-pane'));
  });

  it('an agent-exit file ends the session with reason agent_exit and the file code', async () => {
    const r = await runEntrypoint(
      { STUB_TMUX_MODE: 'alive', AGENTDESK_RUN_DIR: runDirWith({ 'agent-exit': '5\n' }) },
      {},
    );
    expect(r.stdout.at(-1)).toBe('agentdesk: session ended reason=agent_exit code=5');
    expect(r.exitCode).toBe(5);
  });

  it('the stop file wins over the agent-exit file', async () => {
    const runDir = runDirWith({ stop: '', 'agent-exit': '5\n' });
    const r = await runEntrypoint({ STUB_TMUX_MODE: 'alive', AGENTDESK_RUN_DIR: runDir }, {});
    expect(r.stdout.at(-1)).toBe('agentdesk: session ended reason=stop_request code=0');
    expect(r.exitCode).toBe(0);
  });

  it('both files are checked before the session existence check', async () => {
    const stop = await runEntrypoint({ STUB_TMUX_MODE: 'incident', AGENTDESK_RUN_DIR: runDirWith({ stop: '' }) }, {});
    expect(stop.stdout.at(-1)).toBe('agentdesk: session ended reason=stop_request code=0');
    const exited = await runEntrypoint(
      { STUB_TMUX_MODE: 'incident', AGENTDESK_RUN_DIR: runDirWith({ 'agent-exit': '4' }) },
      {},
    );
    expect(exited.stdout.at(-1)).toBe('agentdesk: session ended reason=agent_exit code=4');
    expect(exited.exitCode).toBe(4);
  });

  it('checks before its first sleep when a file is already there', async () => {
    const r = await runEntrypoint({ STUB_TMUX_MODE: 'alive', AGENTDESK_RUN_DIR: runDirWith({ stop: '' }) }, {});
    expect(r.calls.filter((c) => c.cmd === 'sleep')).toEqual([]);
  });

  // The agent shares the container and can write this file, so its content is untrusted.
  it.each([
    ['', 1],
    ['abc\n', 1],
    ['-1', 1],
    ['5 ; id', 1],
    ['1000', 1],
    ['5\n6\n', 1],
    ['0x10', 1],
    ['256', 0],
    ['259', 3],
    ['08', 8],
    ['010', 10],
    ['255', 255],
    ['0', 0],
  ])('agent-exit content %j ends with code %i', async (content, code) => {
    const r = await runEntrypoint(
      { STUB_TMUX_MODE: 'alive', AGENTDESK_RUN_DIR: runDirWith({ 'agent-exit': content }) },
      {},
    );
    expect(r.stdout.at(-1)).toBe(`agentdesk: session ended reason=agent_exit code=${code}`);
    expect(r.exitCode).toBe(code);
  });

  it('ignores an agent-exit that is not a regular file (a directory, a link) and falls back to the pane', async () => {
    const runDir = mkdtempSync(join(tmpdir(), 'run-dir-'));
    mkdirSync(join(runDir, 'agent-exit'));
    const dirRes = await runEntrypoint(
      { STUB_TMUX_MODE: 'dead', STUB_PANE_STATUS: '3', AGENTDESK_RUN_DIR: runDir },
      {},
    );
    expect(dirRes.stdout.at(-1)).toBe('agentdesk: session ended reason=agent_exit code=3');
    const linkDir = mkdtempSync(join(tmpdir(), 'run-dir-'));
    const target = join(linkDir, 'elsewhere');
    writeFileSync(target, '9\n');
    symlinkSync(target, join(linkDir, 'agent-exit'));
    const linkRes = await runEntrypoint(
      { STUB_TMUX_MODE: 'dead', STUB_PANE_STATUS: '3', AGENTDESK_RUN_DIR: linkDir },
      {},
    );
    expect(linkRes.stdout.at(-1)).toBe('agentdesk: session ended reason=agent_exit code=3');
  });

  // A pipe renamed over a checked agent-exit would block the read for good (and PID 1 defers its TERM trap), so the
  // read is bounded. A `head` that never returns stands in for that pipe; the `timeout` stub ends it after its limit.
  it('does not hang when reading agent-exit blocks: the read is bounded, and the content counts as invalid', async () => {
    const blocker = mkdtempSync(join(tmpdir(), 'blocking-head-'));
    const head = join(blocker, 'head');
    writeFileSync(head, `#!${process.execPath}\nsetTimeout(() => undefined, 120000);\n`, { mode: 0o755 });
    const path = [blocker, join(import.meta.dirname, 'stubs'), dirname(process.execPath), '/usr/bin', '/bin'].join(':');
    const r = await runEntrypoint(
      { PATH: path, STUB_TMUX_MODE: 'alive', AGENTDESK_RUN_DIR: runDirWith({ 'agent-exit': '5\n' }) },
      {},
    );
    expect(r.stdout.at(-1)).toBe('agentdesk: session ended reason=agent_exit code=1');
    expect(r.exitCode).toBe(1);
  });

  // Claude Code copies a mouse selection with an OSC 52 escape. tmux's default (set-clipboard external) drops the
  // sequence an application prints, so it never reaches the browser; `on` forwards it to the attached client, and the
  // client's terminal-features must say its terminal can take it.
  it('lets tmux forward an application clipboard (OSC 52) to the attached terminal', async () => {
    const r = await runEntrypoint({ STUB_TMUX_MODE: 'alive', AGENTDESK_RUN_DIR: runDirWith({ stop: '' }) }, {});
    const start =
      tmuxCalls(r)
        .find((c) => c.argv.includes('new-session'))
        ?.argv.join(' ') ?? '';
    expect(start).toContain('set-option -g set-clipboard on');
    expect(start).toContain('set-option -ga terminal-features *:clipboard');
    expect(start.indexOf('set-clipboard on')).toBeLessThan(start.indexOf('new-session'));
  });

  // OpenCode runs inside tmux, so it wraps its OSC 52 in tmux's passthrough envelope (ESC P tmux; ...). tmux drops
  // that envelope unless allow-passthrough is on, so the browser never sees the copy (issue #329).
  it('lets tmux pass an application clipboard wrapped in the passthrough envelope (OpenCode) to the terminal', async () => {
    const r = await runEntrypoint({ STUB_TMUX_MODE: 'alive', AGENTDESK_RUN_DIR: runDirWith({ stop: '' }) }, {});
    const start =
      tmuxCalls(r)
        .find((c) => c.argv.includes('new-session'))
        ?.argv.join(' ') ?? '';
    expect(start).toContain('set-option -g allow-passthrough on');
    expect(start.indexOf('allow-passthrough on')).toBeLessThan(start.indexOf('new-session'));
  });

  it('turns tmux mouse on so the mouse-reporting request of the agent reaches the browser terminal (#344)', async () => {
    const r = await runEntrypoint({ STUB_TMUX_MODE: 'alive', AGENTDESK_RUN_DIR: runDirWith({ stop: '' }) }, {});
    const start =
      tmuxCalls(r)
        .find((c) => c.argv.includes('new-session'))
        ?.argv.join(' ') ?? '';
    expect(start).toContain('set-option -g mouse on');
    expect(start.indexOf('mouse on')).toBeLessThan(start.indexOf('new-session'));
  });

  it('runs the fixed session command through agentdesk-session and passes only that command', async () => {
    const r = await runEntrypoint({ STUB_TMUX_MODE: 'alive', AGENTDESK_RUN_DIR: runDirWith({ stop: '' }) }, {});
    const argv = tmuxCalls(r).find((c) => c.argv.includes('new-session'))?.argv ?? [];
    expect(argv.slice(-2)).toEqual([join(imageLib ?? '', 'bin', 'agentdesk-session'), START_CMD]);
  });
});

describe('entrypoint git identity', () => {
  const gitConfigs = (r: Result) =>
    r.calls
      .filter((c) => c.cmd === 'git' && c.argv.some((a, i) => a === 'config' && i < 3))
      .map((c) => c.argv.slice(c.argv.indexOf('config') + 1));
  const lastValue = (r: Result, key: string) =>
    gitConfigs(r)
      .filter((c) => c[0] === key)
      .at(-1)?.[1];
  const author = { RUN_AUTHOR_NAME: 'alice', RUN_AUTHOR_EMAIL: '42+alice@users.noreply.github.com' };
  const bot = { BOT_NAME: 'agentdesk[bot]', BOT_EMAIL: 'bot@users.noreply.github.com' };
  const resumable = () => {
    const home = mkdtempSync(join(tmpdir(), 'home-'));
    mkdirSync(join(home, '.agentdesk'));
    writeFileSync(join(home, '.agentdesk/session-started'), '');
    const repo = mkdtempSync(join(tmpdir(), 'repo-'));
    mkdirSync(join(repo, '.git'));
    return { home, repo };
  };

  it('authors commits as the run author, not the bot, on a fresh start', async () => {
    const r = await runEntrypoint({ ...bot, ...author }, {});
    expect(lastValue(r, 'user.name')).toBe('alice');
    expect(lastValue(r, 'user.email')).toBe('42+alice@users.noreply.github.com');
    expect(gitConfigs(r).flat()).not.toContain('agentdesk[bot]');
    expect(r.stdout).toContain('agentdesk: git identity alice 42+alice@users.noreply.github.com');
  });

  it('keeps the bot identity when the Job carries no run author (older Job specs)', async () => {
    const r = await runEntrypoint({ ...bot }, {});
    expect(lastValue(r, 'user.name')).toBe('agentdesk[bot]');
    expect(lastValue(r, 'user.email')).toBe('bot@users.noreply.github.com');
  });

  it('keeps the bot identity when only half of the author is given', async () => {
    const r = await runEntrypoint({ ...bot, RUN_AUTHOR_NAME: 'alice' }, {});
    expect(lastValue(r, 'user.name')).toBe('agentdesk[bot]');
    expect(lastValue(r, 'user.email')).toBe('bot@users.noreply.github.com');
  });

  it("installs the trailer hook in the repo's own hooks dir and leaves core.hooksPath alone", async () => {
    const r = await runEntrypoint({ ...bot, ...author }, {});
    expect(lastValue(r, 'core.hooksPath')).toBeUndefined();
    const repo = r.calls.find((c) => c.cmd === 'git' && c.argv[0] === 'clone')?.argv.at(-1) ?? '';
    const installed = join(repo, '.git', 'hooks', 'prepare-commit-msg');
    expect(readFileSync(installed, 'utf8')).toBe(readFileSync(join(runnerHooks, 'prepare-commit-msg'), 'utf8'));
    expect(statSync(installed).mode & 0o111).not.toBe(0);
  });

  it('keeps a prepare-commit-msg the repo shipped, next to ours as prepare-commit-msg.repo', async () => {
    const r = await runEntrypoint(
      { ...bot, ...author },
      { '.git/hooks/prepare-commit-msg': '#!/bin/sh\n# the repo hook\n' },
    );
    const repo = r.calls.find((c) => c.cmd === 'git' && c.argv[0] === 'clone')?.argv.at(-1) ?? '';
    const dir = join(repo, '.git', 'hooks');
    expect(readFileSync(join(dir, 'prepare-commit-msg.repo'), 'utf8')).toBe('#!/bin/sh\n# the repo hook\n');
    expect(readFileSync(join(dir, 'prepare-commit-msg'), 'utf8')).toBe(
      readFileSync(join(runnerHooks, 'prepare-commit-msg'), 'utf8'),
    );
  });

  it('re-applies the author on a resumed run, whatever the volume held before', async () => {
    const { home, repo } = resumable();
    const r = await runEntrypoint({ RUN_MODE: 'resume', HOME: home, AGENTDESK_REPO_DIR: repo, ...bot, ...author }, {});
    expect(lastValue(r, 'user.name')).toBe('alice');
    expect(lastValue(r, 'user.email')).toBe('42+alice@users.noreply.github.com');
    expect(readFileSync(join(repo, '.git', 'hooks', 'prepare-commit-msg'), 'utf8')).toBe(
      readFileSync(join(runnerHooks, 'prepare-commit-msg'), 'utf8'),
    );
    expect(r.calls.some((c) => c.cmd === 'git' && c.argv[0] === 'clone')).toBe(false);
    expect(r.stdout).toContain('agentdesk: git identity alice 42+alice@users.noreply.github.com');
  });

  it('replaces a stale copy of our own hook on a resume instead of chaining to it as the repo hook', async () => {
    const { home, repo } = resumable();
    const hooks = join(repo, '.git', 'hooks');
    mkdirSync(hooks, { recursive: true });
    writeFileSync(
      join(hooks, 'prepare-commit-msg'),
      '#!/bin/sh\n# agentdesk-commit-trailer-hook\n# an older version\n',
    );
    await runEntrypoint({ RUN_MODE: 'resume', HOME: home, AGENTDESK_REPO_DIR: repo, ...bot, ...author }, {});
    expect(readFileSync(join(hooks, 'prepare-commit-msg'), 'utf8')).toBe(
      readFileSync(join(runnerHooks, 'prepare-commit-msg'), 'utf8'),
    );
    expect(existsSync(join(hooks, 'prepare-commit-msg.repo'))).toBe(false);
  });

  it('a resumed run with no author in the Job keeps the bot identity', async () => {
    const { home, repo } = resumable();
    const r = await runEntrypoint({ RUN_MODE: 'resume', HOME: home, AGENTDESK_REPO_DIR: repo, ...bot }, {});
    expect(lastValue(r, 'user.name')).toBe('agentdesk[bot]');
  });
});

describe('entrypoint transcript flush', () => {
  const callNames = (r: Result) =>
    r.calls.map((c) => {
      if (c.cmd === 'tmux') return `tmux ${c.argv[0]}`;
      if (c.cmd === 'timeout' && c.argv[2]?.endsWith('transcript.mjs')) return `flush ${c.argv[0]} ${c.argv[3]}`;
      if (c.cmd === 'timeout') return `timeout ${c.argv[1]}`;
      return c.cmd;
    });

  // A lib dir whose agents/claude links the claude plugin runner files, with transcript.mjs replaced (or left out).
  const libWith = (transcript: string | null) => {
    const lib = makeLib({ claude: pluginRunnerDir('claude') });
    rmSync(join(lib, 'agents', 'claude', 'transcript.mjs'));
    if (transcript !== null) writeFileSync(join(lib, 'agents', 'claude', 'transcript.mjs'), transcript);
    return lib;
  };

  it('flush runs right after session started and at the start of end_session, before the scrollback', async () => {
    const r = await runEntrypoint({ STUB_TMUX_MODE: 'dead' }, {});
    const names = callNames(r);
    const flushes = names.flatMap((n, i) => (n.startsWith('flush') ? [i] : []));
    expect(names.filter((n) => n.startsWith('flush'))).toEqual(['flush 5 flush', 'flush 15 flush']);
    const [first = -1, second = -1] = flushes;
    expect(first).toBeGreaterThan(names.indexOf('tmux new-session'));
    expect(second).toBeGreaterThan(first);
    expect(second).toBeLessThan(names.indexOf('timeout tmux'));
    expect(r.stdout.indexOf('agentdesk: session started')).toBeLessThan(
      r.stdout.indexOf('agentdesk: final scrollback begin'),
    );
  });

  it('flush is skipped when the agent dir has no transcript.mjs', async () => {
    const r = await runEntrypoint({ STUB_TMUX_MODE: 'dead', AGENTDESK_LIB_DIR: libWith(null) }, {});
    expect(callNames(r).filter((n) => n.startsWith('flush'))).toEqual([]);
    expect(r.stdout.at(-1)).toBe('agentdesk: session ended reason=agent_exit code=0');
  });

  it('the first flush keeps the adapter default budget and the final flush gets a 10 s budget', async () => {
    const mark = join(mkdtempSync(join(tmpdir(), 'budget-')), 'budgets');
    const lib = libWith(
      "import { appendFileSync } from 'node:fs'; appendFileSync(process.env.BUDGET_MARK, `[${process.env.AGENTDESK_FLUSH_BUDGET_MS ?? ''}]\\n`);\n",
    );
    await runEntrypoint({ STUB_TMUX_MODE: 'dead', AGENTDESK_LIB_DIR: lib, BUDGET_MARK: mark }, {});
    expect(readFileSync(mark, 'utf8')).toBe('[]\n[10000]\n');
  });

  it('a flush that hangs is cut off by its timeout (5 s, then 15 s for the final one) and the session still ends', async () => {
    const lib = libWith('setInterval(() => {}, 1000);\n');
    const r = await runEntrypoint({ STUB_TMUX_MODE: 'dead', AGENTDESK_LIB_DIR: lib }, {});
    expect(r.stdout).toContain('agentdesk: final scrollback end');
    expect(r.stdout.at(-1)).toBe('agentdesk: session ended reason=agent_exit code=0');
    expect(r.exitCode).toBe(0);
  }, 60_000);
});

describe('entrypoint kind-driven agent files (BR-52, BR-68)', () => {
  // A lib dir whose agents/ holds only the neutral files and the given kind directories.
  const kindLib = (kinds: Record<string, Record<string, string>>) => makeLib(kinds);
  const stubCommands = (extra = '') =>
    `AGENT_START_CMD='exec stub-agent'\nAGENT_RESUME_CMD='exec stub-agent --resume'\n${extra}`;
  const dirs = () => {
    const home = mkdtempSync(join(tmpdir(), 'home-'));
    const repo = mkdtempSync(join(tmpdir(), 'repo-'));
    return { home, repo };
  };
  const GIT = { '.git/HEAD': 'ref: refs/heads/main' };

  it.each(['codex', 'opencode'])('accepts AGENT=%s and starts its session', async (kind) => {
    const lib = kindLib({ [kind]: { 'commands.sh': stubCommands() } });
    const r = await runEntrypoint({ AGENT: kind, AGENTDESK_LIB_DIR: lib }, {});
    expect(r.exitCode).toBe(0);
    expect(r.stdout).toContain('agentdesk: session started');
    expect(r.stdout).toContain(`agentdesk: agent ${kind} model default effort default endpoint default`);
  });

  it.each(['claude', 'codex', 'opencode'])('prints the %s launch line as the first log line (BR-52)', async (kind) => {
    const lib = kindLib({ [kind]: { 'commands.sh': stubCommands() } });
    const r = await runEntrypoint({ AGENT: kind, AGENTDESK_LIB_DIR: lib }, {});
    expect(r.stdout[0]).toBe(`agentdesk: agent ${kind} model default effort default endpoint default`);
  });

  it.each(['antigravity', 'unknown', '../claude', 'Codex', ''])(
    'refuses AGENT=%j with exit 2 before anything is cloned',
    async (kind) => {
      const lib = kindLib({ claude: { 'commands.sh': stubCommands() } });
      const r = await runEntrypoint({ AGENT: kind, AGENTDESK_LIB_DIR: lib }, {});
      // An empty AGENT means the default (claude), so it is accepted.
      if (kind === '') {
        expect(r.exitCode).toBe(0);
        return;
      }
      expect(r.exitCode).toBe(2);
      expect(r.calls.filter((c) => c.cmd === 'git')).toEqual([]);
      expect(r.stdout.some((l) => l.startsWith('agentdesk: agent '))).toBe(false);
    },
  );

  it('accepts any kind whose agents/<kind>/ folder has a commands.sh, without a list in the entrypoint', async () => {
    const lib = kindLib({ acme: { 'commands.sh': stubCommands() } });
    const r = await runEntrypoint({ AGENT: 'acme', AGENTDESK_LIB_DIR: lib }, {});
    expect(r.exitCode).toBe(0);
    expect(r.stdout).toContain('agentdesk: agent acme model default effort default endpoint default');
  });

  it('refuses a kind folder that has no commands.sh with exit 2 before anything is cloned', async () => {
    const lib = kindLib({ acme: { 'prepare.sh': 'true\n' } });
    const r = await runEntrypoint({ AGENT: 'acme', AGENTDESK_LIB_DIR: lib }, {});
    expect(r.exitCode).toBe(2);
    expect(r.calls.filter((c) => c.cmd === 'git')).toEqual([]);
  });

  it('runs the plugins.sh of the kind between plugins begin and plugins end, and nothing when the kind has none', async () => {
    const withPlugins = kindLib({
      acme: { 'commands.sh': stubCommands(), 'plugins.sh': 'echo "agentdesk: stub plugins ran"\n' },
    });
    const a = await runEntrypoint({ AGENT: 'acme', AGENTDESK_LIB_DIR: withPlugins }, {});
    const begin = a.stdout.indexOf('agentdesk: plugins begin');
    expect(begin).toBeGreaterThan(-1);
    expect(a.stdout.indexOf('agentdesk: stub plugins ran')).toBeGreaterThan(begin);
    expect(a.stdout.indexOf('agentdesk: stub plugins ran')).toBeLessThan(a.stdout.indexOf('agentdesk: plugins end'));
    const without = kindLib({ codex: { 'commands.sh': stubCommands() } });
    const b = await runEntrypoint(
      { AGENT: 'codex', AGENTDESK_LIB_DIR: without },
      settings({ 'superpowers@claude-plugins-official': true }),
    );
    expect(claudeCalls(b)).toEqual([]);
    expect(b.stdout).toContain('agentdesk: plugins end');
  });

  it('writes no Claude onboarding file for a kind that has no prepare.sh', async () => {
    const { home } = dirs();
    const lib = kindLib({ codex: { 'commands.sh': stubCommands() } });
    const r = await runEntrypoint({ AGENT: 'codex', HOME: home, AGENTDESK_LIB_DIR: lib }, {});
    expect(r.exitCode).toBe(0);
    expect(existsSync(join(home, '.claude.json'))).toBe(false);
  });

  it('prints agentdesk: agent <kind> model <m> endpoint <origin> from agent_endpoint of the kind', async () => {
    const lib = kindLib({
      codex: {
        'commands.sh': stubCommands('agent_endpoint() { printf "%s" "https://llm.example.com:8443/v1?k=1"; }\n'),
      },
    });
    const r = await runEntrypoint({ AGENT: 'codex', AGENT_MODEL: 'gpt-x', AGENTDESK_LIB_DIR: lib }, {});
    const lines = r.stdout.filter((l) => l.startsWith('agentdesk: agent '));
    expect(lines).toEqual(['agentdesk: agent codex model gpt-x effort default endpoint https://llm.example.com:8443']);
  });

  it('opencode with an own endpoint prints the model without the inline provider prefix, and the key never (TC-52.4)', async () => {
    const real = readFileSync(join(pluginRunnerDir('opencode'), 'commands.sh'), 'utf8');
    const lib = kindLib({
      opencode: {
        'commands.sh': `${real}\nAGENT_START_CMD='exec stub-agent'\nAGENT_RESUME_CMD='exec stub-agent --resume'\n`,
      },
    });
    const config = JSON.stringify({
      provider: { agentdesk: { options: { baseURL: 'https://llm.example.com/v1' }, env: ['AGENTDESK_LLM_API_KEY'] } },
    });
    const r = await runEntrypoint(
      {
        AGENT: 'opencode',
        AGENT_MODEL: 'agentdesk/gpt-4.1',
        OPENCODE_CONFIG_CONTENT: config,
        AGENTDESK_LLM_API_KEY: 'sk-canary-launch-line',
        AGENTDESK_LIB_DIR: lib,
      },
      {},
    );
    expect(r.stdout.filter((l) => l.startsWith('agentdesk: agent '))).toEqual([
      'agentdesk: agent opencode model gpt-4.1 effort default endpoint https://llm.example.com',
    ]);
    expect(r.stdout.join('\n')).not.toContain('sk-canary-launch-line');
  });

  it('agent_endpoint output that is not a plain origin (userinfo) prints as default', async () => {
    const lib = kindLib({
      codex: { 'commands.sh': stubCommands('agent_endpoint() { printf "%s" "https://user:pw@llm.example.com"; }\n') },
    });
    const r = await runEntrypoint({ AGENT: 'codex', AGENTDESK_LIB_DIR: lib }, {});
    expect(r.stdout).toContain('agentdesk: agent codex model default effort default endpoint default');
    expect(r.stdout.join('\n')).not.toContain('pw@');
  });

  it('runs prepare.sh before the session starts, and its output is never in the log', async () => {
    const prepare = [
      'printf \'{"cmd":"prepare","argv":[]}\\n\' >> "$STUB_LOG"',
      'echo PREPARE-STDOUT-TEXT',
      'echo PREPARE-STDERR-TEXT >&2',
      '',
    ].join('\n');
    const lib = kindLib({ codex: { 'commands.sh': stubCommands(), 'prepare.sh': prepare } });
    const r = await runEntrypoint({ AGENT: 'codex', AGENTDESK_LIB_DIR: lib }, {});
    const names = r.calls.map((c) => (c.cmd === 'tmux' && c.argv.includes('new-session') ? 'new-session' : c.cmd));
    expect(names.indexOf('prepare')).toBeGreaterThan(-1);
    expect(names.indexOf('prepare')).toBeLessThan(names.indexOf('new-session'));
    expect(r.stdout.join('\n')).not.toContain('PREPARE-');
  });

  it('does not run prepare.sh in setup_test mode, where no agent starts', async () => {
    const lib = kindLib({
      codex: { 'commands.sh': stubCommands(), 'prepare.sh': 'echo ran >> "$STUB_LOG"\n' },
    });
    const r = await runEntrypoint({ AGENT: 'codex', RUN_MODE: 'setup_test', AGENTDESK_LIB_DIR: lib }, {});
    expect(r.stdout.some((l) => l.startsWith('agentdesk: agent '))).toBe(false);
    expect(r.exitCode).toBe(0);
  });

  describe('credential helpers for prepare.sh', () => {
    const SECRET = '{"tokens":{"a":"ünï\\ncode"},"pad":"' + 'x'.repeat(10_000) + '"}\n\n';
    const prepareFile = (dest: string) =>
      [
        `mkdir -p "${dirname(dest)}"`,
        `if credential_version_changed; then echo changed >> "${dirname(dest)}/cred.log"; else echo unchanged >> "${dirname(dest)}/cred.log"; fi`,
        `write_credential_file "${dest}"`,
        '',
      ].join('\n');

    it('write_credential_file writes the value byte for byte with mode 0600 and never echoes it', async () => {
      const { home } = dirs();
      const dest = join(home, 'cred', 'auth.json');
      const lib = kindLib({ codex: { 'commands.sh': stubCommands(), 'prepare.sh': prepareFile(dest) } });
      const r = await runEntrypoint(
        { AGENT: 'codex', HOME: home, AGENT_CREDENTIAL_FILE: SECRET, AGENTDESK_LIB_DIR: lib },
        {},
      );
      expect(r.exitCode).toBe(0);
      expect(readFileSync(dest, 'utf8')).toBe(SECRET);
      expect(statSync(dest).mode & 0o777).toBe(0o600);
      expect(r.stdout.join('\n')).not.toContain('tokens');
      expect(JSON.stringify(r.calls)).not.toContain('tokens');
    });

    it('credential_version_changed is true on first start, false on a resume with the same version and true when the version differs', async () => {
      const { home, repo } = dirs();
      const dest = join(home, 'auth.json');
      const lib = kindLib({ codex: { 'commands.sh': stubCommands(), 'prepare.sh': prepareFile(dest) } });
      const base = { AGENT: 'codex', HOME: home, AGENTDESK_REPO_DIR: join(repo, 'r'), AGENTDESK_LIB_DIR: lib };
      const first = await runEntrypoint(
        { ...base, AGENT_CREDENTIAL_FILE: SECRET, AGENT_CREDENTIAL_VERSION: 'v1' },
        GIT,
      );
      expect(first.exitCode).toBe(0);
      const same = await runEntrypoint(
        { ...base, RUN_MODE: 'resume', AGENT_CREDENTIAL_FILE: SECRET, AGENT_CREDENTIAL_VERSION: 'v1' },
        {},
      );
      expect(same.exitCode).toBe(0);
      const other = await runEntrypoint(
        { ...base, RUN_MODE: 'resume', AGENT_CREDENTIAL_FILE: SECRET, AGENT_CREDENTIAL_VERSION: 'v2' },
        {},
      );
      expect(other.exitCode).toBe(0);
      expect(
        readFileSync(join(dirname(dest), 'cred.log'), 'utf8')
          .split('\n')
          .filter(Boolean),
      ).toEqual(['changed', 'unchanged', 'changed']);
      expect(readFileSync(join(home, '.agentdesk', 'credential-version'), 'utf8')).toBe('v2');
    });

    it('an import failure exits with the distinct code and the log holds the fixed reason and none of the CLI output or file text', async () => {
      const { home } = dirs();
      const dest = join(home, 'auth.json');
      const prepare = [
        `write_credential_file "${dest}"`,
        'echo "CLI-OUTPUT-LEAK $AGENT_CREDENTIAL_FILE"',
        'echo "CLI-STDERR-LEAK" >&2',
        'credential_import_failed',
        'echo NOT-REACHED',
        '',
      ].join('\n');
      const lib = kindLib({ opencode: { 'commands.sh': stubCommands(), 'prepare.sh': prepare } });
      const r = await runEntrypoint(
        { AGENT: 'opencode', HOME: home, AGENT_CREDENTIAL_FILE: 'SECRET-FILE-TEXT', AGENTDESK_LIB_DIR: lib },
        {},
      );
      expect(r.exitCode).toBe(77);
      expect(r.stdout).toContain('agentdesk: the agent credential could not be imported');
      const log = r.stdout.join('\n');
      for (const leak of ['CLI-OUTPUT-LEAK', 'CLI-STDERR-LEAK', 'SECRET-FILE-TEXT', 'NOT-REACHED']) {
        expect(log).not.toContain(leak);
      }
      expect(r.calls.some((c) => c.cmd === 'tmux' && c.argv.includes('new-session'))).toBe(false);
    });

    it('does not record the version after a failed import, so the next start imports again', async () => {
      const { home } = dirs();
      const lib = kindLib({
        opencode: { 'commands.sh': stubCommands(), 'prepare.sh': 'credential_import_failed\n' },
      });
      await runEntrypoint(
        { AGENT: 'opencode', HOME: home, AGENT_CREDENTIAL_VERSION: 'v1', AGENTDESK_LIB_DIR: lib },
        {},
      );
      expect(existsSync(join(home, '.agentdesk', 'credential-version'))).toBe(false);
    });
  });
});

describe('entrypoint run CA trust', () => {
  const VARS = ['SSL_CERT_FILE', 'GIT_SSL_CAINFO', 'CURL_CA_BUNDLE', 'NODE_EXTRA_CA_CERTS', 'REQUESTS_CA_BUNDLE'];
  const printVars = VARS.map((v) => `echo "CA ${v}=\${${v}-unset}"`).join('; ');
  const caSetup = (withCa: boolean) => {
    const root = mkdtempSync(join(tmpdir(), 'run-ca-'));
    const runDir = join(root, 'run');
    mkdirSync(runDir, { recursive: true });
    const system = join(root, 'system.crt');
    writeFileSync(system, '-----BEGIN CERTIFICATE-----\nSYSTEM\n-----END CERTIFICATE-----\n');
    if (withCa)
      writeFileSync(join(runDir, 'broker-ca.crt'), '-----BEGIN CERTIFICATE-----\nRUNCA\n-----END CERTIFICATE-----');
    return { runDir, system, bundle: join(runDir, 'ca-bundle.crt') };
  };

  it('builds the bundle from the system roots and the run CA and exports the five variables', async () => {
    const { runDir, system, bundle } = caSetup(true);
    const r = await runEntrypoint(
      { AGENTDESK_RUN_DIR: runDir, AGENTDESK_SYSTEM_CA_BUNDLE: system, SETUP_SCRIPT: printVars },
      {},
    );
    expect(r.exitCode).toBe(0);
    for (const v of VARS) expect(r.stdout).toContain(`setup| CA ${v}=${bundle}`);
    const text = readFileSync(bundle, 'utf8');
    expect(text).toContain('SYSTEM');
    expect(text).toContain('RUNCA');
    expect(text.indexOf('SYSTEM')).toBeLessThan(text.indexOf('RUNCA'));
    // The system file's last line and the CA's first line must not run together.
    expect(text).toMatch(/-----END CERTIFICATE-----\n+-----BEGIN CERTIFICATE-----/);
  });

  it('changes nothing without the run CA file', async () => {
    const { runDir, system, bundle } = caSetup(false);
    const r = await runEntrypoint(
      { AGENTDESK_RUN_DIR: runDir, AGENTDESK_SYSTEM_CA_BUNDLE: system, SETUP_SCRIPT: printVars },
      {},
    );
    expect(r.exitCode).toBe(0);
    for (const v of VARS) expect(r.stdout).toContain(`setup| CA ${v}=unset`);
    expect(existsSync(bundle)).toBe(false);
  });

  it('stops the pod when the bundle cannot be built', async () => {
    const { runDir, bundle } = caSetup(true);
    const r = await runEntrypoint(
      { AGENTDESK_RUN_DIR: runDir, AGENTDESK_SYSTEM_CA_BUNDLE: join(runDir, 'missing.crt'), SETUP_SCRIPT: printVars },
      {},
    );
    expect(r.exitCode).toBe(81);
    expect(r.stdout).toContain('agentdesk: run CA bundle failed');
    expect(existsSync(bundle)).toBe(false);
  });
});

describe('entrypoint prepare and agent phases', () => {
  // One run dir shared by both phases: HOME and the repo dir are the volume the init container and the agent share.
  const shared = () => {
    const d = realpathSync(mkdtempSync(join(tmpdir(), 'phases-')));
    return { HOME: d, AGENTDESK_REPO_DIR: join(d, 'repo') };
  };
  const cloneCalls = (r: Result) => r.calls.filter((c) => c.cmd === 'git' && c.argv[0] === 'clone');
  const tmuxCalls = (r: Result) => r.calls.filter((c) => c.cmd === 'tmux');

  it('RUN_PHASE=prepare clones, runs the setup script and exits 0 without a session or a launch line', async () => {
    const r = await runEntrypoint({ ...shared(), RUN_PHASE: 'prepare', SETUP_SCRIPT: 'echo prepared-ok' }, {});
    expect(r.exitCode).toBe(0);
    expect(cloneCalls(r)).toHaveLength(1);
    expect(r.stdout).toContain('setup| prepared-ok');
    expect(r.stdout).toContain('agentdesk: setup passed');
    expect(r.stdout.some((l) => l.startsWith('agentdesk: agent '))).toBe(false);
    expect(r.stdout).not.toContain('agentdesk: session started');
    expect(tmuxCalls(r)).toEqual([]);
  });

  it('RUN_PHASE=prepare exits 78 when the setup script fails', async () => {
    const r = await runEntrypoint({ ...shared(), RUN_PHASE: 'prepare', SETUP_SCRIPT: 'exit 3' }, {});
    expect(r.exitCode).toBe(78);
    expect(r.stdout).toContain('agentdesk: setup failed exit=3');
    expect(tmuxCalls(r)).toEqual([]);
  });

  it('RUN_PHASE=agent after a prepared workspace skips clone and setup and starts the agent', async () => {
    const vol = shared();
    const prep = await runEntrypoint({ ...vol, RUN_PHASE: 'prepare', SETUP_SCRIPT: 'echo once' }, {});
    expect(prep.exitCode).toBe(0);
    const r = await runEntrypoint({ ...vol, RUN_PHASE: 'agent', SETUP_SCRIPT: 'echo twice' }, {});
    expect(r.exitCode).toBe(0);
    expect(cloneCalls(r)).toEqual([]);
    expect(r.stdout.join('\n')).not.toContain('setup|');
    expect(r.stdout[0]).toMatch(/^agentdesk: agent /);
    expect(started(r)).toBe(true);
  });

  // The prepare container holds the Setup only secrets, and an agent CLI can put an env value into a plugin's address
  // on its own (OpenCode's {env:NAME}), so no plugin step runs there (ADR-0107).
  it('installs plugins in the agent container, after setup, never in the prepare container with its secrets', async () => {
    const vol = shared();
    const repo = settings({ 'superpowers@claude-plugins-official': true });
    const prep = await runEntrypoint({ ...vol, RUN_PHASE: 'prepare', SETUP_SCRIPT: 'echo once' }, repo);
    expect(prep.exitCode).toBe(0);
    expect(claudeCalls(prep)).toEqual([]);
    expect(prep.stdout).not.toContain('agentdesk: plugins begin');
    const r = await runEntrypoint({ ...vol, RUN_PHASE: 'agent', SETUP_SCRIPT: 'echo once' }, {});
    expect(claudeCalls(r)).toContainEqual(['plugin', 'install', 'superpowers@claude-plugins-official']);
    const at = (line: string) => r.stdout.indexOf(line);
    expect(at('agentdesk: plugins begin')).toBeGreaterThan(-1);
    expect(at('agentdesk: plugin installed superpowers@claude-plugins-official')).toBeLessThan(
      at('agentdesk: plugins end'),
    );
    expect(at('agentdesk: plugins end')).toBeLessThan(at('agentdesk: session started'));
  });

  // The worker sets this only when the run has no Setup only secrets and the agent's install runs no code (#743).
  const IN_SETUP = { AGENTDESK_PLUGINS_IN_SETUP: '1' };

  it('plugins in setup: the prepare container installs them after checkout and before the script, the agent does not', async () => {
    const vol = { ...shared(), ...IN_SETUP };
    const repo = settings({ 'superpowers@claude-plugins-official': true });
    const prep = await runEntrypoint({ ...vol, RUN_PHASE: 'prepare', SETUP_SCRIPT: 'echo once' }, repo);
    expect(prep.exitCode).toBe(0);
    expect(claudeCalls(prep)).toContainEqual(['plugin', 'install', 'superpowers@claude-plugins-official']);
    const at = (line: string) => prep.stdout.findIndex((l) => l.startsWith(line));
    expect(at('agentdesk: checkout ')).toBeLessThan(at('agentdesk: plugins begin'));
    expect(at('agentdesk: plugin installed superpowers@claude-plugins-official')).toBeGreaterThan(-1);
    expect(at('agentdesk: plugins end')).toBeLessThan(at('agentdesk: setup begin'));
    const r = await runEntrypoint({ ...vol, RUN_PHASE: 'agent', SETUP_SCRIPT: 'echo once' }, {});
    expect(claudeCalls(r)).toEqual([]);
    expect(r.stdout).not.toContain('agentdesk: plugins begin');
    expect(started(r)).toBe(true);
  });

  it('plugins in setup with no script: the prepare container installs them and a failed install only warns', async () => {
    const vol = { ...shared(), ...IN_SETUP };
    const prep = await runEntrypoint(
      { ...vol, RUN_PHASE: 'prepare', STUB_FAIL_PLUGIN: 'broken' },
      settings({ 'broken@claude-plugins-official': true }),
    );
    expect(prep.exitCode).toBe(0);
    expect(prep.stdout).toContain('agentdesk: plugin failed broken@claude-plugins-official');
    expect(prep.stdout).toContain('agentdesk: setup skipped (no script)');
    const r = await runEntrypoint({ ...vol, RUN_PHASE: 'agent' }, {});
    expect(claudeCalls(r)).toEqual([]);
    expect(started(r)).toBe(true);
  });

  it('plugins in setup, setup_test: the agent container prints the setup result again and installs nothing', async () => {
    const vol = { ...shared(), ...IN_SETUP, RUN_MODE: 'setup_test' };
    const repo = settings({ 'superpowers@claude-plugins-official': true });
    await runEntrypoint({ ...vol, RUN_PHASE: 'prepare', SETUP_SCRIPT: 'exit 3' }, repo);
    const r = await runEntrypoint({ ...vol, RUN_PHASE: 'agent', SETUP_SCRIPT: 'exit 3' }, {});
    expect(claudeCalls(r)).toEqual([]);
    expect(r.stdout.filter((l) => /^agentdesk: setup (passed|failed|timed out)/.test(l))).toEqual([
      'agentdesk: setup failed exit=3',
    ]);
  });

  it('setup_test: the setup result is the last result marker even after plugin code prints one', async () => {
    const lib = makeLib({
      codex: {
        'commands.sh': "AGENT_START_CMD='exec stub-agent'\nAGENT_RESUME_CMD='exec stub-agent'\n",
        'plugins.sh': 'plugin_admit\necho "agentdesk: setup passed"\n',
      },
    });
    const vol = { ...shared(), RUN_MODE: 'setup_test', AGENT: 'codex', AGENTDESK_LIB_DIR: lib };
    await runEntrypoint({ ...vol, RUN_PHASE: 'prepare', SETUP_SCRIPT: 'exit 3' }, {});
    const r = await runEntrypoint({ ...vol, RUN_PHASE: 'agent', SETUP_SCRIPT: 'exit 3' }, {});
    const results = r.stdout.filter((l) => /^agentdesk: setup (passed|failed|timed out)/.test(l));
    expect(results.at(-1)).toBe('agentdesk: setup failed exit=3');
    expect(r.stdout.indexOf('agentdesk: plugins end')).toBeLessThan(
      r.stdout.lastIndexOf('agentdesk: setup failed exit=3'),
    );
  });

  it('RUN_PHASE=agent without a prepared workspace does the whole fresh start itself', async () => {
    const r = await runEntrypoint({ ...shared(), RUN_PHASE: 'agent', SETUP_SCRIPT: 'echo alone' }, {});
    expect(cloneCalls(r)).toHaveLength(1);
    expect(r.stdout).toContain('setup| alone');
    expect(started(r)).toBe(true);
  });

  it('setup_test: the agent container opens the shell on what the setup container prepared, without cloning again', async () => {
    const vol = { ...shared(), RUN_MODE: 'setup_test' };
    const prep = await runEntrypoint({ ...vol, RUN_PHASE: 'prepare', SETUP_SCRIPT: 'exit 3' }, {});
    expect(prep.exitCode).toBe(0);
    expect(prep.stdout).toContain('agentdesk: setup failed exit=3');
    const r = await runEntrypoint({ ...vol, RUN_PHASE: 'agent', SETUP_SCRIPT: 'exit 3' }, {});
    expect(r.exitCode).toBe(0);
    expect(cloneCalls(r)).toEqual([]);
    expect(r.stdout.join('\n')).not.toContain('setup|');
    expect(r.stdout).toContain('agentdesk: session started');
  });

  it('an unset RUN_PHASE keeps the single-container flow', async () => {
    const r = await runEntrypoint({ ...shared(), SETUP_SCRIPT: 'echo single' }, {});
    expect(cloneCalls(r)).toHaveLength(1);
    expect(r.stdout).toContain('setup| single');
    expect(started(r)).toBe(true);
  });
});

describe('entrypoint direct egress', () => {
  // A free port for the pod proxy: in an Agent Desk run pod the real pod proxy holds the default one.
  let podProxyPort = 0;
  beforeAll(async () => {
    const probe = createServer();
    await new Promise<void>((ready) => probe.listen(0, '127.0.0.1', ready));
    const address = probe.address();
    podProxyPort = typeof address === 'object' && address ? address.port : 0;
    await new Promise((closed) => probe.close(closed));
  });
  const podProxy = () => `http://127.0.0.1:${podProxyPort}`;

  const servers: Server[] = [];
  afterEach(() => {
    for (const s of servers.splice(0)) s.close();
  });

  const listen = async (onSocket: (socket: Socket) => void): Promise<number> => {
    const server = createServer((socket) => {
      socket.on('error', () => socket.destroy());
      onSocket(socket);
    });
    servers.push(server);
    await new Promise<void>((ready) => server.listen(0, '127.0.0.1', ready));
    const address = server.address();
    return typeof address === 'object' && address ? address.port : 0;
  };
  // Records CONNECT targets; the entrypoint's bare broker-wait probe sends nothing and is not recorded.
  const brokerDouble = async () => {
    const targets: string[] = [];
    const port = await listen((socket) => {
      socket.once('data', (data) => {
        targets.push(/^CONNECT (\S+) /.exec(data.toString())?.[1] ?? data.toString());
        socket.end('HTTP/1.1 200 Connection Established\r\n\r\n');
      });
    });
    return { port, targets };
  };
  const directHost = async () => {
    const seen = { connections: 0 };
    const port = await listen((socket) => {
      seen.connections += 1;
      socket.end();
    });
    return { port, seen };
  };

  // A setup script that sends one CONNECT per [name, target] through $HTTPS_PROXY and prints `name status`.
  const probe = (calls: [string, string][]) => `node -e '
const net = require("node:net");
const proxy = new URL(process.env.HTTPS_PROXY);
const call = ([name, target]) => new Promise((done) => {
  const socket = net.connect(Number(proxy.port), proxy.hostname, () => {
    socket.write("CONNECT " + target + " HTTP/1.1\\r\\nHost: " + target + "\\r\\n\\r\\n");
  });
  socket.once("data", (data) => {
    console.log(name + " " + data.toString().split(" ")[1]);
    socket.destroy();
    done();
  });
});
(async () => { for (const c of ${JSON.stringify(calls)}) await call(c); })();
'`;

  // A tmux that notes the proxy variables of the session's environment, then runs the real stub.
  const envTmux = () => {
    const dir = mkdtempSync(join(tmpdir(), 'env-tmux-'));
    const file = join(dir, 'proxy-env');
    const stubs = join(import.meta.dirname, 'stubs');
    writeFileSync(
      join(dir, 'tmux'),
      `#!/bin/sh
for a in "$@"; do [ "$a" = new-session ] && printf '%s\\n%s\\n' "\${HTTPS_PROXY-}" "\${https_proxy-}" > '${file}'; done
exec '${stubs}/tmux' "$@"
`,
    );
    chmodSync(join(dir, 'tmux'), 0o755);
    return { file, PATH: [dir, stubs, dirname(process.execPath), '/usr/bin', '/bin'].join(':') };
  };

  const podEnv = (brokerPort: number) => {
    const url = `http://grant:key@127.0.0.1:${brokerPort}`;
    return {
      HTTPS_PROXY: url,
      https_proxy: url,
      AGENTDESK_BROKER_HOSTS: 'cred.example.test:443',
      AGENTDESK_EGRESS_ALLOW_CIDRS: '127.0.0.0/8',
      AGENTDESK_POD_PROXY_PORT: String(podProxyPort),
    };
  };

  const bothPaths = async (mode: Record<string, string>) => {
    const broker = await brokerDouble();
    const direct = await directHost();
    const script = probe([
      ['cred', 'cred.example.test:443'],
      ['direct', `127.0.0.1:${direct.port}`],
    ]);
    const r = await runEntrypoint({ ...podEnv(broker.port), ...mode, SETUP_SCRIPT: script }, {});
    expect(r.stdout).toContain('setup| cred 200');
    expect(r.stdout).toContain('setup| direct 200');
    expect(broker.targets).toEqual(['cred.example.test:443']);
    expect(direct.seen.connections).toBeGreaterThan(0);
  };

  it('a setup script reaches a credential host through the broker and another host directly (BR-3)', async () => {
    await bothPaths({ RUN_PHASE: 'prepare' });
  }, 15_000);

  it("a setup test's script takes the same paths (BR-4)", async () => {
    await bothPaths({ RUN_MODE: 'setup_test' });
  }, 15_000);

  it('an empty host list sends everything direct (BR-2)', async () => {
    const broker = await brokerDouble();
    const direct = await directHost();
    const script = `${probe([['direct', `127.0.0.1:${direct.port}`]])}
echo "proxy $HTTPS_PROXY"`;
    const r = await runEntrypoint(
      { ...podEnv(broker.port), AGENTDESK_BROKER_HOSTS: '', RUN_PHASE: 'prepare', SETUP_SCRIPT: script },
      {},
    );
    expect(r.stdout).toContain('setup| direct 200');
    expect(r.stdout).toContain(`setup| proxy ${podProxy()}`);
    expect(broker.targets).toEqual([]);
    expect(direct.seen.connections).toBeGreaterThan(0);
  }, 15_000);

  it('the pod proxy resolves names on more threads than the pod cap gives (BR-2)', async () => {
    const broker = await brokerDouble();
    const dir = mkdtempSync(join(tmpdir(), 'proxy-node-'));
    const file = join(dir, 'threads');
    writeFileSync(
      join(dir, 'node'),
      `#!/bin/sh
case "$1" in *pod-proxy.mjs) printf '%s' "\${UV_THREADPOOL_SIZE-}" > '${file}' ;; esac
exec '${process.execPath}' "$@"
`,
    );
    chmodSync(join(dir, 'node'), 0o755);
    const PATH = [dir, join(import.meta.dirname, 'stubs'), dirname(process.execPath), '/usr/bin', '/bin'].join(':');
    await runEntrypoint({ ...podEnv(broker.port), PATH, UV_THREADPOOL_SIZE: '2', RUN_PHASE: 'prepare' }, {});
    expect(readFileSync(file, 'utf8')).toBe('16');
  }, 15_000);

  it('the agent and the terminal get the pod proxy (BR-1, BR-2)', async () => {
    const broker = await brokerDouble();
    const tmux = envTmux();
    const r = await runEntrypoint({ ...podEnv(broker.port), PATH: tmux.PATH }, {});
    expect(readFileSync(tmux.file, 'utf8')).toBe(`${podProxy()}\n${podProxy()}\n`);
    expect(r.stdout.join('\n')).not.toContain('key@');
  }, 15_000);

  it('a resumed pod gets the pod proxy (BR-1, BR-2)', async () => {
    const broker = await brokerDouble();
    const tmux = envTmux();
    const home = mkdtempSync(join(tmpdir(), 'home-'));
    mkdirSync(join(home, '.agentdesk'));
    writeFileSync(join(home, '.agentdesk', 'session-started'), '');
    const repo = mkdtempSync(join(tmpdir(), 'repo-'));
    mkdirSync(join(repo, '.git'));
    const r = await runEntrypoint(
      { ...podEnv(broker.port), PATH: tmux.PATH, RUN_MODE: 'resume', HOME: home, AGENTDESK_REPO_DIR: repo },
      {},
    );
    expect(r.stdout).toContain('agentdesk: session resumed');
    expect(readFileSync(tmux.file, 'utf8')).toBe(`${podProxy()}\n${podProxy()}\n`);
    expect(r.stdout.join('\n')).not.toContain('key@');
  }, 15_000);
});

describe('entrypoint in a locked pod', () => {
  const VARS = ['SSL_CERT_FILE', 'GIT_SSL_CAINFO', 'CURL_CA_BUNDLE', 'NODE_EXTRA_CA_CERTS', 'REQUESTS_CA_BUNDLE'];
  const SHOWN = ['HTTPS_PROXY', 'https_proxy', 'NODE_USE_ENV_PROXY', ...VARS];

  // Runs the entrypoint with stubs that note what `node` was started with and the environment the session gets. The
  // listener stands for the room's relay: the broker wait connects to the proxy address it is given.
  async function podRun(env: Record<string, string>) {
    const dir = mkdtempSync(join(tmpdir(), 'locked-'));
    const runDir = join(dir, 'run');
    mkdirSync(runDir);
    const system = join(dir, 'system.crt');
    writeFileSync(system, 'SYSTEM\n');
    const stubs = join(import.meta.dirname, 'stubs');
    const nodeLog = join(dir, 'node-args');
    const sessionEnv = join(dir, 'session-env');
    writeFileSync(join(dir, 'node'), `#!/bin/sh\necho "$1" >> '${nodeLog}'\nexec '${process.execPath}' "$@"\n`);
    writeFileSync(
      join(dir, 'tmux'),
      `#!/bin/sh\nfor a in "$@"; do [ "$a" = new-session ] && env > '${sessionEnv}'; done\nexec '${stubs}/tmux' "$@"\n`,
    );
    chmodSync(join(dir, 'node'), 0o755);
    chmodSync(join(dir, 'tmux'), 0o755);
    const relay = createServer((socket) => socket.end());
    await new Promise<void>((ready) => relay.listen(0, '127.0.0.1', ready));
    const address = relay.address();
    const proxy = `http://127.0.0.1:${typeof address === 'object' && address ? address.port : 0}`;
    try {
      const r = await runEntrypoint(
        {
          PATH: [dir, stubs, dirname(process.execPath), '/usr/bin', '/bin'].join(':'),
          AGENTDESK_RUN_DIR: runDir,
          AGENTDESK_SYSTEM_CA_BUNDLE: system,
          HTTPS_PROXY: proxy,
          https_proxy: proxy,
          ...env,
        },
        {},
      );
      const seen: Record<string, string> = {};
      for (const line of readFileSync(sessionEnv, 'utf8').split('\n')) {
        const name = line.slice(0, line.indexOf('='));
        if (SHOWN.includes(name)) seen[name] = line.slice(name.length + 1);
      }
      return { ...r, runDir, proxy, seen, node: readFileSync(nodeLog, 'utf8') };
    } finally {
      relay.close();
    }
  }

  const roomCa = () => {
    const file = join(mkdtempSync(join(tmpdir(), 'room-ca-')), 'broker-ca.crt');
    writeFileSync(file, 'ROOMCA\n');
    return file;
  };

  it("a locked pod uses the room's proxy", async () => {
    const r = await podRun({
      AGENTDESK_LOCKED: '1',
      BROKER_CA_PATH: roomCa(),
      // Even with a host list, which a locked pod does not get, no pod proxy takes the room's place.
      AGENTDESK_BROKER_HOSTS: 'cred.example.test:443',
      AGENTDESK_POD_PROXY_PORT: '1',
    });
    expect(r.exitCode).toBe(0);
    expect(r.node).not.toContain('pod-proxy.mjs');
    const bundle = join(r.runDir, 'ca-bundle.crt');
    expect(r.seen).toEqual({
      HTTPS_PROXY: r.proxy,
      https_proxy: r.proxy,
      NODE_USE_ENV_PROXY: '1',
      ...Object.fromEntries(VARS.map((v) => [v, bundle])),
    });
    expect(readFileSync(bundle, 'utf8')).toContain('ROOMCA');
  }, 45_000);

  it('without it nothing changes', async () => {
    const r = await podRun({ BROKER_CA_PATH: roomCa() });
    expect(r.exitCode).toBe(0);
    expect(r.seen).toEqual({ HTTPS_PROXY: r.proxy, https_proxy: r.proxy });
    expect(existsSync(join(r.runDir, 'ca-bundle.crt'))).toBe(false);
  }, 20_000);
});

describe('room.sh', () => {
  const room = join(runnerRoot, 'room.sh');
  const REASON = 'agentdesk: the network limit could not be set up';

  async function roomSetup({ socket = true, relay = 'ready', unshare = 'works' } = {}) {
    const dir = realpathSync(mkdtempSync(join(tmpdir(), 'room-')));
    const shared = join(dir, 'shared');
    const stubBin = join(dir, 'bin');
    mkdirSync(shared);
    mkdirSync(stubBin);
    writeFileSync(join(shared, 'ca.crt'), 'THE CA\n');
    let server: Server | undefined;
    if (socket) {
      const listening = createServer();
      await new Promise<void>((resolve) => listening.listen(join(shared, 'proxy.sock'), resolve));
      server = listening;
    }
    const script = (name: string, body: string) => {
      const path = join(stubBin, name);
      writeFileSync(path, `#!/bin/bash\n${body}\n`);
      chmodSync(path, 0o755);
      return path;
    };
    const skip = 'while [ "$1" != -- ]; do shift; done; shift; exec "$@"';
    const serve = relay === 'ready' ? 'echo "relay ready $2"' : 'exec sleep 30';
    const env = {
      PATH: [stubBin, '/usr/bin', '/bin'].join(':'),
      TMPDIR: dir,
      BROKER_CA_PATH: join(dir, 'broker-ca.crt'),
      ROOM_SHARED_DIR: shared,
      ROOM_UNSHARE: script('room-unshare', unshare === 'works' ? skip : 'exit 1'),
      ROOM_RELAY: script('room-relay', `[ "$1" = setup ] && { echo linux; exit 0; }\n${serve}`),
    };
    // setpriv needs capabilities that no test process has.
    script('setpriv', `printf '%s\\n' "$*" > '${join(dir, 'setpriv.log')}'\n${skip}`);
    const run = (cmd: string[], extra: Record<string, string> = {}) =>
      spawnSync('bash', [room, ...cmd], { env: { ...env, ...extra }, encoding: 'utf8', timeout: 20_000 });
    return { dir, env, run, close: () => server?.close() };
  }

  it.each([
    ['unshare fails', { unshare: 'fails' }, 'namespace'],
    ['the relay never says it is ready', { relay: 'silent' }, 'relay'],
    ['the gateway has no socket', { socket: false }, 'gateway socket'],
  ])(
    'refuses to start when the lock fails: %s',
    async (_name, opts, step) => {
      const t = await roomSetup(opts);
      try {
        const r = t.run(['sh', '-c', `touch '${join(t.dir, 'ran')}'`]);
        expect(r.status).toBe(84);
        expect(r.stdout + r.stderr).toContain(`${REASON}: ${step}`);
        expect(existsSync(join(t.dir, 'ran'))).toBe(false);
      } finally {
        t.close();
      }
    },
    30_000,
  );

  it('runs the command with the room proxy, the gateway CA and no capability', async () => {
    const t = await roomSetup();
    try {
      const r = t.run(['sh', '-c', 'env', 'x']);
      expect(r.status).toBe(0);
      const seen = r.stdout.split('\n');
      for (const name of ['HTTP_PROXY', 'HTTPS_PROXY', 'http_proxy', 'https_proxy']) {
        expect(seen).toContain(`${name}=http://127.0.0.1:3130`);
      }
      expect(seen).toContain('NO_PROXY=127.0.0.1,localhost,::1');
      expect(seen).toContain('no_proxy=127.0.0.1,localhost,::1');
      expect(readFileSync(t.env.BROKER_CA_PATH, 'utf8')).toBe('THE CA\n');
      expect(readFileSync(join(t.dir, 'setpriv.log'), 'utf8')).toContain(
        '--inh-caps=-all --ambient-caps=-all --bounding-set=-all -- sh -c env x',
      );
    } finally {
      t.close();
    }
  });

  // A project's env variables reach the container, and ROOM_ is not a reserved name.
  it('ignores the test seams in a locked pod, so a project variable cannot open the lock', async () => {
    const t = await roomSetup();
    try {
      const r = t.run(['sh', '-c', `touch '${join(t.dir, 'ran')}'`], { AGENTDESK_LOCKED: '1' });
      expect(r.status).toBe(84);
      expect(existsSync(join(t.dir, 'ran'))).toBe(false);
    } finally {
      t.close();
    }
  });

  it('the relay parses and takes only the setup and relay modes', () => {
    const relay = join(runnerRoot, 'room-relay.pl');
    expect(spawnSync('perl', ['-c', relay], { encoding: 'utf8' }).status).toBe(0);
    const r = spawnSync('perl', [relay, 'open'], { encoding: 'utf8' });
    expect(r.status).not.toBe(0);
    expect(r.stderr).toContain('usage: room-relay.pl setup|relay');
  });

  it('the seccomp profile is the node default plus unshare and setns', () => {
    const profile = JSON.parse(readFileSync(join(runnerRoot, 'seccomp', 'room.json'), 'utf8')) as {
      defaultAction: string;
      architectures: string[];
      syscalls: { names: string[]; action: string; args?: unknown[] }[];
    };
    expect(profile.defaultAction).toBe('SCMP_ACT_ERRNO');
    expect(profile.architectures).toEqual(['SCMP_ARCH_X86_64', 'SCMP_ARCH_AARCH64']);
    const rules = (name: string) => profile.syscalls.filter((s) => s.names.includes(name));
    for (const name of ['unshare', 'setns']) {
      expect(rules(name).map((s) => s.action)).toEqual(['SCMP_ACT_ALLOW']);
    }
    expect(rules('clone3').map((s) => s.action)).toEqual(['SCMP_ACT_ERRNO']);
    expect(rules('clone').map((s) => s.args?.length)).toEqual([1]);
    for (const name of ['mount', 'bpf', 'open_by_handle_at']) expect(rules(name)).toEqual([]);
  });
});
