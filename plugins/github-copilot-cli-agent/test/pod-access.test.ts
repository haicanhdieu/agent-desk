import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { PodAccessSchema, type PodAccess } from '@agentdesk/plugin-sdk';
import { describe, expect, it } from 'vitest';
import { copilotPodAccess } from '../src/pod-access';

const OWN = 'https://models.example.com/v1';
const COPILOT_HOSTS = ['api', 'api.individual', 'api.business', 'api.enterprise'].map((h) => `${h}.githubcopilot.com`);

const swaps = (access: PodAccess | null) => (access?.routes ?? []).flatMap((r) => ('answer' in r ? [] : [r]));
const prefixOf = ({ attach }: ReturnType<typeof swaps>[number]) =>
  attach.kind === 'header' ? attach.prefix : undefined;
const bearer = (access: PodAccess | null) => swaps(access).filter((r) => prefixOf(r) === 'Bearer ');
const lowerCase = (access: PodAccess | null) => swaps(access).filter((r) => prefixOf(r) !== 'Bearer ');
const pathsOn = (access: PodAccess | null, host: string): string[] =>
  bearer(access).flatMap((r) => (r.hosts.includes(host) ? r.paths : []));

/**
 * The recorded calls that carry the Copilot token, as [method, host, path]. A /repos, /graphql or telemetry call gets no
 * route.
 */
const recorded = (): string[][] => {
  const spike = JSON.parse(readFileSync(join(import.meta.dirname, 'fixtures/spike.json'), 'utf8')) as {
    hosts: { paths: { oauth_token: string[] } };
  };
  return spike.hosts.paths.oauth_token
    .map((line) => line.replace('<session id>', 'a1').replace('<owner>/<repo>', 'acme/widgets').split(' '))
    .filter(([, host = '', path = '']) => !host.startsWith('telemetry.') && !/^\/(repos\/|graphql$)/.test(path));
};

describe('copilot pod access', () => {
  const token = () => copilotPodAccess({ type: 'oauth_token', value: 'github_pat_fake' }, null);

  /** Whether a route covers the call in a run of acme/widgets; the broker's own matcher is tested in packages/core. */
  const covered = (method: string, host: string, path: string): boolean =>
    swaps(token()).some(
      (r) =>
        r.hosts.includes(host) &&
        (r.methods.length === 0 || r.methods.some((m) => m === method)) &&
        r.paths
          .map((p) => p.replace('{repoPath}', 'acme/widgets'))
          .some((p) =>
            p.endsWith('/*') ? path.startsWith(p.slice(0, -1)) && !path.slice(p.length - 1).includes('/') : p === path,
          ),
    );

  it('a GitHub token reaches only the recorded calls, each with its method', () => {
    expect(bearer(token()).map((r) => [r.methods, r.hosts, r.paths])).toEqual([
      [
        ['GET'],
        COPILOT_HOSTS,
        [
          '/meta',
          '/models',
          '/agents/tasks/*',
          '/agents/swe/custom-agents/{repoPath}',
          '/agents/swe/internal/memory/v0/enabled',
        ],
      ],
      [['POST'], COPILOT_HOSTS, ['/chat/completions']],
      [['GET'], ['api.github.com'], ['/copilot_internal/user', '/copilot_internal/team_customizations']],
    ]);
  });

  it('swaps each recorded call', () => {
    const calls = recorded();
    expect(calls).toHaveLength(9);
    for (const [method = '', host = '', path = ''] of calls) {
      expect(covered(method, host, path), `${method} ${host}${path}`).toBe(true);
    }
  });

  it.each([
    ['POST', 'api.githubcopilot.com', '/mcp'],
    ['GET', 'api.githubcopilot.com', '/mcp'],
    ['POST', 'api.githubcopilot.com', '/agents/x'],
    ['GET', 'api.githubcopilot.com', '/agents/tasks/a1/x'],
    ['GET', 'api.githubcopilot.com', '/agents/swe/custom-agents/acme/other'],
    ['GET', 'api.github.com', '/copilot_internal/v2/token'],
    ['GET', 'api.github.com', '/user'],
    ['POST', 'api.github.com', '/copilot_internal/user'],
  ])('does not swap %s %s%s', (method, host, path) => {
    expect(covered(method, host, path)).toBe(false);
  });

  it('attaches a GitHub token as Bearer and gives the pod a prefixed placeholder', () => {
    const access = PodAccessSchema.parse(token());
    expect(access.credentials).toEqual([{ id: 'agent', value: 'github_pat_fake' }]);
    for (const r of bearer(access)) {
      expect(r.credentialId).toBe('agent');
      expect(r.attach).toEqual({ kind: 'header', name: 'authorization', prefix: 'Bearer ' });
    }
    expect(access.env).toEqual([
      { name: 'COPILOT_GITHUB_TOKEN', credentialId: 'agent', placeholderPrefix: 'github_pat_' },
    ]);
  });

  // The pinned CLI asks for the managed settings with the scheme in lower case, and the broker swaps an exact prefix.
  it('adds one GET-only route for the managed settings call, which spells the scheme in lower case', () => {
    expect(lowerCase(PodAccessSchema.parse(token()))).toEqual([
      {
        credentialId: 'agent',
        hosts: ['api.github.com'],
        methods: ['GET'],
        paths: ['/copilot_internal/managed_settings'],
        attach: { kind: 'header', name: 'authorization', prefix: 'bearer ' },
      },
    ]);
  });

  it('ignores an address for a GitHub token', () => {
    const withAddress = copilotPodAccess({ type: 'oauth_token', value: 'github_pat_fake' }, OWN);
    expect(withAddress).toEqual(token());
  });

  it('an own provider reaches its own host and no GitHub host', () => {
    const own = PodAccessSchema.parse(copilotPodAccess({ type: 'api_key', value: 'sk-fake' }, OWN));
    expect(swaps(own).flatMap((r) => r.hosts)).toEqual(['models.example.com']);
    expect(pathsOn(own, 'models.example.com')).toEqual(['/**']);
    expect(swaps(own)[0]?.attach).toEqual({ kind: 'header', name: 'authorization', prefix: 'Bearer ' });
    expect(own.env).toEqual([{ name: 'COPILOT_PROVIDER_API_KEY', credentialId: 'agent', placeholderPrefix: 'sk-' }]);
  });

  it.each([null, '', 'not an address', 'http://models.example.com/v1', 'https://u:p@models.example.com/v1'])(
    'gives an own provider nothing for the address %s',
    (address) => {
      expect(copilotPodAccess({ type: 'api_key', value: 'sk-fake' }, address)).toBeNull();
    },
  );

  it('gives a sign-in file nothing', () => {
    expect(copilotPodAccess({ type: 'auth_json', value: '{}' }, OWN)).toBeNull();
  });
});
