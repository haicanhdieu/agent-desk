import { describe, expect, it } from 'vitest';
import { PodAccessSchema } from '@agentdesk/plugin-sdk';
import { opencodePodAccess } from '../src/pod-access';

const KEY = { type: 'api_key', value: 'sk-0123456789abcdef' } as const;

describe('opencodePodAccess', () => {
  it("sends an API key as a bearer authorization on the custom address's host, and no other", () => {
    const a = opencodePodAccess(KEY, 'https://GW.example.com:8443/v1');
    expect(a?.credentials).toEqual([{ id: 'agent', value: KEY.value }]);
    expect(a?.routes).toHaveLength(1);
    expect(a?.routes[0]).toMatchObject({
      credentialId: 'agent',
      hosts: ['gw.example.com:8443'],
      attach: { kind: 'header', name: 'authorization', prefix: 'Bearer ' },
    });
    expect(a?.env).toEqual([{ name: 'AGENTDESK_LLM_API_KEY', credentialId: 'agent', placeholderPrefix: 'sk-' }]);
    expect(PodAccessSchema.safeParse(a).success).toBe(true);
  });

  it('gives no route without an address or for one that is not an address', () => {
    expect(opencodePodAccess(KEY, null)).toBeNull();
    expect(opencodePodAccess(KEY, 'not a url')).toBeNull();
  });

  it('gives nothing for a credentials file', () => {
    expect(opencodePodAccess({ type: 'auth_json', value: '{}' }, 'https://gw.example.com')).toBeNull();
  });
});
