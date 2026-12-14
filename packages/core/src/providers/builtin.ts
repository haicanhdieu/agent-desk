import { fakeBoardProvider, fakeProvider } from '@agentdesk/plugin-fake';
import { githubLogin, githubProvider } from '@agentdesk/plugin-github';
import { gitlabLogin, gitlabProvider } from '@agentdesk/plugin-gitlab';
import { googleLogin } from '@agentdesk/plugin-google';
import { jiraProvider } from '@agentdesk/plugin-jira';
import { keycloakLogin } from '@agentdesk/plugin-keycloak';
import { oidcLogin, oidcLoginAllowingHttp } from '@agentdesk/plugin-oidc';
import type { LoginPackage, ProviderPackage } from '@agentdesk/plugin-sdk';
import { trelloProvider } from '@agentdesk/plugin-trello';

/** The plugin packages this build ships. The only place in core that imports a `plugin-*` package. */
export const BUILTIN_PROVIDER_PACKAGES: readonly ProviderPackage[] = [
  githubProvider,
  gitlabProvider,
  jiraProvider,
  trelloProvider,
  fakeProvider,
  fakeBoardProvider,
];

/** The login plugin packages this build ships: one per kind of sign-in a platform admin can add. */
export const BUILTIN_LOGIN_PACKAGES: readonly LoginPackage[] = [
  githubLogin,
  gitlabLogin,
  googleLogin,
  keycloakLogin,
  oidcLogin,
];

/** The shipped login packages; with `allowHttpIssuer` (dev login only) the OIDC one also accepts an http issuer. */
export function builtinLoginPackages(opts: { allowHttpIssuer: boolean }): readonly LoginPackage[] {
  return opts.allowHttpIssuer
    ? BUILTIN_LOGIN_PACKAGES.map((pkg) => (pkg === oidcLogin ? oidcLoginAllowingHttp : pkg))
    : BUILTIN_LOGIN_PACKAGES;
}
