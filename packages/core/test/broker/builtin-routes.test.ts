import { describe, expect, it } from 'vitest';
import type { AgentCredentialType, AgentPackage, PluginDeps } from '@agentdesk/plugin-sdk';
import { compileGrant, matchRequest, type Grant } from '../../src/broker';
import { BUILTIN_AGENT_PACKAGES, BUILTIN_PROVIDER_PACKAGES } from '../../src/providers/builtin';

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

function grantOf(compiled: ReturnType<typeof compileGrant>): Grant {
  const id = '11111111-1111-4111-8111-111111111111';
  return {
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
}

describe('built-in GitHub routes', () => {
  it("reaches the run repository's issue comments and no other repository", async () => {
    const run = { repoPath: 'acme/widgets', ticketRef: '12', boardPath: null };
    const code = BUILTIN_PROVIDER_PACKAGES.find((p) => p.manifest.id === 'github')?.create(deps).code;
    const ctx = { connectionId: 'c1', externalId: '1', config: {}, credential: {} };
    const access = await code?.podAccess?.(ctx, { run, workspaceToken: 'invented-value-0123456789' });
    if (!access) throw new Error('expected pod access');
    const grant = grantOf(compileGrant({ parts: [{ partKey: 'code', access }], run }));
    const get = (path: string) => matchRequest(grant, { host: 'api.github.com', method: 'GET', path }).kind;
    expect(get('/repos/acme/widgets/issues/12/comments')).toBe('route');
    expect(get('/repos/acme/other')).toBe('refused');
  });
});

describe('built-in GitLab routes', () => {
  it("never reaches the run project's settings, secrets or members", async () => {
    const run = { repoPath: 'acme/tools', ticketRef: '12', boardPath: null };
    const code = BUILTIN_PROVIDER_PACKAGES.find((p) => p.manifest.id === 'gitlab')?.create(deps).code;
    const ctx = { connectionId: 'c1', externalId: '1', config: {}, credential: {} };
    const access = await code?.podAccess?.(ctx, { run, workspaceToken: 'invented-value-0123456789' });
    if (!access) throw new Error('expected pod access');
    const grant = grantOf(compileGrant({ parts: [{ partKey: 'code', access }], run }));
    const kind = (method: string, path: string) => matchRequest(grant, { host: 'gitlab.com', method, path }).kind;
    const project = '/api/v4/projects/acme%2Ftools';
    expect(kind('PUT', `${project}/merge_requests/1`)).toBe('route');
    expect(kind('PUT', project)).toBe('refused');
    for (const area of [
      'variables',
      'hooks',
      'access_tokens',
      'deploy_keys',
      'deploy_tokens',
      'members',
      'protected_branches',
      'runners',
      'triggers',
    ]) {
      for (const method of ['GET', 'POST', 'PUT']) expect(kind(method, `${project}/${area}`)).toBe('refused');
    }
  });
});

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
    const grant = grantOf(compiled);
    const host = compiled.routes[0]?.hosts[0] ?? '';
    expect(matchRequest(grant, { host, method: 'POST', path: '/v1/messages' }).kind).toBe('route');
  });
});
