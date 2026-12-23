import { describe, expect, it } from 'vitest';
import type { AgentCredentialType, AgentPackage, PluginDeps } from '@agentdesk/plugin-sdk';
import { compileGrant, matchRequest, type Grant } from '../../src/broker';
import { BUILTIN_AGENT_PACKAGES } from '../../src/providers/builtin';

const deps: PluginDeps = {
  config: {},
  fetch: () => Promise.reject(new Error('no network in tests')),
  now: () => new Date(0),
  publicOrigin: 'https://app.example.test',
  log: { warn: () => undefined },
};

const CASES: [string, AgentCredentialType, string | null][] = [
  ['claude', 'api_key', null],
  ['claude', 'oauth_token', null],
  ['codex', 'api_key', null],
  ['opencode', 'api_key', 'https://llm.example.test/v1'],
];

function agentPackage(kind: string): AgentPackage {
  const found = BUILTIN_AGENT_PACKAGES.find((p) => p.manifest.id === kind);
  if (found === undefined) throw new Error(`no built-in agent ${kind}`);
  return found;
}

describe('built-in agent routes', () => {
  it.each(CASES)('%s %s reaches its model API', (kind, type, baseUrl) => {
    const access = agentPackage(kind)
      .create(deps)
      .podAccess?.({ credential: { type, value: 'invented-value-0123456789' }, baseUrl });
    if (!access) throw new Error('expected pod access');
    const compiled = compileGrant({
      parts: [{ partKey: 'agent', access }],
      run: { repoPath: null, ticketRef: null, boardPath: null },
    });
    const id = '11111111-1111-4111-8111-111111111111';
    const grant: Grant = {
      version: 1,
      orgId: id,
      projectId: id,
      subject: 'run',
      subjectId: id,
      routes: compiled.routes,
      values: compiled.values,
      placeholders: compiled.placeholders,
      proxyKeySha256: 'a'.repeat(64),
      ca: { certPem: '', keyPem: '' },
      createdAt: new Date(0).toISOString(),
    };
    const host = compiled.routes[0]?.hosts[0] ?? '';
    expect(matchRequest(grant, { host, method: 'POST', path: '/v1/messages' }).kind).toBe('route');
  });
});
