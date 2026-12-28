import { mkdtemp } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { beforeEach, describe, expect, it } from 'vitest';
import { PluginError, type ConnectionContext, type PluginDeps, type ProviderRuntime } from '@agentdesk/plugin-sdk';
import { createBoardConnectPart } from '../src/connect';
import { fakeDevControls } from '../src/dev';
import { fakeProvider } from '../src/index';
import { FakeStore } from '../src/store';

let dir: string;
let rt: ProviderRuntime;

function depsFor(stateDir: string): PluginDeps {
  return {
    config: { FAKE_STATE_DIR: stateDir },
    fetch: () => Promise.reject(new Error('no network in tests')),
    now: () => new Date('2026-11-12T10:00:00Z'),
    publicOrigin: 'https://desk.test',
    log: { warn: () => undefined },
  };
}

beforeEach(async () => {
  dir = await mkdtemp(join(tmpdir(), 'fake-connect-'));
  rt = fakeProvider.create(depsFor(dir));
});

describe('fake webhookSetup', () => {
  it('declares its events and a signing secret', () => {
    expect(fakeProvider.manifest.webhookSetup).toEqual({
      values: [{ label: 'Events to subscribe to', value: 'Fake comments' }],
      usesSecret: true,
    });
  });
});

describe('fake connect', () => {
  it('declares the app and token ways, none acting as a person', () => {
    expect(fakeProvider.manifest.connect.map((m) => [m.id, m.kind, m.actsAsPerson])).toEqual([
      ['app', 'redirect', false],
      ['token', 'form', false],
    ]);
  });

  it('fake connect token stores the token as credential and returns method token', async () => {
    const done = await rt.connect.completeConnect({
      methodId: 'token',
      fields: { token: 'fake-secret-abc' },
      redirectUri: 'https://desk.test/cb',
    });
    expect(done.credential).toEqual({ token: 'fake-secret-abc' });
    expect(done.actingAs).toBeNull();
    expect(done.capabilities).toEqual({ code: true, board: true });
  });

  it('fake connect token without a token is unavailable', async () => {
    await expect(
      rt.connect.completeConnect({ methodId: 'token', fields: {}, redirectUri: 'https://desk.test/cb' }),
    ).rejects.toMatchObject({ code: 'unavailable' });
  });

  it('fake connect has no person way: it is unavailable', async () => {
    await expect(
      rt.connect.completeConnect({ methodId: 'person', params: { account: '2' }, redirectUri: 'https://desk.test/cb' }),
    ).rejects.toMatchObject({ code: 'unavailable' });
    await expect(
      rt.connect.startConnect({ methodId: 'person', state: 's', redirectUri: 'https://desk.test/cb' }),
    ).rejects.toMatchObject({ code: 'unavailable' });
  });

  it('fake connect app with an account number gives that numbered install', async () => {
    const done = await rt.connect.completeConnect({
      methodId: 'app',
      params: { account: '2' },
      redirectUri: 'https://desk.test/cb',
    });
    expect(done.externalId).toBe('fake-2');
    expect(done.actingAs).toBeNull();
  });

  it('fake connect app has no acting person', async () => {
    const done = await rt.connect.completeConnect({ methodId: 'app', redirectUri: 'https://desk.test/cb' });
    expect(done.actingAs).toBeNull();
    expect(done.externalId).toBe('fake-1');
  });

  it('an unknown method is unavailable', async () => {
    await expect(
      rt.connect.completeConnect({ methodId: 'nope', redirectUri: 'https://desk.test/cb' }),
    ).rejects.toBeInstanceOf(PluginError);
  });

  it('the redirect goes to the dev authorize page with kind, state and account', async () => {
    const { url } = await rt.connect.startConnect({
      methodId: 'app',
      state: 's-1',
      redirectUri: 'https://desk.test/cb',
    });
    const u = new URL(url);
    expect(`${u.origin}${u.pathname}`).toBe('https://desk.test/dev/fake/authorize');
    expect(u.searchParams.get('kind')).toBe('connect');
    expect(u.searchParams.get('state')).toBe('s-1');
    expect(u.searchParams.get('account')).toBe('1');
  });

  it('setup values come back as config, credential identity and display values', async () => {
    const done = await rt.connect.completeConnect({
      methodId: 'app',
      params: { account: '2' },
      redirectUri: 'https://desk.test/cb',
      setup: { appId: '12345', privateKey: 'pem', webhookSecret: 'a-webhook-secret-123' },
    });
    expect(done.config).toEqual({ appId: '12345' });
    expect(done.credential).toMatchObject({ identity: 'app-12345' });
    expect(done.displayValues).toEqual([{ label: 'App ID', value: '12345' }]);
    expect(done.webhookSecret).toBeUndefined();
    expect(JSON.stringify(done)).not.toContain('a-webhook-secret-123');
    expect(JSON.stringify(done.displayValues)).not.toContain('pem');
  });

  it('an App id that starts with 99 is never sent back: only the lookup finds its installs', async () => {
    const setup = { appId: '991', privateKey: 'pem' };
    const started = await rt.connect.startConnect({
      methodId: 'app',
      state: 's-1',
      redirectUri: 'https://desk.test/cb',
      setup,
    });
    expect(started).toEqual({ url: 'https://desk.test/dev/fake/install?app=991&state=s-1', lookup: true });
    expect(await rt.connect.lookupConnect?.({ methodId: 'app', setup })).toEqual({ accounts: [], approval: false });

    const controls = fakeDevControls(new FakeStore(dir));
    await controls.installApp('991', '2');
    await controls.installApp('991');
    await controls.installApp('991', '2');
    expect(await rt.connect.lookupConnect?.({ methodId: 'app', setup })).toEqual({
      accounts: [
        { id: '2', name: 'Fake account 2' },
        { id: '1', name: 'Fake account 1' },
      ],
    });
    expect(await rt.connect.lookupConnect?.({ methodId: 'app', setup: { appId: '992' } })).toEqual({
      accounts: [],
      approval: false,
    });
    const done = await rt.connect.completeConnect({
      methodId: 'app',
      account: '2',
      setup,
      redirectUri: 'https://desk.test/cb',
    });
    expect(done).toMatchObject({ externalId: 'fake-2', config: { appId: '991' } });
  });

  it('an App id that starts with 97 asks for a confirmation, and only its return completes', async () => {
    const setup = { appId: '971', privateKey: 'pem' };
    const redirectUri = 'https://desk.test/cb';
    const confirm = await rt.connect.confirmConnect?.({
      methodId: 'app',
      state: 's-1',
      redirectUri,
      setup,
      account: '2',
    });
    expect(confirm?.account).toBe('2');
    await expect(
      rt.connect.completeConnect({ methodId: 'app', account: '2', setup, redirectUri }),
    ).rejects.toMatchObject({ code: 'conflict', reason: 'confirmation_required' });
    const page = new URL(confirm?.url ?? '');
    const back = new URL(fakeDevControls(new FakeStore(dir)).authorizeRedirect(Object.fromEntries(page.searchParams)));
    const done = await rt.connect.completeConnect({
      methodId: 'app',
      params: Object.fromEntries(back.searchParams),
      setup,
      redirectUri,
    });
    expect(done.externalId).toBe('fake-2');
  });

  it('an App id that starts with 96 waits for an owner to approve the install', async () => {
    const setup = { appId: '961', privateKey: 'pem' };
    const controls = fakeDevControls(new FakeStore(dir));
    expect(await controls.installApp('961', '2')).toBe('requested');
    expect(await rt.connect.lookupConnect?.({ methodId: 'app', setup })).toEqual({ accounts: [], approval: true });
    await expect(
      rt.connect.completeConnect({
        methodId: 'app',
        params: { setup_action: 'request' },
        setup,
        redirectUri: 'https://desk.test/cb',
      }),
    ).rejects.toMatchObject({ reason: 'approval_pending' });
    await controls.approveApp('961', '2');
    expect(await rt.connect.lookupConnect?.({ methodId: 'app', setup })).toEqual({
      accounts: [{ id: '2', name: 'Fake account 2' }],
    });
  });

  it('startConnect with a non-digit appId fails on field appId', async () => {
    await expect(
      rt.connect.startConnect({
        methodId: 'app',
        state: 's',
        redirectUri: 'https://desk.test/cb',
        setup: { appId: 'abc', privateKey: 'pem' },
      }),
    ).rejects.toMatchObject({ code: 'conflict', reason: 'setup_field_invalid', field: 'appId' });
  });

  it('the app method declares the appId and privateKey setup fields', () => {
    const app = fakeProvider.manifest.connect.find((m) => m.id === 'app');
    expect(app?.kind === 'redirect' ? app.setup?.map((f) => [f.key, f.type]) : null).toEqual([
      ['appId', 'text'],
      ['privateKey', 'secret-file'],
    ]);
  });

  it('a form method has no redirect', async () => {
    await expect(
      rt.connect.startConnect({ methodId: 'token', state: 's', redirectUri: 'https://desk.test/cb' }),
    ).rejects.toMatchObject({ code: 'unavailable' });
  });
});

describe('fake registerWebhookTarget', () => {
  const input = { url: 'https://desk.test/webhooks/fake/o/c1', secret: 's3cret', path: 'dev/demo' };
  const ctx = { connectionId: 'c1', externalId: 'fake-1', config: {}, credential: { token: 'fake-secret-app1' } };
  const register = () => {
    if (!rt.connect.registerWebhookTarget) throw new Error('registerWebhookTarget missing');
    return rt.connect.registerWebhookTarget(ctx, input);
  };
  const store = () => new FakeStore(dir, () => new Date('2026-11-12T10:00:00Z'));

  it('the default outcome registers and records one hook', async () => {
    expect(await register()).toEqual({ status: 'registered', scope: 'target' });
    expect(await store().hooks('fake-1')).toEqual([{ path: 'dev/demo', url: input.url }]);
  });

  it('a pre-existing hook for the url is reused', async () => {
    await store().recordHook({ externalId: 'fake-1', path: 'dev/demo', url: input.url });
    await register();
    await register();
    expect(await store().hooks('fake-1')).toHaveLength(1);
  });

  it('skipped:secret_missing:connection returns scope connection and records nothing', async () => {
    await store().setWebhookOutcome('fake-1', { outcome: 'skipped:secret_missing:connection' });
    expect(await register()).toEqual({ status: 'skipped', reason: 'secret_missing', scope: 'connection' });
    expect(await store().hooks('fake-1')).toEqual([]);
  });

  it('failed:unavailable throws PluginError unavailable', async () => {
    await store().setWebhookOutcome('fake-1', { outcome: 'failed:unavailable' });
    await expect(register()).rejects.toMatchObject({ code: 'unavailable' });
  });

  it('rate_limited:60 throws rate_limited with its reset time', async () => {
    await store().setWebhookOutcome('fake-1', { outcome: 'rate_limited:60' });
    const err: unknown = await register().catch((e: unknown) => e);
    expect(err).toBeInstanceOf(PluginError);
    expect(err).toMatchObject({ code: 'rate_limited', retryAfter: '2026-11-12T10:01:00.000Z' });
  });

  it('the dev controls script an outcome and list the hooks', async () => {
    const dev = fakeDevControls(store());
    await dev.setWebhookOutcome('fake-1', { path: 'dev/demo', outcome: 'skipped:no_permission' });
    expect(await register()).toEqual({ status: 'skipped', reason: 'no_permission', scope: 'target' });
    await dev.setWebhookOutcome('fake-1', { path: 'dev/demo', outcome: 'registered' });
    await register();
    expect(await dev.hooks('fake-1')).toEqual([{ path: 'dev/demo', url: input.url }]);
  });

  it('deploymentReady is false without FAKE_WEBHOOK_SECRET and true with it', () => {
    expect(rt.webhook?.deploymentReady?.()).toBe(true); // the default secret is dev
    const off = fakeProvider.create({ ...depsFor(dir), config: { FAKE_STATE_DIR: dir, FAKE_WEBHOOK_SECRET: '' } });
    expect(off.webhook?.deploymentReady?.()).toBe(false);
  });

  it('the manifest carries the webhook tip and an https docs link', () => {
    expect(fakeProvider.manifest.webhookTip).toBe(
      'Test provider: webhooks work when the deployment sets FAKE_WEBHOOK_SECRET.',
    );
    expect(fakeProvider.manifest.docsUrl?.startsWith('https://')).toBe(true);
  });
});

describe('fake board registerWebhookTarget', () => {
  const input = { url: 'https://desk.test/webhooks/fake-board/o/c1', secret: 's3cret', path: 'board/demo' };
  const ctx = { connectionId: 'c1', externalId: 'fake-board-1', config: {}, credential: { apiKey: 'k' } };
  const now = () => new Date('2026-11-12T10:00:00Z');
  const store = () => new FakeStore(dir, now);
  const register = () => {
    const part = createBoardConnectPart(store(), { now });
    if (!part.registerWebhookTarget) throw new Error('registerWebhookTarget missing');
    return part.registerWebhookTarget(ctx, input);
  };

  it('the default outcome registers and records one hook', async () => {
    expect(await register()).toEqual({ status: 'registered', scope: 'target' });
    expect(await store().hooks('fake-board-1')).toEqual([{ path: 'board/demo', url: input.url }]);
  });

  it('a scripted skip returns its scope and records nothing', async () => {
    await store().setWebhookOutcome('fake-board-1', { outcome: 'skipped:secret_missing:connection' });
    expect(await register()).toEqual({ status: 'skipped', reason: 'secret_missing', scope: 'connection' });
    expect(await store().hooks('fake-board-1')).toEqual([]);
  });

  it('rate_limited:60 throws rate_limited with its reset time', async () => {
    await store().setWebhookOutcome('fake-board-1', { outcome: 'rate_limited:60' });
    await expect(register()).rejects.toMatchObject({ code: 'rate_limited', retryAfter: '2026-11-12T10:01:00.000Z' });
  });
});

describe('fake confirmMethod', () => {
  const ctx = (externalId: string, token?: string): ConnectionContext => ({
    connectionId: 'c1',
    externalId,
    config: {},
    credential: token === undefined ? {} : { token },
  });

  it('confirms app for the stored app credential and token for the stored pasted token', async () => {
    const app = await rt.connect.completeConnect({ methodId: 'app', params: { account: '2' }, redirectUri: 'x' });
    const tok = await rt.connect.completeConnect({ methodId: 'token', fields: { token: 'abc' }, redirectUri: 'x' });
    expect(await rt.connect.confirmMethod?.(ctx(app.externalId, app.credential.token), 'app')).toBe(true);
    expect(await rt.connect.confirmMethod?.(ctx(tok.externalId, tok.credential.token), 'token')).toBe(true);
  });

  it('refuses a method the stored credential does not match', async () => {
    const app = await rt.connect.completeConnect({ methodId: 'app', redirectUri: 'x' });
    expect(await rt.connect.confirmMethod?.(ctx(app.externalId, app.credential.token), 'token')).toBe(false);
    expect(await rt.connect.confirmMethod?.(ctx('fake-1', 'other'), 'app')).toBe(false);
    expect(await rt.connect.confirmMethod?.(ctx('fake-token-00000000', 'abc'), 'token')).toBe(false);
    expect(await rt.connect.confirmMethod?.(ctx('fake-1', 'fake-secret-app1'), 'nope')).toBe(false);
  });
});

describe('fake dev controls', () => {
  it('dev revoke then restore flips checkConnection between reauth and ok', async () => {
    const dev = fakeDevControls(new FakeStore(dir));
    const ctx = { connectionId: 'c1', externalId: 'fake-1', config: {}, credential: {} };
    expect(await rt.connect.checkConnection(ctx)).toBe('ok');
    await dev.revoke('fake-1');
    expect(await rt.connect.checkConnection(ctx)).toBe('reauth');
    await dev.restore('fake-1');
    expect(await rt.connect.checkConnection(ctx)).toBe('ok');
  });

  it('addTicket, addComment and posted work on the shared store', async () => {
    const store = new FakeStore(dir);
    const dev = fakeDevControls(store);
    await dev.addTicket({ repoPath: 'dev/demo', number: 3, kind: 'issue', title: 'T', labels: [] });
    const c = await dev.addComment({
      repoPath: 'dev/demo',
      ticketRef: '#3',
      body: '/fix',
      author: 'eve',
      trusted: false,
    });
    expect(c.trusted).toBe(false);
    expect(await dev.posted()).toEqual([]);
    await store.postBotComment('dev/demo', '#3', 'hi');
    expect((await dev.posted()).map((p) => p.body)).toEqual(['hi']);
  });

  it('authorizeRedirect sends the state and account back to the redirect uri', () => {
    const dev = fakeDevControls(new FakeStore(dir));
    const url = dev.authorizeRedirect({
      kind: 'connect',
      state: 's-9',
      account: '2',
      redirect_uri: 'https://desk.test/cb',
    });
    const u = new URL(url);
    expect(`${u.origin}${u.pathname}`).toBe('https://desk.test/cb');
    expect(u.searchParams.get('state')).toBe('s-9');
    expect(u.searchParams.get('account')).toBe('2');
  });

  it('authorizeRedirect refuses a missing state or redirect uri', () => {
    const dev = fakeDevControls(new FakeStore(dir));
    expect(() => dev.authorizeRedirect({ kind: 'link', redirect_uri: 'https://desk.test/cb' })).toThrow();
    expect(() => dev.authorizeRedirect({ kind: 'link', state: 's' })).toThrow();
  });
});
