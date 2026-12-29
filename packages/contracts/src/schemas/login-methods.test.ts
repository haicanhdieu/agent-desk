import { describe, expect, it } from 'vitest';
import {
  CreateLoginMethodRequest,
  LoginMethodDto,
  LoginPluginDto,
  SignInMethodsDto,
  UpdateLoginMethodRequest,
} from '../index';

const validCreate = {
  pluginId: 'github',
  slug: 'github',
  name: 'GitHub',
  config: { clientId: 'abc' },
  secrets: { clientSecret: 's3cret' },
};

const validDto = {
  id: '0b9f2c1e-6f5a-4b4e-8d7a-3c1f2a9e5b10',
  pluginId: 'github',
  slug: 'github',
  name: 'GitHub',
  enabled: true,
  config: { clientId: 'abc' },
  secretsSet: ['clientSecret'],
  callbackUrl: 'https://desk.example.com/api/auth/callback/github',
  updatedAt: '2026-12-14T10:00:00.000Z',
  updatedBy: null,
};

describe('login method contracts', () => {
  it('CreateLoginMethodRequest accepts a valid request', () => {
    expect(CreateLoginMethodRequest.safeParse(validCreate).success).toBe(true);
  });

  it('CreateLoginMethodRequest rejects a slug that is not a slug', () => {
    for (const slug of ['Github', '1abc', 'a', 'has space', 'a_b', 'x'.repeat(33)]) {
      expect(CreateLoginMethodRequest.safeParse({ ...validCreate, slug }).success, slug).toBe(false);
    }
  });

  it('CreateLoginMethodRequest rejects an empty or too long name', () => {
    expect(CreateLoginMethodRequest.safeParse({ ...validCreate, name: '' }).success).toBe(false);
    expect(CreateLoginMethodRequest.safeParse({ ...validCreate, name: 'n'.repeat(81) }).success).toBe(false);
    expect(CreateLoginMethodRequest.safeParse({ ...validCreate, name: 'n'.repeat(80) }).success).toBe(true);
  });

  it('UpdateLoginMethodRequest rejects an empty body', () => {
    expect(UpdateLoginMethodRequest.safeParse({}).success).toBe(false);
  });

  it('UpdateLoginMethodRequest accepts one key and takes no slug', () => {
    expect(UpdateLoginMethodRequest.safeParse({ enabled: false }).success).toBe(true);
    expect(UpdateLoginMethodRequest.safeParse({ secrets: { clientSecret: 'x' } }).success).toBe(true);
    expect(UpdateLoginMethodRequest.safeParse({ slug: 'other' }).success).toBe(false);
  });

  it('LoginMethodDto has no secret value key', () => {
    expect(LoginMethodDto.safeParse(validDto).success).toBe(true);
    expect(Object.keys(LoginMethodDto.shape)).not.toContain('secrets');
    const parsed = LoginMethodDto.parse({ ...validDto, secrets: { clientSecret: 'leak' } });
    expect(parsed).not.toHaveProperty('secrets');
  });

  it('LoginPluginDto carries fields, guidance and a callback template', () => {
    const plugin = {
      id: 'github',
      displayName: 'GitHub',
      logo: 'github',
      fields: [{ key: 'clientId', label: 'Client ID', type: 'text' }],
      guidance: { steps: ['Create an OAuth app'], docsUrl: 'https://docs.github.com/apps' },
      callbackUrl: 'https://desk.example.com/api/auth/callback/{slug}',
    };
    expect(LoginPluginDto.safeParse(plugin).success).toBe(true);
    expect(LoginPluginDto.safeParse({ ...plugin, guidance: { steps: [] } }).success).toBe(false);
  });

  it('SignInMethodsDto is setupRequired plus a list of methods', () => {
    const ok = {
      setupRequired: false,
      methods: [{ id: 'github', name: 'GitHub', pluginId: 'github', logo: 'github' }],
    };
    expect(SignInMethodsDto.safeParse(ok).success).toBe(true);
    expect(SignInMethodsDto.safeParse({ github: true, oidc: [] }).success).toBe(false);
  });
});

describe('LoginPluginDto guide', () => {
  const plugin = {
    id: 'github',
    displayName: 'GitHub',
    logo: 'github',
    fields: [],
    guidance: { steps: ['s'], docsUrl: 'https://example.com/docs' },
    callbackUrl: 'https://desk.test/auth/callback/{slug}',
  };

  it('keeps the guide and refuses an empty one', () => {
    expect(LoginPluginDto.parse({ ...plugin, guide: 'Guide' }).guide).toBe('Guide');
    expect(LoginPluginDto.safeParse({ ...plugin, guide: '' }).success).toBe(false);
  });
});
