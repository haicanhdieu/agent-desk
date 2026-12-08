import { describe, expect, it } from 'vitest';
import {
  CreateUserMappingRequest,
  ProviderUserDto,
  ProviderUsersQuery,
  ProviderUsersResponse,
  UserMappingDto,
  UserMappingsPage,
} from './user-mappings';

describe('CreateUserMappingRequest', () => {
  it('accepts a provider user id and a user id', () => {
    expect(CreateUserMappingRequest.safeParse({ providerUserId: '1001', userId: 'u1' }).success).toBe(true);
  });

  it('rejects an empty providerUserId', () => {
    expect(CreateUserMappingRequest.safeParse({ providerUserId: '', userId: 'u1' }).success).toBe(false);
  });

  it('accepts 255 characters and rejects 256', () => {
    expect(CreateUserMappingRequest.safeParse({ providerUserId: 'a'.repeat(255), userId: 'u1' }).success).toBe(true);
    expect(CreateUserMappingRequest.safeParse({ providerUserId: 'a'.repeat(256), userId: 'u1' }).success).toBe(false);
  });

  it('rejects a label key (the label is set server-side)', () => {
    expect(CreateUserMappingRequest.safeParse({ providerUserId: '1001', userId: 'u1', label: 'octocat' }).success).toBe(
      false,
    );
  });
});

describe('ProviderUsersQuery', () => {
  it('takes an optional search', () => {
    expect(ProviderUsersQuery.parse({})).toEqual({});
    expect(ProviderUsersQuery.parse({ search: "o'brien" })).toEqual({ search: "o'brien" });
  });

  it('caps search at 255 characters', () => {
    expect(ProviderUsersQuery.safeParse({ search: 'a'.repeat(255) }).success).toBe(true);
    expect(ProviderUsersQuery.safeParse({ search: 'a'.repeat(256) }).success).toBe(false);
  });
});

describe('response shapes', () => {
  const mapping = {
    id: '00000000-0000-4000-8000-000000000001',
    connectionId: '00000000-0000-4000-8000-000000000002',
    providerUserId: '1001',
    label: 'octocat',
    userId: 'u1',
    user: { name: 'Ada', handle: 'ada' },
    createdAt: '2026-12-08T00:00:00.000Z',
  };

  it('UserMappingDto parses a mapping', () => {
    expect(UserMappingDto.safeParse(mapping).success).toBe(true);
  });

  it('the mapping list is a page envelope', () => {
    expect(UserMappingsPage.safeParse({ items: [mapping], page: 1, pageSize: 25, total: 1 }).success).toBe(true);
    expect(UserMappingsPage.safeParse({ items: [mapping] }).success).toBe(false);
  });

  it('ProviderUsersResponse lists provider users', () => {
    const user = { providerUserId: '1001', login: 'octocat', displayName: 'The Octocat' };
    expect(ProviderUserDto.safeParse(user).success).toBe(true);
    expect(ProviderUsersResponse.safeParse({ items: [user] }).success).toBe(true);
  });
});
