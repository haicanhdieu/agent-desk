import { spawnSync } from 'node:child_process';
import {
  cpSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  realpathSync,
  statSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { runEntrypoint as runWithLib } from './harness.js';

const runnerDir = join(import.meta.dirname, '..', '..', '..', 'plugins', 'codex-agent', 'runner');

// The image layout (Dockerfile): images/runner/ holds the neutral files, and each plugins/<id>-agent/runner dir is
// laid out as agents/<id>/. The entrypoint runs against that layout (same lib the image tests build).
const imageRunner = join(import.meta.dirname, '..');
const pluginsRoot = join(imageRunner, '..', '..', 'plugins');
const makeImageLib = () => {
  const lib = mkdtempSync(join(tmpdir(), 'lib-'));
  for (const name of readdirSync(imageRunner)) {
    if (name === 'agents' || name === 'node_modules' || name === 'test') continue;
    if (statSync(join(imageRunner, name)).isDirectory()) symlinkSync(join(imageRunner, name), join(lib, name));
    else cpSync(join(imageRunner, name), join(lib, name));
  }
  mkdirSync(join(lib, 'agents'), { recursive: true });
  for (const e of readdirSync(join(imageRunner, 'agents'), { withFileTypes: true })) {
    if (e.isFile()) cpSync(join(imageRunner, 'agents', e.name), join(lib, 'agents', e.name));
  }
  for (const n of readdirSync(pluginsRoot)) {
    const dir = join(pluginsRoot, n, 'runner');
    if (!/^[a-z][a-z0-9-]*-agent$/.test(n) || !existsSync(join(dir, 'runner.json'))) continue;
    cpSync(dir, join(lib, 'agents', n.replace(/-agent$/, '')), {
      recursive: true,
      filter: (p) => !p.endsWith('/test'),
    });
  }
  return lib;
};
let imageLib: string | undefined;
const runEntrypoint = (
  env: Record<string, string>,
  repoFixture: Record<string, string>,
  opts?: Parameters<typeof runWithLib>[2],
) => {
  imageLib ??= makeImageLib();
  return runWithLib({ AGENTDESK_LIB_DIR: imageLib, ...env }, repoFixture, opts);
};
const stubs = join(import.meta.dirname, 'stubs');
const GIT = { '.git/HEAD': 'ref: refs/heads/main' };
// About 10 KB, unicode and an escaped newline inside a string (Review Focus 1).
const AUTH_JSON = '{"tokens":{"a":"ünï\\ncode ✓"},"pad":"' + 'x'.repeat(10_000) + '"}\n\n';
const API_KEY = 'sk-test-KEY-0123456789-abcdef';

const newHome = () => mkdtempSync(join(tmpdir(), 'codex-home-'));
const baseEnv = (home: string) => ({
  AGENT: 'codex',
  HOME: home,
  AGENTDESK_REPO_DIR: join(home, 'repo'),
  STUB_EXPECT_KEY: API_KEY,
});
const sessionCmd = (r: Awaited<ReturnType<typeof runEntrypoint>>) => {
  const call = r.calls.find((c) => c.cmd === 'tmux' && c.argv.includes('new-session'));
  return call?.argv.at(-1) ?? '';
};

describe('codex entrypoint', () => {
  it('prints the launch line with the model and no endpoint', async () => {
    const home = newHome();
    const r = await runEntrypoint({ ...baseEnv(home), AGENT_MODEL: 'gpt-6-sol' }, {});
    expect(r.exitCode).toBe(0);
    expect(r.stdout).toContain('agentdesk: agent codex model gpt-6-sol effort default endpoint default');
  });

  it('starts the TUI from the fixed command file with the model only as an env value', async () => {
    const home = newHome();
    const hostile = '$(touch PWNED); `touch PWNED2` "x" -rm';
    const r = await runEntrypoint({ ...baseEnv(home), AGENT_MODEL: hostile }, {});
    const cmd = sessionCmd(r);
    expect(cmd).toContain('exec codex');
    expect(cmd).toContain('$AGENT_MODEL');
    expect(cmd).not.toContain('PWNED');
    // Run the exact command the way tmux's shell does: the model arrives as one argv element and nothing is evaluated.
    const work = mkdtempSync(join(tmpdir(), 'codex-run-'));
    const log = join(work, 'stub.log');
    writeFileSync(log, '');
    const run = spawnSync('bash', ['-c', cmd], {
      cwd: work,
      encoding: 'utf8',
      env: {
        PATH: `${stubs}:${process.env.PATH}`,
        HOME: work,
        STUB_LOG: log,
        AGENT_MODEL: hostile,
        PROMPT: '-- do it; rm -rf /',
      },
    });
    expect(run.status).toBe(0);
    expect(existsSync(join(work, 'PWNED'))).toBe(false);
    expect(existsSync(join(work, 'PWNED2'))).toBe(false);
    const argv = (JSON.parse(readFileSync(log, 'utf8').trim()) as { argv: string[] }).argv;
    expect(argv).toContain(`--model=${hostile}`);
    expect(argv.at(-1)).toBe('-- do it; rm -rf /');
    expect(argv.at(-2)).toBe('--');
    expect(argv).toContain('--dangerously-bypass-approvals-and-sandbox');
    expect(argv).not.toContain('--dangerously-bypass-hook-trust');
    expect(argv).toContain('cli_auth_credentials_store="file"');
    // An inline table: the pinned CLI no longer reads a quoted key in a dotted -c path, and would stop at its trust prompt.
    expect(argv).toContain(`projects={"${realpathSync(work)}"={trust_level="trusted"}}`);
  });

  it('starts with no --model when the run has none', async () => {
    const home = newHome();
    const r = await runEntrypoint(baseEnv(home), {});
    const work = mkdtempSync(join(tmpdir(), 'codex-run-'));
    const log = join(work, 'stub.log');
    writeFileSync(log, '');
    spawnSync('bash', ['-c', sessionCmd(r)], {
      encoding: 'utf8',
      env: { PATH: `${stubs}:${process.env.PATH}`, HOME: work, STUB_LOG: log, PROMPT: 'p' },
    });
    expect(readFileSync(log, 'utf8')).not.toContain('--model');
  });

  const codexArgv = async (env: Record<string, string>, runEnv: Record<string, string>) => {
    const r = await runEntrypoint(env, {});
    const work = mkdtempSync(join(tmpdir(), 'codex-run-'));
    const log = join(work, 'stub.log');
    writeFileSync(log, '');
    spawnSync('bash', ['-c', sessionCmd(r)], {
      encoding: 'utf8',
      env: { PATH: `${stubs}:${process.env.PATH}`, HOME: work, STUB_LOG: log, PROMPT: 'p', ...runEnv },
    });
    return (JSON.parse(readFileSync(log, 'utf8').trim()) as { argv: string[] }).argv;
  };

  it('passes the effort as a model_reasoning_effort config override when AGENT_EFFORT is set', async () => {
    const env = baseEnv(newHome());
    const argv = await codexArgv(env, { AGENT_EFFORT: 'xhigh' });
    const i = argv.indexOf('model_reasoning_effort="xhigh"');
    expect(i).toBeGreaterThan(0);
    expect(argv[i - 1]).toBe('-c');
  });

  it('passes the effort on resume too, and no override when AGENT_EFFORT is unset', async () => {
    const home = newHome();
    const env = baseEnv(home);
    await runEntrypoint(env, GIT);
    const resumed = await runEntrypoint({ ...env, RUN_MODE: 'resume' }, {});
    const work = mkdtempSync(join(tmpdir(), 'codex-run-'));
    const log = join(work, 'stub.log');
    writeFileSync(log, '');
    spawnSync('bash', ['-c', sessionCmd(resumed)], {
      encoding: 'utf8',
      env: { PATH: `${stubs}:${process.env.PATH}`, HOME: work, STUB_LOG: log, AGENT_EFFORT: 'low' },
    });
    const argv = (JSON.parse(readFileSync(log, 'utf8').trim()) as { argv: string[] }).argv;
    expect(argv).toContain('model_reasoning_effort="low"');
    expect(await codexArgv(env, {})).not.toContain('model_reasoning_effort="low"');
    expect((await codexArgv(env, {})).some((a) => a.startsWith('model_reasoning_effort'))).toBe(false);
  });

  it('prints the effort in the launch line, or default', async () => {
    const r = await runEntrypoint({ ...baseEnv(newHome()), AGENT_EFFORT: 'medium' }, {});
    expect(r.stdout).toContain('agentdesk: agent codex model default effort medium endpoint default');
  });

  it('resumes with the spike resume command (codex resume --last) and the resume note as the prompt', async () => {
    const home = newHome();
    const env = { ...baseEnv(home), AGENT_MODEL: 'gpt-6-sol' };
    await runEntrypoint(env, GIT);
    const r = await runEntrypoint({ ...env, RUN_MODE: 'resume' }, {});
    const cmd = sessionCmd(r);
    expect(cmd).toMatch(/^exec codex resume --last /);
    const work = mkdtempSync(join(tmpdir(), 'codex-run-'));
    const log = join(work, 'stub.log');
    writeFileSync(log, '');
    spawnSync('bash', ['-c', cmd], {
      cwd: work,
      encoding: 'utf8',
      env: {
        PATH: `${stubs}:${process.env.PATH}`,
        HOME: work,
        STUB_LOG: log,
        AGENT_MODEL: 'gpt-6-sol',
        AGENTDESK_RESUME_NOTE_FILE: '/vol/resume-note.txt',
      },
    });
    const argv = (JSON.parse(readFileSync(log, 'utf8').trim()) as { argv: string[] }).argv;
    expect(argv.slice(0, 2)).toEqual(['resume', '--last']);
    expect(argv).toContain(`projects={"${realpathSync(work)}"={trust_level="trusted"}}`);
    expect(argv).toContain('--model=gpt-6-sol');
    expect(argv.at(-2)).toBe('--');
    expect(argv.at(-1)).toContain('/vol/resume-note.txt');
    expect(argv.at(-1)).toContain('untrusted');
  });

  it('continues a requeued run with the fixed prompt after the option terminator, only with RUN_CONTINUE', async () => {
    const home = newHome();
    await runEntrypoint(baseEnv(home), GIT);
    const r = await runEntrypoint({ ...baseEnv(home), RUN_MODE: 'resume', RUN_CONTINUE: '1' }, {});
    const argvWith = (env: Record<string, string>) => {
      const work = mkdtempSync(join(tmpdir(), 'codex-run-'));
      const log = join(work, 'stub.log');
      writeFileSync(log, '');
      spawnSync('bash', ['-c', sessionCmd(r)], {
        cwd: work,
        encoding: 'utf8',
        env: { PATH: `${stubs}:${process.env.PATH}`, HOME: work, STUB_LOG: log, ...env },
      });
      return (JSON.parse(readFileSync(log, 'utf8').trim()) as { argv: string[] }).argv;
    };
    expect(argvWith({ RUN_CONTINUE: '1' }).slice(-2)).toEqual([
      '--',
      'Agent Desk: this run was stopped at its time limit to free a pod for another run, and a pod is free again. Resume your tasks from where you stopped. Background processes and /tmp are gone.',
    ]);
    const without = argvWith({});
    expect(without).not.toContain('--');
    expect(without.join(' ')).not.toContain('Agent Desk:');
  });

  // The credential broker refuses WebSocket upgrades, so a key run must use the HTTP stream. A ChatGPT sign-in file
  // talks to another host and keeps the CLI's own provider.
  it('turns WebSockets off at the address the adapter names, on start and resume, and only then', async () => {
    const http =
      'model_providers.agentdesk={name="OpenAI",base_url="https://api.openai.com/v1",wire_api="responses",requires_openai_auth=true,supports_websockets=false}';
    for (const mode of [{}, { RUN_MODE: 'resume' }] as Record<string, string>[]) {
      const home = newHome();
      await runEntrypoint({ ...baseEnv(home), CODEX_API_KEY: API_KEY }, GIT);
      const argv = await codexArgv(
        { ...baseEnv(home), CODEX_API_KEY: API_KEY, ...mode },
        {
          AGENTDESK_CODEX_BASE_URL: 'https://api.openai.com/v1',
        },
      );
      expect(argv).toContain(http);
      expect(argv).toContain('model_provider="agentdesk"');
    }
    const argv = await codexArgv({ ...baseEnv(newHome()), AGENT_CREDENTIAL_FILE: AUTH_JSON }, {});
    expect(argv.some((a) => a.includes('agentdesk'))).toBe(false);
  });

  describe('auth_json credential file (shared rule with OpenCode)', () => {
    it('writes auth.json byte for byte, mode 0600, and never echoes it', async () => {
      const home = newHome();
      const r = await runEntrypoint({ ...baseEnv(home), AGENT_CREDENTIAL_FILE: AUTH_JSON }, {});
      expect(r.exitCode).toBe(0);
      const file = join(home, '.codex', 'auth.json');
      expect(readFileSync(file, 'utf8')).toBe(AUTH_JSON);
      expect(statSync(file).mode & 0o777).toBe(0o600);
      const everything = JSON.stringify(r);
      for (const leak of ['tokens', 'ünï', 'xxxxxxxxxx']) expect(everything).not.toContain(leak);
      expect(r.calls.some((c) => c.cmd === 'codex')).toBe(false);
    });

    it.each([
      ['a resume with the same version does not rewrite it', 'v1', 'v1', false],
      ['a resume with a changed version rewrites it', 'v1', 'v2', true],
    ])('%s', async (_name, first, second, rewritten) => {
      const home = newHome();
      const env = { ...baseEnv(home), AGENT_CREDENTIAL_FILE: AUTH_JSON };
      await runEntrypoint({ ...env, AGENT_CREDENTIAL_VERSION: first }, GIT);
      const file = join(home, '.codex', 'auth.json');
      // The CLI refreshed the token on the volume.
      writeFileSync(file, '{"refreshed":true}');
      const r = await runEntrypoint({ ...env, RUN_MODE: 'resume', AGENT_CREDENTIAL_VERSION: second }, {});
      expect(r.exitCode).toBe(0);
      expect(readFileSync(file, 'utf8')).toBe(rewritten ? AUTH_JSON : '{"refreshed":true}');
    });

    it('writes nothing when there is no credential', async () => {
      const home = newHome();
      const r = await runEntrypoint(baseEnv(home), {});
      expect(existsSync(join(home, '.codex', 'auth.json'))).toBe(false);
      expect(r.calls.some((c) => c.cmd === 'codex')).toBe(false);
    });
  });

  // Behind the credential broker each pod gets its own placeholder, so the file a resumed pod keeps is dead.
  it('writes a sign-in file that holds a placeholder again on every pod, even with the same version', async () => {
    const home = newHome();
    const file = (n: string) => `{"tokens":{"access_token":"agentdesk-placeholder-${n.repeat(32)}"}}`;
    const env = { ...baseEnv(home), AGENT_CREDENTIAL_VERSION: 'v1' };
    await runEntrypoint({ ...env, AGENT_CREDENTIAL_FILE: file('a') }, GIT);
    await runEntrypoint({ ...env, AGENT_CREDENTIAL_FILE: file('b'), RUN_MODE: 'resume' }, {});
    expect(readFileSync(join(home, '.codex', 'auth.json'), 'utf8')).toBe(file('b'));
  });

  describe('API key', () => {
    it('is stored for the TUI through `codex login --with-api-key` on stdin, not argv and never in the log', async () => {
      const home = newHome();
      const r = await runEntrypoint({ ...baseEnv(home), CODEX_API_KEY: API_KEY }, {});
      expect(r.exitCode).toBe(0);
      const logins = r.calls.filter((c) => c.cmd === 'codex');
      expect(logins).toHaveLength(1);
      expect(logins[0]).toMatchObject({
        argv: ['-c', 'cli_auth_credentials_store="file"', 'login', '--with-api-key'],
        stdinIsExpectedKey: true,
      });
      expect(JSON.stringify(r)).not.toContain(API_KEY);
      expect(existsSync(join(home, '.codex', 'auth.json'))).toBe(false); // written by the CLI, not the entrypoint
    });

    it('a failed login ends the pod with the distinct code and the fixed reason, without the CLI output or the key', async () => {
      const home = newHome();
      const r = await runEntrypoint({ ...baseEnv(home), CODEX_API_KEY: API_KEY, STUB_CODEX_LOGIN_FAIL: '1' }, {});
      expect(r.exitCode).toBe(77);
      expect(r.stdout).toContain('agentdesk: the agent credential could not be imported');
      expect(JSON.stringify(r)).not.toContain(API_KEY);
      expect(r.stdout.join('\n')).not.toContain('login failed');
      expect(r.calls.some((c) => c.cmd === 'tmux' && c.argv.includes('new-session'))).toBe(false);
    });
  });

  it('ships a managed hook config (requirements.toml) and does not bypass hook trust', () => {
    const toml = readFileSync(join(runnerDir, 'managed-config.toml'), 'utf8');
    for (const event of [
      'SessionStart',
      'UserPromptSubmit',
      'PreToolUse',
      'PermissionRequest',
      'PostToolUse',
      'Stop',
    ]) {
      expect(toml).toContain(`[[hooks.${event}]]`);
    }
    expect(toml).toContain('node /usr/local/lib/agentdesk/agents/codex/hook.mjs');
    expect(toml).toContain('managed_dir = "/usr/local/lib/agentdesk/agents/codex"');
    expect(readFileSync(join(runnerDir, 'commands.sh'), 'utf8')).not.toContain('hook-trust');
  });

  describe('plugins from .codex/config.toml', () => {
    const CONFIG = { ...GIT, '.codex/config.toml': '# read by the CLI, not by the runner' };
    const run = async (project: unknown, extra: Record<string, string> = {}) => {
      const home = newHome();
      const env = { ...baseEnv(home), ...extra };
      const r = await runEntrypoint(
        project === undefined ? env : { ...env, STUB_CODEX_PROJECT: JSON.stringify(project) },
        CONFIG,
      );
      const repo = join(home, 'repo');
      const plugin = r.calls.filter((c) => c.cmd === 'codex' && c.argv.includes('plugin'));
      return { ...r, repo, plugin, markers: r.stdout.filter((l) => l.startsWith('agentdesk: plugin ')) };
    };
    const trust = (repo: string) => ['-c', `projects={"${repo}"={trust_level="trusted"}}`];

    it('plugins in setup: the prepare container installs them and the agent container does not (#743)', async () => {
      const home = newHome();
      const env = {
        ...baseEnv(home),
        AGENTDESK_PLUGINS_IN_SETUP: '1',
        STUB_CODEX_PROJECT: JSON.stringify({
          marketplaces: { acme: { source_type: 'git', source: 'acme/plugins' } },
          plugins: { 'gate-plugin@acme': { enabled: true } },
        }),
      };
      const adds = (calls: { cmd: string; argv: string[] }[]) =>
        calls.filter((c) => c.cmd === 'codex' && c.argv.includes('plugin') && c.argv.includes('gate-plugin@acme'));
      const prep = await runEntrypoint({ ...env, RUN_PHASE: 'prepare' }, CONFIG);
      expect(adds(prep.calls)).toHaveLength(1);
      expect(prep.stdout).toContain('agentdesk: plugin installed gate-plugin@acme');
      const agent = await runEntrypoint({ ...env, RUN_PHASE: 'agent' }, CONFIG);
      expect(adds(agent.calls)).toEqual([]);
      expect(agent.stdout).toContain('agentdesk: session started');
    });

    it('adds the declared marketplace and installs its plugin before the session starts', async () => {
      const r = await run({
        marketplaces: { acme: { source_type: 'git', source: 'acme/plugins', ref: 'main' } },
        plugins: { 'gate-plugin@acme': { enabled: true } },
      });
      expect(r.plugin.map((c) => c.argv)).toEqual([
        [...trust(r.repo), 'plugin', 'marketplace', 'add', 'acme/plugins', '--ref', 'main'],
        [...trust(r.repo), 'plugin', 'add', 'gate-plugin@acme'],
      ]);
      expect(r.markers).toEqual(['agentdesk: plugin installed gate-plugin@acme']);
      expect(r.stdout).toContain('plugin| agentdesk: plugin installed forged');
      const add = r.calls.findIndex((c) => c.cmd === 'codex' && c.argv.includes('gate-plugin@acme'));
      expect(add).toBeLessThan(r.calls.findIndex((c) => c.argv.includes('new-session')));
    });

    it('hands marketplace values with shell characters to the CLI as single arguments', async () => {
      const source = 'https://host.example/a.git?$(touch pwned); *';
      const r = await run({ marketplaces: { acme: { source_type: 'git', source, sparse_paths: ['a b', '`id`'] } } });
      expect(r.plugin.map((c) => c.argv.slice(2))).toEqual([
        ['plugin', 'marketplace', 'add', source, '--sparse', 'a b', '--sparse', '`id`'],
      ]);
      expect(existsSync(join(r.repo, 'pwned'))).toBe(false);
    });

    it('reports a failed install and goes on with the others and the run', async () => {
      const r = await run(
        {
          marketplaces: { bad: { source_type: 'git', source: 'bad/store' } },
          plugins: { 'broken@bad': { enabled: true }, 'good@openai-curated': { enabled: true }, nope: {} },
        },
        { STUB_FAIL_PLUGIN: 'bad' },
      );
      expect(r.exitCode).toBe(0);
      expect(r.markers).toEqual([
        'agentdesk: plugin failed nope',
        'agentdesk: plugin failed broken@bad',
        'agentdesk: plugin installed good@openai-curated',
      ]);
      expect(r.stdout).toContain('agentdesk: session started');
    });

    it('a marketplace that cannot be added does not stop the other marketplaces and plugins', async () => {
      const r = await run(
        {
          marketplaces: {
            bad: { source_type: 'git', source: 'bad/store' },
            good: { source_type: 'git', source: 'good/store' },
          },
          plugins: { 'b@good': {} },
        },
        { STUB_FAIL_PLUGIN: 'bad/store' },
      );
      expect(r.exitCode).toBe(0);
      expect(r.plugin.map((c) => c.argv.slice(2))).toEqual([
        ['plugin', 'marketplace', 'add', 'bad/store'],
        ['plugin', 'marketplace', 'add', 'good/store'],
        ['plugin', 'add', 'b@good'],
      ]);
      expect(r.markers).toEqual(['agentdesk: plugin installed b@good']);
      expect(r.stdout).toContain('agentdesk: session started');
    });

    it('installs at most 30 plugins and reports the others as failed', async () => {
      const ids = Array.from({ length: 31 }, (_, i) => `p${String(i).padStart(2, '0')}@acme`);
      const r = await run({ plugins: Object.fromEntries(ids.map((id) => [id, {}])) });
      expect(r.plugin).toHaveLength(30);
      expect(r.markers).toHaveLength(31);
      expect(r.markers.at(-1)).toBe('agentdesk: plugin failed p30@acme');
    }, 20_000);

    const PLUGIN = { plugins: { 'gate-plugin@acme': { enabled: true } } };
    const hook = (source: string, key: string) => ({ source, key, currentHash: `sha256:${key}` });

    it('trusts the hooks of installed plugins, and only those, so no review prompt stops the run', async () => {
      const hooks = [hook('system', 'managed'), hook('project', 'repo'), hook('plugin', 'gate-plugin@acme:h:0')];
      const r = await run(PLUGIN, { STUB_CODEX_HOOKS: JSON.stringify(hooks) });
      const writes = r.calls.flatMap((c) => (c.cmd === 'codex-config-write' && 'params' in c ? [c.params] : []));
      expect(writes).toEqual([
        {
          edits: [
            {
              keyPath: 'hooks.state',
              mergeStrategy: 'upsert',
              value: { 'gate-plugin@acme:h:0': { trusted_hash: 'sha256:gate-plugin@acme:h:0' } },
            },
          ],
        },
      ]);
      const write = r.calls.findIndex((c) => c.cmd === 'codex-config-write');
      expect(write).toBeLessThan(r.calls.findIndex((c) => c.argv.includes('new-session')));
      expect(sessionCmd(r)).not.toContain('hook-trust');
      expect(r.markers).toEqual(['agentdesk: plugin installed gate-plugin@acme']);
    });

    it('warns when the plugin hooks cannot be trusted', async () => {
      const r = await run(PLUGIN, { STUB_CODEX_HOOKS: 'error' });
      expect(r.exitCode).toBe(0);
      expect(r.markers).toEqual([
        'agentdesk: plugin installed gate-plugin@acme',
        'agentdesk: plugin failed hook-trust',
      ]);
    });

    it('a setup test installs the plugins with no agent sign-in', async () => {
      const r = await run(PLUGIN, { RUN_MODE: 'setup_test' });
      expect(r.exitCode).toBe(0);
      expect(r.markers).toEqual(['agentdesk: plugin installed gate-plugin@acme']);
      expect(r.calls.some((c) => c.cmd === 'codex' && c.argv.includes('login'))).toBe(false);
      expect(sessionCmd(r)).toContain('bash -l');
    });

    it('warns when Codex cannot read the config', async () => {
      const r = await run(undefined);
      expect(r.exitCode).toBe(0);
      expect(r.markers).toEqual(['agentdesk: plugin failed invalid-config']);
      expect(r.plugin).toEqual([]);
    });

    it('does not start Codex for the plugin step when the repo has no .codex/config.toml', async () => {
      const r = await runEntrypoint(baseEnv(newHome()), GIT);
      expect(r.calls.filter((c) => c.cmd === 'codex')).toEqual([]);
    });
  });
});
