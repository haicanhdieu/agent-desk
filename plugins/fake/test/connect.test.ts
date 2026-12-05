import { mkdtemp } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { beforeEach, describe, expect, it } from 'vitest';
import { PluginError, type PluginDeps, type ProviderRuntime } from '@agentdesk/plugin-sdk';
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

describe('fake connect', () => {
  it('declares the app, token and person ways', () => {
    expect(fakeProvider.manifest.connect.map((m) => [m.id, m.kind, m.actsAsPerson])).toEqual([
      ['app', 'redirect', false],
      ['token', 'form', false],
      ['person', 'redirect', true],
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

  it('fake connect person returns actingAs', async () => {
    const done = await rt.connect.completeConnect({
      methodId: 'person',
      params: { account: '2' },
      redirectUri: 'https://desk.test/cb',
    });
    expect(done.actingAs).toEqual({ login: 'e2e-2' });
    expect(done.externalId).toBe('fake-2');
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

  it('a form method has no redirect', async () => {
    await expect(
      rt.connect.startConnect({ methodId: 'token', state: 's', redirectUri: 'https://desk.test/cb' }),
    ).rejects.toMatchObject({ code: 'unavailable' });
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
