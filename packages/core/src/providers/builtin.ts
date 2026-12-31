import { claudeAgent } from '@agentdesk/plugin-claude-agent';
import { codexAgent } from '@agentdesk/plugin-codex-agent';
import { fakeBoardProvider, fakeProvider } from '@agentdesk/plugin-fake-scm';
import { geminiCliAgent } from '@agentdesk/plugin-gemini-cli-agent';
import { githubCopilotCliAgent } from '@agentdesk/plugin-github-copilot-cli-agent';
import { githubProvider } from '@agentdesk/plugin-github-scm';
import { githubLogin } from '@agentdesk/plugin-github-login';
import { gitlabProvider } from '@agentdesk/plugin-gitlab-scm';
import { gitlabLogin } from '@agentdesk/plugin-gitlab-login';
import { googleLogin } from '@agentdesk/plugin-google-login';
import { jiraProvider } from '@agentdesk/plugin-jira-tracker';
import { keycloakLogin } from '@agentdesk/plugin-keycloak-login';
import { oidcLogin } from '@agentdesk/plugin-oidc-login';
import { opencodeAgent } from '@agentdesk/plugin-opencode-agent';
import type { AgentPackage, LoginPackage, ProviderPackage } from '@agentdesk/plugin-sdk';
import { trelloProvider } from '@agentdesk/plugin-trello-tracker';

/** The plugin packages this build ships. The only place in core that imports a `plugin-*` package. */
export const BUILTIN_PROVIDER_PACKAGES: readonly ProviderPackage[] = [
  githubProvider,
  gitlabProvider,
  jiraProvider,
  trelloProvider,
  fakeProvider,
  fakeBoardProvider,
];

/** The agent plugin packages this build ships. */
export const BUILTIN_AGENT_PACKAGES: readonly AgentPackage[] = [
  claudeAgent,
  codexAgent,
  opencodeAgent,
  geminiCliAgent,
  githubCopilotCliAgent,
];

/** The distinct price catalog providers the agent manifests name. */
export function pricingProviders(packages: readonly AgentPackage[] = BUILTIN_AGENT_PACKAGES): string[] {
  return [...new Set(packages.flatMap((p) => p.manifest.pricing?.provider ?? []))];
}

/** The login plugin packages this build ships: one per kind of sign-in a platform admin can add. */
export const BUILTIN_LOGIN_PACKAGES: readonly LoginPackage[] = [
  githubLogin,
  gitlabLogin,
  googleLogin,
  keycloakLogin,
  oidcLogin,
];

/** The login plugin the dev issuer (`/dev/oidc`) signs in through. */
export const DEV_ISSUER_LOGIN_PLUGIN_ID: string = oidcLogin.manifest.id;
