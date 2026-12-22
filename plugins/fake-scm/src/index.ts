import type { ProviderPackage } from '@agentdesk/plugin-sdk';
import { createBoardPart } from './board';
import { createCodePart } from './code';
import { FakeConfigSchema, readFakeConfig } from './config';
import { createConnectPart } from './connect';
import { createDirectoryPart } from './directory';
import { fakeManifest } from './manifest';
import { FakeStore } from './store';
import { createWebhookPart } from './webhook';

export { fakeManifest };
export { fakeBoardManifest, fakeBoardProvider, FAKE_BOARD_SIGNATURE_HEADER } from './fake-board';
export { FAKE_SIGNATURE_HEADER, fakeSignature } from './webhook';

export const fakeProvider: ProviderPackage = {
  manifest: fakeManifest,
  config: FakeConfigSchema,
  create(deps) {
    const config = readFakeConfig(deps.config);
    const store = new FakeStore(config.FAKE_STATE_DIR, deps.now);
    return {
      connect: createConnectPart(store, deps),
      webhook: createWebhookPart(config.FAKE_WEBHOOK_SECRET, deps.now),
      board: createBoardPart(store, { includeChangeRequests: true, hostsPort: config.FAKE_HOSTS_PORT }),
      code: createCodePart(store, deps, { hostsPort: config.FAKE_HOSTS_PORT }),
      directory: createDirectoryPart(store),
    };
  },
};
