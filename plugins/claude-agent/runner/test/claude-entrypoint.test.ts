import { spawnSync } from 'node:child_process';
import { copyFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { describe, expect, it } from 'vitest';

const runnerDir = join(import.meta.dirname, '..');
const stubs = join(import.meta.dirname, 'stubs');
const PATH = [stubs, dirname(process.execPath), '/usr/bin', '/bin'].join(':');
const OFFICIAL = 'anthropics/claude-plugins-official';
// The plugin phase's limit helpers (plugin_admit, plugin_timeout and their variables), taken from the entrypoint that
// defines them in the image, so the wrapper below cannot drift from it.
const pluginLimits = /^PLUGIN_TOTAL_SECONDS=[\s\S]*?(?=^run_plugin_cmd\(\))/m.exec(
  readFileSync(join(runnerDir, '../../../images/runner/entrypoint.sh'), 'utf8'),
)?.[0];

type Call = { cmd: string; argv: string[] };

const scratch = () => {
  const dir = mkdtempSync(join(tmpdir(), 'claude-runner-'));
  const log = join(dir, 'stub.log');
  writeFileSync(log, '');
  return { dir, log };
};
const calls = (log: string): Call[] =>
  readFileSync(log, 'utf8')
    .split('\n')
    .filter((l) => l !== '')
    .map((l) => JSON.parse(l) as Call);

/** Sources the kind's prepare.sh the way entrypoint.sh does (REPO_DIR and HOME set, output discarded). */
const prepare = (env: Record<string, string>, existing?: string) => {
  const { dir } = scratch();
  const repo = join(dir, 'repo');
  if (existing !== undefined) writeFileSync(join(dir, '.claude.json'), existing);
  const res = spawnSync('bash', ['-c', `set -euo pipefail; . "${join(runnerDir, 'prepare.sh')}"`], {
    encoding: 'utf8',
    env: { PATH, HOME: dir, REPO_DIR: repo, ...env },
  });
  const file = join(dir, '.claude.json');
  return {
    res,
    repo,
    json: existsSync(file) ? (JSON.parse(readFileSync(file, 'utf8')) as Record<string, unknown>) : null,
  };
};

describe('claude prepare.sh (user settings)', () => {
  // The image keeps the plugin's settings.json next to prepare.sh (agents/claude/); prepare.sh puts it in $HOME/.claude once.
  const withSettings = (existing?: string) => {
    const { dir } = scratch();
    if (existing !== undefined) {
      mkdirSync(join(dir, '.claude'), { recursive: true });
      writeFileSync(join(dir, '.claude', 'settings.json'), existing);
    }
    const res = spawnSync('bash', ['-c', `set -euo pipefail; . "${join(runnerDir, 'prepare.sh')}"`], {
      encoding: 'utf8',
      env: { PATH, HOME: dir, REPO_DIR: join(dir, 'repo') },
    });
    const file = join(dir, '.claude', 'settings.json');
    return { res, text: existsSync(file) ? readFileSync(file, 'utf8') : null };
  };

  it('installs the plugin settings.json into the home on a start without one', () => {
    const { res, text } = withSettings();
    expect(res.status).toBe(0);
    expect(JSON.parse(text ?? 'null')).toEqual({ skipDangerousModePermissionPrompt: true });
  });

  it('adds the missing keys to settings the home already has (plugin install wrote it first) and keeps its own values', () => {
    const added = withSettings('{"enabledPlugins":{"a@b":true}}');
    expect(added.res.status).toBe(0);
    expect(JSON.parse(added.text ?? 'null')).toEqual({
      enabledPlugins: { 'a@b': true },
      skipDangerousModePermissionPrompt: true,
    });
    const kept = withSettings('{"skipDangerousModePermissionPrompt":false}');
    expect(JSON.parse(kept.text ?? 'null')).toEqual({ skipDangerousModePermissionPrompt: false });
  });

  it('leaves a settings file it cannot parse as it is', () => {
    const { res, text } = withSettings('{nope');
    expect(res.status).toBe(0);
    expect(text).toBe('{nope');
  });
});

describe('claude prepare.sh (onboarding)', () => {
  it('skips the first-run onboarding and trusts the repo folder', () => {
    const { res, repo, json } = prepare({});
    expect(res.status).toBe(0);
    expect(json).toEqual({ hasCompletedOnboarding: true, projects: { [repo]: { hasTrustDialogAccepted: true } } });
  });

  it('leaves an existing .claude.json unchanged on a resume run', () => {
    const existing = '{"hasCompletedOnboarding": true, "projects": {}, "savedByClaude": 1}';
    const { res, json } = prepare({ RUN_MODE: 'resume' }, existing);
    expect(res.status).toBe(0);
    expect(json).toEqual(JSON.parse(existing));
  });

  it('adds the approved suffix of a changed API key to the saved file on a resume run, keeping the rest', () => {
    const key = 'sk-ant-api03-abcdefghij0123456789-_XYZ';
    const existing =
      '{"savedByClaude": 1, "customApiKeyResponses": {"approved": ["oldoldoldoldoldold12"], "rejected": []}}';
    const { res, json } = prepare({ RUN_MODE: 'resume', ANTHROPIC_API_KEY: key }, existing);
    expect(res.status).toBe(0);
    expect(json).toEqual({
      savedByClaude: 1,
      customApiKeyResponses: { approved: ['oldoldoldoldoldold12', key.slice(-20)], rejected: [] },
    });
  });

  it('keeps what the setup script and plugin phase wrote on a fresh start, and adds the onboarding keys', () => {
    const existing = JSON.stringify({
      hasCompletedOnboarding: false,
      mcpServers: { example: { command: 'node' } },
      projects: { '/other': { mcpServers: {} } },
    });
    const { res, repo, json } = prepare({}, existing);
    expect(res.status).toBe(0);
    expect(json).toEqual({
      hasCompletedOnboarding: true,
      mcpServers: { example: { command: 'node' } },
      projects: { '/other': { mcpServers: {} }, [repo]: { hasTrustDialogAccepted: true } },
    });
  });

  it('replaces a .claude.json it cannot parse on a fresh start', () => {
    const { res, repo, json } = prepare({}, 'not json');
    expect(res.status).toBe(0);
    expect(json).toEqual({ hasCompletedOnboarding: true, projects: { [repo]: { hasTrustDialogAccepted: true } } });
  });

  it('pre-approves the last 20 characters of a custom API key and never writes the whole key', () => {
    const key = 'sk-ant-api03-abcdefghij0123456789-_XYZ';
    const { res, json } = prepare({ ANTHROPIC_API_KEY: key });
    expect(res.status).toBe(0);
    expect(json?.customApiKeyResponses).toEqual({ approved: [key.slice(-20)], rejected: [] });
    expect(JSON.stringify(json)).not.toContain(key);
  });

  it('ignores a key with characters real keys never use, so nothing odd reaches the JSON', () => {
    const { res, json } = prepare({ ANTHROPIC_API_KEY: 'sk-ant-"}],\\evil$(touch x)0123456789' });
    expect(res.status).toBe(0);
    expect(json).not.toHaveProperty('customApiKeyResponses');
  });
});

describe('claude commands.sh', () => {
  const commands = (env: Record<string, string> = {}) => {
    const out = spawnSync(
      'bash',
      [
        '-c',
        `. "${join(runnerDir, 'commands.sh')}"; printf '%s\\n%s\\n%s' "$AGENT_START_CMD" "$AGENT_RESUME_CMD" "$AGENT_ENDPOINT_URL"`,
      ],
      { encoding: 'utf8', env: { PATH, ...env } },
    );
    const [start = '', resume = '', endpoint = ''] = out.stdout.split('\n');
    return { start, resume, endpoint };
  };
  const run = (cmd: string, env: Record<string, string>) => {
    const { dir, log } = scratch();
    const res = spawnSync('bash', ['-c', cmd], {
      cwd: dir,
      encoding: 'utf8',
      env: { PATH, HOME: dir, STUB_LOG: log, ...env },
    });
    return { dir, res, argv: calls(log).find((c) => c.cmd === 'claude')?.argv ?? [] };
  };

  it('passes the model, effort and prompt as separate argv elements and evaluates nothing', () => {
    const hostile = '$(touch PWNED); `touch PWNED2` "x" -rm';
    const { start } = commands();
    expect(start).toContain('exec claude');
    const { dir, res, argv } = run(start, { AGENT_MODEL: hostile, AGENT_EFFORT: 'high', PROMPT: '-- do it; rm -rf /' });
    expect(res.status).toBe(0);
    expect(existsSync(join(dir, 'PWNED'))).toBe(false);
    expect(existsSync(join(dir, 'PWNED2'))).toBe(false);
    expect(argv).toEqual([
      '--permission-mode',
      'bypassPermissions',
      '--model',
      hostile,
      '--effort',
      'high',
      '-- do it; rm -rf /',
    ]);
  });

  it('adds no --model or --effort when the run has none', () => {
    const { argv } = run(commands().start, { PROMPT: 'p' });
    expect(argv).toEqual(['--permission-mode', 'bypassPermissions', 'p']);
  });

  it('resumes with --continue and a fixed frame that names the untrusted resume note file', () => {
    const { argv } = run(commands().resume, { AGENTDESK_RESUME_NOTE_FILE: '/vol/resume-note.txt' });
    expect(argv.slice(0, 3)).toEqual(['--permission-mode', 'bypassPermissions', '--continue']);
    expect(argv.at(-1)).toContain('/vol/resume-note.txt');
    expect(argv.at(-1)).toContain('untrusted');
  });

  it('adds the fixed continue prompt only when RUN_CONTINUE is set', () => {
    const resumed = run(commands().resume, { RUN_CONTINUE: '1' });
    expect(resumed.argv).toEqual([
      '--permission-mode',
      'bypassPermissions',
      '--continue',
      'Agent Desk: this run was stopped at its time limit to free a pod for another run, and a pod is free again. Resume your tasks from where you stopped. Background processes and /tmp are gone.',
    ]);
    expect(run(commands().resume, {}).argv).toEqual(['--permission-mode', 'bypassPermissions', '--continue']);
  });

  it('names the custom API address env for the launch line', () => {
    expect(commands({ ANTHROPIC_BASE_URL: 'https://gw.example.com' }).endpoint).toBe('https://gw.example.com');
    expect(commands().endpoint).toBe('');
  });
});

describe('claude managed settings', () => {
  it('runs the plugin hook for every event the status protocol reads', () => {
    const settings = JSON.parse(readFileSync(join(runnerDir, 'managed-settings.json'), 'utf8')) as {
      hooks: Record<string, { hooks: { command: string }[] }[]>;
    };
    expect(Object.keys(settings.hooks).sort()).toEqual(
      [
        'Notification',
        'PostToolUse',
        'PreToolUse',
        'Stop',
        'StopFailure',
        'SubagentStart',
        'SubagentStop',
        'UserPromptSubmit',
      ].sort(),
    );
    for (const entries of Object.values(settings.hooks)) {
      for (const e of entries) {
        expect(e.hooks.map((h) => h.command)).toEqual(['node /usr/local/lib/agentdesk/agents/claude/hook.mjs']);
      }
    }
  });

  it('denies anything that would prompt instead of waiting for a person', () => {
    const settings = JSON.parse(readFileSync(join(runnerDir, 'managed-settings.json'), 'utf8')) as {
      permissions?: { denyInsteadOfPrompting?: boolean };
    };
    expect(settings.permissions).toEqual({ denyInsteadOfPrompting: true });
  });
});

describe('claude plugins.sh (Claude Code plugin install)', () => {
  // entrypoint.sh owns run_plugin_cmd, prefix_lines and the limit helpers (they are agent-neutral); the wrapper takes the
  // limit helpers from it and defines simpler stand-ins for the other two.
  const install = (
    selection: string,
    env: Record<string, string> = {},
    settings?: unknown,
    arrange?: (repo: string) => void,
  ) => {
    const { dir, log } = scratch();
    const repo = join(dir, 'repo');
    // With repo settings, the real select-plugins.mjs reads them (laid out as in the image) instead of the stub.
    let lib = stubs;
    if (settings !== undefined || arrange) {
      arrange?.(repo);
      lib = join(dir, 'lib');
      mkdirSync(join(lib, 'agents'), { recursive: true });
      mkdirSync(join(lib, 'agents', 'claude'));
      copyFileSync(join(runnerDir, 'select-plugins.mjs'), join(lib, 'agents', 'claude', 'select-plugins.mjs'));
      if (settings !== undefined) {
        mkdirSync(join(repo, '.claude'), { recursive: true });
        writeFileSync(join(repo, '.claude', 'settings.json'), JSON.stringify(settings));
      }
    }
    const script = `set -euo pipefail
prefix_lines() { local line; while IFS= read -r line || [ -n "$line" ]; do printf '%s%s\\n' "$1" "\${line//$'\\r'/}"; done; }
run_plugin_cmd() { local rc; set +e; timeout 120 "$@" </dev/null 2>&1 | prefix_lines 'plugin| '; rc="\${PIPESTATUS[0]}"; set -e; return "$rc"; }
${pluginLimits}
LIB_DIR="${lib}"
REPO_DIR="${repo}"
. "${join(runnerDir, 'plugins.sh')}"`;
    const res = spawnSync('bash', ['-c', script], {
      encoding: 'utf8',
      env: { PATH, HOME: dir, STUB_LOG: log, STUB_SELECTION: selection, ...env },
    });
    const all = calls(log);
    return {
      res,
      repo,
      stdout: res.stdout.split('\n').filter((l) => l !== ''),
      claude: all.filter((c) => c.cmd === 'claude').map((c) => c.argv),
      timeouts: all.filter((c) => c.cmd === 'timeout').map((c) => c.argv[0]),
      select: all.find((c) => c.cmd === 'select-plugins'),
    };
  };
  const line = (kind: string, ...cols: string[]) => `${[kind, ...cols].join('\t')}\n`;

  it('reads the selection from the repo settings file and installs each plugin with one argv element per value', () => {
    const r = install(
      line('install', 'superpowers', 'claude-plugins-official', OFFICIAL) +
        line('install', 'tdd', 'claude-plugins-official', OFFICIAL),
    );
    expect(r.res.status).toBe(0);
    expect(r.select?.argv).toEqual([join(r.repo, '.claude', 'settings.json')]);
    expect(r.claude).toEqual([
      ['plugin', 'marketplace', 'add', OFFICIAL],
      ['plugin', 'install', 'superpowers@claude-plugins-official'],
      ['plugin', 'install', 'tdd@claude-plugins-official'],
    ]);
    expect(r.timeouts).toEqual(['120', '120', '120']);
    expect(r.stdout).toContain('agentdesk: plugin installed superpowers@claude-plugins-official');
    expect(r.stdout).toContain('agentdesk: plugin installed tdd@claude-plugins-official');
  });

  it('registers a marketplace the repo declares in extraKnownMarketplaces, then installs from it', () => {
    const r = install(
      '',
      {},
      {
        extraKnownMarketplaces: { acme: { source: { source: 'github', repo: 'acme/plugins' } } },
        enabledPlugins: { 'gate-plugin@acme': true },
      },
    );
    expect(r.res.status).toBe(0);
    expect(r.claude).toEqual([
      ['plugin', 'marketplace', 'add', 'acme/plugins'],
      ['plugin', 'install', 'gate-plugin@acme'],
    ]);
    expect(r.stdout).toContain('agentdesk: plugin installed gate-plugin@acme');
  });

  it('installs from both Anthropic marketplaces when the repo declares neither', () => {
    const r = install(
      '',
      {},
      { enabledPlugins: { 'tdd@claude-plugins-official': true, 'superpowers@anthropic-plugin-directory': true } },
    );
    expect(r.res.status).toBe(0);
    expect(r.claude).toEqual([
      ['plugin', 'install', 'superpowers@anthropic-plugin-directory'],
      ['plugin', 'marketplace', 'add', OFFICIAL],
      ['plugin', 'install', 'tdd@claude-plugins-official'],
    ]);
    expect(r.stdout).toContain('agentdesk: plugin installed superpowers@anthropic-plugin-directory');
    expect(r.stdout).toContain('agentdesk: plugin installed tdd@claude-plugins-official');
  });

  it('reports a bad id, an unknown marketplace and an unsupported source type as failed', () => {
    const r = install(
      '',
      { STUB_FAIL_PLUGIN: '@acme' },
      {
        extraKnownMarketplaces: { 'acme-npm': { source: { source: 'npm', package: 'acme' } } },
        enabledPlugins: {
          'Bad Id@s': true,
          'x@acme': true,
          'y@acme-npm': true,
          'good@anthropic-plugin-directory': true,
        },
      },
    );
    expect(r.res.status).toBe(0);
    expect(r.stdout.filter((l) => l.startsWith('agentdesk: plugin '))).toEqual([
      'agentdesk: plugin failed Bad?Id@s',
      'agentdesk: plugin failed x@acme',
      'agentdesk: plugin failed y@acme-npm',
      'agentdesk: plugin installed good@anthropic-plugin-directory',
    ]);
  });

  it('installs from a built-in store without registering a marketplace', () => {
    const r = install(line('install', 'superpowers', 'anthropic-plugin-directory'));
    expect(r.claude).toEqual([['plugin', 'install', 'superpowers@anthropic-plugin-directory']]);
  });

  it('installs a plugin with no known marketplace source without registering one', () => {
    const r = install(line('install', 'x', 'acme'));
    expect(r.claude).toEqual([['plugin', 'install', 'x@acme']]);
    expect(r.stdout).toContain('agentdesk: plugin installed x@acme');
  });

  it('a failing plugin warns and the next one still installs', () => {
    const r = install(
      line('install', 'broken', 'claude-plugins-official', OFFICIAL) +
        line('install', 'good', 'claude-plugins-official', OFFICIAL),
      { STUB_FAIL_PLUGIN: 'broken' },
    );
    expect(r.res.status).toBe(0);
    expect(r.stdout).toContain('agentdesk: plugin failed broken@claude-plugins-official');
    expect(r.stdout).toContain('agentdesk: plugin installed good@claude-plugins-official');
  });

  it('a failing marketplace add fails its plugins without trying to install them', () => {
    const r = install(line('install', 'a', 'claude-plugins-official', OFFICIAL), { STUB_FAIL_PLUGIN: OFFICIAL });
    expect(r.stdout).toContain('agentdesk: plugin failed a@claude-plugins-official');
    expect(r.claude).toEqual([['plugin', 'marketplace', 'add', OFFICIAL]]);
  });

  it('warns and goes on when the settings cannot be read', () => {
    // A directory where the file should be: the selector cannot read it.
    const r = install('', {}, undefined, (repo) =>
      mkdirSync(join(repo, '.claude', 'settings.json'), { recursive: true }),
    );
    expect(r.res.status).toBe(0);
    expect(r.stdout).toEqual(['agentdesk: plugin failed invalid-config']);
  });

  it('a marketplace that cannot be added does not stop the plugins of the others', () => {
    const r = install(line('install', 'a', 'bad', 'bad/store') + line('install', 'b', 'good', 'good/store'), {
      STUB_FAIL_PLUGIN: 'bad/store',
    });
    expect(r.res.status).toBe(0);
    expect(r.stdout.filter((l) => l.startsWith('agentdesk: plugin '))).toEqual([
      'agentdesk: plugin failed a@bad',
      'agentdesk: plugin installed b@good',
    ]);
  });

  it('never passes a line with an extra column to claude', () => {
    const r = install(line('install', 'x', 'claude-plugins-official', OFFICIAL, 'extra'));
    expect(r.claude).toEqual([]);
  });

  it('prefixes plugin output so it cannot forge a marker line', () => {
    const r = install(line('install', 'a', 'claude-plugins-official', OFFICIAL));
    expect(r.stdout).toContain('plugin| agentdesk: plugin installed forged');
    expect(r.stdout).not.toContain('agentdesk: plugin installed forged');
  });
});

describe('claude runner.json', () => {
  const spec = JSON.parse(readFileSync(join(runnerDir, 'runner.json'), 'utf8')) as {
    install: { package: string; version: string; bin: string };
    managedConfigs: { file: string; target: string }[];
    scripts: Record<string, string>;
  };

  it('pins the exact Claude Code version the usage fixtures were recorded with (drift)', () => {
    const readme = readFileSync(join(import.meta.dirname, 'fixtures', 'claude-usage', 'README.md'), 'utf8');
    const recorded = /Claude Code (\d+\.\d+\.\d+)/.exec(readme)?.[1];
    expect(recorded).toBeDefined();
    expect(spec.install).toMatchObject({ package: '@anthropic-ai/claude-code', version: recorded, bin: 'claude' });
  });

  it('installs the managed settings where Claude Code reads them and names the runner scripts', () => {
    expect(spec.managedConfigs).toEqual([
      { file: 'managed-settings.json', target: '/etc/claude-code/managed-settings.json' },
    ]);
    expect(spec.scripts).toMatchObject({
      hook: 'hook.mjs',
      transcript: 'transcript.mjs',
      commands: 'commands.sh',
      prepare: 'prepare.sh',
      pluginsInstall: 'plugins.sh',
    });
  });
});
