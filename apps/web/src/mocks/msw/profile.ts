import type { SignInMethodsDto } from '@agentdesk/contracts';
import { signInMethodsGithubOnly, signInMethodsSeveral } from '../dto/signInMethods';
import { mockDb } from './db';

// The Profile page's data in the mock API: the sign-in methods the sign-in page offers behind `GET /api/auth-methods`,
// and the better-auth account routes the page's sign-in methods use. A reset restores the fixtures.

interface ProfileState {
  authMethods: SignInMethodsDto;
  /** better-auth provider ids the person signs in with. */
  signInProviders: string[];
}

function seed(): ProfileState {
  return {
    authMethods: signInMethodsGithubOnly,
    signInProviders: ['github'],
  };
}

let state = seed();
mockDb.onReset(() => {
  state = seed();
});

/** The sign-in scenarios: `sign-in-no-oidc` (GitHub only) and `sign-in-several-oidc` (GitHub plus Acme SSO). */
export type ProfileScenario = 'sign-in-no-oidc' | 'sign-in-several-oidc';

/** sessionStorage key the mocked e2e specs seed before the first load to pick a `ProfileScenario`. */
export const PROFILE_SCENARIO_KEY = 'agentdesk.mock.profile';

const PROFILE_SCENARIOS: readonly string[] = ['sign-in-no-oidc', 'sign-in-several-oidc'] satisfies ProfileScenario[];

/** Reads a stored scenario name; anything else is not a scenario. */
export function parseProfileScenario(raw: string | null): ProfileScenario | undefined {
  return PROFILE_SCENARIOS.find((s): s is ProfileScenario => s === raw);
}

/** Seeds the store for a scenario; a reset undoes it. */
export function applyProfileScenario(name: ProfileScenario): void {
  state.authMethods = name === 'sign-in-no-oidc' ? signInMethodsGithubOnly : signInMethodsSeveral;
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

/** better-auth link (`link-social`): the provider's proof is skipped; the method is added now. */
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
