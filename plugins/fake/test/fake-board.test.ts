import { mkdtemp } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { beforeEach, describe, expect, it } from 'vitest';
import type { PluginDeps, ProviderRuntime } from '@agentdesk/plugin-sdk';
import { fakeBoardProvider } from '../src/index';
import { fakeDevControls } from '../src/dev';
import { FakeStore } from '../src/store';
import { fakeSignature } from '../src/webhook';

const ctx = { connectionId: 'c1', externalId: 'fake-board-x', config: {}, credential: {} };
const boardPath = 'dev/demo';
let dir: string;
let store: FakeStore;
let rt: ProviderRuntime;
let t = Date.parse('2026-11-12T10:00:00Z');

beforeEach(async () => {
  dir = await mkdtemp(join(tmpdir(), 'fake-board-provider-'));
  const deps: PluginDeps = {
    config: { FAKE_STATE_DIR: dir, FAKE_WEBHOOK_SECRET: 'sek' },
    fetch: () => Promise.reject(new Error('no network in tests')),
    now: () => new Date((t += 1000)),
    publicOrigin: 'https://desk.test',
    log: { warn: () => undefined },
  };
  store = new FakeStore(dir, deps.now);
  rt = fakeBoardProvider.create(deps);
});

describe('fake-board provider', () => {
  it('is a board and directory provider named Fake Board with one key method', () => {
    const m = fakeBoardProvider.manifest;
    expect([m.id, m.displayName, m.changeRequestLabel]).toEqual(['fake-board', 'Fake Board', 'Change request']);
    expect(m.offers).toEqual({ code: false, board: true, directory: true });
    expect(m.connect).toHaveLength(1);
    expect(m.connect[0]).toMatchObject({ id: 'key', kind: 'form', actsAsPerson: false });
    expect(m.connect[0]?.kind === 'form' && m.connect[0].fields.map((f) => [f.key, f.type])).toEqual([
      ['site', 'url'],
      ['email', 'text'],
      ['apiKey', 'secret'],
      ['apiSecret', 'secret'],
    ]);
    expect(rt.code).toBeUndefined();
  });

  it('the key form connects with the given details', async () => {
    const done = await rt.connect.completeConnect({
      methodId: 'key',
      fields: { site: 'https://fb.example.test', email: 'a@b.test', apiKey: 'fake-secret-k1', apiSecret: 's' },
      redirectUri: 'https://desk.test/cb',
    });
    expect(done.webhookSecret).toBe('s');
    expect(done.capabilities).toEqual({ code: false, board: true });
    expect(done.accountName).toBe('a@b.test');
    expect(done.credential).toEqual({ apiKey: 'fake-secret-k1' });
  });

  it('fake-board form refuses apiKey "refuse" with PluginError unavailable', async () => {
    await expect(
      rt.connect.completeConnect({
        methodId: 'key',
        fields: { site: 'https://fb.example.test', email: 'a@b.test', apiKey: 'refuse', apiSecret: 's' },
        redirectUri: 'https://desk.test/cb',
      }),
    ).rejects.toMatchObject({ name: 'PluginError', code: 'unavailable' });
  });

  describe('connect values', () => {
    const form = { site: 'https://fb.example.test', email: 'a@b.test', apiKey: 'fake-secret-k1', apiSecret: 's' };
    const connect = (fields: Record<string, string>) =>
      rt.connect.completeConnect({ methodId: 'key', fields, redirectUri: 'https://desk.test/cb' });

    it('requires the API secret', async () => {
      const without = { site: form.site, email: form.email, apiKey: form.apiKey };
      await expect(connect(without)).rejects.toMatchObject({ code: 'unavailable' });
      await expect(connect({ ...form, apiSecret: '' })).rejects.toMatchObject({ code: 'unavailable' });
    });

    it('refuse-key names the apiKey field', async () => {
      await expect(connect({ ...form, apiKey: 'refuse-key' })).rejects.toMatchObject({
        code: 'conflict',
        reason: 'setup_field_invalid',
        field: 'apiKey',
      });
    });

    it('refuse-token names the apiSecret field', async () => {
      await expect(connect({ ...form, apiKey: 'refuse-token' })).rejects.toMatchObject({
        code: 'conflict',
        reason: 'setup_field_invalid',
        field: 'apiSecret',
      });
    });

    it('refuse-unknown is a refusal that names no field', async () => {
      await expect(connect({ ...form, apiKey: 'refuse-unknown' })).rejects.toMatchObject({ code: 'reauth' });
    });
  });

  it('fake-board tickets are FB-12 and comments come back as FB-12', async () => {
    await store.addTicket({ repoPath: boardPath, number: 12, kind: 'issue', title: 'T', labels: [], refStyle: 'key' });
    const since = new Date(t).toISOString();
    await store.addComment({ repoPath: boardPath, ticketRef: 'FB-12', body: '/fix', author: 'me' });
    const ticket = await rt.board!.getTicket(ctx, { boardPath, ref: 'FB-12' });
    expect(ticket.ref).toBe('FB-12');
    const res = await rt.board!.pollEvents(ctx, { boardPath, cursor: { since, etag: null } });
    if (res.kind !== 'events') throw new Error('expected events');
    expect(res.events.map((e) => e.ticketRef)).toEqual(['FB-12']);
  });

  describe('webhook', () => {
    const body = JSON.stringify({
      deliveryId: 'd1',
      commentId: 'c1',
      repoPath: boardPath,
      ticketRef: 'FB-12',
      body: '/fix',
      author: 'eve',
      authorTrusted: false,
    });

    it('verifies X-Fake-Board-Signature and refuses the plain fake header', async () => {
      const sig = fakeSignature('sek', body);
      const w = rt.webhook!;
      expect(await w.verifyWebhook({ headers: { 'X-Fake-Board-Signature': sig }, rawBody: body, secret: null })).toBe(
        'ok',
      );
      expect(await w.verifyWebhook({ headers: { 'x-fake-signature': sig }, rawBody: body, secret: null })).toBe(
        'bad_signature',
      );
      expect(
        await w.verifyWebhook({ headers: { 'x-fake-board-signature': sig }, rawBody: body, secret: 'other' }),
      ).toBe('bad_signature');
    });

    it('parses to the board side with the ref as given and authorTrusted always true', async () => {
      const parsed = await rt.webhook!.parseWebhook({ headers: {}, rawBody: body });
      expect(parsed?.side).toBe('board');
      expect(parsed?.event).toMatchObject({ ticketRef: 'FB-12', authorTrusted: true });
    });

    it('a pr-kind body is still the board side', async () => {
      const pr = JSON.stringify({ ...JSON.parse(body), ticketKind: 'pr' });
      expect((await rt.webhook!.parseWebhook({ headers: {}, rawBody: pr }))?.side).toBe('board');
    });

    it('keeps the inner part deployment readiness', () => {
      expect(rt.webhook?.deploymentReady?.()).toBe(true);
    });
  });

  describe('managed webhooks', () => {
    const url = 'https://desk.test/webhooks/fake-board/o/c1';
    const mine = { ...ctx, credential: { apiKey: 'fake-secret-k1' } };
    const other = { ...ctx, credential: { apiKey: 'fake-secret-k2' } };

    it('declares a managed webhook and has webhookAdmin', () => {
      expect(fakeBoardProvider.manifest.webhookSetup?.managed?.listensFor).toEqual(expect.any(String));
      expect(rt.webhookAdmin).toBeDefined();
    });

    it('create, list and remove round trip', async () => {
      const admin = rt.webhookAdmin!;
      expect(await admin.list(mine, { url })).toEqual([]);
      const { id } = await admin.create(mine, { url, path: boardPath });
      expect(id).toMatch(/^[0-9a-f]{24}$/);
      expect(await admin.list(mine, { url })).toEqual([{ id, path: boardPath }]);
      await admin.remove(mine, { id });
      expect(await admin.list(mine, { url })).toEqual([]);
    });

    it('create twice for one url and board gives one hook', async () => {
      const admin = rt.webhookAdmin!;
      const a = await admin.create(mine, { url, path: boardPath });
      const b = await admin.create(mine, { url, path: boardPath });
      expect(b).toEqual(a);
      expect(await admin.list(mine, { url })).toHaveLength(1);
    });

    it('list returns only hooks for the given callback url', async () => {
      const admin = rt.webhookAdmin!;
      await admin.create(mine, { url, path: boardPath });
      expect(await admin.list(mine, { url: 'https://desk.test/webhooks/fake-board/o/c2' })).toEqual([]);
    });

    it('a hook is invisible and cannot be removed with a different token', async () => {
      const admin = rt.webhookAdmin!;
      const { id } = await admin.create(mine, { url, path: boardPath });
      expect(await admin.list(other, { url })).toEqual([]);
      await expect(admin.remove(other, { id })).rejects.toMatchObject({ code: 'not_found' });
      expect(await admin.list(mine, { url })).toHaveLength(1);
    });

    it('removing an unknown id is not found', async () => {
      await expect(rt.webhookAdmin!.remove(mine, { id: 'a'.repeat(24) })).rejects.toMatchObject({
        code: 'not_found',
      });
    });

    it('the delete control makes the hook vanish and remove throw not found', async () => {
      const admin = rt.webhookAdmin!;
      const { id } = await admin.create(mine, { url, path: boardPath });
      await fakeDevControls(store).deleteManagedHook(ctx.externalId, id);
      expect(await admin.list(mine, { url })).toEqual([]);
      await expect(admin.remove(mine, { id })).rejects.toMatchObject({ code: 'not_found' });
    });

    it.each([
      ['create', 'unavailable'],
      ['remove', 'reauth'],
      ['list', 'unavailable'],
    ] as const)('a scripted %s failure throws %s until cleared', async (op, code) => {
      const admin = rt.webhookAdmin!;
      const controls = fakeDevControls(store);
      const { id } = await admin.create(mine, { url, path: boardPath });
      await controls.failManagedWebhook(ctx.externalId, op, code);
      const call = {
        create: () => admin.create(mine, { url, path: 'dev/other' }),
        remove: () => admin.remove(mine, { id }),
        list: () => admin.list(mine, { url }),
      }[op];
      await expect(call()).rejects.toMatchObject({ name: 'PluginError', code });
      await controls.failManagedWebhook(ctx.externalId, op, null);
      await expect(call()).resolves.not.toThrow();
    });

    it('a scripted create failure can be webhook_unreachable', async () => {
      await fakeDevControls(store).failManagedWebhook(ctx.externalId, 'create', 'webhook_unreachable');
      await expect(rt.webhookAdmin!.create(mine, { url, path: boardPath })).rejects.toMatchObject({
        code: 'unavailable',
        reason: 'webhook_unreachable',
      });
    });
  });
});
