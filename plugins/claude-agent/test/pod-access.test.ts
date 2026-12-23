import { describe, expect, it } from 'vitest';
import { PodAccessSchema } from '@agentdesk/plugin-sdk';
import { claudePodAccess } from '../src/pod-access';

const KEY = { type: 'api_key', value: 'sk-ant-key-0123456789' } as const;
const OAUTH = { type: 'oauth_token', value: 'sk-ant-oat-0123456789' } as const;

describe('claudePodAccess', () => {
  it('sends an API key in x-api-key on the Anthropic API host', () => {
    const a = claudePodAccess(KEY, null);
    expect(a?.credentials).toEqual([{ id: 'agent', value: KEY.value }]);
    expect(a?.routes).toHaveLength(1);
    expect(a?.routes[0]).toMatchObject({
      credentialId: 'agent',
      hosts: ['api.anthropic.com'],
      attach: { kind: 'header', name: 'x-api-key' },
    });
    expect(a?.env).toEqual([{ name: 'ANTHROPIC_API_KEY', credentialId: 'agent', placeholderPrefix: 'sk-ant-api03-' }]);
    expect(PodAccessSchema.safeParse(a).success).toBe(true);
  });

  it('sends an OAuth token as a bearer authorization on the Anthropic API host', () => {
    const a = claudePodAccess(OAUTH, null);
    expect(a?.routes[0]).toMatchObject({
      hosts: ['api.anthropic.com'],
      attach: { kind: 'header', name: 'authorization', prefix: 'Bearer ' },
    });
    expect(a?.env).toEqual([
      { name: 'CLAUDE_CODE_OAUTH_TOKEN', credentialId: 'agent', placeholderPrefix: 'sk-ant-oat01-' },
    ]);
    expect(PodAccessSchema.safeParse(a).success).toBe(true);
  });

  it("routes to a custom base URL's host, and no other", () => {
    const a = claudePodAccess(KEY, 'https://GW.example.com:8443/anthropic');
    expect(a?.routes.flatMap((r) => r.hosts)).toEqual(['gw.example.com:8443']);
    expect(PodAccessSchema.safeParse(a).success).toBe(true);
  });

  it('gives no route for a base URL that is not an address', () => {
    expect(claudePodAccess(KEY, 'not a url')).toBeNull();
  });

  it('gives nothing for a credentials file', () => {
    expect(claudePodAccess({ type: 'auth_json', value: '{}' }, null)).toBeNull();
  });

  // The CLI otherwise sends its side traffic to api.anthropic.com, which a custom address's run has no route for.
  it('turns the side traffic off for a custom address only', () => {
    const credential = { type: 'api_key' as const, value: 'sk-ant-api03-invented0000000000' };
    expect(claudePodAccess(credential, 'https://llm.example.com/v1')?.vars).toEqual([
      { name: 'CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC', value: '1' },
    ]);
    expect(claudePodAccess(credential, null)?.vars).toBeUndefined();
  });
});
