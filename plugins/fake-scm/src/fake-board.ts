import {
  PluginError,
  type ConnectionContext,
  type ProviderPackage,
  type ProviderRuntime,
  type WebhookPart,
} from '@agentdesk/plugin-sdk';
import { createBoardPart } from './board';
import { createBoardConnectPart } from './connect';
import { FakeConfigSchema, readFakeConfig } from './config';
import { createDirectoryPart } from './directory';
import { fakeBoardManifest as baseManifest } from './manifest';
import { sha1, FakeStore, type ManagedFailure, type ManagedOp } from './store';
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
        { key: 'apiSecret', label: 'API secret', type: 'secret' },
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

/** The provider tells hooks apart by the token that made them, as Trello does: the hash of the stored credential. */
function tokenOf(ctx: ConnectionContext): string {
  const key = ctx.credential.apiKey;
  if (!key) throw new PluginError('reauth');
  return sha1(key);
}

/** Managed webhooks of `fake-board`: list, create and remove, each only with the token that created the hook. */
function createBoardWebhookAdmin(store: FakeStore): NonNullable<ProviderRuntime['webhookAdmin']> {
  async function scripted(externalId: string, op: ManagedOp): Promise<void> {
    const failure: ManagedFailure | null = await store.managedFailure(externalId, op);
    if (failure === null) return;
    if (failure === 'webhook_unreachable') throw new PluginError('unavailable', { reason: 'webhook_unreachable' });
    throw new PluginError(failure);
  }
  return {
    async list(ctx, { url }) {
      await scripted(ctx.externalId, 'list');
      const token = tokenOf(ctx);
      return (await store.managedHooks(ctx.externalId))
        .filter((h) => h.token === token && h.url === url)
        .map((h) => ({ id: h.id, path: h.path }));
    },
    async create(ctx, { url, path }) {
      await scripted(ctx.externalId, 'create');
      return store.createManagedHook({ externalId: ctx.externalId, token: tokenOf(ctx), path, url });
    },
    async remove(ctx, { id }) {
      await scripted(ctx.externalId, 'remove');
      const removed = await store.removeManagedHook({ externalId: ctx.externalId, id, token: tokenOf(ctx) });
      if (!removed) throw new PluginError('not_found');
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
      webhookAdmin: createBoardWebhookAdmin(store),
      board: createBoardPart(store, { hostsPort: config.FAKE_HOSTS_PORT }),
      directory: createDirectoryPart(store),
    };
  },
};
