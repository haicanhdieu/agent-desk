import { PodAccessSchema, type PodAccess } from '@agentdesk/plugin-sdk';
import { describe, expect, it } from 'vitest';
import { copilotPodAccess } from '../src/pod-access';

const OWN = 'https://models.example.com/v1';
const COPILOT_HOSTS = ['api', 'api.individual', 'api.business', 'api.enterprise'].map((h) => `${h}.githubcopilot.com`);

const swaps = (access: PodAccess | null) => (access?.routes ?? []).flatMap((r) => ('answer' in r ? [] : [r]));
const pathsOn = (access: PodAccess | null, host: string): string[] =>
  swaps(access).flatMap((r) => (r.hosts.includes(host) ? r.paths : []));

describe('copilot pod access', () => {
  const token = () => copilotPodAccess({ type: 'oauth_token', value: 'github_pat_fake' }, null);

  it('a GitHub token reaches only the two user paths on GitHub and the Copilot hosts', () => {
    expect(pathsOn(token(), 'api.github.com')).toEqual(['/user', '/copilot_internal/**']);
    for (const h of COPILOT_HOSTS) expect(pathsOn(token(), h)).toEqual(['/**']);
    expect(
      swaps(token())
        .flatMap((r) => r.hosts)
        .sort(),
    ).toEqual(['api.github.com', ...COPILOT_HOSTS].sort());
  });

  it('attaches a GitHub token as Bearer and gives the pod a prefixed placeholder', () => {
    const access = PodAccessSchema.parse(token());
    expect(access.credentials).toEqual([{ id: 'agent', value: 'github_pat_fake' }]);
    for (const r of swaps(access)) {
      expect(r.credentialId).toBe('agent');
      expect(r.attach).toEqual({ kind: 'header', name: 'authorization', prefix: 'Bearer ' });
    }
    expect(access.env).toEqual([
      { name: 'COPILOT_GITHUB_TOKEN', credentialId: 'agent', placeholderPrefix: 'github_pat_' },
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
