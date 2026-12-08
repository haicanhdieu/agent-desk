import type { ProviderPackage } from '@agentdesk/plugin-sdk';
import { createBoardPart } from './board';
import { GithubClient } from './client';
import { createCodePart } from './code';
import { GithubConfigSchema, readGithubConfig } from './config';
import { createConnectPart } from './connect';
import { createDirectoryPart } from './directory';
import { githubManifest } from './manifest';
import { createWebhookPart } from './webhook';

export { githubManifest };
export { normalizeLinkedRefs, parseGithubRef } from './refs';

export const githubProvider: ProviderPackage = {
  manifest: githubManifest,
  config: GithubConfigSchema,
  create(deps) {
    const config = readGithubConfig(deps.config);
    const client = new GithubClient(deps, config);
    return {
      connect: createConnectPart(client),
      webhook: createWebhookPart(config.GITHUB_WEBHOOK_SECRET),
      code: createCodePart(deps, client),
      board: createBoardPart(deps, client),
      directory: createDirectoryPart(client),
    };
  },
};
