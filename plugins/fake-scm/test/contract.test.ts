import { mkdtemp } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import type { PluginDeps } from '@agentdesk/plugin-sdk';
import { runContractChecks } from '@agentdesk/plugin-sdk/testkit';
import { FakeStore } from '../src/store';
import { fakeBoardProvider, fakeProvider } from '../src/index';
import { fakeSignature } from '../src/webhook';
import { fakeManifest } from '../src/manifest';

const SECRET = 'contract-secret';

async function setup() {
  const dir = await mkdtemp(join(tmpdir(), 'fake-contract-'));
  const deps: PluginDeps = {
    config: { FAKE_STATE_DIR: dir, FAKE_WEBHOOK_SECRET: SECRET },
    fetch: () => Promise.reject(new Error('no network in tests')),
    now: () => new Date('2026-11-12T10:00:00Z'),
    publicOrigin: 'https://desk.test',
    log: { warn: () => undefined },
  };
  const store = new FakeStore(dir, deps.now);
  await store.addTicket({ repoPath: 'dev/demo', number: 5, kind: 'issue', title: 'T', labels: [] });
  await store.addTicket({ repoPath: 'dev/demo', number: 6, kind: 'issue', title: 'K', labels: [], refStyle: 'key' });
  return deps;
}

const body = JSON.stringify({
  deliveryId: 'd1',
  commentId: 'c1',
  repoPath: 'dev/demo',
  ticketRef: '#5',
  body: '/fix',
  author: 'eve',
});

describe('fake plugins contract', () => {
  it('only the pasted token method is a person credential', () => {
    const flags = fakeManifest.connect.map((m) => [m.id, m.personCredential === true]);
    expect(flags).toEqual([
      ['app', false],
      ['token', true],
    ]);
  });

  it('runContractChecks passes for fakeProvider and fakeBoardProvider', async () => {
    const credential = { token: 'fake-secret-abc123' };
    const fakeDeps = await setup();
    const fakeStore = new FakeStore(String(fakeDeps.config.FAKE_STATE_DIR), fakeDeps.now);
    const fake = await runContractChecks({
      pkg: fakeProvider,
      deps: fakeDeps,
      fixtures: {
        connection: { connectionId: 'c1', externalId: 'fake-1', config: {}, credential },
        webhook: {
          headers: { 'x-fake-signature': fakeSignature(SECRET, body) },
          rawBody: body,
          secret: SECRET,
          expectSide: 'board',
          badHeaders: { 'x-fake-signature': '0'.repeat(64) },
        },
        webhookTarget: {
          path: 'dev/demo',
          url: 'https://desk.test/webhooks/fake/o/c1',
          secret: SECRET,
          countHooks: async () => (await fakeStore.hooks('fake-1')).length,
        },
        boardPath: 'dev/demo',
        ticketRef: '#5',
        repoPath: 'dev/demo',
        redirect: { methodId: 'app', setup: { appId: '971', privateKey: 'pem' }, account: '2' },
        form: { methodId: 'token', fields: { token: 'fake-secret-abc123' } },
        directory: { scope: '' },
      },
    });
    expect(fake.failures).toEqual([]);

    const fb = await runContractChecks({
      pkg: fakeBoardProvider,
      deps: await setup(),
      fixtures: {
        connection: {
          connectionId: 'c2',
          externalId: 'fake-board-x',
          config: {},
          credential: { apiKey: 'fake-secret-k1' },
        },
        webhook: {
          headers: { 'x-fake-board-signature': fakeSignature(SECRET, body) },
          rawBody: body,
          secret: SECRET,
          expectSide: 'board',
          badHeaders: { 'x-fake-board-signature': '0'.repeat(64) },
        },
        boardPath: 'dev/demo',
        ticketRef: 'FB-6',
        form: {
          methodId: 'key',
          fields: {
            site: 'https://fb.example.test',
            email: 'a@b.test',
            apiKey: 'fake-secret-k1',
            apiSecret: 'fake-secret-s1',
          },
        },
        directory: { scope: '' },
      },
    });
    expect(fb.failures).toEqual([]);
  });
});
