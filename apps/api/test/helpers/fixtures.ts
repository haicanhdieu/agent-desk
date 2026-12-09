import { createHash } from 'node:crypto';
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { CreateProjectRequest } from '@agentdesk/contracts';
import type { BoundConnection, PluginHost } from '@agentdesk/core';
import { FakeStore, fakeDevControls } from '@agentdesk/plugin-fake/dev';
import type { TestApp } from './app';

/** Listed by the wide fake repo set with default branch `develop` (every other repo uses `main`). */
export const DEVELOP_REPO = 'dev/on-develop';

const WIDE_FAKE_REPOS = [
  ...Array.from({ length: 60 }, (_, i) => ({
    repoPath: `dev/p-${i}`,
    private: false,
    defaultBranch: 'main',
    updatedAt: null,
  })),
  ...['dev/demo', 'dev/demo-2', 'dev/demo-3', 'dev/demo-4'].map((repoPath) => ({
    repoPath,
    private: false,
    defaultBranch: 'main',
    updatedAt: null,
  })),
  { repoPath: DEVELOP_REPO, private: false, defaultBranch: 'develop', updatedAt: null },
];

/**
 * The plugin host with the fake code part listing a wide repo set. `createTestApp` applies it whenever `wideFakeRepos`
 * is passed, so project create (which lists repos through the host) works for arbitrary repoPaths.
 */
export function wideFakeHost(host: PluginHost): PluginHost {
  const widen = (bound: BoundConnection): BoundConnection =>
    bound.row.provider === 'fake'
      ? { ...bound, code: () => ({ ...bound.code(), listRepos: async () => WIDE_FAKE_REPOS }) }
      : bound;
  return {
    ...host,
    bind: async (row) => widen(await host.bind(row)),
    load: async (orgId, connectionId) => {
      const bound = await host.load(orgId, connectionId);
      return bound ? widen(bound) : null;
    },
  };
}

/** Installs the fake provider for the cookie's org and returns the connection id. */
export async function installFake(t: TestApp, cookie: string): Promise<string> {
  const inst = await t.app.inject({ method: 'POST', url: '/api/connections/fake/install', headers: { cookie } });
  const cb = await t.app.inject({
    method: 'GET',
    url: installCallbackPath((inst.json() as { url: string }).url),
    headers: { cookie },
  });
  if (cb.statusCode !== 302) throw new Error(`fake install callback answered ${cb.statusCode}`);
  return new URL(String(cb.headers['location'])).searchParams.get('connection') ?? '';
}

/**
 * The path and query the provider sends the browser back to after the install: the `redirect_uri` path from the install
 * URL, with its `state`. The fake plugin names both in the URL it returns.
 */
export function installCallbackPath(installUrl: string): string {
  const url = new URL(installUrl);
  const redirect = new URL(url.searchParams.get('redirect_uri') ?? '');
  return `${redirect.pathname}?state=${encodeURIComponent(url.searchParams.get('state') ?? '')}`;
}

let seq = 0;
/** Creates a project on a unique repo path and returns { projectId, repoPath }. */
export async function makeProject(
  t: TestApp,
  cookie: string,
  connectionId: string,
): Promise<{ projectId: string; repoPath: string }> {
  seq += 1;
  const repoPath = `dev/p-${seq}`;
  const res = await t.app.inject({
    method: 'POST',
    url: '/api/projects',
    headers: { cookie },
    payload: { connectionId, repoPath, triggerMode: 'webhook' },
  });
  if (res.statusCode !== 201) throw new Error(`project create failed: ${res.body}`);
  return { projectId: (res.json() as { id: string }).id, repoPath };
}

/**
 * The create body of a project that saves Webhook on the board side (the fake plugin registers a hook by default), or
 * with any other mode the caller names. The caller adds the connection ids and the repository.
 */
export function projectBody(overrides: Partial<CreateProjectRequest> = {}): Partial<CreateProjectRequest> {
  return { triggerMode: 'webhook', ...overrides };
}

/** The fake plugin's dev controls over this test app's fake state folder. */
function fakeControls(t: TestApp) {
  return fakeDevControls(new FakeStore(t.config.FAKE_STATE_DIR, () => new Date()));
}

/** Connects the fake plugin with a pasted token (the per-target hook method) and returns its ids. */
export async function installFakeToken(
  t: TestApp,
  cookie: string,
  label: string,
): Promise<{ id: string; externalId: string }> {
  const token = `fake-secret-${label}`;
  const res = await t.app.inject({
    method: 'POST',
    url: '/api/connections/fake',
    headers: { cookie },
    payload: { method: 'token', fields: { token } },
  });
  if (res.statusCode !== 201) throw new Error(`fake token connect answered ${res.statusCode}`);
  const externalId = `fake-token-${createHash('sha1').update(token).digest('hex').slice(0, 8)}`;
  return { id: (res.json() as { id: string }).id, externalId };
}

/** Scripts what registering a webhook does for a fake connection (all its paths, or one). */
export function setFakeOutcome(t: TestApp, externalId: string, outcome: string, path?: string): Promise<void> {
  return fakeControls(t).setWebhookOutcome(externalId, { outcome, ...(path === undefined ? {} : { path }) });
}

/** The hooks the fake provider recorded for a connection, oldest first. */
export function fakeHooks(t: TestApp, externalId: string): Promise<{ path: string; url: string }[]> {
  return fakeControls(t).hooks(externalId);
}

/** Records `n` hooks on other paths of a fake connection, as if that many paths had been hooked already. */
export async function seedFakeHooks(t: TestApp, externalId: string, n: number): Promise<void> {
  const store = new FakeStore(t.config.FAKE_STATE_DIR, () => new Date());
  for (let i = 0; i < n; i += 1) {
    await store.recordHook({ externalId, path: `seeded/path-${i}`, url: `http://localhost/seeded/${i}` });
  }
}

/** Fresh fake-provider state dir, so skill files never leak between test files or runs. */
export function freshStateDir(): string {
  return mkdtempSync(join(tmpdir(), 'agentdesk-fake-'));
}
