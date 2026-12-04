import type { ProviderPackage } from '@agentdesk/plugin-sdk';
import { createBoardPart } from './board';
import { GithubClient } from './client';
import { GithubConfigSchema, readGithubConfig } from './config';
import { createConnectPart } from './connect';
import { createIdentityPart } from './identity';
import { githubManifest } from './manifest';
import { createWebhookPart } from './webhook';

export { githubManifest };
export { normalizeLinkedRefs, parseGithubRef } from './refs';

/** The code part (`code`) is added by the GitHub code-host task; the manifest already offers it. */
export const githubProvider: ProviderPackage = {
  manifest: githubManifest,
  config: GithubConfigSchema,
  create(deps) {
    const config = readGithubConfig(deps.config);
    const client = new GithubClient(deps, config);
    return {
      connect: createConnectPart(client),
      webhook: createWebhookPart(config.GITHUB_WEBHOOK_SECRET),
      board: createBoardPart(deps, client),
      identity: createIdentityPart(client),
    };
  },
};
