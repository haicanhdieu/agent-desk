import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { AgentRunnerSpec } from '@agentdesk/plugin-sdk';
import { guideProblems, runAgentContractSuite, runAgentRunnerContractSuite } from '@agentdesk/plugin-sdk/testkit';
import { REFUSAL_PROBE, type GateRequest } from '@agentdesk/plugin-sdk/testkit/broker-gate';
import { describe, expect, it } from 'vitest';
import { z } from 'zod';
import gate from '../gate/spec';
import { githubCopilotCliAgent } from '../src';
import { BUILTIN_MODELS } from '../src/models';

const json = (path: string): unknown => JSON.parse(readFileSync(join(import.meta.dirname, path), 'utf8'));
const ADDRESS = 'https://models.example.com/v1';

runAgentContractSuite(githubCopilotCliAgent, {
  transport: [{ method: 'GET', url: `${ADDRESS}/models`, status: 200, body: json('fixtures/models-ok.json') }],
  credential: { type: 'api_key', value: 'sk-fake-copilot-key-123' },
  baseUrl: ADDRESS,
});

runAgentRunnerContractSuite({ runnerDir: join(import.meta.dirname, '..', 'runner') });

const manifest = githubCopilotCliAgent.manifest;
const types = manifest.capabilities.credentialTypes;
const guideOf = (type: string) => types.find((t) => t.type === type)?.guide ?? '';
const SAVED = 'It is saved write-only and never shown again.';

describe('copilot manifest', () => {
  it('offers the two sign-in choices in order, with their value labels', () => {
    expect(types.map((t) => [t.type, t.label, t.valueLabel ?? t.label])).toEqual([
      ['oauth_token', 'GitHub token', 'GitHub token'],
      ['api_key', 'API endpoint and key', 'API key'],
    ]);
  });

  it('is GitHub Copilot CLI, with an address for the own provider, no effort and no price', () => {
    expect(manifest.id).toBe('github-copilot-cli');
    expect(manifest.logo).toBe('github-copilot-cli');
    expect(manifest.displayName).toBe('GitHub Copilot CLI');
    expect(manifest.displayName).toBe(manifest.capabilities.label);
    expect(manifest.capabilities.baseUrl?.requiredFor).toEqual(['api_key']);
    expect(manifest.capabilities).toMatchObject({
      effortLevels: [],
      modelOptional: true,
      credentialOptional: false,
      supportsMaxTurns: false,
    });
    expect(manifest.capabilities.builtinModels).toEqual(BUILTIN_MODELS);
    expect(manifest.skillFolder).toBe('.agents/skills');
    expect(manifest.reservedEnvPrefixes).toEqual(['COPILOT_', 'GITHUB_COPILOT_']);
    expect(manifest).not.toHaveProperty('pricing');
  });

  it('has the help texts of the spec', () => {
    expect(types.map((t) => t.help)).toEqual([
      `Paste a fine-grained personal access token with the Copilot Requests permission. Runs use that person's Copilot plan. ${SAVED}`,
      `The key of your own model provider. No GitHub account is needed for the model. Billed by that provider. ${SAVED}`,
    ]);
    expect(manifest.capabilities.modelHelp).toBe('Rules that don’t name a model use this one.');
    expect(manifest.capabilities.baseUrl?.help).toBe(
      'Must be an OpenAI-compatible chat-completions endpoint on public https. The model must support tool calling and streaming.',
    );
  });

  it('draws the transcript with the marks the pinned CLI showed', () => {
    const spike = json('fixtures/spike.json') as { transcript: { screenMarks: Record<string, string> } };
    expect(manifest.transcript).toEqual({
      ...spike.transcript.screenMarks,
      resultMark: '',
      toolLabel: 'words',
      layout: 'lines',
    });
  });
});

describe('copilot credential guides', () => {
  const all = () => ['oauth_token', 'api_key'].map(guideOf);

  it('each type has a safe guide of its own', () => {
    for (const g of all()) expect(guideProblems(g)).toEqual([]);
    expect(new Set(all()).size).toBe(2);
  });

  it('each guide has its own steps for the value, the setup step, billing and the secret', () => {
    for (const t of types) {
      const g = t.guide ?? '';
      expect(g).toContain(`- **${t.valueLabel}**`);
      expect(g).toContain('**Add your agent**');
      expect(g).toContain('**Credential type**');
      expect(g).toMatch(/bill|plan/i);
      expect(g).toMatch(/never shown again/i);
      expect(g).toMatch(/repository's own commands see the run's values/);
    }
  });

  it('the token guide says whose plan it is, which tokens fail and that session sync stays off', () => {
    const g = guideOf('oauth_token');
    expect(g).toContain('Copilot Requests');
    expect(g).toContain('https://github.com/settings/personal-access-tokens/new');
    expect(g).toContain('The token belongs to one person');
    expect(g).toContain("all the project's runs use that person's Copilot plan");
    expect(g).toContain('Classic tokens, which start with `ghp_`, do not work.');
    expect(g).toContain("separate from the project's GitHub connection");
    expect(g).toContain('turns session sync off');
    expect(g).toContain("a copy already uploaded stays in the token owner's account");
    expect(g).toMatch(/project variable has the same name.*`COPILOT_GITHUB_TOKEN`/);
  });

  it('the endpoint guide says what the endpoint must be and which variable clashes', () => {
    const g = guideOf('api_key');
    expect(g).toContain('OpenAI-compatible **chat completions** endpoint on public `https`');
    expect(g).toContain('tool calling and streaming');
    expect(g).toContain('All three are required.');
    expect(g).toContain('Azure, Anthropic, Google and Responses API provider types are not supported');
    expect(g).toContain('No GitHub account is needed for the model');
    expect(g).toMatch(/provider bills the use/);
    expect(g).toMatch(/project variable has the same name.*`COPILOT_PROVIDER_API_KEY`/);
  });
});

describe('copilot runner', () => {
  it('runner.json installs the version the spike recorded', () => {
    const spike = z.looseObject({
      pin: z.looseObject({ package: z.string(), version: z.string(), sha256: z.string() }),
    });
    const { pin } = spike.parse(json('fixtures/spike.json'));
    const { install } = AgentRunnerSpec.parse(json('../runner/runner.json'));
    expect(install).toMatchObject({ package: pin.package, version: pin.version, sha256: pin.sha256 });
    expect(install.version).toBe('1.0.129');
  });
});

const caseOf = (name: string) => {
  const found = gate.cases.find((c) => c.name === name);
  if (found === undefined || !('credential' in found)) throw new Error(`no gate case ${name}`);
  return found;
};

const MODEL_HOST: Record<string, { host: string; path: string }> = {
  oauth_token: { host: 'api.githubcopilot.com', path: '/chat/completions' },
  api_key: { host: 'models.gate.test', path: '/v1/chat/completions' },
};
const modelHost = (name: string) => {
  const target = MODEL_HOST[name];
  if (target === undefined) throw new Error(`no model host for ${name}`);
  return target;
};

/** The header the broker would have put on a request of this case. */
const signedIn = (name: string) => ({ authorization: `Bearer ${caseOf(name).credential.value}` });

function handle(name: string, request: Partial<GateRequest> & { host: string; path: string }) {
  const host = gate.hosts.find((h) => h.host === request.host);
  if (host === undefined) throw new Error(`no fake host ${request.host}`);
  return host.handle(
    { method: 'POST', query: {}, headers: signedIn(name), body: '{}', ...request },
    caseOf(name).credential,
  );
}

interface Message {
  role: string;
  content?: unknown;
  tool_calls?: unknown[];
  tool_call_id?: string;
}
const user = (text: string): Message => ({ role: 'user', content: [{ type: 'text', text }] });
const result = (content: string): Message => ({ role: 'tool', tool_call_id: 'x', content });
const TOOLS = [{ type: 'function', function: { name: 'bash' } }];
const START = 'Report that the gate ran.';
const RESUMED = 'Agent Desk: a reply to your question is saved in the file /home/note. Read that file.';

const Chunk = z.looseObject({
  choices: z.array(
    z.looseObject({
      delta: z.looseObject({
        content: z.string().optional(),
        tool_calls: z
          .array(
            z.looseObject({ id: z.string(), function: z.looseObject({ name: z.string(), arguments: z.string() }) }),
          )
          .optional(),
      }),
    }),
  ),
});

/** What the fake model answers to this conversation, streamed as the CLI asks it. */
function ask(name: string, messages: Message[], extra: Record<string, unknown> = { tools: TOOLS }) {
  const answer = handle(name, { ...modelHost(name), body: JSON.stringify({ messages, stream: true, ...extra }) });
  const events = (answer?.chunks ?? [])
    .join('')
    .split('\n\n')
    .filter((e) => e.startsWith('data: {'));
  const deltas = events.flatMap((e) => Chunk.parse(JSON.parse(e.slice(6))).choices.map((c) => c.delta));
  const content = deltas.map((d) => d.content ?? '').join('');
  const calls = deltas.flatMap((d) => d.tool_calls ?? []);
  const args = calls[0]?.function.arguments;
  return {
    message: { role: 'assistant', content, ...(calls.length > 0 ? { tool_calls: calls } : {}) },
    command: args === undefined ? undefined : z.object({ command: z.string() }).parse(JSON.parse(args)).command,
    text: content,
  };
}

describe('copilot gate cases', () => {
  it('has one case per sign-in choice, with an address and a model for the own provider', () => {
    expect(gate.cases.map((c) => [c.name, c.method])).toEqual([
      ['oauth_token', 'oauth_token'],
      ['api_key', 'api_key'],
    ]);
    expect(caseOf('api_key').run).toHaveProperty('baseUrl', 'https://models.gate.test/v1');
    expect(caseOf('api_key').run.model).toBeTruthy();
    expect(caseOf('oauth_token').run).not.toHaveProperty('baseUrl');
  });
});

describe.each(['oauth_token', 'api_key'])('copilot gate fake model, %s', (name) => {
  it('refuses a request without the case credential', () => {
    expect(handle(name, { ...modelHost(name), headers: {} })).toMatchObject({ status: 401, verdict: 'missing' });
  });

  it('starts a new conversation with the call the hook refuses', () => {
    expect(ask(name, [user(START)]).command).toBe(REFUSAL_PROBE.command);
  });

  it('asks for nothing on a resume that did not load the earlier conversation', () => {
    const reply = ask(name, [user(RESUMED)]);
    expect(reply.command).toBeUndefined();
    const again = ask(name, [user(RESUMED), reply.message, user('Declare your state.')]);
    expect(again.command).toBeUndefined();
  });

  it('works again on a resume that holds what the model said before', () => {
    const first = ask(name, [user(START)]);
    const before = [user(START), first.message, result('x'), user(RESUMED)];
    expect(ask(name, before).command).toBe(REFUSAL_PROBE.command);
  });

  it('declares done in its last command, then ends the turn', () => {
    const messages = [user(START)];
    const commands: string[] = [];
    for (let step = 0; step < 10; step += 1) {
      const reply = ask(name, messages);
      if (reply.command === undefined) break;
      commands.push(reply.command);
      messages.push(reply.message, result('x'));
    }
    expect(commands).toHaveLength(5);
    expect(commands.at(-1)).toContain('agentdesk-status done "gate ok"');
  });

  it('answers a request that offers no shell with no tool call', () => {
    expect(ask(name, [user(START)], {}).command).toBeUndefined();
  });
});

describe('copilot gate hosts', () => {
  const api = 'api.githubcopilot.com';
  const github = 'api.github.com';

  it('says who the token is, with a Copilot host and session storage on', () => {
    const answer = handle('oauth_token', { host: github, path: '/copilot_internal/user', method: 'GET' });
    expect(JSON.parse(answer?.body ?? '')).toMatchObject({
      endpoints: { api: `https://${api}` },
      cloud_session_storage_enabled: true,
    });
  });

  // The pinned CLI asks for the managed settings with the scheme in lower case, which GitHub takes too.
  it('takes the token for its user paths under either spelling of the scheme', () => {
    const headers = { authorization: `bearer ${caseOf('oauth_token').credential.value}` };
    const path = '/copilot_internal/managed_settings';
    expect(handle('oauth_token', { host: github, path, method: 'GET', headers })?.status).toBe(200);
  });

  it('knows no token exchange and no session upload', () => {
    for (const [host, path, method] of [
      [github, '/copilot_internal/v2/token', 'GET'],
      [github, '/cmc_internal/api/agents/sessions', 'POST'],
      [github, '/cmc_internal/api/agents/sessions/abc/events', 'POST'],
      [api, '/agents/sessions', 'POST'],
    ] as const) {
      expect(handle('oauth_token', { host, path, method })).toBeNull();
    }
  });

  // The broker table gives the Copilot token no /repos and no /graphql route: the call leaves with no credential.
  it('turns a repository or GraphQL call away only when it carries no credential', () => {
    for (const [path, method] of [
      ['/repos/github/copilot-cli/releases', 'GET'],
      ['/repos/gate/board/issues', 'GET'],
      ['/repos/gate/board/pulls', 'GET'],
      ['/repos/gate/board/copilot_internal/embeddings_index', 'GET'],
      ['/graphql', 'POST'],
    ] as const) {
      const bare = handle('oauth_token', { host: github, path, method, headers: {} });
      expect(bare?.status).toBe(404);
      expect(bare?.verdict).toBeUndefined();
      expect(handle('oauth_token', { host: github, path, method })).toBeNull();
    }
  });

  // A gate run has no repository, so the route for a repository's custom agents is dropped and the call goes out bare.
  it('turns a custom-agents call away only when it carries no credential', () => {
    const path = '/agents/swe/custom-agents/gate/board';
    const bare = handle('oauth_token', { host: api, path, method: 'GET', headers: {} });
    expect(bare?.status).toBe(404);
    expect(bare?.verdict).toBeUndefined();
    expect(handle('oauth_token', { host: api, path, method: 'GET' })).toBeNull();
  });

  it('knows no GitHub host in the own provider case', () => {
    for (const [host, path, method] of [
      [github, '/copilot_internal/user', 'GET'],
      [github, '/graphql', 'POST'],
      [api, '/models', 'GET'],
      [api, '/chat/completions', 'POST'],
    ] as const) {
      expect(handle('api_key', { host, path, method })).toBeNull();
      expect(handle('api_key', { host, path, method, headers: {} })).toBeNull();
    }
  });
});
