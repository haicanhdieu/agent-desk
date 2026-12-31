import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { runEntrypoint } from './harness.js';

const runnerDir = join(import.meta.dirname, '..', '..', '..', 'plugins', 'github-copilot-cli-agent', 'runner');
const stubs = join(import.meta.dirname, 'stubs');
const GIT = { '.git/HEAD': 'ref: refs/heads/main' };
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;
const CHOICES = ['oauth_token', 'api_key'] as const;
type Choice = (typeof CHOICES)[number];

const BASE_URL = 'https://llm.example.com/v1';
const choiceEnv = (choice: Choice): Record<string, string> =>
  choice === 'api_key'
    ? { AGENTDESK_COPILOT_BASE_URL: BASE_URL, COPILOT_PROVIDER_API_KEY: 'sk-fake' }
    : { COPILOT_GITHUB_TOKEN: 'github_pat_fake' };

// The spec's Copilot Configuration table. null: the name is not set in the CLI's process.
const table = (choice: Choice): Record<string, string | null> => {
  const own = choice === 'api_key';
  return {
    COPILOT_PROVIDER_BASE_URL: own ? BASE_URL : null,
    COPILOT_PROVIDER_TYPE: own ? 'openai' : null,
    COPILOT_PROVIDER_WIRE_API: own ? 'completions' : null,
    COPILOT_PROVIDER_TRANSPORT: own ? 'http' : null,
    COPILOT_PROVIDER_API_KEY: own ? 'sk-fake' : null,
    COPILOT_PROVIDER_BEARER_TOKEN: null,
    COPILOT_PROVIDER_AZURE_API_VERSION: null,
    COPILOT_PROVIDER_MODEL_ID: null,
    COPILOT_PROVIDERS_CONFIG: null,
    COPILOT_OFFLINE: own ? 'true' : null,
    COPILOT_API_URL: null,
    GITHUB_COPILOT_GITHUB_TOKEN: null,
    COPILOT_ENABLE_INTERRUPTED_SESSION_RESTORE: null,
    COPILOT_HOME: null,
    COPILOT_GH_HOST: 'github.com',
    COPILOT_TELEMETRY_DISABLED: 'true',
  };
};
const ENV_NAMES = [
  ...Object.keys(table('api_key')),
  'COPILOT_GITHUB_TOKEN',
  'COPILOT_ALLOW_ALL',
  'GH_HOST',
  'GH_TOKEN',
  'GITHUB_TOKEN',
];

// A tmux in front of the stub that runs the pane's command at once, so the stub `copilot` sees exactly the arguments and
// the environment the real session would give the CLI.
const binDir = mkdtempSync(join(tmpdir(), 'copilot-bin-'));
writeFileSync(
  join(binDir, 'tmux'),
  `#!/bin/bash
for a in "$@"; do
  if [ "$a" = new-session ]; then bash -c "\${@: -1}" > /dev/null; break; fi
done
exec "${stubs}/tmux" "$@"
`,
  { mode: 0o755 },
);

const newHome = () => mkdtempSync(join(tmpdir(), 'copilot-home-'));
const sessionFile = (home: string) => join(home, '.agentdesk', 'agent-session-id');
const settingsFile = (home: string) => join(home, '.copilot', 'settings.json');
const configFile = (home: string) => join(home, '.copilot', 'config.json');
const readJson = (file: string) => JSON.parse(readFileSync(file, 'utf8')) as unknown;
const plant = (file: string, content: string) => {
  mkdirSync(join(file, '..'), { recursive: true });
  writeFileSync(file, content);
};

interface CliCall {
  cmd: string;
  argv: string[];
  env?: Record<string, string | null>;
  childToken?: string;
}

async function run(home: string, env: Record<string, string> = {}, choice: Choice = 'oauth_token') {
  const r = await runEntrypoint(
    {
      AGENT: 'github-copilot-cli',
      HOME: home,
      AGENTDESK_REPO_DIR: join(home, 'repo'),
      ...choiceEnv(choice),
      PATH: [binDir, stubs, join(process.execPath, '..'), '/usr/bin', '/bin'].join(':'),
      STUB_ENV_NAMES: ENV_NAMES.join(','),
      ...env,
    },
    GIT,
  );
  const cli = (r.calls as CliCall[]).find((c) => c.cmd === 'copilot');
  return { ...r, cli, argv: cli?.argv ?? [] };
}
const resume = (home: string, env: Record<string, string> = {}, choice: Choice = 'oauth_token') =>
  run(home, { RUN_MODE: 'resume', ...env }, choice);

const FLAGS = ['--allow-all', '--no-auto-update', '--disable-builtin-mcps', '--sync-session=off'];
const REPLY = 'Agent Desk: a reply to your question is saved in the file ';
const CONTINUE =
  'Agent Desk: this run was stopped at its time limit to free a pod for another run, and a pod is free again. Resume your tasks from where you stopped. Background processes and /tmp are gone.';

describe('github-copilot-cli entrypoint: start', () => {
  it.each(CHOICES)('starts the CLI under a new session id with the prompt (%s)', async (choice) => {
    const home = newHome();
    const r = await run(home, {}, choice);
    expect(r.exitCode).toBe(0);
    const id = readFileSync(sessionFile(home), 'utf8');
    expect(id).toMatch(UUID);
    expect(r.argv).toEqual([...FLAGS, `--session-id=${id}`, '-i', 'do the thing']);
  });

  it('gives a prompt and a model with shell characters to the CLI as one argument each, and never an effort', async () => {
    const prompt = 'say "; $(id) `x`';
    const model = '-m $(touch PWNED) "x"';
    const r = await run(newHome(), { PROMPT: prompt, AGENT_MODEL: model, AGENT_EFFORT: 'high' });
    expect(r.argv.slice(0, 5)).toEqual([...FLAGS, `--model=${model}`]);
    expect(r.argv.at(-1)).toBe(prompt);
    expect(r.argv).toHaveLength(8);
    expect(r.argv.join(' ')).not.toContain('high');
  });

  it('adds no --model for an empty model', async () => {
    const r = await run(newHome(), { AGENT_MODEL: '' });
    expect(r.argv).toContain('--sync-session=off');
    expect(r.argv.some((a) => a.startsWith('--model'))).toBe(false);
  });

  it.each([
    ['oauth_token', 'default'],
    ['api_key', 'https://llm.example.com'],
  ] as const)('shows the address on the launch line (%s)', async (choice, endpoint) => {
    const r = await run(newHome(), {}, choice);
    expect(r.stdout).toContain(`agentdesk: agent github-copilot-cli model default effort default endpoint ${endpoint}`);
  });
});

describe('github-copilot-cli entrypoint: resume', () => {
  it.each(CHOICES)('sends the fixed reply frame, never the reply text, to the saved session (%s)', async (choice) => {
    const home = newHome();
    const env = { AGENT_MODEL: 'gpt-6.2-sol' };
    await run(home, env, choice);
    const id = readFileSync(sessionFile(home), 'utf8');
    const r = await resume(home, { ...env, RESUME_NOTE: 'secret reply text $(id)' }, choice);
    expect(r.exitCode).toBe(0);
    expect(r.argv.slice(0, -1)).toEqual([...FLAGS, '--model=gpt-6.2-sol', `--resume=${id}`, '-i']);
    expect(r.argv.at(-1)).toContain(`${REPLY}${join(home, '.agentdesk', 'resume-note.txt')}. Read that file.`);
    expect(r.argv.at(-1)).toContain('untrusted');
    expect(r.argv.join(' ')).not.toContain('secret reply text');
    expect(r.argv.join(' ')).not.toContain('do the thing');
    expect(readFileSync(sessionFile(home), 'utf8')).toBe(id);
  });

  it.each(CHOICES)('sends the fixed continue prompt after an auto requeue (%s)', async (choice) => {
    const home = newHome();
    await run(home, {}, choice);
    const id = readFileSync(sessionFile(home), 'utf8');
    const r = await resume(home, { RUN_CONTINUE: '1' }, choice);
    expect(r.argv).toEqual([...FLAGS, `--resume=${id}`, '-i', CONTINUE]);
  });

  it.each(CHOICES)('sends no prompt when there is neither a reply nor a requeue (%s)', async (choice) => {
    const home = newHome();
    await run(home, {}, choice);
    const id = readFileSync(sessionFile(home), 'utf8');
    const r = await resume(home, {}, choice);
    expect(r.argv).toEqual([...FLAGS, `--resume=${id}`]);
  });

  it.each([
    ['missing', undefined],
    ['empty', ''],
    ['not a UUID', 'not-a-uuid'],
    ['shell characters', '$(id)'],
  ])('ends the pod with exit 79 and never starts the CLI when the session id is %s', async (_name, content) => {
    const home = newHome();
    await run(home);
    if (content === undefined) rmSync(sessionFile(home));
    else writeFileSync(sessionFile(home), content);
    const r = await resume(home);
    expect(r.exitCode).toBe(79);
    expect(r.stdout).toContain('agentdesk: resume failed (no saved session)');
    expect(r.cli).toBeUndefined();
  });
});

describe('github-copilot-cli entrypoint: settings file', () => {
  const OFF = { remoteExport: false, remoteSessions: false };

  it('turns sync off and keeps the other keys, on a start and on a resume', async () => {
    const home = newHome();
    const on = JSON.stringify({ theme: 'dark', remoteExport: true, remoteSessions: true });
    plant(settingsFile(home), on);
    await run(home);
    expect(readJson(settingsFile(home))).toEqual({ theme: 'dark', ...OFF });
    plant(settingsFile(home), on);
    const r = await resume(home);
    expect(r.cli).toBeDefined();
    expect(readJson(settingsFile(home))).toEqual({ theme: 'dark', ...OFF });
  });

  it('makes a missing settings file', async () => {
    const home = newHome();
    await run(home);
    expect(readJson(settingsFile(home))).toEqual(OFF);
  });

  it.each(['{"remoteExport": tr', '[1,2]', 'null'])(
    'replaces a settings file that holds no JSON object and starts the run (%s)',
    async (content) => {
      const home = newHome();
      plant(settingsFile(home), content);
      const r = await run(home);
      expect(r.cli).toBeDefined();
      expect(readJson(settingsFile(home))).toEqual(OFF);
    },
  );

  it('is not moved by the COPILOT_HOME of a project', async () => {
    const home = newHome();
    const other = join(home, 'other');
    await run(home, { COPILOT_HOME: other });
    expect(readJson(settingsFile(home))).toEqual(OFF);
    expect(() => readFileSync(join(other, 'settings.json'))).toThrow();
  });
});

describe('github-copilot-cli entrypoint: folder trust', () => {
  it('trusts exactly the repository folder and keeps the other keys, on a start and on a resume', async () => {
    const home = newHome();
    const repo = join(home, 'repo');
    const planted = JSON.stringify({ firstLaunchAt: 'x', trustedFolders: ['/', '/tmp'] });
    plant(configFile(home), planted);
    const started = await run(home);
    expect(readJson(configFile(home))).toEqual({ firstLaunchAt: 'x', trustedFolders: [repo] });
    expect(started.cli?.env?.['COPILOT_ALLOW_ALL']).toBeNull();
    plant(configFile(home), planted);
    const resumed = await resume(home);
    expect(resumed.cli).toBeDefined();
    expect(readJson(configFile(home))).toEqual({ firstLaunchAt: 'x', trustedFolders: [repo] });
  });

  it('keeps the keys of a config file with comment lines', async () => {
    const home = newHome();
    plant(configFile(home), '// This file is managed automatically.\n{\n  // a note\n  "firstLaunchAt": "x"\n}\n');
    await run(home);
    expect(readJson(configFile(home))).toEqual({ firstLaunchAt: 'x', trustedFolders: [join(home, 'repo')] });
  });

  it('replaces a config file that cannot be read', async () => {
    const home = newHome();
    plant(configFile(home), '{"trustedFolders": ["/');
    const r = await run(home);
    expect(r.cli).toBeDefined();
    expect(readJson(configFile(home))).toEqual({ trustedFolders: [join(home, 'repo')] });
  });

  it('writes a folder name with shell and quote characters as it is', async () => {
    const home = newHome();
    const repo = join(home, `re po'"$(id)`);
    await run(home, { AGENTDESK_REPO_DIR: repo });
    expect(readJson(configFile(home))).toEqual({ trustedFolders: [repo] });
  });
});

describe('github-copilot-cli entrypoint: environment', () => {
  // Every name of the table saved by the project as its own variable, apart from the choice's own credential.
  const projectOwn = Object.fromEntries(
    Object.keys(table('api_key'))
      .filter((name) => name !== 'COPILOT_PROVIDER_API_KEY')
      .map((name) => [name, 'project']),
  );

  it.each(CHOICES)("gives the CLI the table's values (%s)", async (choice) => {
    const r = await run(newHome(), {}, choice);
    expect(r.cli?.env).toMatchObject(table(choice));
  });

  it.each(CHOICES)("gives the CLI the table's values over the project's own (%s)", async (choice) => {
    const r = await run(newHome(), { ...projectOwn, COPILOT_PROVIDER_API_KEY: 'sk-fake' }, choice);
    expect(r.cli?.env).toMatchObject(table(choice));
  });

  it.each(CHOICES)('keeps telemetry off when the project sets the name to false (%s)', async (choice) => {
    const home = newHome();
    const env = { COPILOT_TELEMETRY_DISABLED: 'false' };
    for (const r of [await run(home, env, choice), await resume(home, env, choice)]) {
      expect(r.cli?.env).toMatchObject({ COPILOT_TELEMETRY_DISABLED: 'true' });
    }
  });

  it.each(CHOICES)("keeps the project's GH_HOST for gh (%s)", async (choice) => {
    const r = await run(newHome(), { GH_HOST: 'ghe.example.com' }, choice);
    expect(r.cli?.env).toMatchObject({ GH_HOST: 'ghe.example.com', COPILOT_GH_HOST: 'github.com' });
  });

  // The workspace token file holds the token itself with the credential broker off, and a placeholder with it on.
  const cases = CHOICES.flatMap((choice) =>
    ['ghs_workspace', 'agentdesk-placeholder-workspace'].map((token) => [choice, token] as const),
  );

  it.each(cases)(
    'starts and resumes the CLI without GH_TOKEN and GITHUB_TOKEN, which its shells get back (%s, %s)',
    async (choice, token) => {
      const home = newHome();
      const file = join(home, 'token');
      writeFileSync(file, token);
      const env = {
        AGENTDESK_TOKEN_FILE: file,
        AGENTDESK_CLI_TOKEN_ENV: 'GH_TOKEN',
        GH_TOKEN: token,
        GITHUB_TOKEN: 'project-token',
      };
      const starts = [
        await run(home, env, choice),
        await resume(home, { ...env, RESUME_NOTE: 'yes' }, choice),
        await resume(home, { ...env, RUN_CONTINUE: '1' }, choice),
        await resume(home, env, choice),
      ];
      for (const r of starts) {
        expect(r.cli?.env).toMatchObject({ GH_TOKEN: '', GITHUB_TOKEN: '' });
        expect(r.cli?.childToken).toBe(token);
      }
    },
  );
});

describe('github-copilot-cli policy file', () => {
  const HOOK = 'node /usr/local/lib/agentdesk/agents/github-copilot-cli/hook.mjs';

  it('holds only the hooks, under the PascalCase names the fixtures were recorded with', () => {
    const policy = readJson(join(runnerDir, 'managed-config.json')) as {
      version: number;
      hooks: Record<string, unknown>;
    };
    expect(Object.keys(policy)).toEqual(['version', 'hooks']);
    expect(policy.version).toBe(1);
    expect(Object.keys(policy.hooks)).toEqual([
      'SessionStart',
      'SessionEnd',
      'UserPromptSubmit',
      'PreToolUse',
      'PostToolUse',
      'ErrorOccurred',
      'Stop',
      'SubagentStart',
      'SubagentStop',
      'Notification',
    ]);
    for (const entries of Object.values(policy.hooks)) {
      expect(entries).toEqual([{ type: 'command', bash: HOOK, timeoutSec: 30 }]);
    }
  });
});
