import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { BoundConnection, PluginHost } from '@agentdesk/core';
import type { TestApp } from './app';

/** Listed by `wideFakeRepos` with default branch `develop` (every other repo uses `main`). */
export const DEVELOP_REPO = 'dev/on-develop';

/** A test app whose fake provider lists any repo (so projects can be created for arbitrary repoPaths). */
export const wideFakeRepos = (
  real: import('@agentdesk/core').AdapterRegistry,
): import('@agentdesk/core').AdapterRegistry => ({
  ...real,
  codeHost: (provider) => {
    const host = real.codeHost(provider);
    if (provider !== 'fake') return host;
    return Object.assign(Object.create(host), {
      listRepos: async () => [
        ...Array.from({ length: 60 }, (_, i) => ({ repoPath: `dev/p-${i}`, private: false, defaultBranch: 'main' })),
        { repoPath: DEVELOP_REPO, private: false, defaultBranch: 'develop' },
      ],
    });
  },
});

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
 * The plugin host with the fake code part listing the same wide repo set as `wideFakeRepos`. `createTestApp` applies it
 * whenever `wrapAdapters` is passed, so project create (which lists repos through the host) works for arbitrary repoPaths.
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

/** Fresh fake-provider state dir, so skill files never leak between test files or runs. */
export function freshStateDir(): string {
  return mkdtempSync(join(tmpdir(), 'agentdesk-fake-'));
}
