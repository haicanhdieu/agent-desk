import { fakeBoardProvider, fakeProvider } from '@agentdesk/plugin-fake';
import { githubProvider } from '@agentdesk/plugin-github';
import { gitlabProvider } from '@agentdesk/plugin-gitlab';
import type { ProviderPackage } from '@agentdesk/plugin-sdk';

/** The plugin packages this build ships. The only place in core that imports a `plugin-*` package. */
export const BUILTIN_PROVIDER_PACKAGES: readonly ProviderPackage[] = [
  githubProvider,
  gitlabProvider,
  fakeProvider,
  fakeBoardProvider,
];
