import { existsSync, readdirSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import {
  PodAccessSchema,
  type AgentCredentialType,
  type AgentPackage,
  type PluginDeps,
  type PodAccess,
  type PodAccessRun,
  type ProviderPackage,
} from '@agentdesk/plugin-sdk';
import type { BrokerGateSpec } from '@agentdesk/plugin-sdk/testkit/broker-gate';
import { compileGrant, matchRequest, swapIntoSlot, type Grant } from '../../src/broker';
import { BUILTIN_AGENT_PACKAGES, BUILTIN_PROVIDER_PACKAGES } from '../../src/providers/builtin';

const deps: PluginDeps = {
  config: {},
  fetch: () => Promise.reject(new Error('no network in tests')),
  now: () => new Date(0),
  publicOrigin: 'https://app.example.test',
  log: { warn: () => undefined },
};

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

describe('the built-in GitHub and Copilot routes in one grant', () => {
  it('never swaps the code token on a Copilot path, and the Copilot token opens no repository path', async () => {
    const run = { repoPath: 'acme/widgets', ticketRef: '12', boardPath: null };
    const code = BUILTIN_PROVIDER_PACKAGES.find((p) => p.manifest.id === 'github')?.create(deps).code;
    const ctx = { connectionId: 'c1', externalId: '1', config: {}, credential: {} };
    const codeAccess = await code?.podAccess?.(ctx, { run, workspaceToken: 'invented-value-0123456789' });
    const copilot = BUILTIN_AGENT_PACKAGES.find((p) => p.manifest.id === 'github-copilot-cli')?.create(deps);
    const agentAccess = copilot?.podAccess?.({
      credential: { type: 'oauth_token', value: 'github_pat_invented0123456789' },
      baseUrl: null,
    });
    if (!codeAccess || !agentAccess) throw new Error('expected pod access');
    const grant = grantOf(
      compileGrant({
        parts: [
          { partKey: 'code', access: codeAccess },
          { partKey: 'agent', access: agentAccess },
        ],
        run,
      }),
    );
    const codeKey = 'code:workspace';
    const agentKey = 'agent:agent';
    /** The credentials the broker would put on a request that carries `key`'s placeholder. */
    const swapped = (key: string, host: string, method: string, path: string): string[] => {
      const match = matchRequest(grant, { host, method, path });
      if (match.kind !== 'route') return [];
      const headers = { authorization: `Bearer ${grant.placeholders[key]}` };
      const url = new URL(`https://${host}${path}`);
      return match.routes.flatMap((r) => swapIntoSlot(r, { headers, url }, grant.values, grant.placeholders).swapped);
    };
    const hosts = [
      'api.githubcopilot.com',
      'api.individual.githubcopilot.com',
      'api.business.githubcopilot.com',
      'api.enterprise.githubcopilot.com',
    ];
    for (const method of ['GET', 'POST']) {
      for (const host of hosts) {
        expect(swapped(codeKey, host, method, '/chat/completions'), host).toEqual([]);
        expect(swapped(agentKey, host, method, '/chat/completions'), host).toEqual([agentKey]);
      }
      for (const path of ['/user', '/copilot_internal/v2/token']) {
        expect(swapped(codeKey, 'api.github.com', method, path), path).toEqual([]);
        expect(swapped(agentKey, 'api.github.com', method, path), path).toEqual([agentKey]);
      }
      for (const path of ['/repos/acme/widgets', '/repos/acme/widgets/issues/12', '/graphql']) {
        expect(swapped(agentKey, 'api.github.com', method, path), path).toEqual([]);
      }
    }
    expect(swapped(codeKey, 'api.github.com', 'POST', '/graphql')).toEqual([codeKey]);
  });
});

/** Every case of every plugin's gate spec, with the pod access its real plugin declares for it. */
async function declaredAccess(): Promise<
  { name: string; partKey: 'code' | 'board' | 'agent'; access: PodAccess; run: PodAccessRun }[]
> {
  const plugins = join(import.meta.dirname, '../../../../plugins');
  const out: { name: string; partKey: 'code' | 'board' | 'agent'; access: PodAccess; run: PodAccessRun }[] = [];
  for (const folder of readdirSync(plugins)) {
    const file = join(plugins, folder, 'gate', 'spec.ts');
    if (!existsSync(file)) continue;
    const { default: spec } = (await import(file)) as { default: BrokerGateSpec };
    if (spec.kind === 'login' || spec.kind === 'dev') continue;
    const index: Record<string, unknown> = await import(join(plugins, folder, 'src', 'index.ts'));
    const pkg = Object.values(index).find(
      (v): v is ProviderPackage | AgentPackage => typeof v === 'object' && v !== null && 'manifest' in v,
    );
    if (!pkg) throw new Error(`${folder} exports no plugin package`);
    for (const c of spec.cases) {
      if (!('credential' in c)) continue;
      const name = `${folder}/${c.name}`;
      const withConfig = { ...deps, config: c.config };
      const run = { repoPath: c.run.repoPath, ticketRef: c.run.ticketRef, boardPath: c.run.boardPath };
      let declared: unknown;
      if (spec.kind === 'agent') {
        const credential = { type: c.method as AgentCredentialType, value: c.credential.value ?? '' };
        declared = (pkg as AgentPackage).create(withConfig).podAccess?.({ credential, baseUrl: c.run.baseUrl ?? null });
      } else {
        const parts = (pkg as ProviderPackage).create(withConfig);
        const ctx = { connectionId: 'c1', externalId: '1', config: c.config, credential: c.credential };
        const workspaceToken = c.credential.workspaceToken ?? c.credential.token ?? '';
        declared =
          spec.kind === 'code'
            ? await parts.code?.podAccess?.(ctx, { run, workspaceToken })
            : await parts.board?.podAccess?.(ctx, { run });
      }
      if (!declared) throw new Error(`${name}: no pod access`);
      out.push({ name, partKey: spec.kind, access: PodAccessSchema.parse(declared), run });
    }
  }
  return out;
}

describe('every declared route', () => {
  it('matches a request built from each of its own hosts and paths', async () => {
    const all = await declaredAccess();
    expect(all.length).toBeGreaterThan(8);
    for (const { name, partKey, access, run } of all) {
      const compiled = compileGrant({ parts: [{ partKey, access }], run });
      const grant = grantOf(compiled);
      for (const route of compiled.routes) {
        for (const host of route.hosts) {
          for (const template of route.paths) {
            const path = template.replaceAll('**', 'x/y').replaceAll('*', 'x');
            const method = route.methods[0] ?? 'GET';
            expect(matchRequest(grant, { host, method, path }).kind, `${name} ${method} ${host}${template}`).not.toBe(
              'refused',
            );
          }
        }
      }
    }
  });
});
