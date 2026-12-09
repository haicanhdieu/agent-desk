import type { ProviderPackage, WebhookPart } from '@agentdesk/plugin-sdk';
import { createBoardPart } from './board';
import { createBoardConnectPart } from './connect';
import { FakeConfigSchema, readFakeConfig } from './config';
import { createIdentityPart } from './identity';
import { fakeBoardManifest as baseManifest } from './manifest';
import { FakeStore } from './store';
import { createWebhookPart, FAKE_SIGNATURE_HEADER } from './webhook';

export const FAKE_BOARD_SIGNATURE_HEADER = 'x-fake-board-signature';

export const fakeBoardManifest: ProviderPackage['manifest'] = {
  ...baseManifest,
  displayName: 'Fake Board',
  connect: [
    {
      id: 'key',
      label: 'Use an API key',
      description: 'Agent Desk acts with the key you paste.',
      kind: 'form',
      fields: [
        { key: 'site', label: 'Site', type: 'url', example: 'https://fake-board.example.test' },
        { key: 'email', label: 'Email', type: 'text' },
        { key: 'apiKey', label: 'API key', type: 'secret' },
      ],
      actsAsPerson: false,
    },
  ],
};

/** The fake webhook under the fake-board header; every author is trusted and every ticket is on the board side. */
function createBoardWebhookPart(defaultSecret: string, now: () => Date): WebhookPart {
  const inner = createWebhookPart(defaultSecret, now);
  return {
    ...inner,
    verifyWebhook(i) {
      const headers: Record<string, string> = {};
      for (const [k, v] of Object.entries(i.headers)) {
        if (k.toLowerCase() === FAKE_BOARD_SIGNATURE_HEADER) headers[FAKE_SIGNATURE_HEADER] = v;
      }
      return inner.verifyWebhook({ ...i, headers });
    },
    async parseWebhook(i) {
      const parsed = await inner.parseWebhook(i);
      if (!parsed) return null;
      return { side: 'board', event: { ...parsed.event, authorTrusted: true } };
    },
  };
}

export const fakeBoardProvider: ProviderPackage = {
  manifest: fakeBoardManifest,
  config: FakeConfigSchema,
  create(deps) {
    const config = readFakeConfig(deps.config);
    const store = new FakeStore(config.FAKE_STATE_DIR, deps.now);
    return {
      connect: createBoardConnectPart(store, deps),
      webhook: createBoardWebhookPart(config.FAKE_WEBHOOK_SECRET, deps.now),
      board: createBoardPart(store),
      identity: createIdentityPart(fakeBoardManifest.id, deps),
    };
  },
};
