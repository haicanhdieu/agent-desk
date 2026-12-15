import type { ProviderPackage } from '@agentdesk/plugin-sdk';
import { createBoardPart } from './board';
import { JiraClient } from './client';
import { JiraConfigSchema, readJiraConfig } from './config';
import { createConnectPart } from './connect';
import { createDirectoryPart } from './directory';
import { jiraManifest } from './manifest';
import { createWebhookPart } from './webhook';

export { jiraManifest };

export const jiraProvider: ProviderPackage = {
  manifest: jiraManifest,
  config: JiraConfigSchema,
  create(deps) {
    const client = new JiraClient(deps, readJiraConfig(deps.config));
    return {
      connect: createConnectPart(client),
      webhook: createWebhookPart(),
      board: createBoardPart(client),
      directory: createDirectoryPart(client),
    };
  },
};
