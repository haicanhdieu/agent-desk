import { createHash, randomBytes } from 'node:crypto';
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { CreateProjectRequest } from '@agentdesk/contracts';
import type { BoundConnection, PluginHost } from '@agentdesk/core';
import { connections, projects, runners, withOrg, type Db } from '@agentdesk/db';
import { FakeStore, fakeDevControls } from '@agentdesk/plugin-fake-scm/dev';
import { eq } from 'drizzle-orm';
import pg from 'pg';
import { PLUGIN_HOST } from '../../src/providers/plugin-host.module';
import type { TestApp } from './app';

/** Listed by the wide fake repo set with default branch `develop` (every other repo uses `main`). */
export const DEVELOP_REPO = 'dev/on-develop';

const WIDE_FAKE_REPOS = [
  ...Array.from({ length: 120 }, (_, i) => ({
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
async function sessionOrg(t: TestApp, cookie: string): Promise<{ userId: string; orgId: string }> {
  const me = await t.app.inject({ method: 'GET', url: '/api/me/access', headers: { cookie } });
  if (me.statusCode !== 200) throw new Error(`/api/me/access answered ${me.statusCode}`);
  const { userId } = me.json() as { userId: string };
  // The member table has no row-level security: read it as the table owner (a user's first org).
  const owner = new pg.Client({ connectionString: t.pg.ownerUrl });
  await owner.connect();
  try {
    const found = await owner.query<{ organization_id: string }>(
      'select organization_id from member where user_id = $1 order by created_at limit 1',
      [userId],
    );
    const orgId = found.rows[0]?.organization_id;
    if (orgId === undefined) throw new Error('the session user is a member of no org');
    return { userId, orgId };
  } finally {
    await owner.end();
  }
}

/**
 * Seeds a fake connection owned by a project straight into the database: the org install route no longer creates
 * connections (every connection is owned by a project). Without `projectId` a bare placeholder project owns it until
 * `makeProject` hands the connection to the first real project that uses it.
 */
export async function installFake(t: TestApp, cookie: string, projectId?: string): Promise<string> {
  // The credential the fake app install would have saved (the one its `app` method confirms for account fake-1).
  return seedFakeConnection(t, cookie, {
    externalId: 'fake-1',
    accountName: 'Fake account 1',
    method: 'app',
    token: 'fake-secret-app1',
    projectId,
  });
}

/**
 * Seeds a project-owned fake connection directly (the org connect routes no longer create one). Without a project it
 * seeds a placeholder owner that uses the connection on both sides; adoptConnection hands the connection to the first
 * real project and removes the placeholder.
 */
async function seedFakeConnection(
  t: TestApp,
  cookie: string,
  o: { externalId: string; accountName: string; method: 'app' | 'token'; token: string; projectId?: string },
): Promise<string> {
  const { userId, orgId } = await sessionOrg(t, cookie);
  seedSeq += 1;
  const seq = seedSeq;
  const id = await withOrg(t.db, orgId, async (tx) => {
    let ownerId = o.projectId;
    if (!ownerId) {
      const [owner] = await tx
        .insert(projects)
        .values({ orgId, name: `seed-${seq}`, repoPath: '' })
        .returning({ id: projects.id });
      if (!owner) throw new Error('project insert returned no row');
      ownerId = owner.id;
    }
    const [conn] = await tx
      .insert(connections)
      .values({
        orgId,
        provider: 'fake',
        capabilities: { code: true, board: true },
        externalId: o.externalId,
        accountName: o.accountName,
        config: { method: o.method },
        linkedByUserId: userId,
        ownerProjectId: ownerId,
      })
      .returning({ id: connections.id });
    if (!conn) throw new Error('connection insert returned no row');
    if (!o.projectId) {
      await tx
        .update(projects)
        .set({
          repoPath: `seed/fake-${seq}`,
          boardPath: `seed-board/fake-${seq}`,
          codeConnectionId: conn.id,
          boardConnectionId: conn.id,
        })
        .where(eq(projects.id, ownerId));
    }
    return conn.id;
  });
  await t.app
    .get<PluginHost>(PLUGIN_HOST)
    .saveCredential(orgId, id, { token: o.token }, randomBytes(32).toString('hex'));
  return id;
}

/** Hands a connection that a bare placeholder project owns to the project that now uses it, and drops the placeholder. */
export async function adoptConnection(
  t: TestApp,
  cookie: string,
  connectionId: string,
  projectId: string,
): Promise<void> {
  const { orgId } = await sessionOrg(t, cookie);
  await withOrg(t.db, orgId, async (tx) => {
    const [conn] = await tx
      .select({ owner: connections.ownerProjectId })
      .from(connections)
      .where(eq(connections.id, connectionId));
    if (!conn?.owner || conn.owner === projectId) return;
    const [old] = await tx
      .select({ repoPath: projects.repoPath, code: projects.codeConnectionId, board: projects.boardConnectionId })
      .from(projects)
      .where(eq(projects.id, conn.owner));
    const isPlaceholder =
      old?.repoPath.startsWith('seed/fake-') === true && old.code === connectionId && old.board === connectionId;
    if (!old || !isPlaceholder) return;
    await tx.update(connections).set({ ownerProjectId: projectId }).where(eq(connections.id, connectionId));
    await tx.delete(projects).where(eq(projects.id, conn.owner));
  });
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
/** Counts the projects `seedProjectWithConnections` makes, apart from `seq` which numbers the wide fake repos. */
let seedSeq = 0;
/** Creates a project on a unique repo path and returns { projectId, repoPath }. */
export async function makeProject(
  t: TestApp,
  cookie: string,
  connectionId: string,
  opts: { sides?: boolean } = {},
): Promise<{ projectId: string; repoPath: string }> {
  seq += 1;
  const repoPath = `dev/p-${seq}`;
  // A project is created with no repository and no board (BR-22); its sides are set after its connection is its own.
  const res = await t.app.inject({
    method: 'POST',
    url: '/api/projects',
    headers: { cookie },
    payload: { name: repoPath },
  });
  if (res.statusCode !== 201) throw new Error(`project create failed: ${res.body}`);
  const projectId = (res.json() as { id: string }).id;
  await adoptConnection(t, cookie, connectionId, projectId);
  // `sides: false` leaves the project as the wizard creates it, so its audit trail holds only what a test does.
  if (opts.sides === false) return { projectId, repoPath };
  // A connection serves one project: when another project already owns the one handed in, this project gets its own.
  const { orgId } = await sessionOrg(t, cookie);
  const [owned] = await withOrg(t.db, orgId, (tx) =>
    tx.select({ owner: connections.ownerProjectId }).from(connections).where(eq(connections.id, connectionId)),
  );
  const own = owned?.owner === projectId ? connectionId : await installFake(t, cookie, projectId);
  // ADR-0106: a side can only be saved as Webhook on a configured connection.
  await withOrg(t.db, orgId, (tx) =>
    tx.update(connections).set({ webhookConfiguredAt: new Date() }).where(eq(connections.id, own)),
  );
  const saved = await t.app.inject({
    method: 'PATCH',
    url: `/api/projects/${projectId}`,
    headers: { cookie },
    payload: {
      repository: { connectionId: own, path: repoPath },
      // The fake board lists only its demo boards, so the board is one of them, not the repository.
      board: { connectionId: own, path: 'dev/demo' },
      triggerMode: 'webhook',
    },
  });
  if (saved.statusCode !== 200) throw new Error(`project sides failed: ${saved.body}`);
  return { projectId, repoPath };
}

interface SeedSide {
  provider: string;
  path: string;
}

/**
 * Seeds a project straight into the database with its connections, every connection owned by that project
 * (the order the owner check needs: project, then connection with `ownerProjectId`, then the project's sides).
 * A null or absent side stays unset. `sameConnection` makes the board side reuse the code connection.
 */
export async function seedProjectWithConnections(
  db: Db,
  o: { orgId: string; code?: SeedSide | null; board?: SeedSide | null; sameConnection?: boolean },
): Promise<{ projectId: string; codeConnectionId: string | null; boardConnectionId: string | null }> {
  seedSeq += 1;
  const seq = seedSeq;
  return withOrg(db, o.orgId, async (tx) => {
    const [project] = await tx
      .insert(projects)
      .values({ orgId: o.orgId, name: `seed-${seq}`, repoPath: '' })
      .returning({ id: projects.id });
    if (!project) throw new Error('project insert returned no row');
    // A project always has its Default runner (project create seeds it in the same transaction).
    await tx.insert(runners).values({ orgId: o.orgId, projectId: project.id, name: 'Default', isDefault: true });
    const connect = async (side: SeedSide, capabilities: { code: boolean; board: boolean }): Promise<string> => {
      const [conn] = await tx
        .insert(connections)
        .values({
          orgId: o.orgId,
          provider: side.provider,
          capabilities,
          externalId: `seed-${seq}-${side.provider}-${capabilities.code ? 'code' : 'board'}`,
          accountName: 'dev',
          ownerProjectId: project.id,
        })
        .returning({ id: connections.id });
      if (!conn) throw new Error('connection insert returned no row');
      return conn.id;
    };
    const code = o.code ?? null;
    const board = o.board ?? null;
    const shared = o.sameConnection === true && code !== null && board !== null;
    const codeConnectionId = code ? await connect(code, { code: true, board: shared }) : null;
    const boardConnectionId = shared
      ? codeConnectionId
      : board
        ? await connect(board, { code: false, board: true })
        : null;
    await tx
      .update(projects)
      .set({
        repoPath: code?.path ?? '',
        boardPath: board?.path ?? '',
        codeConnectionId,
        boardConnectionId,
      })
      .where(eq(projects.id, project.id));
    return { projectId: project.id, codeConnectionId, boardConnectionId };
  });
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
  const externalId = `fake-token-${createHash('sha1').update(token).digest('hex').slice(0, 8)}`;
  const id = await seedFakeConnection(t, cookie, { externalId, accountName: 'Fake token', method: 'token', token });
  return { id, externalId };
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
