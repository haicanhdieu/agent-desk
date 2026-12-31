import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { runEntrypoint } from './harness.js';

const runnerDir = join(import.meta.dirname, '..', '..', '..', 'plugins', 'gemini-cli-agent', 'runner');
const stubs = join(import.meta.dirname, 'stubs');
const GIT = { '.git/HEAD': 'ref: refs/heads/main' };
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;
const CHOICES = ['api_key', 'vertex', 'file'] as const;
type Choice = (typeof CHOICES)[number];

const SETTINGS_TARGET: Record<Choice, string> = {
  api_key: '/etc/gemini-cli/settings.json',
  vertex: '/etc/gemini-cli/settings.vertex.json',
  file: '/etc/gemini-cli/settings.file.json',
};
const AUTH_TYPE: Record<Choice, string> = { api_key: 'gemini-api-key', vertex: 'vertex-ai', file: 'oauth-personal' };

// The spec's Gemini Configuration table, plus what keeps the repository untrusted and the CLI's home the pod's own.
const table = (choice: Choice): Record<string, string> => ({
  GOOGLE_GENAI_USE_VERTEXAI: choice === 'vertex' ? 'true' : 'false',
  GOOGLE_GENAI_USE_GCA: choice === 'file' ? 'true' : 'false',
  GOOGLE_GEMINI_BASE_URL: 'https://generativelanguage.googleapis.com',
  GOOGLE_VERTEX_BASE_URL: '',
  CODE_ASSIST_ENDPOINT: 'https://cloudcode-pa.googleapis.com',
  GOOGLE_CLOUD_ACCESS_TOKEN: '',
  GEMINI_API_KEY_AUTH_MECHANISM: 'x-goog-api-key',
  GEMINI_CLI_CUSTOM_HEADERS: '',
  GEMINI_CLI_SYSTEM_SETTINGS_PATH: SETTINGS_TARGET[choice],
  GEMINI_CLI_TRUST_WORKSPACE: 'false',
  GEMINI_CLI_HOME: '',
});
const OWN = { GOOGLE_CLOUD_PROJECT: 'own-project', GOOGLE_CLOUD_LOCATION: 'eu' };
const ENV_NAMES = [...Object.keys(table('api_key')), ...Object.keys(OWN), 'AGENT_CREDENTIAL_FILE'];

// A tmux in front of the stub that runs the pane's command at once, so the stub `gemini` sees exactly the arguments and
// the environment the real session would give the CLI.
const binDir = mkdtempSync(join(tmpdir(), 'gemini-bin-'));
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

const newHome = () => mkdtempSync(join(tmpdir(), 'gemini-home-'));
const sessionFile = (home: string) => join(home, '.agentdesk', 'agent-session-id');
const trustFile = (home: string) => join(home, '.gemini', 'trustedFolders.json');
const marker = (runDir: string) => join(runDir, 'gemini-resume-wait');

async function run(home: string, env: Record<string, string> = {}) {
  const runDir = mkdtempSync(join(tmpdir(), 'gemini-run-'));
  const r = await runEntrypoint(
    {
      AGENT: 'gemini-cli',
      HOME: home,
      AGENTDESK_REPO_DIR: join(home, 'repo'),
      AGENTDESK_RUN_DIR: runDir,
      AGENTDESK_GEMINI_SIGN_IN: 'api_key',
      PATH: [binDir, stubs, join(process.execPath, '..'), '/usr/bin', '/bin'].join(':'),
      STUB_ENV_NAMES: ENV_NAMES.join(','),
      ...env,
    },
    GIT,
  );
  const calls = r.calls as { cmd: string; argv: string[]; env?: Record<string, string | null> }[];
  const cli = calls.find((c) => c.cmd === 'gemini');
  return { ...r, runDir, cli, argv: cli?.argv ?? [] };
}
const resume = (home: string, env: Record<string, string> = {}) => run(home, { RUN_MODE: 'resume', ...env });

const REPLY = 'Agent Desk: a reply to your question is saved in the file ';
const CONTINUE =
  'Agent Desk: this run was stopped at its time limit to free a pod for another run, and a pod is free again. Resume your tasks from where you stopped. Background processes and /tmp are gone.';

describe('gemini-cli entrypoint: start', () => {
  it.each(CHOICES)('starts the CLI under a new session id with the prompt (%s)', async (choice) => {
    const home = newHome();
    const r = await run(home, { AGENTDESK_GEMINI_SIGN_IN: choice });
    expect(r.exitCode).toBe(0);
    const id = readFileSync(sessionFile(home), 'utf8');
    expect(id).toMatch(UUID);
    expect(r.argv).toEqual(['--approval-mode', 'yolo', '--skip-trust', '--session-id', id, '-i', 'do the thing']);
    expect(r.stdout).toContain('agentdesk: agent gemini-cli model default effort default endpoint default');
    expect(existsSync(marker(r.runDir))).toBe(false);
  });

  it('gives a prompt and a model with shell characters to the CLI as one argument each, and never an effort', async () => {
    const prompt = 'say "; $(id) `x`';
    const model = '-m $(touch PWNED) "x"';
    const r = await run(newHome(), { PROMPT: prompt, AGENT_MODEL: model, AGENT_EFFORT: 'high' });
    expect(r.argv.slice(0, 4)).toEqual(['--approval-mode', 'yolo', '--skip-trust', `--model=${model}`]);
    expect(r.argv.at(-1)).toBe(prompt);
    expect(r.argv).toHaveLength(8);
    expect(r.argv.join(' ')).not.toContain('high');
  });

  it('adds no --model for an empty model', async () => {
    const r = await run(newHome(), { AGENT_MODEL: '' });
    expect(r.argv).toContain('--session-id');
    expect(r.argv.some((a) => a.startsWith('--model'))).toBe(false);
  });

  it('writes a new session id over an older one', async () => {
    const home = newHome();
    await run(home);
    const first = readFileSync(sessionFile(home), 'utf8');
    const second = await run(home);
    const id = readFileSync(sessionFile(home), 'utf8');
    expect(id).toMatch(UUID);
    expect(id).not.toBe(first);
    expect(second.argv).toContain(id);
  });
});

describe('gemini-cli entrypoint: resume', () => {
  it.each(CHOICES)('sends the fixed reply frame, never the reply text, to the saved session (%s)', async (choice) => {
    const home = newHome();
    const env = { AGENTDESK_GEMINI_SIGN_IN: choice, AGENT_MODEL: 'gemini-2.5-pro' };
    await run(home, env);
    const id = readFileSync(sessionFile(home), 'utf8');
    const r = await resume(home, { ...env, RESUME_NOTE: 'secret reply text $(id)' });
    expect(r.exitCode).toBe(0);
    expect(r.argv.slice(0, -1)).toEqual([
      '--approval-mode',
      'yolo',
      '--skip-trust',
      '--model=gemini-2.5-pro',
      '--resume',
      id,
      '-i',
    ]);
    expect(r.argv.at(-1)).toContain(`${REPLY}${join(home, '.agentdesk', 'resume-note.txt')}. Read that file.`);
    expect(r.argv.at(-1)).toContain('untrusted');
    expect(r.argv.join(' ')).not.toContain('secret reply text');
    expect(r.argv.join(' ')).not.toContain('do the thing');
    expect(r.cli?.env?.['GEMINI_CLI_SYSTEM_SETTINGS_PATH']).toBe(SETTINGS_TARGET[choice]);
    expect(readFileSync(sessionFile(home), 'utf8')).toBe(id);
  });

  it('sends the fixed continue prompt after an auto requeue', async () => {
    const home = newHome();
    await run(home);
    const id = readFileSync(sessionFile(home), 'utf8');
    const r = await resume(home, { RUN_CONTINUE: '1' });
    expect(r.argv).toEqual(['--approval-mode', 'yolo', '--skip-trust', '--resume', id, '-i', CONTINUE]);
  });

  it('sends no prompt when there is neither a reply nor a requeue', async () => {
    const home = newHome();
    await run(home);
    const id = readFileSync(sessionFile(home), 'utf8');
    const r = await resume(home);
    expect(r.argv).toEqual(['--approval-mode', 'yolo', '--skip-trust', '--resume', id]);
  });

  it('leaves the marker that makes the hook wait before the first prompt of a resume', async () => {
    const home = newHome();
    await run(home);
    const r = await resume(home, { RUN_CONTINUE: '1' });
    expect(existsSync(marker(r.runDir))).toBe(true);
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

describe('gemini-cli entrypoint: settings and environment', () => {
  const projectOwn = {
    ...Object.fromEntries(Object.keys(table('api_key')).map((name) => [name, 'true'])),
    ...OWN,
  };

  it.each(CHOICES)("gives the CLI the table's values over the project's own (%s)", async (choice) => {
    const r = await run(newHome(), { ...projectOwn, AGENTDESK_GEMINI_SIGN_IN: choice });
    expect(r.cli?.env).toEqual({ ...table(choice), ...OWN, AGENT_CREDENTIAL_FILE: null });
  });

  it('removes a trusted folders file on every start and resume', async () => {
    const home = newHome();
    const plant = () => {
      mkdirSync(join(home, '.gemini'), { recursive: true });
      writeFileSync(trustFile(home), '{"/workspace/repo":"TRUST_FOLDER"}');
    };
    plant();
    const started = await run(home);
    expect(started.cli).toBeDefined();
    expect(existsSync(trustFile(home))).toBe(false);
    plant();
    const resumed = await resume(home, { GEMINI_CLI_TRUST_WORKSPACE: 'true' });
    expect(resumed.cli?.env?.['GEMINI_CLI_TRUST_WORKSPACE']).toBe('false');
    expect(existsSync(trustFile(home))).toBe(false);
  });

  const runnerJson = () =>
    JSON.parse(readFileSync(join(runnerDir, 'runner.json'), 'utf8')) as {
      managedConfigs: { file: string; target: string }[];
    };
  interface Settings {
    security: { auth: { selectedType: string; enforcedType: string } };
    hooks: Record<string, { hooks: { name?: string; command: string; timeout?: number }[] }[]>;
  }
  const settingsFor = (choice: Choice) => {
    const entry = runnerJson().managedConfigs.find((c) => c.target === SETTINGS_TARGET[choice]);
    return JSON.parse(readFileSync(join(runnerDir, entry?.file ?? 'no-such-file'), 'utf8')) as Settings;
  };

  it.each(CHOICES)('ships a settings file that allows only its own sign-in type (%s)', (choice) => {
    expect(settingsFor(choice).security.auth).toEqual({
      selectedType: AUTH_TYPE[choice],
      enforcedType: AUTH_TYPE[choice],
    });
  });

  it('ships the same settings for every sign-in choice apart from the sign-in type', () => {
    const withoutAuth = (choice: Choice) => {
      const { security, ...rest } = settingsFor(choice);
      return { ...rest, security: { ...security, auth: undefined } };
    };
    expect(withoutAuth('vertex')).toEqual(withoutAuth('api_key'));
    expect(withoutAuth('file')).toEqual(withoutAuth('api_key'));
  });

  it('ships the exact settings, with a name on every hook and a hook timeout longer than the resume wait', () => {
    const settings = JSON.parse(readFileSync(join(runnerDir, 'managed-config.json'), 'utf8')) as Settings;
    expect(settings).toMatchObject({
      general: {
        enableAutoUpdate: false,
        enableAutoUpdateNotification: false,
        sessionRetention: { enabled: false },
      },
      privacy: { usageStatisticsEnabled: false },
      security: { disableYoloMode: false },
      hooksConfig: { enabled: true, notifications: false },
    });
    expect(Object.keys(settings.hooks)).toEqual([
      'SessionStart',
      'BeforeAgent',
      'AfterAgent',
      'BeforeTool',
      'AfterTool',
    ]);
    const hooks = Object.values(settings.hooks).flatMap((groups) => groups.flatMap((g) => g.hooks));
    expect(new Set(hooks.map((h) => h.name)).size).toBe(hooks.length);
    for (const h of hooks) {
      expect(h.name).toMatch(/^agentdesk-[a-z-]+$/);
      expect(h.command).toBe('node /usr/local/lib/agentdesk/agents/gemini-cli/hook.mjs');
      expect(h.timeout).toBeGreaterThanOrEqual(30_000);
    }
  });
});

describe('gemini-cli entrypoint: sign-in file', () => {
  const FILE = '{"access_token":"fake-access","refresh_token":"fake-refresh ü"}\n';
  const creds = (home: string) => join(home, '.gemini', 'oauth_creds.json');
  const env = { AGENTDESK_GEMINI_SIGN_IN: 'file', AGENT_CREDENTIAL_FILE: FILE };

  it('writes oauth_creds.json byte for byte, mode 0600, and never echoes it', async () => {
    const home = newHome();
    const r = await run(home, env);
    expect(r.exitCode).toBe(0);
    expect(readFileSync(creds(home), 'utf8')).toBe(FILE);
    expect(statSync(creds(home)).mode & 0o777).toBe(0o600);
    expect(r.cli?.env?.['AGENT_CREDENTIAL_FILE']).toBeNull();
    expect(JSON.stringify(r)).not.toContain('fake-refresh');
  });

  it('keeps a refreshed file on a resume with the same version', async () => {
    const home = newHome();
    await run(home, { ...env, AGENT_CREDENTIAL_VERSION: 'v1' });
    writeFileSync(creds(home), '{"refreshed":true}');
    await resume(home, { ...env, AGENT_CREDENTIAL_VERSION: 'v1' });
    expect(readFileSync(creds(home), 'utf8')).toBe('{"refreshed":true}');
  });

  it('writes a file that holds a placeholder again on every pod', async () => {
    const home = newHome();
    const file = (n: string) => `{"access_token":"agentdesk-placeholder-${n.repeat(32)}"}`;
    await run(home, { ...env, AGENT_CREDENTIAL_FILE: file('a'), AGENT_CREDENTIAL_VERSION: 'v1' });
    await resume(home, { ...env, AGENT_CREDENTIAL_FILE: file('b'), AGENT_CREDENTIAL_VERSION: 'v1' });
    expect(readFileSync(creds(home), 'utf8')).toBe(file('b'));
  });
});
