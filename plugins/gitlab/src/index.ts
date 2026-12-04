import type { ProviderPackage } from '@agentdesk/plugin-sdk';
import { createBoardPart } from './board';
import { GitlabClient } from './client';
import { GitlabConfigSchema, readGitlabConfig } from './config';
import { createConnectPart } from './connect';
import { createIdentityPart } from './identity';
import { gitlabManifest } from './manifest';
import { createWebhookPart } from './webhook';

export { gitlabManifest };
export { formatIssueRef, formatMergeRequestRef, parseIssueRef } from './refs';

/** The code part (`code`) is added by the GitLab code-host task; the manifest already offers it. */
import { createCodePart } from './code';
export const gitlabProvider: ProviderPackage = {
  manifest: gitlabManifest,
  config: GitlabConfigSchema,
  create(deps) {
    const client = new GitlabClient(deps, readGitlabConfig(deps.config));
    return {
      connect: createConnectPart(client),
      webhook: createWebhookPart(client),
      code: createCodePart(deps, client),
      board: createBoardPart(client),
      identity: createIdentityPart(client),
    };
  },
};
