import { describe, expect, it } from 'vitest';
import { PodAccessSchema } from '@agentdesk/plugin-sdk';
import { codexPodAccess } from '../src/pod-access';

const KEY = { type: 'api_key', value: 'sk-proj-0123456789' } as const;

describe('codexPodAccess', () => {
  it('sends an API key as a bearer authorization on the OpenAI API host', () => {
    const a = codexPodAccess(KEY, null);
    expect(a?.credentials).toEqual([{ id: 'agent', value: KEY.value }]);
    expect(a?.routes).toHaveLength(1);
    expect(a?.routes[0]).toMatchObject({
      credentialId: 'agent',
      hosts: ['api.openai.com'],
      attach: { kind: 'header', name: 'authorization', prefix: 'Bearer ' },
    });
    expect(a?.env).toEqual([{ name: 'CODEX_API_KEY', credentialId: 'agent', placeholderPrefix: 'sk-proj-' }]);
    expect(PodAccessSchema.safeParse(a).success).toBe(true);
  });

  it("routes to a custom base URL's host, and no other", () => {
    const a = codexPodAccess(KEY, 'https://GW.example.com:8443/v1');
    expect(a?.routes.flatMap((r) => r.hosts)).toEqual(['gw.example.com:8443']);
    expect(PodAccessSchema.safeParse(a).success).toBe(true);
  });

  it('gives no route for a base URL that is not an address', () => {
    expect(codexPodAccess(KEY, 'not a url')).toBeNull();
  });

  it('gives nothing for a sign-in file', () => {
    expect(codexPodAccess({ type: 'auth_json', value: '{}' }, null)).toBeNull();
  });
});
