import { notImplementedPackage, type ProviderPackage } from '@agentdesk/plugin-sdk';
import { createBoardPart } from './board';
import { createCodePart } from './code';
import { FakeConfigSchema, readFakeConfig } from './config';
import { fakeBoardManifest, fakeManifest } from './manifest';
import { FakeStore } from './store';
import { createWebhookPart } from './webhook';

export { fakeBoardManifest, fakeManifest };
export { FAKE_SIGNATURE_HEADER, fakeSignature } from './webhook';

/** The connect and identity parts are added by the fake connect task; connecting throws until then. */
export const fakeProvider: ProviderPackage = {
  manifest: fakeManifest,
  config: FakeConfigSchema,
  create(deps) {
    const config = readFakeConfig(deps.config);
    const store = new FakeStore(config.FAKE_STATE_DIR, deps.now);
    const notYet = (): never => {
      throw new Error('not implemented: replaced by Task 9');
    };
    return {
      connect: {
        startConnect: notYet,
        completeConnect: notYet,
        checkConnection: notYet,
      },
      webhook: createWebhookPart(config.FAKE_WEBHOOK_SECRET, deps.now),
      board: createBoardPart(store),
      code: createCodePart(store, deps),
    };
  },
};

/** Placeholder until the fake connect task replaces it. */
export const fakeBoardProvider = notImplementedPackage(fakeBoardManifest, 'Task 9');
