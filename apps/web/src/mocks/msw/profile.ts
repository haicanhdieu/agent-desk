import type { LinkedAccountsDto, SignInMethodsDto, LinkStartResponse } from '@agentdesk/contracts';
import { linkedAccountFixtures } from '../dto/linkedAccounts';
import { signInMethodsGithubOnly, signInMethodsSeveral } from '../dto/signInMethods';
import { mockDb } from './db';
import { invalid, notFound } from './http';

// The Profile page's data in the mock API: the linked accounts behind `GET /api/me/linked-accounts` (link and unlink),
// the sign-in methods the sign-in page offers behind `GET /api/auth-methods`, and the better-auth account routes the
// page's sign-in methods use. A reset restores the fixtures.

/** How a link attempt ends: a new account is linked, or the account is one the person already linked. */
export type LinkMode = 'linked' | 'already_yours';

interface ProfileState {
  groups: LinkedAccountsDto;
  /** The projects each provider is needed by; shown only while the person has no account there. */
  needed: Map<string, LinkedAccountsDto[number]['neededBy']>;
  linkMode: LinkMode;
  authMethods: SignInMethodsDto;
  /** better-auth provider ids the person signs in with. */
  signInProviders: string[];
}

function seed(): ProfileState {
  const groups = structuredClone(linkedAccountFixtures);
  return {
    groups: groups.map((g) => ({ ...g, neededBy: [] })),
    needed: new Map(groups.map((g) => [g.provider, g.neededBy] as const)),
    linkMode: 'linked',
    authMethods: signInMethodsGithubOnly,
    signInProviders: ['github'],
  };
}

let state = seed();
mockDb.onReset(() => {
  state = seed();
});

/** `GET /api/me/linked-accounts`: every provider's accounts; `neededBy` only for a provider with no account. */
export function listLinkedAccounts(): LinkedAccountsDto {
  return state.groups.map((g) => ({
    ...g,
    neededBy: g.accounts.length === 0 ? (state.needed.get(g.provider) ?? []) : [],
  }));
}

/**
 * `POST /api/me/linked-accounts/:provider/start`: the provider's proof is skipped; the answer is the Profile address the
 * provider would send the person back to. A new account is linked now (`link=linked`), or, in the `already_yours`
 * scenario, none is and the return names the first one (`link=already_yours`).
 */
export function startLink(providerId: string): LinkStartResponse {
  const group = state.groups.find((g) => g.provider === providerId);
  if (!group) throw invalid('/provider', `${providerId} has no accounts to link.`);
  if (state.linkMode === 'already_yours') {
    const login = group.accounts[0]?.login ?? `${providerId}-account`;
    return { url: `/profile?link=already_yours&login=${encodeURIComponent(login)}` };
  }
  const login = `${providerId}-account-${group.accounts.length + 1}`;
  group.accounts.push({ id: mockDb.nextId(), login, linkedAt: new Date().toISOString() });
  return { url: `/profile?link=linked&login=${encodeURIComponent(login)}` };
}

/** `DELETE /api/me/linked-accounts/:linkedAccountId`: the account is gone; the person's other accounts stay. */
export function unlinkAccount(linkedAccountId: string): void {
  const group = state.groups.find((g) => g.accounts.some((a) => a.id === linkedAccountId));
  if (!group) throw notFound('Linked account');
  group.accounts = group.accounts.filter((a) => a.id !== linkedAccountId);
}

/**
 * The Profile and sign-in scenarios: `profile-empty` (no installed provider has identity, so there is nothing to link),
 * `profile-link-already-yours` (a link attempt returns an account the person already linked), `sign-in-no-oidc`
 * (GitHub only) and `sign-in-several-oidc` (GitHub plus Acme SSO).
 */
export type ProfileScenario =
  'profile-empty' | 'profile-link-already-yours' | 'sign-in-no-oidc' | 'sign-in-several-oidc';

/** sessionStorage key the mocked e2e specs seed before the first load to pick a `ProfileScenario`. */
export const PROFILE_SCENARIO_KEY = 'agentdesk.mock.profile';

const PROFILE_SCENARIOS: readonly string[] = [
  'profile-empty',
  'profile-link-already-yours',
  'sign-in-no-oidc',
  'sign-in-several-oidc',
] satisfies ProfileScenario[];

/** Reads a stored scenario name; anything else is not a scenario. */
export function parseProfileScenario(raw: string | null): ProfileScenario | undefined {
  return PROFILE_SCENARIOS.find((s): s is ProfileScenario => s === raw);
}

/** Seeds the store for a scenario; a reset undoes it. */
export function applyProfileScenario(name: ProfileScenario): void {
  if (name === 'profile-empty') state.groups = [];
  else if (name === 'profile-link-already-yours') state.linkMode = 'already_yours';
  else state.authMethods = name === 'sign-in-no-oidc' ? signInMethodsGithubOnly : signInMethodsSeveral;
}

/** `GET /api/auth-methods`: what the sign-in page offers; public. */
export function signInMethods(): SignInMethodsDto {
  return state.authMethods;
}

/** The providers a person could add as a sign-in method: GitHub and every configured OIDC provider. */
const offeredProviders = (): string[] => [
  ...(state.authMethods.github ? ['github'] : []),
  ...state.authMethods.oidc.map((m) => m.id),
];

/** better-auth `GET /list-accounts`: one entry per sign-in method the person has added. */
export function listAuthAccounts() {
  const at = new Date().toISOString();
  return state.signInProviders.map((providerId) => ({
    id: `auth-account-${providerId}`,
    providerId,
    accountId: `${providerId}-subject`,
    userId: mockDb.currentUser()?.id ?? 'user-alice',
    scopes: [] as string[],
    createdAt: at,
    updatedAt: at,
  }));
}

/** better-auth link (`link-social`, `oauth2/link`): the provider's proof is skipped; the method is added now. */
export function addSignInMethod(providerId: string): boolean {
  if (!offeredProviders().includes(providerId)) return false;
  if (!state.signInProviders.includes(providerId)) state.signInProviders.push(providerId);
  return true;
}

/** better-auth `unlink-account`: refused for the last method, like the real route. */
export function removeSignInMethod(providerId: string): 'removed' | 'last' | 'unknown' {
  if (!state.signInProviders.includes(providerId)) return 'unknown';
  if (state.signInProviders.length === 1) return 'last';
  state.signInProviders = state.signInProviders.filter((p) => p !== providerId);
  return 'removed';
}
