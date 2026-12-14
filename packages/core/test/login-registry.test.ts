import { describe, expect, it } from 'vitest';
import { defineLoginPackage, type LoginPackage } from '@agentdesk/plugin-sdk';
import { z } from 'zod';
import { LoginRegistry } from '../src/login';

function fakeLoginPackage(id: string, contractVersion = '2.5.0'): LoginPackage {
  return defineLoginPackage({
    manifest: {
      id,
      contractVersion,
      displayName: id,
      logo: `/logos/${id}.svg`,
      fields: [
        { key: 'clientId', label: 'Client ID', type: 'text', required: true },
        { key: 'clientSecret', label: 'Client secret', type: 'secret', required: true },
      ],
      guidance: { steps: ['Create an app'], docsUrl: 'https://example.com/docs' },
    },
    config: z.object({ clientId: z.string().min(1) }),
    create: () => ({
      describe: () => ({
        endpoints: { authorizationUrl: 'https://example.com/a', tokenUrl: 'https://example.com/t' },
        scopes: ['email'],
        pkce: true,
      }),
      profile: async () => ({ subject: 's', email: null, emailVerified: false, name: null, handle: null }),
    }),
  });
}

describe('LoginRegistry', () => {
  it('registry refuses a duplicate id', () => {
    expect(() => new LoginRegistry([fakeLoginPackage('gitlab'), fakeLoginPackage('gitlab')])).toThrow(/duplicate/i);
  });

  it('registry refuses another contract major', () => {
    expect(() => new LoginRegistry([fakeLoginPackage('gitlab', '1.0.0')])).toThrow(/contract/i);
  });

  it('registry returns a package by id and lists all', () => {
    const a = fakeLoginPackage('gitlab');
    const b = fakeLoginPackage('github');
    const registry = new LoginRegistry([a, b]);
    expect(registry.get('github')).toBe(b);
    expect(registry.get('nope')).toBeUndefined();
    expect(registry.list()).toEqual([a, b]);
  });
});
