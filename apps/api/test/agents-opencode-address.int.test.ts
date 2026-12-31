import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { BUILTIN_AGENT_PACKAGES } from '@agentdesk/core';
import { createTestApp, type TestApp } from './helpers/app';
import { createOrg, inviteAndLogin } from './helpers/auth';
import { makeAgent } from './helpers/agents';
import { freshStateDir, installFake, makeProject } from './helpers/fixtures';

let t: TestApp;
let owner: string;
let projectId: string;
const ids: Record<string, string> = {};

beforeAll(async () => {
  t = await createTestApp({
    env: {
      FAKE_STATE_DIR: freshStateDir(),
      PROVIDER_PLUGINS: 'github-code,github-board,fake-code,fake-board,claude-agent,codex-agent,opencode-agent',
    },
    wideFakeRepos: true,
  });
  const org = await createOrg(t, 'Addr Org', 'addr-org');
  owner = await inviteAndLogin(t, org.id, 'addr-owner', 'owner', { type: 'org' });
  projectId = (await makeProject(t, owner, await installFake(t, owner))).projectId;
  ids['claude'] = (await makeAgent(t, owner, projectId, { provider: 'claude', name: 'Addr claude' })).id;
  ids['opencode'] = (await makeAgent(t, owner, projectId, { provider: 'opencode', name: 'Addr opencode' })).id;
});
afterAll(async () => {
  await t.close();
});

const putCred = (agentId: string, payload: object) =>
  t.app.inject({ method: 'PUT', url: `/api/agents/${agentId}/credential`, headers: { cookie: owner }, payload });

// Address refusals proven here; GitHub Copilot CLI's are in agents-multi.int.test.ts.
const ADDRESS_KINDS = ['claude', 'opencode'] as const;
const BAD_ADDRESSES: [string, string][] = [
  ['http scheme', 'http://llm.example.com/v1'],
  ['file scheme', 'file:///etc/passwd'],
  ['javascript scheme', 'javascript:alert(1)'],
  ['private host', 'https://10.0.0.5/v1'],
  ['link-local host', 'https://169.254.169.254/v1'],
  ['embedded credentials', 'https://user:pass@llm.example.com/v1'],
  ['over 2048 characters', `https://llm.example.com/${'a'.repeat(2048)}`],
];

describe('AgentBaseUrl on the credential route', () => {
  it.each(ADDRESS_KINDS.flatMap((kind) => BAD_ADDRESSES.map(([label, url]) => [kind, label, url] as const)))(
    '%s: %s is 400 on /baseUrl and stores nothing',
    async (kind, _label, baseUrl) => {
      const before = t.secrets.names().length;
      const res = await putCred(ids[kind] as string, { type: 'api_key', value: 'sk-addr-secret-1', baseUrl });
      expect(res.statusCode).toBe(400);
      const pointers = ((res.json() as { errors?: { pointer: string }[] }).errors ?? []).map((e) => e.pointer);
      expect(pointers).toContain('/baseUrl');
      expect(res.body).not.toContain('sk-addr-secret-1');
      expect(t.secrets.names()).toHaveLength(before);
    },
  );
});

describe('the capability row', () => {
  it('only Claude (optional), GitHub Copilot CLI and OpenCode (required with api_key) have an address; Codex refuses it on both types', async () => {
    const withAddress = BUILTIN_AGENT_PACKAGES.filter((p) => p.manifest.capabilities.baseUrl !== null)
      .map((p) => p.manifest.id)
      .sort();
    expect(withAddress).toEqual(['claude', 'github-copilot-cli', 'opencode']);
    const baseUrlOf = (id: string) =>
      BUILTIN_AGENT_PACKAGES.find((p) => p.manifest.id === id)?.manifest.capabilities.baseUrl;
    expect(baseUrlOf('claude')?.requiredFor).toEqual([]);
    expect(baseUrlOf('opencode')?.requiredFor).toEqual(['api_key']);
    expect(baseUrlOf('github-copilot-cli')?.requiredFor).toEqual(['api_key']);
    const codex = (await makeAgent(t, owner, projectId, { provider: 'codex', name: 'Addr codex' })).id;
    for (const [type, value] of [
      ['api_key', 'sk-addr-codex'],
      ['auth_json', '{"a":1}'],
    ] as const) {
      const res = await putCred(codex, { type, value, baseUrl: 'https://llm.example.com/v1' });
      expect(res.statusCode, type).toBe(422);
    }
  });
});
