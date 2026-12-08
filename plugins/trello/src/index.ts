import type { ProviderPackage } from '@agentdesk/plugin-sdk';
import { createBoardPart } from './board';
import { TrelloClient } from './client';
import { TrelloConfigSchema, readTrelloConfig } from './config';
import { createConnectPart } from './connect';
import { createDirectoryPart } from './directory';
import { trelloManifest } from './manifest';
import { createWebhookPart } from './webhook';

export { trelloManifest };

export const trelloProvider: ProviderPackage = {
  manifest: trelloManifest,
  config: TrelloConfigSchema,
  create(deps) {
    const client = new TrelloClient(deps, readTrelloConfig(deps.config));
    return {
      connect: createConnectPart(client),
      webhook: createWebhookPart(client),
      board: createBoardPart(client),
      directory: createDirectoryPart(client),
    };
  },
};
