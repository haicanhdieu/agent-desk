import { swapOnly } from '@agentdesk/plugin-sdk/testkit';
import { mkdtemp } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { beforeEach, describe, expect, it } from 'vitest';
import { PodAccessSchema, type ConnectionContext, type PodAccessRun } from '@agentdesk/plugin-sdk';
import { createBoardPart } from '../src/board';
import { createCodePart } from '../src/code';
import { FakeConfigSchema } from '../src/config';
import { FAKE_BOARD_HOST_PATH_PREFIX, FAKE_SCM_HOST_PATH_PREFIX } from '../src/pod-access';
import { fakeBoardProvider, fakeProvider } from '../src/index';
import { FakeStore } from '../src/store';

const now = () => new Date('2026-11-12T10:00:00Z');
const ctx: ConnectionContext = { connectionId: 'c1', externalId: 'fake-org-a', config: {}, credential: {} };
const run: PodAccessRun = { repoPath: 'dev/demo', ticketRef: '#7', boardPath: 'dev/demo' };
const noTicket: PodAccessRun = { repoPath: 'dev/demo', ticketRef: null, boardPath: null };
let store: FakeStore;

beforeEach(async () => {
  store = new FakeStore(await mkdtemp(join(tmpdir(), 'fake-pod-access-')), now);
});

const codeAccess = async (port?: number, r: PodAccessRun = run) => {
  const code = createCodePart(
    store,
    { now, publicOrigin: 'http://localhost:3000' },
    port === undefined ? {} : { hostsPort: port },
  );
  return swapOnly(await code.podAccess?.(ctx, { run: r, workspaceToken: 'fake-workspace-token' }));
};
const boardAccess = async (
  port?: number,
  r: PodAccessRun = run,
  credential: ConnectionContext['credential'] = { apiKey: 'k1', token: 't1' },
) => {
  const board = createBoardPart(store, port === undefined ? {} : { hostsPort: port });
  return swapOnly(await board.podAccess?.({ ...ctx, credential }, { run: r }));
};

describe('fake podAccess (#602)', () => {
  it('FAKE_HOSTS_PORT defaults to 3443 in the plugin config', () => {
    expect(FakeConfigSchema.parse({}).FAKE_HOSTS_PORT).toBe(3443);
    expect(FakeConfigSchema.parse({ FAKE_HOSTS_PORT: '4443' }).FAKE_HOSTS_PORT).toBe(4443);
  });

  it('both declarations parse with PodAccessSchema', async () => {
    expect(PodAccessSchema.safeParse(await codeAccess()).success).toBe(true);
    expect(PodAccessSchema.safeParse(await boardAccess()).success).toBe(true);
  });

  it('the host is localhost on the default and on a set port', async () => {
    for (const [port, host] of [
      [undefined, 'localhost:3443'],
      [4443, 'localhost:4443'],
    ] as const) {
      for (const a of [await codeAccess(port), await boardAccess(port)]) {
        expect(a?.routes.length).toBeGreaterThan(0);
        for (const r of a?.routes ?? []) expect(r.hosts).toEqual([host]);
      }
    }
  });

  it('the SCM routes carry the workspace token in a header, under /scm/ and on the run repo only', async () => {
    const a = await codeAccess();
    expect(a?.credentials).toEqual([{ id: 'workspace', value: 'fake-workspace-token' }]);
    const paths = a?.routes.flatMap((r) => r.paths) ?? [];
    expect(paths.length).toBeGreaterThan(0);
    for (const p of paths) expect(p.startsWith(`${FAKE_SCM_HOST_PATH_PREFIX}/`)).toBe(true);
    expect(paths).toContain('/scm/{repoPath}/**');
    expect(paths.join(' ')).not.toMatch(/\{(ticketRef|boardPath)\}/);
    for (const r of a?.routes ?? []) {
      expect(r.attach).toEqual({ kind: 'header', name: 'Authorization', prefix: 'Bearer ' });
    }
    expect(a?.env).toEqual([{ name: 'GH_TOKEN', credentialId: 'workspace', placeholderPrefix: expect.any(String) }]);
  });

  it('the SCM routes are absent without a repo path', async () => {
    const paths = (await codeAccess(undefined, { ...noTicket, repoPath: null }))?.routes.flatMap((r) => r.paths);
    expect(paths).toEqual(['/scm/echo']);
  });

  it('the board routes use query attach, sit under /board/ and name the run ticket only', async () => {
    const a = await boardAccess();
    expect(a?.routes.map((r) => r.attach)).toEqual(
      expect.arrayContaining([
        { kind: 'query', name: 'key' },
        { kind: 'query', name: 'token' },
      ]),
    );
    const paths = a?.routes.flatMap((r) => r.paths) ?? [];
    for (const p of paths) expect(p.startsWith(`${FAKE_BOARD_HOST_PATH_PREFIX}/`)).toBe(true);
    expect(paths.some((p) => p.includes('{boardPath}') && p.includes('{ticketRef}'))).toBe(true);
    expect(paths.join(' ')).not.toContain('{repoPath}');
    expect(a?.env).toEqual([{ name: 'FAKE_BOARD_TOKEN', credentialId: 'key', placeholderPrefix: expect.any(String) }]);
  });

  it('the board routes are absent without a board ticket', async () => {
    expect(await boardAccess(undefined, noTicket)).toBeNull();
    expect(await boardAccess(undefined, { ...run, ticketRef: null })).toBeNull();
  });

  it('the board declares nothing without a credential, and a token alone feeds the env', async () => {
    expect(await boardAccess(undefined, run, {})).toBeNull();
    const a = await boardAccess(undefined, run, { token: 't1' });
    expect(a?.credentials).toEqual([{ id: 'token', value: 't1' }]);
    expect(a?.env[0]?.credentialId).toBe('token');
  });

  it('the packages built through index.ts declare the FAKE_HOSTS_PORT host', async () => {
    const deps = {
      config: { FAKE_STATE_DIR: await mkdtemp(join(tmpdir(), 'fake-pod-access-cfg-')), FAKE_HOSTS_PORT: '5443' },
      fetch,
      now,
      publicOrigin: 'http://localhost:3000',
      log: { warn: () => undefined },
    };
    const boardCtx = { ...ctx, credential: { apiKey: 'k1', token: 't1' } };
    const scm = fakeProvider.create(deps);
    const accesses = [
      await scm.code?.podAccess?.(ctx, { run, workspaceToken: 'w' }),
      await scm.board?.podAccess?.(boardCtx, { run }),
      await fakeBoardProvider.create(deps).board?.podAccess?.(boardCtx, { run }),
    ];
    for (const a of accesses) {
      expect(a?.routes.length).toBeGreaterThan(0);
      for (const r of a?.routes ?? []) expect(r.hosts).toEqual(['localhost:5443']);
    }
  });
});

describe('fake comment reply rules (#703)', () => {
  it('comment reply: declares the id of the reply of its comment endpoint', async () => {
    expect((await codeAccess(5443))?.commentReplies).toEqual([
      { host: 'localhost:5443', path: '/scm/{repoPath}/comments', at: ['id'], id: '^([\\w-]+)$' },
    ]);
  });

  it('declares where the link of a created change request is', async () => {
    expect((await codeAccess(5443))?.changeRequestReplies).toEqual([
      { host: 'localhost:5443', path: '/scm/{repoPath}/pulls', at: ['url'] },
    ]);
  });

  it('comment reply: declares nothing without a repo path', async () => {
    expect((await codeAccess(undefined, { ...noTicket, repoPath: null }))?.commentReplies).toBeUndefined();
  });
});
