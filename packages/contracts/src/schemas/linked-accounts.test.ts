import { describe, expect, it } from 'vitest';
import { LinkResult, LinkStartResponse, LinkedAccountsDto } from './linked-accounts';
import { SignInMethodsDto } from './auth-methods';

const ID_A = '00000000-0000-4000-8000-00000000000a';
const ID_B = '00000000-0000-4000-8000-00000000000b';
const ID_P = '00000000-0000-4000-8000-0000000000f1';

describe('LinkedAccountsDto', () => {
  it('allows several accounts per provider', () => {
    const parsed = LinkedAccountsDto.safeParse([
      {
        provider: 'github',
        accounts: [
          { id: ID_A, login: 'octocat', linkedAt: '2026-12-01T00:00:00.000Z' },
          { id: ID_B, login: 'octocat-work', linkedAt: '2026-12-02T00:00:00.000Z' },
        ],
        neededBy: [{ projectId: ID_P, projectName: 'app', orgSlug: 'acme' }],
      },
    ]);
    expect(parsed.success).toBe(true);
  });

  it('allows a provider with no accounts and nothing needed', () => {
    expect(LinkedAccountsDto.safeParse([{ provider: 'gitlab', accounts: [], neededBy: [] }]).success).toBe(true);
  });

  it('rejects an account without a login', () => {
    const bad = [{ provider: 'github', accounts: [{ id: ID_A, linkedAt: '2026-12-01T00:00:00.000Z' }], neededBy: [] }];
    expect(LinkedAccountsDto.safeParse(bad).success).toBe(false);
  });
});

describe('LinkStartResponse and LinkResult', () => {
  it('requires a url', () => {
    expect(LinkStartResponse.safeParse({ url: 'https://idp.example.com/authorize' }).success).toBe(true);
    expect(LinkStartResponse.safeParse({}).success).toBe(false);
  });

  it('accepts only the four link outcomes', () => {
    for (const v of ['linked', 'already_yours', 'linked_to_other', 'failed']) {
      expect(LinkResult.safeParse(v).success).toBe(true);
    }
    expect(LinkResult.safeParse('ok').success).toBe(false);
  });
});

describe('SignInMethodsDto', () => {
  it('describes GitHub and the configured OIDC providers', () => {
    expect(SignInMethodsDto.safeParse({ github: true, oidc: [{ id: 'okta', name: 'Okta' }] }).success).toBe(true);
    expect(SignInMethodsDto.safeParse({ github: false, oidc: [] }).success).toBe(true);
    expect(SignInMethodsDto.safeParse({ oidc: [] }).success).toBe(false);
  });
});
