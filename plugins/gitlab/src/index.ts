import type { ProviderPackage } from '@agentdesk/plugin-sdk';
import { createBoardPart } from './board';
import { GitlabClient } from './client';
import { GitlabConfigSchema, readGitlabConfig } from './config';
import { createConnectPart } from './connect';
import { createDirectoryPart } from './directory';
import { gitlabManifest } from './manifest';
import { createWebhookPart } from './webhook';

export { gitlabManifest };
export { formatIssueRef, formatMergeRequestRef, parseIssueRef } from './refs';

import { createCodePart } from './code';
export const gitlabProvider: ProviderPackage = {
  manifest: gitlabManifest,
  config: GitlabConfigSchema,
  create(deps) {
    const client = new GitlabClient(deps, readGitlabConfig(deps.config));
    return {
      connect: createConnectPart(client, deps.now),
      webhook: createWebhookPart(client, deps.now),
      code: createCodePart(deps, client),
      board: createBoardPart(client),
      directory: createDirectoryPart(client),
    };
  },
};

export { gitlabLogin } from './login';
