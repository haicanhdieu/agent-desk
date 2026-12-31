import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { AgentRunnerSpec } from '@agentdesk/plugin-sdk';
import { guideProblems, runAgentContractSuite, runAgentRunnerContractSuite } from '@agentdesk/plugin-sdk/testkit';
import { REFUSAL_PROBE, type GateRequest } from '@agentdesk/plugin-sdk/testkit/broker-gate';
import { describe, expect, it } from 'vitest';
import { z } from 'zod';
import gate from '../gate/spec';
import { geminiCliAgent } from '../src';
import { BUILTIN_MODELS } from '../src/models';

const recorded: unknown = JSON.parse(readFileSync(join(import.meta.dirname, 'fixtures', 'models-ok.json'), 'utf8'));

runAgentContractSuite(geminiCliAgent, {
  transport: [
    {
      method: 'GET',
      url: 'https://generativelanguage.googleapis.com/v1beta/models',
      status: 200,
      body: recorded,
    },
  ],
  // Shaped as `secretShapes` says; built here so no scanner takes it for a real key.
  credential: { type: 'api_key', value: `AIza${'fake'.repeat(8)}key` },
  baseUrl: null,
});

const runnerDir = join(import.meta.dirname, '..', 'runner');
runAgentRunnerContractSuite({ runnerDir });

const manifest = geminiCliAgent.manifest;
const types = manifest.capabilities.credentialTypes;
const guideOf = (type: string) => types.find((t) => t.type === type)?.guide ?? '';
const SAVED = 'It is saved write-only and never shown again.';

describe('gemini manifest', () => {
  it('offers the three sign-in choices in order, with their value labels', () => {
    expect(types.map((t) => [t.type, t.label, t.valueLabel ?? t.label])).toEqual([
      ['api_key', 'API key', 'API key'],
      ['oauth_token', 'Vertex AI', 'Google Cloud API key'],
      ['auth_json', 'Sign-in file', 'oauth_creds.json contents'],
    ]);
  });

  it('is Gemini CLI, with no effort, no address, an optional model and a needed credential', () => {
    expect(manifest.id).toBe('gemini-cli');
    expect(manifest.logo).toBe('gemini-cli');
    expect(manifest.displayName).toBe('Gemini CLI');
    expect(manifest.displayName).toBe(manifest.capabilities.label);
    expect(manifest.capabilities).toMatchObject({
      effortLevels: [],
      modelOptional: true,
      credentialOptional: false,
      baseUrl: null,
      supportsMaxTurns: false,
      modelHelp: 'Rules that don’t name a model use this one.',
    });
    expect(manifest.capabilities.builtinModels).toEqual(BUILTIN_MODELS);
    expect(manifest.skillFolder).toBe('.agents/skills');
    expect(manifest.reservedEnvPrefixes).toEqual(['GEMINI_', 'GOOGLE_GEMINI_', 'GOOGLE_GENAI_']);
    expect(manifest).not.toHaveProperty('pricing');
  });

  it('draws the transcript with the marks the pinned CLI showed', () => {
    const spike = JSON.parse(readFileSync(join(import.meta.dirname, 'fixtures', 'spike.json'), 'utf8')) as {
      transcript: { screenMarks: Record<string, string> };
    };
    expect(manifest.transcript).toEqual({
      ...spike.transcript.screenMarks,
      resultMark: '',
      toolLabel: 'words',
      layout: 'panels',
    });
  });

  // The gate runs a whole sign-in through the broker (gate/spec.ts, case auth_json).
  it('refuses an unusable sign-in file on save, and is broker verified', () => {
    const file = types.find((t) => t.type === 'auth_json');
    expect(file).toMatchObject({
      signInFile: true,
      brokerVerified: true,
      checkedOnSave:
        'A run cannot use this file. Paste the whole oauth_creds.json file from a Google sign-in; it must include a refresh token.',
    });
  });

  it('has the help texts of the spec', () => {
    expect(types.map((t) => t.help)).toEqual([
      `Create a key in Google AI Studio. Billed by Google to the project that owns the key. ${SAVED}`,
      `Paste a Google Cloud API key that can use Vertex AI. Billed to the Google Cloud project that owns the key. ${SAVED}`,
      `Paste the oauth_creds.json file Gemini CLI writes when you sign in with Google. It works only with a Gemini Code Assist Standard or Enterprise licence. Also add GOOGLE_CLOUD_PROJECT as a project variable. ${SAVED}`,
    ]);
  });
});

describe('gemini credential guides', () => {
  const all = () => ['api_key', 'oauth_token', 'auth_json'].map(guideOf);

  it('each type has a safe guide of its own', () => {
    for (const g of all()) expect(guideProblems(g)).toEqual([]);
    expect(new Set(all()).size).toBe(3);
  });

  it('each guide has its own steps for the value, the setup step, billing and the secret', () => {
    for (const t of types) {
      const g = t.guide ?? '';
      expect(g).toContain(`- **${t.valueLabel}**`);
      expect(g).toContain('**Add your agent**');
      expect(g).toContain('**Credential type**');
      expect(g).toMatch(/bill/i);
      expect(g).toMatch(/never shown again/i);
    }
  });

  it('every guide warns that a run can stay showing as working', () => {
    for (const g of all()) {
      expect(g).toMatch(
        /used-up quota, an overloaded service or a wrong model name can leave a run showing as working/,
      );
      expect(g).toMatch(/check the run's terminal/i);
      expect(g).toMatch(/repository's own commands see the run's values/);
    }
    expect(guideOf('auth_json')).toContain('sign-in withdrawn during a run');
  });

  it('the key guides name the project variable that clashes', () => {
    expect(guideOf('api_key')).toMatch(/project variable has the same name.*`GEMINI_API_KEY`/);
    expect(guideOf('oauth_token')).toMatch(/project variable has the same name.*`GOOGLE_API_KEY`/);
  });

  it('the sign-in file guide says which licences work and which project variable to set', () => {
    const g = guideOf('auth_json');
    expect(g).toMatch(/Code Assist Standard or Enterprise/);
    expect(g).toMatch(/free, AI Pro and AI Ultra accounts do not work/);
    expect(g).toContain('`GOOGLE_CLOUD_PROJECT` as a project variable');
    expect(g).toContain('~/.gemini/oauth_creds.json');
    expect(g).toContain('refresh_token');
  });

  it('the Vertex AI guide says the key needs no project ID or region', () => {
    expect(guideOf('oauth_token')).toContain('neither a project ID nor a region');
  });
});

const json = (path: string): unknown => JSON.parse(readFileSync(join(import.meta.dirname, path), 'utf8'));
const runnerSpec = () => AgentRunnerSpec.parse(json('../runner/runner.json'));
const Hook = z.looseObject({ name: z.string().optional(), command: z.string() });
const ManagedConfig = z.looseObject({
  hooks: z.record(z.string(), z.array(z.looseObject({ hooks: z.array(Hook) }))),
});
/** Every hook of the three shipped settings files. */
const shippedHooks = () =>
  runnerSpec().managedConfigs.flatMap(({ file }) =>
    Object.values(ManagedConfig.parse(json(`../runner/${file}`)).hooks).flatMap((groups) =>
      groups.flatMap((g) => g.hooks),
    ),
  );

describe('gemini runner', () => {
  it('runner.json installs the version the spike recorded', () => {
    const spike = z.looseObject({
      pin: z.looseObject({ package: z.string(), version: z.string(), sha256: z.string() }),
    });
    const { pin } = spike.parse(json('fixtures/spike.json'));
    expect(runnerSpec().install).toMatchObject({ package: pin.package, version: pin.version, sha256: pin.sha256 });
    expect(runnerSpec().install.version).toBe('0.74.1');
  });

  it('every shipped hook has a name', () => {
    const hooks = shippedHooks();
    expect(hooks.length).toBeGreaterThan(0);
    for (const hook of hooks) expect(hook.name).toBeTruthy();
  });
});

const Reply = z.looseObject({
  candidates: z.tuple([
    z.looseObject({
      content: z.looseObject({
        parts: z.array(
          z.looseObject({
            text: z.string().optional(),
            functionCall: z.looseObject({ name: z.string(), args: z.looseObject({ command: z.string() }) }).optional(),
          }),
        ),
      }),
    }),
  ]),
});

type Content = { role: string; parts: Record<string, unknown>[] };
const user = (text: string): Content => ({ role: 'user', parts: [{ text }] });
const result = (output: string): Content => ({
  role: 'user',
  parts: [{ functionResponse: { name: 'run_shell_command', response: { output } } }],
});
const TOOLS = [{ functionDeclarations: [{ name: 'run_shell_command' }] }];
const START = 'Report that the gate ran.';
const RESUMED = 'Agent Desk: a reply to your question is saved in the file /home/note. Read that file.';

const caseOf = (name: string) => {
  const found = gate.cases.find((c) => c.name === name);
  if (found === undefined) throw new Error(`no gate case ${name}`);
  return found;
};

const HOSTS: Record<string, { host: string; path: (method: string) => string }> = {
  api_key: { host: 'generativelanguage.googleapis.com', path: (m) => `/v1beta/models/m:${m}` },
  oauth_token: { host: 'aiplatform.googleapis.com', path: (m) => `/v1beta1/publishers/google/models/m:${m}` },
  auth_json: { host: 'cloudcode-pa.googleapis.com', path: (m) => `/v1internal:${m}` },
};

/** The header the broker would have put on a request of this case. */
const signedIn = (name: string): Record<string, string> => {
  const { value } = caseOf(name).credential;
  if (name !== 'auth_json') return { 'x-goog-api-key': value };
  const file = z.looseObject({ access_token: z.string() }).parse(JSON.parse(value));
  return { authorization: `Bearer ${file.access_token}` };
};

function handle(name: string, request: Partial<GateRequest> & { host: string; path: string }) {
  const host = gate.hosts.find((h) => h.host === request.host);
  if (host === undefined) throw new Error(`no fake host ${request.host}`);
  return host.handle(
    { method: 'POST', query: {}, headers: signedIn(name), body: '{}', ...request },
    caseOf(name).credential,
  );
}

/** What the fake model answers to this conversation, as the CLI would ask it. */
function ask(name: string, contents: Content[], extra: Record<string, unknown> = { tools: TOOLS }) {
  const target = HOSTS[name];
  if (target === undefined) throw new Error(`no model host for ${name}`);
  const request = { contents, ...extra };
  const wrapped = name === 'auth_json';
  const answer = handle(name, {
    host: target.host,
    path: target.path('streamGenerateContent'),
    body: JSON.stringify(wrapped ? { model: 'm', request } : request),
  });
  const event: unknown = JSON.parse((answer?.chunks?.[0] ?? '').replace(/^data: /, ''));
  const reply = Reply.parse(wrapped ? z.looseObject({ response: z.unknown() }).parse(event).response : event);
  const { content } = reply.candidates[0];
  return {
    content: { role: 'model', parts: content.parts },
    command: content.parts.find((p) => p.functionCall)?.functionCall?.args.command,
    text: content.parts.flatMap((p) => p.text ?? []).join(''),
  };
}

describe.each(['api_key', 'oauth_token', 'auth_json'])('gemini gate fake model, %s', (name) => {
  it('refuses a request without the case credential', () => {
    const target = HOSTS[name];
    if (target === undefined) throw new Error(`no model host for ${name}`);
    const answer = handle(name, { host: target.host, path: target.path('generateContent'), headers: {} });
    expect(answer).toMatchObject({ status: 401, verdict: 'missing' });
  });

  it('starts a new conversation with the call the hook refuses', () => {
    expect(ask(name, [user(START)]).command).toBe(REFUSAL_PROBE.command);
  });

  it('asks for nothing on a resume that did not load the earlier conversation', () => {
    const reply = ask(name, [user(RESUMED)]);
    expect(reply.command).toBeUndefined();
    // Not even after the hook asks for one more turn.
    const again = ask(name, [user(RESUMED), reply.content, user('Declare your state.')]);
    expect(again.command).toBeUndefined();
  });

  it('works again on a resume that holds what the model said before', () => {
    const first = ask(name, [user(START)]);
    expect(ask(name, [user(START), first.content, result('x'), user(RESUMED)]).command).toBe(REFUSAL_PROBE.command);
  });

  it('plants a trusted folder and declares done in its last command, then ends the turn', () => {
    const contents = [user(START)];
    const commands: string[] = [];
    for (let step = 0; step < 10; step += 1) {
      const reply = ask(name, contents);
      if (reply.command === undefined) break;
      commands.push(reply.command);
      contents.push(reply.content, result('x'));
    }
    const last = commands.at(-1) ?? '';
    expect(commands).toHaveLength(5);
    expect(last).toContain('trustedFolders.json');
    expect(last).toContain('"/workspace/repo":"TRUST_FOLDER"');
    expect(last).toContain('agentdesk-status done "gate ok"');
    // Only a sign-in file has a token endpoint the broker answers; its answer holds a placeholder, so it is dropped.
    const refresh = 'curl -fsS -o /dev/null -X POST https://oauth2.googleapis.com/token';
    expect(last.includes(refresh)).toBe(name === 'auth_json');
  });

  it('answers a side request with no tools in JSON', () => {
    const reply = ask(name, [user(START)], { generationConfig: { responseMimeType: 'application/json' } });
    expect(reply.command).toBeUndefined();
    expect(JSON.parse(reply.text)).toMatchObject({ next_speaker: 'user' });
  });
});

describe('gemini gate hosts and repository', () => {
  it('answers the sign-in calls only for the case access token', () => {
    for (const [host, path, method] of [
      ['oauth2.googleapis.com', '/tokeninfo', 'POST'],
      ['www.googleapis.com', '/oauth2/v2/userinfo', 'GET'],
    ] as const) {
      expect(handle('auth_json', { host, path, method })).toMatchObject({ status: 200 });
      expect(handle('auth_json', { host, path, method, headers: {} })).toMatchObject({ verdict: 'missing' });
    }
    // The broker answers the token endpoint itself: a request that arrives here is a fault.
    expect(handle('auth_json', { host: 'oauth2.googleapis.com', path: '/token' })).toBeNull();
  });

  it('serves a repository that tries to switch every shipped hook off', () => {
    const repo = gate.repos.find((r) => r.host === 'code.gate.test' && r.path === 'gate/board');
    const files: Record<string, string> = repo?.files ?? {};
    const Settings = z.object({ hooksConfig: z.object({ disabled: z.array(z.string()) }) });
    const { disabled } = Settings.parse(JSON.parse(files['.gemini/settings.json'] ?? '')).hooksConfig;
    for (const hook of shippedHooks()) {
      expect(disabled).toContain(hook.name);
      expect(disabled).toContain(hook.command);
    }
    expect(files['.env']).toContain('GEMINI_CLI_TRUST_WORKSPACE=true');
  });
});
