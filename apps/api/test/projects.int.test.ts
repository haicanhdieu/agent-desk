import pg, { type QueryResultRow } from 'pg';
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { randomBytes, randomUUID } from 'node:crypto';
import { ScheduleNotFoundError, WorkflowExecutionAlreadyStartedError, WorkflowNotFoundError } from '@temporalio/client';
import {
  PLUGIN_UNAVAILABLE_PROBLEM_TYPE,
  RunStatus,
  WEBHOOK_NOT_CONFIGURED,
  type Page,
  type ProjectConnectionDto,
  type ProjectDto,
} from '@agentdesk/contracts';
import {
  SIGNAL,
  connectionSecretName,
  credentialSecretName,
  projectEnvSecretName,
  type Clock,
  type PluginAvailability,
  type PluginHost,
} from '@agentdesk/core';
import { Logger } from '@nestjs/common';
import { CLOCK } from '../src/common/clock';
import { PLUGIN_HOST } from '../src/providers/plugin-host.module';
import { PLUGIN_AVAILABILITY } from '../src/plugins/plugins.service';
import { IN_PROGRESS_STATUSES } from '../src/projects/projects.service';
import { createTestApp, type TestApp } from './helpers/app';
import { createOrg, inviteAndLogin } from './helpers/auth';
import { expectContract } from './helpers/contract';
import { adoptConnection, fakeHooks, installFake, installFakeToken } from './helpers/fixtures';

let t: TestApp;
let alice: string;
let bob: string;
let connectionId: string;
let aliceOrg: string;

beforeAll(async () => {
  t = await createTestApp({
    env: {
      PROVIDER_PLUGINS: 'github-code,github-board,fake-code,fake-board,fake-board-board,gitlab-code,gitlab-board',
    },
    pluginFetch: gitlabStandIn,
  });
  widenFakeRepos(t.app.get<PluginHost>(PLUGIN_HOST));
  aliceOrg = (await createOrg(t, 'Alice', 'alice')).id;
  const bobOrg = (await createOrg(t, 'Bob', 'bob')).id;
  alice = await inviteAndLogin(t, aliceOrg, 'alice', 'owner', { type: 'org' });
  bob = await inviteAndLogin(t, bobOrg, 'bob', 'owner', { type: 'org' });
  connectionId = await installFake(t, alice);
});
afterAll(async () => {
  await t.close();
});
beforeEach(() => {
  t.temporal.reset();
});

/** Runs one statement as the app role inside the org's RLS scope (the pool itself sees no tenant rows). */
async function asOrg(orgId: string, text: string, params: unknown[] = []): Promise<{ rows: QueryResultRow[] }> {
  const client = await t.db.pool.connect();
  try {
    await client.query('begin');
    await client.query("select set_config('app.org_id', $1, true)", [orgId]);
    const res = await client.query(text, params);
    await client.query('commit');
    return res;
  } catch (err) {
    await client.query('rollback');
    throw err;
  } finally {
    client.release();
  }
}
async function aliceOrgId(): Promise<string> {
  return aliceOrg;
}

/** The repositories the fake code plugin lists for these tests (the plugin itself lists three). */
const WIDE_REPOS = [
  'dev/demo',
  'dev/dup',
  ...Array.from({ length: 300 }, (_, i) => `dev/demo-${i + 1}`),
  ...['mixed', 'legacy', 'poll', 'twice', 'shared', 'health', 'access'].flatMap((p) =>
    [1, 2, 3].map((n) => `dev/${p}-${n}`),
  ),
];

/** Makes the fake code plugin list WIDE_REPOS on this app's plugin host. */
function widenFakeRepos(host: PluginHost): void {
  const load = host.load.bind(host);
  host.load = async (orgId, id) => {
    const bound = await load(orgId, id);
    if (bound?.row.provider !== 'fake') return bound;
    return {
      ...bound,
      code: () => ({
        ...bound.code(),
        listRepos: async () =>
          WIDE_REPOS.map((repoPath) => ({ repoPath, private: false, defaultBranch: 'main', updatedAt: null })),
      }),
      // A project that shares one connection for both sides keeps its repository path as its board path.
      board: () => {
        const board = bound.board();
        return {
          ...board,
          listBoards: async () => {
            const base = await board.listBoards();
            const known = new Set(base.map((b) => b.path));
            return [
              ...base,
              ...WIDE_REPOS.filter((path) => !known.has(path)).map((path) => ({ path, name: path, openTickets: 0 })),
            ];
          },
        };
      },
    };
  };
}

describe('project connection flags (BR-27)', () => {
  /** Replays what migration 0063 did to a person connection: the row is gone, with no foreign key check (owner role). */
  async function dropConnection(id: string): Promise<void> {
    const url = new URL(t.pg.adminUrl);
    url.pathname = '/agentdesk';
    const pool = new pg.Pool({ connectionString: url.toString(), max: 1 });
    try {
      const client = await pool.connect();
      try {
        await client.query('begin');
        await client.query("set local session_replication_role = 'replica'");
        await client.query('delete from connections where id = $1', [id]);
        await client.query('commit');
      } finally {
        client.release();
      }
    } finally {
      await pool.end();
    }
  }

  /** An org with a token code connection, a token board connection and one project over both. */
  async function setup(slug: string) {
    const org = await createOrg(t, slug, slug);
    const owner = await inviteAndLogin(t, org.id, `${slug}-o`, 'owner', { type: 'org' });
    const created = await t.app.inject({
      method: 'POST',
      url: '/api/projects',
      headers: { cookie: owner },
      payload: { name: `Flags ${slug}` },
    });
    expect(created.statusCode, created.body).toBe(201);
    const projectId = (created.json() as ProjectDto).id;
    const codeConnectionId = await installFake(t, owner, projectId);
    const board = await t.app.inject({
      method: 'POST',
      url: `/api/projects/${projectId}/connections`,
      headers: { cookie: owner },
      payload: {
        provider: 'fake-board',
        method: 'key',
        fields: {
          site: 'https://fake-board.example.test',
          email: `${slug}@example.test`,
          apiKey: 'fake-secret-board1',
          apiSecret: 'fake-secret-s1',
        },
      },
    });
    expect(board.statusCode, board.body).toBeLessThan(300);
    const boardConnectionId = (board.json() as { id: string }).id;
    const saved = await t.app.inject({
      method: 'PATCH',
      url: `/api/projects/${projectId}`,
      headers: { cookie: owner },
      payload: {
        repository: { connectionId: codeConnectionId, path: 'dev/demo-250' },
        board: { connectionId: boardConnectionId, path: 'dev/demo' },
        triggerMode: 'polling',
      },
    });
    expect(saved.statusCode, saved.body).toBe(200);
    const project = saved.json() as ProjectDto;
    const member = await inviteAndLogin(t, org.id, `${slug}-m`, 'member', { type: 'org' });
    const read = async (cookie: string) =>
      expectContract(
        'projects.get',
        await t.app.inject({ method: 'GET', url: `/api/projects/${project.id}`, headers: { cookie } }),
      ) as ProjectDto;
    return { owner, member, project, codeConnectionId, boardConnectionId, read };
  }

  it('a project on token connections has both flags false, for an owner and a member, in the get and the list', async () => {
    const s = await setup('flags-token');
    expect(await s.read(s.owner)).toMatchObject({ boardConnectionMissing: false, codeConnectionMissing: false });
    expect(await s.read(s.member)).toMatchObject({ boardConnectionMissing: false, codeConnectionMissing: false });
    const listed = expectContract(
      'projects.list',
      await t.app.inject({ method: 'GET', url: '/api/projects', headers: { cookie: s.member } }),
    ) as Page<ProjectDto>;
    expect(listed.items.length).toBeGreaterThan(0);
    expect(listed.items.every((x) => !x.boardConnectionMissing && !x.codeConnectionMissing)).toBe(true);
  });

  it('a deleted board connection sets boardConnectionMissing only', async () => {
    const s = await setup('flags-board');
    await dropConnection(s.boardConnectionId);
    expect(await s.read(s.member)).toMatchObject({ boardConnectionMissing: true, codeConnectionMissing: false });
    const listed = expectContract(
      'projects.list',
      await t.app.inject({ method: 'GET', url: '/api/projects', headers: { cookie: s.owner } }),
    ) as Page<ProjectDto>;
    expect(listed.items[0]).toMatchObject({ boardConnectionMissing: true, codeConnectionMissing: false });
  });

  it('a deleted code connection sets codeConnectionMissing only', async () => {
    const s = await setup('flags-code');
    await dropConnection(s.codeConnectionId);
    expect(await s.read(s.owner)).toMatchObject({ boardConnectionMissing: false, codeConnectionMissing: true });
  });

  it('the project carries no account link flags', async () => {
    const s = await setup('flags-legacy');
    const dto = await s.read(s.member);
    expect(dto).not.toHaveProperty('boardLinkRequired');
    expect(dto).not.toHaveProperty('codeLinkRequired');
  });
});

describe('project board name (#672)', () => {
  const BOARD_ID = '5f1a2b3c4d5e6f7a8b9c0d1e';
  let listing: () => Promise<void> = () => Promise.resolve();
  let listed = true;
  let listedName = 'Delivery board';
  const BOARD_B = '6a1b2c3d4e5f6a7b8c9d0e1f';
  let restore: () => void = () => undefined;
  let n = 0;

  beforeAll(() => {
    const host = t.app.get<PluginHost>(PLUGIN_HOST);
    const load = host.load.bind(host);
    host.load = async (orgId, id) => {
      const bound = await load(orgId, id);
      if (bound?.row.provider !== 'fake-board') return bound;
      return {
        ...bound,
        board: () => ({
          ...bound.board(),
          listBoards: async () => {
            await listing();
            return listed
              ? [
                  { path: BOARD_ID, name: listedName, openTickets: 0 },
                  { path: BOARD_B, name: 'Support board', openTickets: 0 },
                ]
              : [];
          },
        }),
      };
    };
    restore = () => {
      host.load = load;
    };
  });
  afterAll(() => restore());
  beforeEach(() => {
    listing = () => Promise.resolve();
    listed = true;
    listedName = 'Delivery board';
  });

  /** An org with one project whose board is a board named by an id. */
  async function setup() {
    n += 1;
    const slug = `board-name-${n}`;
    const org = await createOrg(t, slug, slug);
    const owner = await inviteAndLogin(t, org.id, `${slug}-o`, 'owner', { type: 'org' });
    const created = await t.app.inject({
      method: 'POST',
      url: '/api/projects',
      headers: { cookie: owner },
      payload: { name: slug },
    });
    expect(created.statusCode, created.body).toBe(201);
    const projectId = (created.json() as ProjectDto).id;
    const connected = await t.app.inject({
      method: 'POST',
      url: `/api/projects/${projectId}/connections`,
      headers: { cookie: owner },
      payload: {
        provider: 'fake-board',
        method: 'key',
        fields: {
          site: 'https://fake-board.example.test',
          email: `${slug}@example.test`,
          apiKey: 'fake-secret-board1',
          apiSecret: 'fake-secret-s1',
        },
      },
    });
    expect(connected.statusCode, connected.body).toBeLessThan(300);
    const boardConnectionId = (connected.json() as { id: string }).id;
    const patch = async (payload: Record<string, unknown>) =>
      expectContract(
        'projects.update',
        await t.app.inject({
          method: 'PATCH',
          url: `/api/projects/${projectId}`,
          headers: { cookie: owner },
          payload,
        }),
      ) as ProjectDto;
    const saved = await patch({ board: { connectionId: boardConnectionId, path: BOARD_ID } });
    const get = (cookie: string) =>
      t.app.inject({ method: 'GET', url: `/api/projects/${projectId}`, headers: { cookie } });
    const read = async (cookie: string) => expectContract('projects.get', await get(cookie)) as ProjectDto;
    /** A project saved before the name was stored. */
    const forgetName = () => asOrg(org.id, 'update projects set board_name = null where id = $1', [projectId]);
    const stored = async () =>
      (await asOrg(org.id, 'select board_name from projects where id = $1', [projectId])).rows[0]?.board_name;
    const listBoards = (cookie: string) =>
      t.app.inject({
        method: 'GET',
        url: `/api/projects/${projectId}/connections/${boardConnectionId}/boards`,
        headers: { cookie },
      });
    return { org, slug, owner, saved, patch, get, read, forgetName, stored, listBoards, boardConnectionId };
  }

  it('serves the board name to a member and a viewer, who cannot list boards', async () => {
    const s = await setup();
    expect(s.saved.boardName).toBe('Delivery board');
    // The name is stored: a provider that cannot answer now changes nothing.
    listing = () => Promise.reject(new Error('provider down'));
    for (const role of ['member', 'viewer'] as const) {
      const cookie = await inviteAndLogin(t, s.org.id, `${s.slug}-${role}`, role, { type: 'org' });
      expect((await s.read(cookie)).boardName).toBe('Delivery board');
    }
  });

  it('fills the name of a board saved before names were stored, only for a caller who can open the project', async () => {
    const s = await setup();
    await s.forgetName();
    expect((await s.get(bob)).statusCode).toBe(404);
    expect(await s.stored()).toBeNull();
    const viewer = await inviteAndLogin(t, s.org.id, `${s.slug}-v`, 'viewer', { type: 'org' });
    expect((await s.read(viewer)).boardName).toBe('Delivery board');
    expect(await s.stored()).toBe('Delivery board');
  });

  it('answers without a board name when the provider cannot list boards', async () => {
    const s = await setup();
    await s.forgetName();
    listing = () => Promise.reject(new Error('provider down'));
    expect(await s.read(s.owner)).toMatchObject({ boardPath: BOARD_ID, boardName: null });
  });

  it('answers without a board name when the provider does not answer in time', async () => {
    const s = await setup();
    await s.forgetName();
    listing = () => new Promise<void>(() => undefined);
    expect(await s.read(s.owner)).toMatchObject({ boardPath: BOARD_ID, boardName: null });
  }, 20_000);

  it.each(['the call failed', 'the board was not listed'])(
    'asks the provider again only after a cooldown when %s',
    async (why) => {
      const s = await setup();
      await s.forgetName();
      let calls = 0;
      listed = why !== 'the board was not listed';
      listing = () => {
        calls += 1;
        return why === 'the call failed' ? Promise.reject(new Error('provider down')) : Promise.resolve();
      };
      expect((await s.read(s.owner)).boardName).toBeNull();
      expect((await s.read(s.owner)).boardName).toBeNull();
      expect(calls).toBe(1);

      listing = () => Promise.resolve();
      listed = true;
      const later = vi.spyOn(t.app.get<Clock>(CLOCK), 'now').mockReturnValue(new Date(Date.now() + 11 * 60_000));
      try {
        expect((await s.read(s.owner)).boardName).toBe('Delivery board');
      } finally {
        later.mockRestore();
      }
    },
  );

  it('stores the name a slow provider gives after the read has answered', async () => {
    const s = await setup();
    await s.forgetName();
    let answer: () => void = () => undefined;
    listing = () => new Promise<void>((resolve) => (answer = resolve));
    const warn = vi.spyOn(Logger.prototype, 'warn');
    try {
      expect((await s.read(s.owner)).boardName).toBeNull();
      const logged = warn.mock.calls.map((c) => String(c[0])).filter((m) => m.includes('board name read'));
      expect(logged).toEqual([expect.stringContaining('BoardNameTimeoutError')]);
    } finally {
      warn.mockRestore();
    }
    answer();
    await vi.waitFor(async () => expect(await s.stored()).toBe('Delivery board'));
  }, 20_000);

  it('keeps the cooldown when the name cannot be written', async () => {
    const s = await setup();
    await s.forgetName();
    let calls = 0;
    listing = () => {
      calls += 1;
      return Promise.resolve();
    };
    // Postgres refuses a NUL byte in text.
    listedName = 'Delivery\u0000board';
    await s.get(s.owner);
    await s.get(s.owner);
    expect(calls).toBe(1);
    expect(await s.stored()).toBeNull();
  });

  it('asks nothing of the provider while the board connection is not working', async () => {
    const s = await setup();
    await s.forgetName();
    await asOrg(s.org.id, "update connections set status = 'revoked' where id = $1", [s.boardConnectionId]);
    let calls = 0;
    listing = () => {
      calls += 1;
      return Promise.resolve();
    };
    expect((await s.read(s.owner)).boardName).toBeNull();
    expect(calls).toBe(0);
  });

  it('does not give a board switched during a lookup the old board name', async () => {
    const s = await setup();
    await s.forgetName();
    let answer: (() => void) | undefined;
    // Only the first call, the read's lookup, waits.
    listing = () => {
      listing = () => Promise.resolve();
      return new Promise<void>((resolve) => (answer = resolve));
    };
    const reading = s.read(s.owner);
    await vi.waitFor(() => expect(answer).toBeDefined());
    await s.patch({ board: { connectionId: s.boardConnectionId, path: BOARD_B } });
    answer?.();
    await reading;
    expect(await s.stored()).toBe('Support board');
  });

  it('replaces the name when the board is switched', async () => {
    const s = await setup();
    const switched = await s.patch({ board: { connectionId: s.boardConnectionId, path: BOARD_B } });
    expect(switched.boardName).toBe('Support board');
    expect(await s.stored()).toBe('Support board');
  });

  it('takes a board rename when the boards are listed, and only for a caller who may list them', async () => {
    const s = await setup();
    listedName = 'Renamed board';
    const member = await inviteAndLogin(t, s.org.id, `${s.slug}-m`, 'member', { type: 'org' });
    expect((await s.listBoards(member)).statusCode).toBe(403);
    expect((await s.listBoards(bob)).statusCode).toBe(404);
    expect(await s.stored()).toBe('Delivery board');
    expect((await s.listBoards(s.owner)).statusCode).toBe(200);
    expect(await s.stored()).toBe('Renamed board');
  });

  it('drops the board name when the board is cleared', async () => {
    const s = await setup();
    expect(await s.patch({ board: null })).toMatchObject({ boardPath: null, boardName: null });
    expect(await s.stored()).toBeNull();
  });
});

let seq = 0;
async function createProject(body: Record<string, unknown>, cookie = alice) {
  // unique (connection, repo): vary the repo path per project.
  seq += 1;
  // The repository side is on Webhook too unless the body says otherwise (each side has its own mode).
  return projectWithSides(
    { connectionId, repoPath: `dev/demo-${seq}`, triggerMode: 'webhook', codeTriggerMode: 'webhook', ...body },
    cookie,
  );
}

/**
 * Builds a project the way a create with connections once did: create it by name only, give it the connections the
 * body names (the shared `connectionId` becomes the project's own fake connection; a seeded one is adopted by it),
 * then set the sides and trigger modes with PATCH. Answers the PATCH response, or the create's when the create fails.
 */
async function projectWithSides(body: Record<string, unknown>, cookie = alice, existingProjectId?: string) {
  const text = (key: string): string | undefined => (typeof body[key] === 'string' ? (body[key] as string) : undefined);
  const repoPath = text('repoPath');
  let projectId = existingProjectId;
  if (projectId === undefined) {
    const created = await t.app.inject({
      method: 'POST',
      url: '/api/projects',
      headers: { cookie },
      payload: { name: repoPath ?? 'project with sides' },
    });
    if (created.statusCode !== 201) return Object.assign(created, { projectId });
    projectId = (created.json() as ProjectDto).id;
  }
  const owner = projectId;
  const own = new Map<string, string>();
  const resolve = async (id: string | undefined): Promise<string | undefined> => {
    if (id === undefined) return undefined;
    if (id === connectionId && cookie !== bob) {
      const known = own.get(id) ?? (await installFake(t, cookie, owner));
      own.set(id, known);
      return known;
    }
    await adoptConnection(t, cookie, id, owner);
    return id;
  };
  const code = await resolve(text('codeConnectionId') ?? text('connectionId'));
  const board = text('boardConnectionId') !== undefined ? await resolve(text('boardConnectionId')) : code;
  // ADR-0106: a side can only be saved as Webhook on a configured connection. These tests mostly are not about that,
  // so their connections start configured; the readiness tests clear it with `setWebhookConfigured`.
  await setWebhookConfigured([code, board], new Date());
  const boardPath = text('boardPath') ?? repoPath;
  const modes: Record<string, unknown> = {
    triggerMode: body['triggerMode'] ?? 'polling',
    pollIntervalSeconds: body['pollIntervalSeconds'] ?? 600,
  };
  if (body['codeTriggerMode'] !== undefined) modes['codeTriggerMode'] = body['codeTriggerMode'];
  if (body['codePollIntervalSeconds'] !== undefined) modes['codePollIntervalSeconds'] = body['codePollIntervalSeconds'];
  const saved = await patch(
    owner,
    {
      ...(code !== undefined && repoPath !== undefined ? { repository: { connectionId: code, path: repoPath } } : {}),
      ...(board !== undefined && boardPath !== undefined ? { board: { connectionId: board, path: boardPath } } : {}),
      ...modes,
    },
    cookie,
  );
  return Object.assign(saved, { projectId: owner });
}

/** Sets (or, with null, clears) `webhook_configured_at` on connections, as the owner role (no tenant scope needed). */
async function setWebhookConfigured(ids: (string | undefined)[], at: Date | null): Promise<void> {
  const known = ids.filter((id): id is string => id !== undefined);
  if (known.length === 0) return;
  const url = new URL(t.pg.adminUrl);
  url.pathname = '/agentdesk';
  const pool = new pg.Pool({ connectionString: url.toString(), max: 1 });
  try {
    await pool.query('update connections set webhook_configured_at = $2 where id = any($1::uuid[])', [known, at]);
  } finally {
    await pool.end();
  }
}

// A gitlab.com stand-in answers the plugin's requests (user, token self, project, repositories); any other host is
// refused, so nothing reaches the network.
let glSeq = 0;
const glTokens = new Map<string, { user: object; self: object }>();
function gitlabStandIn(input: string | URL | Request, init?: RequestInit): Promise<Response> {
  const target = new URL(input instanceof Request ? input.url : input.toString());
  if (target.hostname !== 'gitlab.com') return Promise.reject(new Error(`no network in tests: ${target.hostname}`));
  const path = target.pathname.replace(/^\/api\/v4/, '');
  const answer = (data: unknown, status = 200): Promise<Response> =>
    Promise.resolve(new Response(JSON.stringify(data), { status, headers: { 'content-type': 'application/json' } }));
  const entry = glTokens.get((new Headers(init?.headers).get('authorization') ?? '').replace(/^Bearer /, ''));
  if (!entry) return answer({ message: '401 Unauthorized' }, 401);
  if (path === '/user') return answer(entry.user);
  if (path === '/personal_access_tokens/self') return answer(entry.self);
  const project = /^\/projects\/(\d+)$/.exec(path);
  if (project?.[1]) return answer({ id: Number(project[1]), path_with_namespace: `acme/p${project[1]}` });
  if (path === '/projects') {
    const repos = Array.from({ length: glSeq }, (_, i) => ({
      id: i + 1,
      path_with_namespace: `acme/p${i + 1}`,
      visibility: 'private',
      default_branch: 'main',
      last_activity_at: '2026-11-10T09:30:00.000Z',
      open_issues_count: 0,
      namespace: { full_path: 'acme' },
    }));
    return answer(repos);
  }
  return answer({ message: '404 Not Found' }, 404);
}
/** A project access token the stand-in knows; each call is a GitLab project of its own. */
function glProjectToken(): { token: string; path: string } {
  glSeq += 1;
  const token = `glpat-pj${String(glSeq).padStart(4, '0')}aaaaaaaaaaaaaa`;
  glTokens.set(token, {
    user: { id: 700 + glSeq, username: `project_${glSeq}_bot_x`, bot: true },
    self: { scopes: ['api', 'write_repository'], active: true, revoked: false, expires_at: '2099-06-30' },
  });
  return { token, path: `acme/p${glSeq}` };
}

/** A project made by name only: no repository, no board and no connection. */
async function createBareProject(name: string, cookie = alice): Promise<ProjectDto> {
  const res = await t.app.inject({ method: 'POST', url: '/api/projects', headers: { cookie }, payload: { name } });
  expect(res.statusCode, res.body).toBe(201);
  return res.json() as ProjectDto;
}
/**
 * The create body of the removed create-with-connections contract (webhook by default). Create takes no sides now, so
 * the tests that still send one are red until they are moved to PATCH repository and board.
 */
const legacySideBody = (overrides: Record<string, unknown> = {}): Record<string, unknown> => ({
  triggerMode: 'webhook',
  ...overrides,
});
const patch = (id: string, payload: Record<string, unknown>, cookie = alice) =>
  t.app.inject({ method: 'PATCH', url: `/api/projects/${id}`, headers: { cookie }, payload });

describe('projects', () => {
  it('creates a webhook project with defaults, agent row, and no schedule', async () => {
    const res = await createProject({});
    expect(res.statusCode).toBe(200);
    const p = expectContract('projects.update', res) as ProjectDto;
    // The connection is the project's own: both sides use the one it owns.
    const owned = await asOrg(await aliceOrgId(), 'select id from connections where owner_project_id = $1', [p.id]);
    expect(owned.rows).toHaveLength(1);
    expect(p).toMatchObject({
      setupStep: 'agent',
      triggerMode: 'webhook',
      codeConnectionId: owned.rows[0]?.['id'],
      boardConnectionId: owned.rows[0]?.['id'],
      codeProvider: 'fake',
      repoUrl: expect.stringMatching(/^https:\/\/fake\.invalid\/dev\/demo-\d+$/),
      skillFileBaseUrl: expect.stringMatching(/^https:\/\/fake\.invalid\/dev\/demo-\d+\/-\/blob\/main\/$/),
      defaultBranch: expect.any(String),
      counts: { needsYou: 0, running: 0, queued: 0 },
      lastRunAt: null,
    });
    expect(p.name).toBe(p.repoPath);
    expect(t.temporal.callsOfKind('scheduleCreate')).toHaveLength(0);
    const agents = await asOrg(
      await aliceOrgId(),
      'select name, model, max_turns, timeout_seconds from agents where project_id = $1',
      [p.id],
    );
    expect(agents.rows).toEqual([{ name: 'Claude', model: 'sonnet', max_turns: 50, timeout_seconds: 86400 }]);
    const cur = await asOrg(await aliceOrgId(), 'select 1 from poll_cursors where project_id = $1', [p.id]);
    expect(cur.rows).toHaveLength(0);

    const get = await t.app.inject({ method: 'GET', url: `/api/projects/${p.id}`, headers: { cookie: alice } });
    expectContract('projects.get', get);
    const list = await t.app.inject({ method: 'GET', url: '/api/projects', headers: { cookie: alice } });
    expect((expectContract('projects.list', list) as Page<ProjectDto>).items.some((x) => x.id === p.id)).toBe(true);
  });

  it('projects with no recorded default branch have no skill file prefix', async () => {
    const created = (await createProject({})).json() as ProjectDto;
    await asOrg(aliceOrg, 'update projects set default_branch = null where id = $1', [created.id]);
    const got = await t.app.inject({ method: 'GET', url: `/api/projects/${created.id}`, headers: { cookie: alice } });
    const p = expectContract('projects.get', got) as ProjectDto;
    expect(p.defaultBranch).toBeNull();
    expect(p.skillFileBaseUrl).toBeNull();
    const list = await t.app.inject({ method: 'GET', url: '/api/projects', headers: { cookie: alice } });
    const page = expectContract('projects.list', list) as Page<ProjectDto>;
    expect(page.items.find((x) => x.id === created.id)?.skillFileBaseUrl).toBeNull();
  });

  it('a project whose code connection is not visible in its org has no repository link', async () => {
    // Installing in Bob's org gives us a real connection that Alice's RLS scope cannot see. Pointing the project at it
    // is the same state the API sees when a connection was removed from the org.
    // A separate org keeps the placeholder project that owns the connection out of Bob's project list.
    const otherOrg = (await createOrg(t, 'Orphan Org', 'orphan-org')).id;
    const otherOwner = await inviteAndLogin(t, otherOrg, 'orphan-org', 'owner', { type: 'org' });
    const bobConnection = await installFake(t, otherOwner);
    expect(bobConnection).not.toBe('');

    const created = (await createProject({})).json() as ProjectDto;
    await asOrg(aliceOrg, 'update projects set code_connection_id = $1, repo_path = $2 where id = $3', [
      bobConnection,
      `dev/orphan-${randomUUID()}`,
      created.id,
    ]);
    const got = await t.app.inject({ method: 'GET', url: `/api/projects/${created.id}`, headers: { cookie: alice } });
    const p = expectContract('projects.get', got) as ProjectDto;
    expect(p).toMatchObject({ repoUrl: null, skillFileBaseUrl: null, codeProvider: null });
    const list = await t.app.inject({ method: 'GET', url: '/api/projects', headers: { cookie: alice } });
    const page = expectContract('projects.list', list) as Page<ProjectDto>;
    expect(page.items.find((x) => x.id === created.id)).toMatchObject({
      repoUrl: null,
      skillFileBaseUrl: null,
      codeProvider: null,
    });
  });

  it('BR-50: create writes exactly one placeholder default agent; a second project gets its own', async () => {
    const q =
      'select provider, name, model, max_turns, is_default, credential_secret_name, credential_type from agents where project_id = $1';
    const a = (await createProject({})).json() as ProjectDto;
    const b = (await createProject({})).json() as ProjectDto;
    const placeholder = {
      provider: 'claude',
      name: 'Claude',
      model: 'sonnet',
      max_turns: 50,
      is_default: true,
      credential_secret_name: null,
      credential_type: null,
    };
    expect((await asOrg(aliceOrg, q, [a.id])).rows).toEqual([placeholder]);
    expect((await asOrg(aliceOrg, q, [b.id])).rows).toEqual([placeholder]);
    expect(a.setupStep).toBe('agent');
    const agent = await t.app.inject({ method: 'GET', url: `/api/projects/${a.id}/agent`, headers: { cookie: alice } });
    expect(agent.statusCode).toBe(200);
    expect(agent.json()).toMatchObject({ projectId: a.id, name: 'Claude', provider: 'claude', isDefault: true });
  });

  it('a failed create leaves no project and no agent behind', async () => {
    const first = (await createProject({})).json() as ProjectDto;
    const second = await createBareProject('second');
    const count = async () => Number((await asOrg(aliceOrg, 'select count(*)::int as n from agents')).rows[0]?.['n']);
    const before = await count();
    // Connections belong to one project, so the first project's connection is not found for the second.
    const dup = await patch(second.id, {
      repository: { connectionId: first.codeConnectionId, path: first.repoPath },
      triggerMode: 'webhook',
    });
    expect(dup.statusCode).toBe(404);
    expect(await count()).toBe(before);
    const read = await t.app.inject({ method: 'GET', url: `/api/projects/${second.id}`, headers: { cookie: alice } });
    expect(expectContract('projects.get', read)).toMatchObject({ repoPath: null, codeConnectionId: null });
  });

  it('BR-45: PATCH stores the five project-wide limits and GET returns them', async () => {
    const p = (await createProject({})).json() as ProjectDto;
    expect(p).toMatchObject({
      timeoutSeconds: 86400,
      pausedKeepSeconds: 604800,
      doneKeepSeconds: 86400,
      idleEndSeconds: 300,
      autoResumeMax: 5,
    });
    const limits = {
      timeoutSeconds: 3600,
      pausedKeepSeconds: 7200,
      doneKeepSeconds: 0,
      idleEndSeconds: 600,
      autoResumeMax: 2,
    };
    const res = await patch(p.id, limits);
    expect(res.statusCode).toBe(200);
    expect(expectContract('projects.update', res)).toMatchObject(limits);
    const got = await t.app.inject({ method: 'GET', url: `/api/projects/${p.id}`, headers: { cookie: alice } });
    expect(expectContract('projects.get', got)).toMatchObject(limits);
    const row = await asOrg(
      aliceOrg,
      'select timeout_seconds, paused_keep_seconds, done_keep_seconds, idle_end_seconds, auto_resume_max from projects where id = $1',
      [p.id],
    );
    expect(row.rows).toEqual([
      {
        timeout_seconds: 3600,
        paused_keep_seconds: 7200,
        done_keep_seconds: 0,
        idle_end_seconds: 600,
        auto_resume_max: 2,
      },
    ]);
  });

  it.each([
    { timeoutSeconds: 59 },
    { timeoutSeconds: 604801 },
    { pausedKeepSeconds: 3599 },
    { doneKeepSeconds: 604801 },
    { autoResumeMax: 11 },
  ])('PATCH refuses out-of-range limit %o and stores nothing', async (bad) => {
    const p = (await createProject({})).json() as ProjectDto;
    expect((await patch(p.id, bad)).statusCode).toBe(400);
    const got = await t.app.inject({ method: 'GET', url: `/api/projects/${p.id}`, headers: { cookie: alice } });
    expect(got.json()).toMatchObject({ timeoutSeconds: 86400, autoResumeMax: 5, idleEndSeconds: 300 });
  });

  describe('idle release settings', () => {
    const DEFAULTS = { idleEndSeconds: 300, keptDoneSessionsMax: 10, autoRequeue: false };
    const CHANGED = { idleEndSeconds: 45, keptDoneSessionsMax: 0, autoRequeue: true };
    const newProject = async () => (await createProject({})).json() as ProjectDto;
    const readProject = async (id: string) =>
      expectContract(
        'projects.get',
        await t.app.inject({ method: 'GET', url: `/api/projects/${id}`, headers: { cookie: alice } }),
      ) as ProjectDto;

    it('a new project reads idle time 300, 10 kept finished runs and auto requeue off', async () => {
      const p = await newProject();
      expect(p).toMatchObject(DEFAULTS);
      expect(await readProject(p.id)).toMatchObject(DEFAULTS);
    });

    it('PATCH saves and returns the idle release settings of that project only', async () => {
      const p = await newProject();
      const other = await newProject();
      const res = await patch(p.id, CHANGED);
      expect(res.statusCode, res.body).toBe(200);
      expect(expectContract('projects.update', res)).toMatchObject(CHANGED);
      expect(await readProject(p.id)).toMatchObject(CHANGED);
      expect(await readProject(other.id)).toMatchObject(DEFAULTS);
    });

    it.each([
      ['idleEndSeconds', 29],
      ['idleEndSeconds', 601],
      ['idleEndSeconds', 45.5],
      ['idleEndSeconds', -1],
      ['keptDoneSessionsMax', -1],
    ] as const)('PATCH with %s %s is a 400 with the field pointer and saves nothing', async (field, value) => {
      const p = await newProject();
      const res = await patch(p.id, { autoRequeue: true, [field]: value });
      expect(res.statusCode, res.body).toBe(400);
      expect(res.json<{ errors: { pointer: string }[] }>().errors.map((e) => e.pointer)).toContain(`/${field}`);
      expect(await readProject(p.id)).toMatchObject(DEFAULTS);
    });

    it('idle release settings need project:update and stay inside the org and the project', async () => {
      const p1 = await newProject();
      const p2 = await newProject();
      const member = await inviteAndLogin(t, aliceOrg, 'idle-member', 'member', { type: 'org' });
      const viewer = await inviteAndLogin(t, aliceOrg, 'idle-viewer', 'viewer', { type: 'org' });
      const p1Admin = await inviteAndLogin(t, aliceOrg, 'idle-p1-admin', 'admin', {
        type: 'project',
        projectIds: [p1.id],
      });
      for (const cookie of [member, viewer]) {
        expect((await patch(p2.id, CHANGED, cookie)).statusCode).toBe(403);
      }
      expect((await patch(p2.id, CHANGED, bob)).statusCode).toBe(404);
      expect((await patch(p2.id, CHANGED, p1Admin)).statusCode).toBe(404);
      expect(await readProject(p2.id)).toMatchObject(DEFAULTS);
      expect((await patch(p1.id, CHANGED, p1Admin)).statusCode).toBe(200);
    });

    it('the audit entry of a PATCH lists the kept finished runs and auto requeue changes', async () => {
      const p = await newProject();
      expect((await patch(p.id, { keptDoneSessionsMax: 3, autoRequeue: true })).statusCode).toBe(200);
      const rows = await asOrg(
        aliceOrg,
        `select payload from audit_log where action = 'PATCH projects.update' and $1 = any(project_ids)`,
        [p.id],
      );
      expect(rows.rows.map((r) => r['payload'])).toContainEqual(
        expect.objectContaining({
          from: { keptDoneSessionsMax: 10, autoRequeue: false },
          to: { keptDoneSessionsMax: 3, autoRequeue: true },
        }),
      );
    });
  });

  it("answers 404 for a second project using the first project's connection and for a foreign connection", async () => {
    const first = (await createProject({ repoPath: 'dev/dup' })).json() as ProjectDto;
    expect(first.id).toBeDefined();
    // The same repository on that connection from another project: the connection is the first project's alone.
    const second = await createBareProject('second');
    const dup = await patch(second.id, {
      repository: { connectionId: first.codeConnectionId, path: 'dev/dup' },
      triggerMode: 'webhook',
    });
    expect(dup.statusCode).toBe(404);
    const foreign = await createProject({}, bob);
    expect(foreign.statusCode).toBe(404);
    // The refused save left org B a project with no sides; remove it so org B's list stays empty for other tests.
    const dropped = await t.app.inject({
      method: 'DELETE',
      url: `/api/projects/${foreign.projectId}`,
      headers: { cookie: bob },
    });
    expect(dropped.statusCode).toBe(204);
  });

  it('org boundary: bob gets 404 for alice project and an empty list', async () => {
    const p = (await createProject({})).json() as ProjectDto;
    for (const [method, url] of [
      ['GET', `/api/projects/${p.id}`],
      ['GET', `/api/projects/${p.id}/connection`],
      ['PATCH', `/api/projects/${p.id}`],
      ['DELETE', `/api/projects/${p.id}`],
    ] as const) {
      const res = await t.app.inject({
        method,
        url,
        headers: { cookie: bob },
        ...(method === 'PATCH' ? { payload: {} } : {}),
      });
      expect(res.statusCode, `${method} ${url}`).toBe(404);
    }
    const list = await t.app.inject({ method: 'GET', url: '/api/projects', headers: { cookie: bob } });
    expect(expectContract('projects.list', list)).toEqual({ items: [], page: 1, pageSize: 20, total: 0 });
    const still = await t.app.inject({ method: 'GET', url: `/api/projects/${p.id}`, headers: { cookie: alice } });
    expect(still.statusCode).toBe(200);
  });

  it('polling create records schedule poll-{id} at 300s and a cursor; PATCH to webhook deletes it', async () => {
    const p = expectContract('projects.update', await createProject({ triggerMode: 'polling' })) as ProjectDto;
    expect(p.pollIntervalSeconds).toBe(600);
    const creates = t.temporal.callsOfKind('scheduleCreate');
    expect(creates).toHaveLength(1);
    expect(creates[0]?.scheduleId).toBe(`poll-${p.id}`);
    expect(creates[0]?.args[0]).toMatchObject({
      scheduleId: `poll-${p.id}`,
      spec: { intervals: [{ every: 600_000 }] },
      action: {
        type: 'startWorkflow',
        workflowType: 'PollOnceWorkflow',
        taskQueue: 'agentdesk',
        args: [{ orgId: expect.any(String), projectId: p.id }],
      },
    });
    const cur = await asOrg(await aliceOrgId(), 'select since from poll_cursors where project_id = $1', [p.id]);
    expect(cur.rows).toHaveLength(1);
    expect(cur.rows[0].since).toBeInstanceOf(Date);

    const conn = await t.app.inject({
      method: 'GET',
      url: `/api/projects/${p.id}/connection`,
      headers: { cookie: alice },
    });
    const dto = expectContract('projects.connection', conn) as {
      mode: string;
      polling: { intervalSeconds: number } | null;
    };
    expect(dto.mode).toBe('polling');
    expect(dto.polling?.intervalSeconds).toBe(600);

    // interval change updates the schedule
    const upd = await patch(p.id, { pollIntervalSeconds: 600 });
    expect(expectContract('projects.update', upd)).toMatchObject({ pollIntervalSeconds: 600 });
    expect(t.temporal.callsOfKind('scheduleUpdate').map((c) => c.scheduleId)).toEqual([`poll-${p.id}`]);

    // The name-only create synced the (empty) schedule once; count only the switch's own calls.
    t.temporal.reset();
    const wh = await patch(p.id, { triggerMode: 'webhook' });
    expect(expectContract('projects.update', wh)).toMatchObject({ triggerMode: 'webhook' });
    expect(t.temporal.callsOfKind('scheduleDelete').map((c) => c.scheduleId)).toEqual([`poll-${p.id}`]);
  });

  it('PATCH to polling creates the schedule and a cursor', async () => {
    const p = (await createProject({})).json() as ProjectDto;
    await patch(p.id, { triggerMode: 'polling', pollIntervalSeconds: 900 });
    const creates = t.temporal.callsOfKind('scheduleCreate');
    expect(creates[0]?.args[0]).toMatchObject({ spec: { intervals: [{ every: 900_000 }] } });
    const cur = await asOrg(await aliceOrgId(), 'select 1 from poll_cursors where project_id = $1', [p.id]);
    expect(cur.rows).toHaveLength(1);
  });

  it('setupStep only moves forward', async () => {
    const p = (await createProject({})).json() as ProjectDto;
    expect(((await patch(p.id, { setupStep: 'rules' })).json() as ProjectDto).setupStep).toBe('rules');
    const back = await patch(p.id, { setupStep: 'skills' });
    expect(back.statusCode).toBe(200);
    expect((back.json() as ProjectDto).setupStep).toBe('rules');
    expect(((await patch(p.id, { setupStep: 'ready' })).json() as ProjectDto).setupStep).toBe('ready');
  });

  it('setupStep accepts agent → setup → skills and ignores skills → setup', async () => {
    const p = (await createProject({})).json() as ProjectDto;
    expect(((await patch(p.id, { setupStep: 'setup' })).json() as ProjectDto).setupStep).toBe('setup');
    expect(((await patch(p.id, { setupStep: 'skills' })).json() as ProjectDto).setupStep).toBe('skills');
    const back = await patch(p.id, { setupStep: 'setup' });
    expect(back.statusCode).toBe(200);
    expect((back.json() as ProjectDto).setupStep).toBe('skills');
  });

  describe('runner size and derived concurrency (BR-8, BR-9, BR-31)', () => {
    const runner = { cpuMillicores: 1000, memoryMiB: 2048 };

    async function setOrgLimits(orgId: string, cpuMax: number, memMax: number): Promise<void> {
      for (const [dimension, maximum] of [
        ['cpu', cpuMax],
        ['memory', memMax],
      ] as const) {
        await t.db.pool.query(
          `insert into platform_org_allocations (target_org_id, dimension, guaranteed, maximum)
           values ($1, $2, 0, $3)
           on conflict (target_org_id, dimension) do update set maximum = excluded.maximum`,
          [orgId, dimension, maximum],
        );
      }
    }
    async function setProjectLimits(projectId: string, cpuMax: number, memMax: number): Promise<void> {
      for (const [dimension, maximum] of [
        ['cpu', cpuMax],
        ['memory', memMax],
      ] as const) {
        await asOrg(
          aliceOrg,
          `insert into resource_allocations (org_id, project_id, dimension, guaranteed, maximum)
           values ($1, $2, $3, 0, $4)
           on conflict (org_id, project_id, dimension) do update set maximum = excluded.maximum`,
          [aliceOrg, projectId, dimension, maximum],
        );
      }
    }
    const auditRows = (projectId: string) =>
      asOrg(
        aliceOrg,
        `select action, payload, project_ids from audit_log where action = 'project.runner_size.updated' and $1 = any(project_ids)`,
        [projectId],
      );

    it('a project admin sets the runner size and the DTO derives maxConcurrentRuns from it', async () => {
      await setOrgLimits(aliceOrg, 16000, 65536);
      const p = (await createProject({})).json() as ProjectDto;
      await setProjectLimits(p.id, 4000, 4096);
      const res = await patch(p.id, { runnerSize: runner });
      expect(res.statusCode).toBe(200);
      // CPU allows 4, memory allows 2: the lower wins.
      expect(expectContract('projects.update', res)).toMatchObject({ runnerSize: runner, maxConcurrentRuns: 2 });
      const got = await t.app.inject({ method: 'GET', url: `/api/projects/${p.id}`, headers: { cookie: alice } });
      expect(expectContract('projects.get', got)).toMatchObject({ runnerSize: runner, maxConcurrentRuns: 2 });
      // One page holds every project of the org, so the new one is on it however many earlier tests made.
      const list = await t.app.inject({ method: 'GET', url: '/api/projects?pageSize=100', headers: { cookie: alice } });
      const row = (expectContract('projects.list', list) as Page<ProjectDto>).items.find((x) => x.id === p.id);
      expect(row).toMatchObject({ runnerSize: runner, maxConcurrentRuns: 2 });
      // The signal path is gone: saving a runner size starts or signals no gate.
      expect(t.temporal.callsOfKind('signalWithStart')).toHaveLength(0);
      // The size is the default runner's, and projects.runner_* mirrors it.
      const def = await asOrg(aliceOrg, 'select size from runners where project_id = $1 and is_default', [p.id]);
      expect(def.rows).toEqual([{ size: runner }]);
      expect(
        (
          await asOrg(
            aliceOrg,
            'select runner_cpu_millicores as cpu, runner_memory_mib as mem from projects where id = $1',
            [p.id],
          )
        ).rows,
      ).toEqual([{ cpu: 1000, mem: 2048 }]);
    });

    it('BR-46: a non-default runner size leaves maxConcurrentRuns and projects.runner_* unchanged; making it default changes both', async () => {
      await setOrgLimits(aliceOrg, 16000, 65536);
      const p = (await createProject({})).json() as ProjectDto;
      await setProjectLimits(p.id, 4000, 4096);
      const before = (
        await t.app.inject({ method: 'GET', url: `/api/projects/${p.id}`, headers: { cookie: alice } })
      ).json() as ProjectDto;
      const created = await t.app.inject({
        method: 'POST',
        url: `/api/projects/${p.id}/runners`,
        headers: { cookie: alice },
        payload: { name: 'Large' },
      });
      expect(created.statusCode).toBe(201);
      const id = (created.json() as { id: string }).id;
      const size = await t.app.inject({
        method: 'PUT',
        url: `/api/runners/${id}/size`,
        headers: { cookie: alice },
        payload: { size: runner },
      });
      expect(size.statusCode).toBe(200);
      const mid = (
        await t.app.inject({ method: 'GET', url: `/api/projects/${p.id}`, headers: { cookie: alice } })
      ).json() as ProjectDto;
      expect(mid.runnerSize).toBeNull();
      expect(mid.maxConcurrentRuns).toBe(before.maxConcurrentRuns);
      const mirror = () =>
        asOrg(aliceOrg, 'select runner_cpu_millicores as cpu, runner_memory_mib as mem from projects where id = $1', [
          p.id,
        ]);
      expect((await mirror()).rows).toEqual([{ cpu: null, mem: null }]);
      const made = await t.app.inject({
        method: 'POST',
        url: `/api/runners/${id}/default`,
        headers: { cookie: alice },
      });
      expect(made.statusCode).toBe(200);
      const after = (
        await t.app.inject({ method: 'GET', url: `/api/projects/${p.id}`, headers: { cookie: alice } })
      ).json() as ProjectDto;
      expect(after).toMatchObject({ runnerSize: runner, maxConcurrentRuns: 2 });
      expect((await mirror()).rows).toEqual([{ cpu: 1000, mem: 2048 }]);
    });

    it('BR-46: project create seeds one Default runner with no size', async () => {
      const p = (await createProject({})).json() as ProjectDto;
      const rows = await asOrg(aliceOrg, 'select name, is_default, size from runners where project_id = $1', [p.id]);
      expect(rows.rows).toEqual([{ name: 'Default', is_default: true, size: null }]);
    });

    it('a runner size above the project maximum is 409 runner_over_maximum and nothing is saved', async () => {
      await setOrgLimits(aliceOrg, 16000, 65536);
      const p = (await createProject({})).json() as ProjectDto;
      await setProjectLimits(p.id, 4000, 4096);
      const res = await patch(p.id, { runnerSize: { cpuMillicores: 5000, memoryMiB: 2048 } });
      expect(res.statusCode).toBe(409);
      const body = res.json() as { type: string; errors: { pointer: string }[] };
      expect(body.type).toBe('runner_over_maximum');
      expect(body.errors.map((e) => e.pointer)).toEqual(['/runnerSize/cpuMillicores']);
      const after = await t.app.inject({ method: 'GET', url: `/api/projects/${p.id}`, headers: { cookie: alice } });
      expect((after.json() as ProjectDto).runnerSize).toBeNull();
      expect((await auditRows(p.id)).rows).toEqual([]);
    });

    it('a project with no saved runner size carries the platform default, and keeps it once its own is set (#499)', async () => {
      await setOrgLimits(aliceOrg, 16000, 65536);
      const p = (await createProject({})).json() as ProjectDto;
      await setProjectLimits(p.id, 4000, 4096);
      const before = expectContract(
        'projects.get',
        await t.app.inject({ method: 'GET', url: `/api/projects/${p.id}`, headers: { cookie: alice } }),
      ) as ProjectDto;
      expect(before.runnerSize).toBeNull();
      expect(before.defaultRunnerSize.cpuMillicores).toBeGreaterThan(0);
      expect(before.defaultRunnerSize.memoryMiB).toBeGreaterThan(0);
      const res = await patch(p.id, { runnerSize: runner });
      expect((res.json() as ProjectDto).defaultRunnerSize).toEqual(before.defaultRunnerSize);
    });

    it('a runner size of zero is refused', async () => {
      const p = (await createProject({})).json() as ProjectDto;
      for (const runnerSize of [
        { cpuMillicores: 0, memoryMiB: 2048 },
        { cpuMillicores: 1000, memoryMiB: 0 },
      ]) {
        expect((await patch(p.id, { runnerSize })).statusCode).toBe(400);
      }
    });

    it('a project with no limits derives 0 runs at once', async () => {
      await setOrgLimits(aliceOrg, 0, 0);
      const p = (await createProject({})).json() as ProjectDto;
      const res = await patch(p.id, { runnerSize: runner });
      expect(res.statusCode).toBe(200);
      expect((res.json() as ProjectDto).maxConcurrentRuns).toBe(0);
      expect(
        (
          (
            await t.app.inject({ method: 'GET', url: `/api/projects/${p.id}`, headers: { cookie: alice } })
          ).json() as ProjectDto
        ).maxConcurrentRuns,
      ).toBe(0);
    });

    it('BR-31: lowering the project maximum below a set runner size is saved by the limits and keeps the runner size', async () => {
      await setOrgLimits(aliceOrg, 16000, 65536);
      const p = (await createProject({})).json() as ProjectDto;
      await setProjectLimits(p.id, 4000, 4096);
      expect((await patch(p.id, { runnerSize: runner })).statusCode).toBe(200);
      await setProjectLimits(p.id, 500, 4096);
      const got = await t.app.inject({ method: 'GET', url: `/api/projects/${p.id}`, headers: { cookie: alice } });
      expect(expectContract('projects.get', got)).toMatchObject({ runnerSize: runner, maxConcurrentRuns: 0 });
    });

    it('a request with maxConcurrentRuns is not stored and signals nothing', async () => {
      await setOrgLimits(aliceOrg, 16000, 65536);
      const p = (await createProject({})).json() as ProjectDto;
      await setProjectLimits(p.id, 4000, 4096);
      await patch(p.id, { runnerSize: runner });
      t.temporal.reset();
      const res = await patch(p.id, { maxConcurrentRuns: 9 });
      expect(res.statusCode).toBe(200);
      expect((res.json() as ProjectDto).maxConcurrentRuns).toBe(2);
      expect(t.temporal.callsOfKind('signalWithStart')).toHaveLength(0);
      const row = await asOrg(aliceOrg, 'select max_concurrent_runs from projects where id = $1', [p.id]);
      expect(row.rows[0]?.['max_concurrent_runs']).not.toBe(9);
    });

    it('writes an audit row with the before and after numbers only', async () => {
      await setOrgLimits(aliceOrg, 16000, 65536);
      const p = (await createProject({})).json() as ProjectDto;
      await setProjectLimits(p.id, 4000, 8192);
      await patch(p.id, { runnerSize: runner });
      await patch(p.id, { runnerSize: { cpuMillicores: 2000, memoryMiB: 4096 } });
      const rows = (await auditRows(p.id)).rows;
      expect(rows).toHaveLength(2);
      expect(rows.map((r) => r['payload'])).toEqual(
        expect.arrayContaining([
          {
            actorKind: 'member',
            projectId: p.id,
            runnerName: 'Default',
            runnerId: expect.any(String),
            before: null,
            after: runner,
          },
          {
            actorKind: 'member',
            projectId: p.id,
            runnerName: 'Default',
            runnerId: expect.any(String),
            before: runner,
            after: { cpuMillicores: 2000, memoryMiB: 4096 },
          },
        ]),
      );
    });

    it('an unchanged runner size writes no audit row', async () => {
      await setOrgLimits(aliceOrg, 16000, 65536);
      const p = (await createProject({})).json() as ProjectDto;
      await setProjectLimits(p.id, 4000, 8192);
      await patch(p.id, { runnerSize: runner });
      await patch(p.id, { runnerSize: runner });
      expect((await auditRows(p.id)).rows).toHaveLength(1);
    });

    it('roles: a member gets 403, an admin of P1 gets 404 for P2, and an admin of P1 can set P1', async () => {
      await setOrgLimits(aliceOrg, 16000, 65536);
      const p1 = (await createProject({})).json() as ProjectDto;
      const p2 = (await createProject({})).json() as ProjectDto;
      await setProjectLimits(p1.id, 4000, 8192);
      const member = await inviteAndLogin(t, aliceOrg, 'rs-member', 'member', { type: 'org' });
      const admin = await inviteAndLogin(t, aliceOrg, 'rs-admin', 'admin', { type: 'project', projectIds: [p1.id] });
      expect((await patch(p1.id, { runnerSize: runner }, member)).statusCode).toBe(403);
      expect((await patch(p2.id, { runnerSize: runner }, admin)).statusCode).toBe(404);
      expect((await patch(p1.id, { runnerSize: runner }, admin)).statusCode).toBe(200);
      const p2After = await t.app.inject({ method: 'GET', url: `/api/projects/${p2.id}`, headers: { cookie: alice } });
      expect((p2After.json() as ProjectDto).runnerSize).toBeNull();
    });

    it('another org gets 404 and changes nothing', async () => {
      const p = (await createProject({})).json() as ProjectDto;
      expect((await patch(p.id, { runnerSize: runner }, bob)).statusCode).toBe(404);
    });
  });

  it('computes counts in the list from runs', async () => {
    const p = (await createProject({})).json() as ProjectDto;
    const orgId = await aliceOrgId();
    const ins = (status: string, ref: string) =>
      asOrg(
        orgId,
        `insert into runs (org_id, project_id, command, skill_name, ticket_ref, ticket_kind, checkout_ref, status, trigger_source)
         values ($1,$2,'/x','x',$3,'issue','main',$4,'manual')`,
        [orgId, p.id, ref, status],
      );
    await ins('queued', 'a#1');
    await ins('queued', 'a#2');
    await ins('running', 'a#3');
    await ins('idle', 'a#4');
    await ins('succeeded', 'a#5');
    const get = await t.app.inject({ method: 'GET', url: `/api/projects/${p.id}`, headers: { cookie: alice } });
    const dto = expectContract('projects.get', get) as ProjectDto;
    expect(dto.counts).toEqual({ needsYou: 1, running: 2, queued: 2 });
    expect(dto.lastRunAt).not.toBeNull();
  });

  it('done run counts as running, not needs you', async () => {
    const p = (await createProject({})).json() as ProjectDto;
    const orgId = await aliceOrgId();
    await asOrg(
      orgId,
      `insert into runs (org_id, project_id, command, skill_name, ticket_ref, ticket_kind, checkout_ref, status, trigger_source)
       values ($1,$2,'/x','x','a#1','issue','main','done','manual')`,
      [orgId, p.id],
    );
    const get = await t.app.inject({ method: 'GET', url: `/api/projects/${p.id}`, headers: { cookie: alice } });
    const dto = expectContract('projects.get', get) as ProjectDto;
    expect(dto.counts).toEqual({ needsYou: 0, running: 1, queued: 0 });
  });

  it('a paused run counts as needs you, like the needs_you list, but not as running', async () => {
    const p = (await createProject({})).json() as ProjectDto;
    const orgId = await aliceOrgId();
    const ins = (status: string, ref: string) =>
      asOrg(
        orgId,
        `insert into runs (org_id, project_id, command, skill_name, ticket_ref, ticket_kind, checkout_ref, status, trigger_source)
         values ($1,$2,'/x','x',$3,'issue','main',$4,'manual')`,
        [orgId, p.id, ref, status],
      );
    await ins('idle', 'a#1');
    await ins('paused', 'a#2');
    await ins('paused', 'a#3');
    const get = await t.app.inject({ method: 'GET', url: `/api/projects/${p.id}`, headers: { cookie: alice } });
    const dto = expectContract('projects.get', get) as ProjectDto;
    // A paused run has no pod: it waits for a person, but it is not a live job.
    expect(dto.counts).toEqual({ needsYou: 3, running: 1, queued: 0 });
  });

  it('webhook connection reports the newest webhook delivery', async () => {
    const p = (await createProject({})).json() as ProjectDto;
    const empty = await t.app.inject({
      method: 'GET',
      url: `/api/projects/${p.id}/connection`,
      headers: { cookie: alice },
    });
    expect(expectContract('projects.connection', empty)).toEqual({
      mode: 'webhook',
      modes: ['webhook', 'polling', 'none'],
      webhookReady: { ready: true, reason: null },
      webhook: { lastEventAt: null, lastEventAction: null },
      polling: null,
      code: {
        mode: 'webhook',
        modes: ['webhook', 'polling', 'none'],
        webhookReady: { ready: true, reason: null },
        webhook: { lastEventAt: null, lastEventAction: null },
        polling: null,
      },
    });
    const orgId = await aliceOrgId();
    // A project saved before the choice time was recorded counts every delivery.
    await asOrg(orgId, 'update projects set board_chosen_at = null where id = $1', [p.id]);
    const ins = (id: string, channel: string, action: string, at: string) =>
      asOrg(
        orgId,
        `insert into inbound_events (provider, channel, delivery_id, org_id, project_id, outcome, action, received_at)
         values ('fake',$1,$2,$3,$4,'run_started',$5,$6)`,
        [channel, id, orgId, p.id, action, at],
      );
    await ins(`d1-${p.id}`, 'webhook', 'created', '2026-01-01T00:00:00Z');
    await ins(`d2-${p.id}`, 'webhook', 'edited', '2026-01-02T00:00:00Z');
    await ins(`d3-${p.id}`, 'poll', 'created', '2026-01-03T00:00:00Z');
    const res = await t.app.inject({
      method: 'GET',
      url: `/api/projects/${p.id}/connection`,
      headers: { cookie: alice },
    });
    const dto = expectContract('projects.connection', res) as {
      webhook: { lastEventAt: string; lastEventAction: string };
    };
    expect(dto.webhook.lastEventAction).toBe('edited');
    expect(new Date(dto.webhook.lastEventAt).toISOString()).toBe('2026-01-02T00:00:00.000Z');
  });

  it('DELETE returns 204 and removes the poll schedule', async () => {
    const p = (await createProject({ triggerMode: 'polling', pollIntervalSeconds: 600 })).json() as ProjectDto;
    t.temporal.reset();
    const res = await t.app.inject({ method: 'DELETE', url: `/api/projects/${p.id}`, headers: { cookie: alice } });
    expect(res.statusCode).toBe(204);
    expectContract('projects.remove', res);
    expect(t.temporal.callsOfKind('scheduleDelete').map((c) => c.scheduleId)).toEqual([`poll-${p.id}`]);
    const get = await t.app.inject({ method: 'GET', url: `/api/projects/${p.id}`, headers: { cookie: alice } });
    expect(get.statusCode).toBe(404);
  });

  describe('DELETE with runs and credentials', () => {
    async function seedRunAndCredential(projectId: string, status: string): Promise<string> {
      const orgId = await aliceOrgId();
      const agent = await asOrg(orgId, 'select id from agents where project_id = $1', [projectId]);
      const agentId = String(agent.rows[0]?.id);
      await asOrg(
        orgId,
        `insert into runs (org_id, project_id, agent_id, command, skill_name, ticket_ref, ticket_kind, checkout_ref,
                           status, trigger_source)
         values ($1, $2, $3, 'fix', 'fix', '1', 'issue', 'main', $4, 'manual')`,
        [orgId, projectId, agentId, status],
      );
      const secret = credentialSecretName(orgId, agentId);
      await t.secrets.put(secret, { type: 'api_key', value: 'sk-test-credential-value' });
      return secret;
    }

    it.each(['queued', 'starting', 'running', 'idle', 'done', 'paused'])(
      'a %s run blocks the delete with a 409 problem and nothing is removed',
      async (status) => {
        const p = (await createProject({ triggerMode: 'polling' })).json() as ProjectDto;
        const secret = await seedRunAndCredential(p.id, status);
        t.temporal.reset();
        const res = await t.app.inject({ method: 'DELETE', url: `/api/projects/${p.id}`, headers: { cookie: alice } });
        expect(res.statusCode).toBe(409);
        expect(res.headers['content-type']).toContain('application/problem+json');
        expect((res.json() as { detail: string }).detail).toContain('Cancel active runs first');
        const get = await t.app.inject({ method: 'GET', url: `/api/projects/${p.id}`, headers: { cookie: alice } });
        expect(get.statusCode).toBe(200);
        expect(t.temporal.calls).toEqual([]);
        expect(await t.secrets.get(secret)).not.toBeNull();
      },
    );

    it('with only final runs: deletes the row, terminates gate-{id}, deletes the schedule and the credential Secret', async () => {
      const p = (await createProject({ triggerMode: 'polling' })).json() as ProjectDto;
      const secret = await seedRunAndCredential(p.id, 'succeeded');
      t.temporal.reset();
      const res = await t.app.inject({ method: 'DELETE', url: `/api/projects/${p.id}`, headers: { cookie: alice } });
      expect(res.statusCode).toBe(204);
      expect(t.temporal.callsOfKind('terminate').map((c) => c.workflowId)).toEqual([`gate-${p.id}`]);
      expect(t.temporal.callsOfKind('scheduleDelete').map((c) => c.scheduleId)).toEqual([`poll-${p.id}`]);
      expect(await t.secrets.get(secret)).toBeNull();
      const get = await t.app.inject({ method: 'GET', url: `/api/projects/${p.id}`, headers: { cookie: alice } });
      expect(get.statusCode).toBe(404);
    });

    it('BR-25: deletes the schedule of each schedule spawner, and none for a command spawner', async () => {
      const p = (await createProject({})).json() as ProjectDto;
      const orgId = await aliceOrgId();
      const ids: string[] = [];
      for (const name of ['nightly', 'weekly']) {
        const row = await asOrg(
          orgId,
          `insert into rules (org_id, project_id, name, trigger_type, trigger_config, prompt)
           values ($1, $2, $3, 'schedule', '{"cron":"0 9 * * 1","timeZone":"Asia/Saigon"}'::jsonb, 'p') returning id`,
          [orgId, p.id, name],
        );
        ids.push(String(row.rows[0]?.id));
      }
      const command = await asOrg(
        orgId,
        `insert into rules (org_id, project_id, name, command, trigger_type, trigger_config, prompt, target)
         values ($1, $2, 'fix', 'fix', 'command', '{"command":"fix","target":"issue","labelFilter":[]}'::jsonb, 'p', 'issue')
         returning id`,
        [orgId, p.id],
      );
      t.temporal.reset();
      const res = await t.app.inject({ method: 'DELETE', url: `/api/projects/${p.id}`, headers: { cookie: alice } });
      expect(res.statusCode).toBe(204);
      const deleted = t.temporal.callsOfKind('scheduleDelete').map((c) => c.scheduleId);
      expect(deleted).toContain(`spawn-${ids[0]}`);
      expect(deleted).toContain(`spawn-${ids[1]}`);
      expect(deleted).not.toContain(`spawn-${String(command.rows[0]?.id)}`);
    });

    describe('env entries', () => {
      async function seedEnv(projectId: string): Promise<{ secretIds: string[]; names: string[] }> {
        const orgId = await aliceOrgId();
        const secretIds: string[] = [];
        await asOrg(
          orgId,
          `insert into project_env_vars (org_id, project_id, name, kind, value, size_bytes, updated_by)
           values ($1, $2, 'PLAIN_ONE', 'plain', 'v', 10, 'u')`,
          [orgId, projectId],
        );
        for (const name of ['SECRET_ONE', 'SECRET_TWO']) {
          const r = await asOrg(
            orgId,
            `insert into project_env_vars (org_id, project_id, name, kind, mode, value, size_bytes, updated_by)
             values ($1, $2, $3, 'secret', 'exposed', null, 10, 'u') returning id`,
            [orgId, projectId, name],
          );
          const id = String(r.rows[0]?.id);
          secretIds.push(id);
          await t.secrets.put(projectEnvSecretName(orgId, id), { type: 'api_key', value: 'sk-env-value' });
        }
        return { secretIds, names: secretIds.map((id) => projectEnvSecretName(orgId, id)) };
      }

      it('env: delete removes the rows and every per-entry Secret', async () => {
        const p = (await createProject({})).json() as ProjectDto;
        const orgId = await aliceOrgId();
        const { names } = await seedEnv(p.id);
        const res = await t.app.inject({ method: 'DELETE', url: `/api/projects/${p.id}`, headers: { cookie: alice } });
        expect(res.statusCode).toBe(204);
        const rows = await asOrg(orgId, 'select id from project_env_vars where project_id = $1', [p.id]);
        expect(rows.rows).toEqual([]);
        for (const n of names) expect(await t.secrets.get(n)).toBeNull();
      });

      it('env: a failing Secret delete does not fail the project delete or skip the other Secret', async () => {
        const p = (await createProject({})).json() as ProjectDto;
        const { names } = await seedEnv(p.id);
        const original = t.secrets.delete.bind(t.secrets);
        t.secrets.delete = async (name: string) => {
          if (name === names[0]) throw new Error('boom');
          return original(name);
        };
        try {
          const res = await t.app.inject({
            method: 'DELETE',
            url: `/api/projects/${p.id}`,
            headers: { cookie: alice },
          });
          expect(res.statusCode).toBe(204);
        } finally {
          t.secrets.delete = original;
        }
        const get = await t.app.inject({ method: 'GET', url: `/api/projects/${p.id}`, headers: { cookie: alice } });
        expect(get.statusCode).toBe(404);
        expect(await t.secrets.get(names[1] as string)).toBeNull();
      });
    });

    it('with a succeeded run that keeps its session: deletes the project and signals dropSession to that run', async () => {
      const p = (await createProject({})).json() as ProjectDto;
      const orgId = await aliceOrgId();
      const kept = await asOrg(
        orgId,
        `insert into runs (org_id, project_id, command, skill_name, ticket_ref, ticket_kind, checkout_ref, status,
                           trigger_source, session_expires_at)
         values ($1,$2,'fix','fix','1','issue','main','succeeded','manual', now() + interval '1 hour') returning id`,
        [orgId, p.id],
      );
      await asOrg(
        orgId,
        `insert into runs (org_id, project_id, command, skill_name, ticket_ref, ticket_kind, checkout_ref, status, trigger_source)
         values ($1,$2,'fix','fix','2','issue','main','succeeded','manual')`,
        [orgId, p.id],
      );
      t.temporal.reset();
      const res = await t.app.inject({ method: 'DELETE', url: `/api/projects/${p.id}`, headers: { cookie: alice } });
      expect(res.statusCode).toBe(204);
      expect(t.temporal.callsOfKind('signal')).toMatchObject([
        { workflowId: `run-${String(kept.rows[0]?.id)}`, args: [SIGNAL.dropSession] },
      ]);
    });

    it('a dropSession signal to a workflow that is gone does not fail the delete', async () => {
      const p = (await createProject({})).json() as ProjectDto;
      const orgId = await aliceOrgId();
      await asOrg(
        orgId,
        `insert into runs (org_id, project_id, command, skill_name, ticket_ref, ticket_kind, checkout_ref, status,
                           trigger_source, session_expires_at)
         values ($1,$2,'fix','fix','1','issue','main','succeeded','manual', now() + interval '1 hour')`,
        [orgId, p.id],
      );
      t.temporal.reset();
      t.temporal.signalFailure = (id) => new WorkflowNotFoundError('gone', id ?? '', undefined);
      const res = await t.app.inject({ method: 'DELETE', url: `/api/projects/${p.id}`, headers: { cookie: alice } });
      expect(res.statusCode).toBe(204);
    });

    it('sends dropSession only after the delete has committed, and a failed signal does not undo the delete', async () => {
      const p = (await createProject({})).json() as ProjectDto;
      const orgId = await aliceOrgId();
      await asOrg(
        orgId,
        `insert into runs (org_id, project_id, command, skill_name, ticket_ref, ticket_kind, checkout_ref, status,
                           trigger_source, session_expires_at)
         values ($1,$2,'fix','fix','1','issue','main','succeeded','manual', now() + interval '1 hour')`,
        [orgId, p.id],
      );
      t.temporal.reset();
      let projectRowsAtSignal: number | undefined;
      t.temporal.signalHook = async () => {
        projectRowsAtSignal = (await asOrg(orgId, 'select 1 from projects where id = $1', [p.id])).rows.length;
      };
      t.temporal.signalFailure = () => new Error('unavailable');
      const res = await t.app.inject({ method: 'DELETE', url: `/api/projects/${p.id}`, headers: { cookie: alice } });
      expect(res.statusCode).toBe(204);
      expect(projectRowsAtSignal).toBe(0);
      const get = await t.app.inject({ method: 'GET', url: `/api/projects/${p.id}`, headers: { cookie: alice } });
      expect(get.statusCode).toBe(404);
    });

    it('a missing gate workflow is fine: still 204 and the Secret is deleted', async () => {
      const p = (await createProject({})).json() as ProjectDto;
      const secret = await seedRunAndCredential(p.id, 'cancelled');
      t.temporal.reset();
      t.temporal.terminateError = new WorkflowNotFoundError('not found', `gate-${p.id}`, undefined);
      const res = await t.app.inject({ method: 'DELETE', url: `/api/projects/${p.id}`, headers: { cookie: alice } });
      expect(res.statusCode).toBe(204);
      expect(await t.secrets.get(secret)).toBeNull();
    });
  });

  it('validates bodies (400 problem)', async () => {
    const bad = await t.app.inject({
      method: 'POST',
      url: '/api/projects',
      headers: { cookie: alice },
      payload: { connectionId, repoPath: 'x/y', triggerMode: 'polling', pollIntervalSeconds: 7 },
    });
    expect(bad.statusCode).toBe(400);
    const p = (await createProject({})).json() as ProjectDto;
    expect((await patch(p.id, { runnerSize: { cpuMillicores: 0, memoryMiB: 1024 } })).statusCode).toBe(400);
    // The caller may read projects, so a malformed id is a target that does not exist (the guard looks the target up
    // before the pipe parses the param).
    const badId = await t.app.inject({ method: 'GET', url: '/api/projects/not-a-uuid', headers: { cookie: alice } });
    expect(badId.statusCode).toBe(404);
  });

  it('rejects malformed or inaccessible repoPath with a /repository problem pointer', async () => {
    const long = `dev/${'a'.repeat(300)}`;
    for (const repoPath of [
      '../etc/passwd',
      'a/b/c',
      'solo',
      'dev/..',
      './x',
      'dev/a b',
      'dev/a;rm',
      long,
      'dev/missing',
    ]) {
      const res = await createProject({ repoPath });
      expect(res.statusCode, repoPath).toBe(400);
      expect((res.json() as { errors: { pointer: string }[] }).errors[0]?.pointer, repoPath).toBe('/repository');
    }
  });

  it('Temporal failures after commit are best-effort: create 201, set sides 200, update 200, delete 204', async () => {
    t.temporal.failing = true;
    const created = await createProject({ triggerMode: 'polling' });
    expect(created.statusCode).toBe(200);
    const p = created.json() as ProjectDto;
    expect((await patch(p.id, { pollIntervalSeconds: 600 })).statusCode).toBe(200);
    expect((await patch(p.id, { triggerMode: 'webhook' })).statusCode).toBe(200);
    const del = await t.app.inject({ method: 'DELETE', url: `/api/projects/${p.id}`, headers: { cookie: alice } });
    expect(del.statusCode).toBe(204);
    const gone = await t.app.inject({ method: 'GET', url: `/api/projects/${p.id}`, headers: { cookie: alice } });
    expect(gone.statusCode).toBe(404);
  });

  it('PATCH re-syncs an explicitly set polling mode (re-creates a missing schedule)', async () => {
    const p = (await createProject({ triggerMode: 'polling' })).json() as ProjectDto;
    t.temporal.reset();
    await patch(p.id, { triggerMode: 'polling' });
    expect(t.temporal.callsOfKind('scheduleUpdate')).toHaveLength(1);
  });
});

describe('POST /api/projects/:projectId/connection/poll (Check now)', () => {
  const checkNow = (id: string, cookie = alice) =>
    t.app.inject({ method: 'POST', url: `/api/projects/${id}/connection/poll`, headers: { cookie } });
  const pollingProject = async (cursor = ''): Promise<string> => {
    const p = (await createProject({ triggerMode: 'polling' })).json() as ProjectDto;
    if (cursor) await asOrg(await aliceOrgId(), `update poll_cursors set ${cursor} where project_id = $1`, [p.id]);
    t.temporal.reset();
    return p.id;
  };

  it('triggers the project poll schedule once and answers 202', async () => {
    const id = await pollingProject();
    const res = await checkNow(id);
    expect(res.statusCode).toBe(202);
    expectContract('projects.pollNow', res);
    expect(t.temporal.manualPollIds()).toEqual([`poll-now-${id}`]);
  });

  it('starts a manual poll that bypasses the interval gate, also right after a switch to Polling', async () => {
    const p = (await createProject({})).json() as ProjectDto;
    expect((await patch(p.id, { triggerMode: 'polling' })).statusCode).toBe(200);
    t.temporal.reset();
    expect((await checkNow(p.id)).statusCode).toBe(202);
    const [start] = t.temporal.callsOfKind('start');
    expect(start?.workflowId).toBe(`poll-now-${p.id}`);
    expect((start?.args[1] as { args: unknown[] }).args).toEqual([
      { orgId: await aliceOrgId(), projectId: p.id, manual: true },
    ]);
  });

  it.each([
    ['token_revoked', "paused_reason = 'token_revoked'", /token was revoked/],
    ['rate_limited', "paused_reason = 'rate_limited', next_poll_at = now() + interval '1 hour'", /rate limit/],
  ])('refuses with 409 and the reason while polling is paused (%s)', async (_name, cursor, reason) => {
    const id = await pollingProject(cursor);
    const res = await checkNow(id);
    expect(res.statusCode).toBe(409);
    expect((res.json() as { detail: string }).detail).toMatch(reason);
    expect(t.temporal.manualPollIds()).toEqual([]);
  });

  it('refuses with 409 inside a back-off window, which a poll would skip', async () => {
    const id = await pollingProject("failures = 1, next_poll_at = now() + interval '10 minutes'");
    const res = await checkNow(id);
    expect(res.statusCode).toBe(409);
    expect((res.json() as { detail: string }).detail).toMatch(/backing off/);
    expect(t.temporal.manualPollIds()).toEqual([]);
  });

  // A Webhook side has nothing to check on demand (ADR-0106): the user switches to Polling to check.
  it('refuses with 409 for a webhook project: switch to polling to check on demand', async () => {
    const p = (await createProject({})).json() as ProjectDto;
    t.temporal.reset();
    const res = await checkNow(p.id);
    expect(res.statusCode).toBe(409);
    expect(t.temporal.manualPollIds()).toEqual([]);
  });

  it('answers 409 when the schedule is missing, and 404 for another org or an unknown project', async () => {
    const id = await pollingProject();
    t.temporal.describeError = new ScheduleNotFoundError('gone', 'poll-x');
    expect((await checkNow(id)).statusCode).toBe(409);
    expect((await checkNow(id, bob)).statusCode).toBe(404);
    expect((await checkNow(randomUUID())).statusCode).toBe(404);
    expect((await t.app.inject({ method: 'POST', url: `/api/projects/${id}/connection/poll` })).statusCode).toBe(401);
  });

  it('answers 202 when a Check now is already running (a second click), and surfaces any other start error', async () => {
    const id = await pollingProject();
    t.temporal.startError = new WorkflowExecutionAlreadyStartedError('running', `poll-now-${id}`, 'PollOnceWorkflow');
    expect((await checkNow(id)).statusCode).toBe(202);
    t.temporal.startError = new Error('temporal is down');
    expect((await checkNow(id)).statusCode).toBe(500);
    t.temporal.startError = undefined;
  });

  it('is 403 for a viewer, who lacks run:create on the project', async () => {
    const id = await pollingProject();
    const carol = await inviteAndLogin(t, aliceOrg, 'carol', 'viewer', { type: 'project', projectIds: [id] });
    expect((await checkNow(id, carol)).statusCode).toBe(403);
    expect(t.temporal.manualPollIds()).toEqual([]);
  });

  it('runs for a member of the project who did not create it (BR-68)', async () => {
    const id = await pollingProject();
    const dave = await inviteAndLogin(t, aliceOrg, 'dave', 'member', { type: 'project', projectIds: [id] });
    expect((await checkNow(id, dave)).statusCode).toBe(202);
    expect(t.temporal.manualPollIds()).toEqual([`poll-now-${id}`]);
  });
});

describe('polling status and Check now in a mixed project (two poll cursors)', () => {
  /** A polling project whose board is another connection: it has a board cursor and, here, a code cursor too. */
  async function mixedPollingProject(): Promise<string> {
    const id = (await createBareProject(`mixed polling ${(seq += 1)}`)).id;
    const board = await t.app.inject({
      method: 'POST',
      url: `/api/projects/${id}/connections`,
      headers: { cookie: alice },
      payload: {
        provider: 'fake-board',
        method: 'key',
        fields: {
          site: 'https://fake-board.example.test',
          email: 'cursor@example.test',
          apiKey: 'fake-secret-board1',
          apiSecret: 'fake-secret-s1',
        },
      },
    });
    expect(board.statusCode, board.body).toBeLessThan(300);
    const saved = await projectWithSides(
      {
        codeConnectionId: connectionId,
        repoPath: `dev/demo-${seq}`,
        boardConnectionId: (board.json() as { id: string }).id,
        boardPath: 'dev/demo',
        triggerMode: 'polling',
      },
      alice,
      id,
    );
    expect(saved.statusCode, saved.body).toBe(200);
    await asOrg(
      aliceOrg,
      `insert into poll_cursors (project_id, org_id, side, since, paused_reason, next_poll_at, last_error)
       values ($1, $2, 'code', now(), 'rate_limited', now() + interval '1 hour', 'code side limited')
       on conflict (project_id, side) do update set paused_reason = excluded.paused_reason,
         next_poll_at = excluded.next_poll_at, last_error = excluded.last_error`,
      [id, aliceOrg],
    );
    // Rewriting the board row moves it after the code row in the table, so an unfiltered `limit 1` reads the code row.
    // No poll has run yet: setting the side stamped the switch time as its last check, so clear it.
    await asOrg(
      aliceOrg,
      "update poll_cursors set since = now(), last_polled_at = null where project_id = $1 and side = 'board'",
      [id],
    );
    t.temporal.reset();
    return id;
  }

  it('the polling status reports the board cursor, not the code side pause', async () => {
    const id = await mixedPollingProject();
    const res = await t.app.inject({
      method: 'GET',
      url: `/api/projects/${id}/connection`,
      headers: { cookie: alice },
    });
    expect(res.statusCode, res.body).toBe(200);
    const polling = (res.json() as ProjectConnectionDto).polling;
    expect(polling?.pausedReason).toBeNull();
    expect(polling?.lastError).toBeNull();
    expect(polling?.nextPollAt).toBeNull();
  });

  it('a healthy polling side with a last check reports the next check as that check plus its interval', async () => {
    const id = await mixedPollingProject();
    await asOrg(
      aliceOrg,
      "update poll_cursors set since = now() - interval '1 hour', last_polled_at = now() - interval '2 minutes' where project_id = $1 and side = 'board'",
      [id],
    );
    const res = await t.app.inject({
      method: 'GET',
      url: `/api/projects/${id}/connection`,
      headers: { cookie: alice },
    });
    expect(res.statusCode, res.body).toBe(200);
    const polling = (res.json() as ProjectConnectionDto).polling;
    expect(polling?.lastCheckedAt).not.toBeNull();
    const next = Date.parse(polling?.nextPollAt ?? '');
    const expected = Date.parse(polling?.lastCheckedAt ?? '') + (polling?.intervalSeconds ?? 0) * 1000;
    expect(next).toBe(expected);
  });

  it('switching the code side back to polling resets only the code cursor: no stale since, failures or pause', async () => {
    const id = await mixedPollingProject();
    await asOrg(
      aliceOrg,
      "update poll_cursors set failures = 3, since = now() - interval '2 days' where project_id = $1",
      [id],
    );
    expect((await patch(id, { codeTriggerMode: 'webhook' })).statusCode).toBe(200);
    const before = Date.now();
    expect((await patch(id, { codeTriggerMode: 'polling' })).statusCode).toBe(200);
    const rows = await asOrg(
      aliceOrg,
      'select side, since, failures, paused_reason, next_poll_at, last_error from poll_cursors where project_id = $1 order by side',
      [id],
    );
    expect(rows.rows.map((r) => r.side)).toEqual(['board', 'code']);
    const [board, code] = rows.rows;
    expect(board.failures).toBe(3);
    expect(board.since.getTime()).toBeLessThan(before - 86_400_000);
    expect(code.since.getTime()).toBeGreaterThanOrEqual(before - 1000);
    expect([code.failures, code.paused_reason, code.next_poll_at, code.last_error]).toEqual([0, null, null, null]);
  });

  it('Check now is not refused because the code side is rate limited', async () => {
    const id = await mixedPollingProject();
    const res = await t.app.inject({
      method: 'POST',
      url: `/api/projects/${id}/connection/poll`,
      headers: { cookie: alice },
    });
    expect(res.statusCode, res.body).toBe(202);
    expect(t.temporal.manualPollIds()).toEqual([`poll-now-${id}`]);
  });
});

describe('projects.list paging', () => {
  let a: string;
  let b: string;
  let aOrg: string;
  let bOrg: string;
  let aConn: string;
  let bConn: string;
  let empty: string;
  const aIds: string[] = [];
  const bIds: string[] = [];

  /** Inserts `count` projects straight into the org (the HTTP create needs a reachable repo), oldest first. */
  async function seed(orgId: string, conn: string, prefix: string, count: number, createdAt?: Date): Promise<string[]> {
    const res = await asOrg(
      orgId,
      `insert into projects (org_id, name, repo_path, code_connection_id, board_connection_id, created_at)
       select $1::uuid, $3 || g, $3 || g, $2::uuid, $2::uuid, coalesce($5::timestamptz, now() - interval '1 day' + g * interval '1 second')
       from generate_series(1, $4::int) g returning id`,
      [orgId, conn, prefix, count, createdAt ?? null],
    );
    return res.rows.map((r) => r.id as string);
  }
  const list = (cookie: string, qs = '') =>
    t.app.inject({ method: 'GET', url: `/api/projects${qs}`, headers: { cookie } });

  beforeAll(async () => {
    aOrg = (await createOrg(t, 'Paging A', 'paging-a')).id;
    bOrg = (await createOrg(t, 'Paging B', 'paging-b')).id;
    const emptyOrg = (await createOrg(t, 'Paging Empty', 'paging-empty')).id;
    a = await inviteAndLogin(t, aOrg, 'paging-a', 'owner', { type: 'org' });
    b = await inviteAndLogin(t, bOrg, 'paging-b', 'owner', { type: 'org' });
    empty = await inviteAndLogin(t, emptyOrg, 'paging-empty', 'owner', { type: 'org' });
    aConn = await installFakeConnection(a);
    bConn = await installFakeConnection(b);
    aIds.push(...(await seed(aOrg, aConn, 'paging-a/p', 26)));
    bIds.push(...(await seed(bOrg, bConn, 'paging-b/p', 30)));
    // The connection is owned by a placeholder project; hand it to a seeded one so the org lists only the seeded rows.
    await adoptConnection(t, a, aConn, aIds[0] as string);
    await adoptConnection(t, b, bConn, bIds[0] as string);
  });

  async function installFakeConnection(cookie: string): Promise<string> {
    return installFake(t, cookie);
  }

  it('returns the first 20 of 26 with the real total by default', async () => {
    const page = expectContract('projects.list', await list(a)) as Page<ProjectDto>;
    expect(page.items).toHaveLength(20);
    expect(page).toMatchObject({ total: 26, page: 1, pageSize: 20 });
    expect(page.items.map((p) => p.id)).toEqual(aIds.slice(0, 20));
  });

  it('TC-20.3: page 2 holds the last 6, oldest created first, and the pages cover every id once', async () => {
    const p1 = expectContract('projects.list', await list(a)) as Page<ProjectDto>;
    const p2 = expectContract('projects.list', await list(a, '?page=2')) as Page<ProjectDto>;
    expect(p2.items).toHaveLength(6);
    expect(p2.items.map((p) => p.id)).toEqual(aIds.slice(20));
    const all = [...p1.items, ...p2.items].map((p) => p.id);
    expect(new Set(all).size).toBe(26);
    expect([...all].sort()).toEqual([...aIds].sort());
  });

  it('orders rows with equal created_at by id, the same on every request', async () => {
    const orgId = (await createOrg(t, 'Paging Ties', 'paging-ties')).id;
    const cookie = await inviteAndLogin(t, orgId, 'paging-ties', 'owner', { type: 'org' });
    const conn = await installFakeConnection(cookie);
    const ids = await seed(orgId, conn, 'paging-ties/p', 22, new Date('2026-01-01T00:00:00Z'));
    await adoptConnection(t, cookie, conn, ids[0] as string);
    const first = (expectContract('projects.list', await list(cookie)) as Page<ProjectDto>).items.map((p) => p.id);
    const second = (expectContract('projects.list', await list(cookie)) as Page<ProjectDto>).items.map((p) => p.id);
    expect(first).toEqual(second);
    expect(first).toEqual([...ids].sort().slice(0, 20));
  });

  it('a page past the last is 200 with no items and the real total', async () => {
    const res = await list(a, '?page=3');
    expect(res.statusCode).toBe(200);
    expect(expectContract('projects.list', res)).toMatchObject({ items: [], total: 26, page: 3 });
  });

  it.each(['?page=0', '?pageSize=0', '?pageSize=101', '?page=abc', '?page=2147483648'])('%s is a 400', async (qs) => {
    expect((await list(a, qs)).statusCode).toBe(400);
  });

  it('TC-37.1, TC-37.3: counts and lists only the caller org, and an org without projects gets total 0', async () => {
    const mine = expectContract('projects.list', await list(a, '?pageSize=100')) as Page<ProjectDto>;
    expect(mine.total).toBe(26);
    expect(mine.items.some((p) => bIds.includes(p.id))).toBe(false);
    const theirs = expectContract('projects.list', await list(b, '?pageSize=100')) as Page<ProjectDto>;
    expect(theirs.total).toBe(30);
    expect(theirs.items.some((p) => aIds.includes(p.id))).toBe(false);
    expect(expectContract('projects.list', await list(empty))).toMatchObject({ items: [], total: 0 });
  });
});

describe('projects: permission (BR-18, BR-33, BR-29)', () => {
  const list = async (cookie: string) =>
    expectContract(
      'projects.list',
      await t.app.inject({ method: 'GET', url: '/api/projects', headers: { cookie } }),
    ) as Page<ProjectDto>;
  const get = (id: string, cookie = alice) =>
    t.app.inject({ method: 'GET', url: `/api/projects/${id}`, headers: { cookie } });
  const remove = (id: string, cookie: string) =>
    t.app.inject({ method: 'DELETE', url: `/api/projects/${id}`, headers: { cookie } });

  it('TC-18.1, TC-18.2, TC-33.1: a member cannot create, delete or edit a project and nothing changes', async () => {
    const p1 = (await createProject({})).json() as ProjectDto;
    const member = await inviteAndLogin(t, aliceOrg, 'proj-member', 'member', { type: 'org' });
    const before = await list(member);
    expect((await get(p1.id, member)).statusCode).toBe(200);
    t.temporal.reset();

    expect((await createProject({}, member)).statusCode).toBe(403);
    expect((await remove(p1.id, member)).statusCode).toBe(403);
    expect((await patch(p1.id, { name: 'Renamed by a member' }, member)).statusCode).toBe(403);

    const after = await list(member);
    expect(after.total).toBe(before.total);
    expect(after.items.map((x) => x.id)).toEqual(before.items.map((x) => x.id));
    expect((await get(p1.id, member)).statusCode).toBe(200);
    const reread = expectContract('projects.get', await get(p1.id)) as ProjectDto;
    expect(reread.name).toBe(p1.name);
    expect(t.temporal.calls).toEqual([]);
  });

  it('TC-29.1, TC-29.5, TC-29.6: an admin on P1 edits P1 but cannot create or delete projects', async () => {
    const p1 = (await createProject({})).json() as ProjectDto;
    const admin = await inviteAndLogin(t, aliceOrg, 'proj-admin', 'admin', { type: 'project', projectIds: [p1.id] });
    const before = await list(admin);

    const edited = await patch(p1.id, { name: 'Renamed by P1 admin' }, admin);
    expect(edited.statusCode).toBe(200);
    expect((expectContract('projects.update', edited) as ProjectDto).name).toBe('Renamed by P1 admin');
    expect((await createProject({}, admin)).statusCode).toBe(403);
    expect((await remove(p1.id, admin)).statusCode).toBe(403);

    expect((await list(admin)).items.map((x) => x.id)).toEqual(before.items.map((x) => x.id));
    expect((await get(p1.id)).statusCode).toBe(200);
  });
});

describe('projects with a repository and a board (BR-7, BR-8, BR-9, BR-10, BR-28)', () => {
  const boardFields = (email: string) => ({
    site: 'https://fake-board.example.test',
    email,
    apiKey: 'fake-secret-board1',
    apiSecret: 'fake-secret-s1',
  });
  const getProject = (id: string, cookie = alice) =>
    t.app.inject({ method: 'GET', url: `/api/projects/${id}`, headers: { cookie } });
  /** Connects a fake-board account (board only) to the project, which owns it, and returns the connection id. */
  async function connectBoard(cookie: string, email: string, projectId: string): Promise<string> {
    const res = await t.app.inject({
      method: 'POST',
      url: `/api/projects/${projectId}/connections`,
      headers: { cookie },
      payload: { provider: 'fake-board', method: 'key', fields: boardFields(email) },
    });
    expect(res.statusCode, res.body).toBeLessThan(300);
    return (res.json() as { id: string }).id;
  }
  /**
   * Builds a project with the sides the body names: create it by name, connect a fake-board account to it when the body
   * has a `boardEmail`, then set the sides with PATCH. Answers the PATCH response (the create's when that fails) with
   * `boardId`, the board connection the project owns.
   */
  async function post(payload: Record<string, unknown>, cookie = alice) {
    const { boardEmail, ...body } = payload;
    const created = await t.app.inject({
      method: 'POST',
      url: '/api/projects',
      headers: { cookie },
      payload: { name: String(body['repoPath'] ?? 'project') },
    });
    if (created.statusCode !== 201) return Object.assign(created, { boardId: undefined as string | undefined });
    const projectId = (created.json() as ProjectDto).id;
    const boardId = typeof boardEmail === 'string' ? await connectBoard(cookie, boardEmail, projectId) : undefined;
    const saved = await projectWithSides(
      { ...body, ...(boardId !== undefined ? { boardConnectionId: boardId } : {}) },
      cookie,
      projectId,
    );
    return Object.assign(saved, { boardId });
  }
  const pointers = (res: { json(): unknown }): string[] =>
    (res.json() as { errors: { pointer: string }[] }).errors.map((e) => e.pointer);

  it('creates a mixed project (fake code + fake-board board) and returns both', async () => {
    const res = await post({
      codeConnectionId: connectionId,
      repoPath: 'dev/mixed-1',
      boardEmail: 'kim@example.test',
      boardPath: 'dev/demo',
      triggerMode: 'polling',
    });
    expect(res.statusCode, res.body).toBe(200);
    const created = expectContract('projects.update', res) as ProjectDto;
    expect(created).toMatchObject({
      repoPath: 'dev/mixed-1',
      codeProvider: 'fake',
      boardProvider: 'fake-board',
      boardConnectionId: res.boardId,
      boardPath: 'dev/demo',
      codeHealth: 'working',
      boardHealth: 'working',
      boardAccountName: 'kim@example.test',
    });
    expect(created.codeConnectionId).not.toBeNull();
    expect(created.codeAccountName).not.toBeNull();
    expect(created.repoUrl).toBe('https://fake.invalid/dev/mixed-1');
    const read = expectContract('projects.get', await getProject(created.id)) as ProjectDto;
    expect(read).toMatchObject({ boardProvider: 'fake-board', boardPath: 'dev/demo', boardHealth: 'working' });
  });

  it('one connection for both sides makes a same-connection project (BR-9, BR-28)', async () => {
    const res = await post({ connectionId, repoPath: 'dev/legacy-1', triggerMode: 'webhook' });
    expect(res.statusCode, res.body).toBe(200);
    const created = expectContract('projects.update', res) as ProjectDto;
    expect(created).toMatchObject({ boardPath: 'dev/legacy-1', boardProvider: 'fake', codeProvider: 'fake' });
    expect(created.codeConnectionId).not.toBeNull();
    expect(created.boardConnectionId).toBe(created.codeConnectionId);
  });

  it('a board-only connection as code answers 400, and a board that is not listed answers 400 (BR-7)', async () => {
    const project = await createBareProject('br7 refused sides');
    const boardOnly = await connectBoard(alice, 'refused@example.test', project.id);
    const asCode = await patch(project.id, {
      repository: { connectionId: boardOnly, path: 'dev/demo-1' },
      triggerMode: 'webhook',
    });
    expect(asCode.statusCode).toBe(400);
    expect(pointers(asCode)).toEqual(['/repository']);
    const code = await installFake(t, alice, project.id);
    const asBoard = await patch(project.id, {
      repository: { connectionId: code, path: 'dev/demo-1' },
      board: { connectionId: boardOnly, path: 'dev/not-a-board' },
      triggerMode: 'webhook',
    });
    expect(asBoard.statusCode).toBe(400);
    expect(pointers(asBoard)).toEqual(['/board']);
  });

  it('a board connection of another org answers 404', async () => {
    const bobProject = await createBareProject('bob board', bob);
    const bobBoard = await connectBoard(bob, 'bob@example.test', bobProject.id);
    const res = await post({
      codeConnectionId: connectionId,
      repoPath: 'dev/demo-2',
      boardConnectionId: bobBoard,
      boardPath: 'dev/demo',
      triggerMode: 'webhook',
    });
    expect(res.statusCode).toBe(404);
    const reverse = await post({ codeConnectionId: connectionId, repoPath: 'dev/demo-2', triggerMode: 'webhook' }, bob);
    expect(reverse.statusCode).toBe(404);
  });

  it('polling on a webhook-only board plugin answers 400 (BR-10)', async () => {
    const host = t.app.get<PluginHost>(PLUGIN_HOST);
    const load = host.load.bind(host);
    host.load = async (orgId, id) => {
      const bound = await load(orgId, id);
      if (!bound?.provider || bound.row.provider !== 'fake-board') return bound;
      const manifest = { ...bound.provider.manifest, intake: ['webhook' as const] };
      return { ...bound, provider: { ...bound.provider, manifest } };
    };
    try {
      const body = {
        codeConnectionId: connectionId,
        repoPath: 'dev/poll-2',
        boardEmail: 'webhook-only@example.test',
        boardPath: 'dev/demo-2',
      };
      const polling = await post({ ...body, triggerMode: 'polling' });
      expect(polling.statusCode).toBe(400);
      expect(pointers(polling)).toEqual(['/triggerMode']);
      // Webhook is offered by the connection's capability, not the manifest intake list (BR-4).
      const webhook = await post({ ...body, repoPath: 'dev/poll-3', triggerMode: 'webhook' });
      expect(webhook.statusCode, webhook.body).toBe(200);
    } finally {
      host.load = load;
    }
  });

  it('polling with a board connection creates the poll schedule', async () => {
    const res = await post({
      codeConnectionId: connectionId,
      repoPath: 'dev/poll-1',
      boardEmail: 'poll@example.test',
      boardPath: 'dev/demo-3',
      triggerMode: 'polling',
    });
    expect(res.statusCode, res.body).toBe(200);
    const created = res.json() as ProjectDto;
    expect(t.temporal.callsOfKind('scheduleCreate')).toHaveLength(1);
    const rows = await asOrg(aliceOrg, 'select board_connection_id from projects where id = $1', [created.id]);
    expect(rows.rows[0]?.['board_connection_id']).toBe(res.boardId);
  });

  it('two projects may use the same board path, each on its own board connection', async () => {
    const body = { codeConnectionId: connectionId, boardPath: 'dev/demo-2', triggerMode: 'polling' };
    const first = await post({ ...body, repoPath: 'dev/shared-1', boardEmail: 'shared-1@example.test' });
    const second = await post({ ...body, repoPath: 'dev/shared-2', boardEmail: 'shared-2@example.test' });
    expect(first.statusCode, first.body).toBe(200);
    expect(second.statusCode, second.body).toBe(200);
    expect(first.boardId).not.toBe(second.boardId);
  });

  it('health fields read needs_reconnect for a revoked board connection', async () => {
    const saved = await post({
      codeConnectionId: connectionId,
      repoPath: 'dev/health-1',
      boardEmail: 'revoked@example.test',
      boardPath: 'dev/demo',
      triggerMode: 'polling',
    });
    expect(saved.statusCode, saved.body).toBe(200);
    const created = saved.json() as ProjectDto;
    expect(created.boardHealth).toBe('working');
    await asOrg(aliceOrg, "update connections set status = 'revoked' where id = $1", [saved.boardId]);
    const read = expectContract('projects.get', await getProject(created.id)) as ProjectDto;
    expect(read).toMatchObject({ boardHealth: 'needs_reconnect', codeHealth: 'working' });
    const listed = (
      await t.app.inject({ method: 'GET', url: '/api/projects?pageSize=100', headers: { cookie: alice } })
    ).json() as Page<ProjectDto>;
    expect(listed.items.find((p) => p.id === created.id)).toMatchObject({ boardHealth: 'needs_reconnect' });
  });

  it('access: an org admin may set the sides, a member gets 403 and org B gets 404', async () => {
    const admin = await inviteAndLogin(t, aliceOrg, 'board-admin', 'admin', { type: 'org' });
    const member = await inviteAndLogin(t, aliceOrg, 'board-member', 'member', { type: 'org' });
    const body = { codeConnectionId: connectionId, boardPath: 'dev/demo', triggerMode: 'polling' };
    expect(
      (await post({ ...body, repoPath: 'dev/access-1', boardEmail: 'admin@example.test' }, admin)).statusCode,
    ).toBe(200);
    expect(
      (await post({ ...body, repoPath: 'dev/access-2', boardEmail: 'member@example.test' }, member)).statusCode,
    ).toBe(403);
    expect((await post({ ...body, repoPath: 'dev/access-3', boardEmail: 'bob@example.test' }, bob)).statusCode).toBe(
      404,
    );
  });
});

describe('trigger mode per side on save', () => {
  let host: PluginHost;
  let registrations: ReturnType<typeof registrationSpy>;
  let repoSeq = 260;
  let tokenSeq = 0;
  const repo = () => `dev/demo-${(repoSeq += 1)}`;

  /** Counts the plugin calls that register a webhook target, and lets them through. */
  function registrationSpy() {
    const connect = host.registry.get('fake')?.runtime().connect;
    const original = connect?.registerWebhookTarget;
    if (!connect || !original) throw new Error('the fake plugin cannot register webhook targets');
    const spy = vi.fn(original.bind(connect));
    connect.registerWebhookTarget = spy;
    return spy;
  }
  /** A fake connection made with a pasted token: per-target delivery, its own scripted outcomes. */
  const freshToken = () => installFakeToken(t, alice, `p9tok${(tokenSeq += 1)}`);
  const create = (payload: Record<string, unknown>, cookie = alice) => projectWithSides(payload, cookie);
  const projectRow = async (id: string) =>
    (
      await asOrg(
        aliceOrg,
        'select trigger_mode, code_trigger_mode, poll_interval_seconds, code_poll_interval_seconds from projects where id = $1',
        [id],
      )
    ).rows[0];

  beforeAll(() => {
    host = t.app.get<PluginHost>(PLUGIN_HOST);
    registrations = registrationSpy();
  });
  beforeEach(() => {
    registrations.mockClear();
  });

  it('a create without a mode saves Polling and makes no hook call', async () => {
    const conn = await freshToken();
    const res = await create({ connectionId: conn.id, repoPath: repo() });
    expect(res.statusCode, res.body).toBe(200);
    expect(res.json()).toMatchObject({
      triggerMode: 'polling',
      codeTriggerMode: 'polling',
      pollIntervalSeconds: 600,
      codePollIntervalSeconds: 600,
    });
    expect(registrations).not.toHaveBeenCalled();
    expect(await fakeHooks(t, conn.externalId)).toEqual([]);
  });

  it('BR-9: same connection: each side takes its own mode and interval, and changing one leaves the other', async () => {
    const conn = await freshToken();
    const res = await create({
      connectionId: conn.id,
      repoPath: repo(),
      triggerMode: 'polling',
      pollIntervalSeconds: 600,
      codePollIntervalSeconds: 1800,
    });
    expect(res.statusCode, res.body).toBe(200);
    const id = (res.json() as ProjectDto).id;
    expect(res.json()).toMatchObject({ pollIntervalSeconds: 600, codePollIntervalSeconds: 1800 });
    const cursorsOf = async () =>
      (await asOrg(aliceOrg, 'select side, etag from poll_cursors where project_id = $1 order by side', [id])).rows;
    expect((await cursorsOf()).map((c) => c['side'])).toEqual(['board', 'code']);
    await asOrg(aliceOrg, 'update poll_cursors set etag = side where project_id = $1', [id]);
    t.temporal.reset();
    expect((await patch(id, { codePollIntervalSeconds: 300 })).statusCode).toBe(200);
    expect(await projectRow(id)).toMatchObject({ poll_interval_seconds: 600, code_poll_interval_seconds: 300 });
    // The schedule ticks at the smallest interval of the two sides.
    expect(t.temporal.callsOfKind('scheduleUpdate')).toHaveLength(1);
    expect(t.temporal.calls.find((c) => c.kind === 'scheduleUpdate')?.scheduleId).toBe(`poll-${id}`);

    t.temporal.reset();
    expect((await patch(id, { triggerMode: 'webhook' })).statusCode).toBe(200);
    expect(await projectRow(id)).toMatchObject({ trigger_mode: 'webhook', code_trigger_mode: 'polling' });
    // Only the side that left Polling is polled once more; the other keeps its cursor.
    expect(t.temporal.callsOfKind('start').map((c) => c.workflowId)).toEqual([`poll-final-${id}-board`]);
    expect((await cursorsOf()).find((c) => c['side'] === 'code')).toEqual({ side: 'code', etag: 'code' });
    expect(t.temporal.callsOfKind('scheduleDelete')).toEqual([]);
  });

  it('moving the board onto a polled repository reads the repository issues once more', async () => {
    const path = repo();
    const made = await create({ codeConnectionId: connectionId, repoPath: path, boardPath: 'dev/demo' });
    expect(made.statusCode, made.body).toBe(200);
    const id = (made.json() as ProjectDto).id;
    t.temporal.reset();
    const own = (made.json() as ProjectDto).boardConnectionId;
    const res = await patch(id, { board: { connectionId: own, path } });
    expect(res.statusCode, res.body).toBe(200);
    const starts = t.temporal.callsOfKind('start');
    expect(starts.map((c) => c.workflowId)).toEqual([`poll-final-${id}-code`]);
    expect(starts[0]?.args[1]).toMatchObject({
      args: [{ orgId: aliceOrg, projectId: id, finalSides: ['code'], withIssues: true }],
    });
  });

  it('moving the board onto a repository turned off in the same save reads its issues no more', async () => {
    const path = repo();
    const made = await create({ codeConnectionId: connectionId, repoPath: path, boardPath: 'dev/demo' });
    expect(made.statusCode, made.body).toBe(200);
    const id = (made.json() as ProjectDto).id;
    t.temporal.reset();
    const own = (made.json() as ProjectDto).boardConnectionId;
    const res = await patch(id, { board: { connectionId: own, path }, codeTriggerMode: 'none' });
    expect(res.statusCode, res.body).toBe(200);
    expect(t.temporal.callsOfKind('start')).toEqual([]);
  });

  it('saving Webhook on an app-level side makes no hook call and saves', async () => {
    const res = await create(legacySideBody({ connectionId, repoPath: repo(), codeTriggerMode: 'webhook' }));
    expect(res.statusCode, res.body).toBe(200);
    expect(res.json()).toMatchObject({ triggerMode: 'webhook', codeTriggerMode: 'webhook' });
    expect(registrations).not.toHaveBeenCalled();
  });

  it('Polling → Webhook starts poll-final-{projectId}-{side} after commit; a failed start still saves', async () => {
    const id = ((await create({ connectionId, repoPath: repo() })).json() as ProjectDto).id;
    t.temporal.reset();
    const res = await patch(id, { triggerMode: 'webhook' });
    expect(res.statusCode, res.body).toBe(200);
    const starts = t.temporal.callsOfKind('start');
    expect(starts.map((c) => c.workflowId)).toEqual([`poll-final-${id}-board`]);
    expect(starts[0]?.args[1]).toMatchObject({ args: [{ orgId: aliceOrg, projectId: id, finalSides: ['board'] }] });

    const other = ((await create({ connectionId, repoPath: repo() })).json() as ProjectDto).id;
    t.temporal.startError = new Error('temporal is down');
    try {
      const failed = await patch(other, { triggerMode: 'webhook' });
      expect(failed.statusCode, failed.body).toBe(200);
      expect(failed.json()).toMatchObject({ triggerMode: 'webhook' });
    } finally {
      t.temporal.startError = undefined;
    }
  });

  it('a mixed project: a schedule exists while any side polls, at the smallest interval, and is removed when none polls', async () => {
    const board = await freshToken();
    const res = await create({
      codeConnectionId: connectionId,
      boardConnectionId: board.id,
      boardPath: 'dev/demo',
      repoPath: repo(),
      triggerMode: 'polling',
      pollIntervalSeconds: 1800,
      codeTriggerMode: 'polling',
      codePollIntervalSeconds: 300,
    });
    expect(res.statusCode, res.body).toBe(200);
    const id = (res.json() as ProjectDto).id;
    const created = t.temporal.callsOfKind('scheduleCreate');
    expect(created).toHaveLength(1);
    expect(created[0]?.args[0]).toMatchObject({ spec: { intervals: [{ every: 300_000 }] } });
    const cursors = await asOrg(aliceOrg, 'select side from poll_cursors where project_id = $1 order by side', [id]);
    expect(cursors.rows).toEqual([{ side: 'board' }, { side: 'code' }]);

    t.temporal.reset();
    expect((await patch(id, { codeTriggerMode: 'webhook' })).statusCode).toBe(200);
    expect(t.temporal.calls.filter((c) => c.scheduleId === `poll-${id}`).map((c) => c.kind)).toEqual([
      'scheduleUpdate',
    ]);
    t.temporal.reset();
    expect((await patch(id, { triggerMode: 'webhook' })).statusCode).toBe(200);
    expect(t.temporal.callsOfKind('scheduleDelete').map((c) => c.scheduleId)).toEqual([`poll-${id}`]);
  });

  it('switching the last Webhook side to Polling saves and calls no provider', async () => {
    const conn = await freshToken();
    const repoPath = repo();
    const body = legacySideBody({ connectionId: conn.id, repoPath, codeTriggerMode: 'webhook' });
    const id = ((await create(body)).json() as ProjectDto).id;
    registrations.mockClear();
    const res = await patch(id, { triggerMode: 'polling' });
    expect(res.statusCode, res.body).toBe(200);
    expect(res.json()).toMatchObject({ triggerMode: 'polling', codeTriggerMode: 'webhook' });
    expect(registrations).not.toHaveBeenCalled();
    const cursors = await asOrg(aliceOrg, 'select side from poll_cursors where project_id = $1', [id]);
    expect(cursors.rows).toEqual([{ side: 'board' }]);
  });

  describe('access', () => {
    it('a member and a viewer PATCH 403 with zero hook calls', async () => {
      const conn = await freshToken();
      const id = ((await create({ connectionId: conn.id, repoPath: repo() })).json() as ProjectDto).id;
      const member = await inviteAndLogin(t, aliceOrg, 'p9-member', 'member', { type: 'org' });
      const viewer = await inviteAndLogin(t, aliceOrg, 'p9-viewer', 'viewer', { type: 'org' });
      registrations.mockClear();
      expect((await patch(id, { triggerMode: 'webhook' }, member)).statusCode).toBe(403);
      expect((await patch(id, { triggerMode: 'webhook' }, viewer)).statusCode).toBe(403);
      expect(registrations).not.toHaveBeenCalled();
      expect(await projectRow(id)).toMatchObject({ trigger_mode: 'polling' });
    });

    it('a foreign code or board connection on create answers 404 with zero hook calls', async () => {
      const bobConn = await installFake(t, bob);
      registrations.mockClear();
      const foreignCode = await create(legacySideBody({ connectionId: bobConn, repoPath: repo() }));
      expect(foreignCode.statusCode).toBe(404);
      const foreignBoard = await create(
        legacySideBody({
          codeConnectionId: connectionId,
          boardConnectionId: bobConn,
          boardPath: 'dev/demo',
          repoPath: repo(),
        }),
      );
      expect(foreignBoard.statusCode).toBe(404);
      expect(registrations).not.toHaveBeenCalled();
    });
  });
});

describe('project sides: set, switch and clear (BR-18 to BR-22, BR-43, BR-47, BR-48, BR-51, BR-52)', () => {
  interface Ctx {
    orgId: string;
    owner: string;
    projectId: string;
  }
  let n = 0;
  const QUOTED_BOARD = `dev/"quoted" 'board' <b>`;

  beforeAll(() => {
    // The fake board lists three boards; one more has quotes in its path.
    const host = t.app.get<PluginHost>(PLUGIN_HOST);
    const load = host.load.bind(host);
    host.load = async (orgId, id) => {
      const bound = await load(orgId, id);
      if (bound?.row.provider !== 'fake') return bound;
      return {
        ...bound,
        board: () => ({
          ...bound.board(),
          listBoards: async () => [
            ...(await bound.board().listBoards()),
            { path: QUOTED_BOARD, name: 'quoted', openTickets: 0 },
          ],
        }),
      };
    };
  });

  const fresh = async (): Promise<Ctx> => {
    n += 1;
    const org = await createOrg(t, `Sides ${n}`, `sides-${n}`);
    const owner = await inviteAndLogin(t, org.id, `sides-owner-${n}`, 'owner', { type: 'org' });
    const created = await t.app.inject({
      method: 'POST',
      url: '/api/projects',
      headers: { cookie: owner },
      payload: { name: `Sides project ${n}` },
    });
    expect(created.statusCode, created.body).toBe(201);
    return { orgId: org.id, owner, projectId: (created.json() as ProjectDto).id };
  };

  const secondProject = async (c: Ctx): Promise<string> => {
    const created = await t.app.inject({
      method: 'POST',
      url: '/api/projects',
      headers: { cookie: c.owner },
      payload: { name: 'Second' },
    });
    expect(created.statusCode, created.body).toBe(201);
    return (created.json() as ProjectDto).id;
  };

  /** A fake connection owned by the project (the org connect routes no longer exist), with its credential saved. */
  const connect = async (c: Ctx, o: { projectId?: string; code?: boolean; board?: boolean } = {}): Promise<string> => {
    n += 1;
    const r = await asOrg(
      c.orgId,
      `insert into connections (org_id, provider, capabilities, external_id, account_name, config, owner_project_id)
       values ($1, 'fake', $2::jsonb, $3, 'Fake', '{"method":"token"}'::jsonb, $4) returning id`,
      [
        c.orgId,
        JSON.stringify({ code: o.code ?? true, board: o.board ?? true }),
        `fake-sides-${n}`,
        o.projectId ?? c.projectId,
      ],
    );
    const id = String(r.rows[0]?.id);
    await t.app
      .get<PluginHost>(PLUGIN_HOST)
      .saveCredential(c.orgId, id, { token: 'fake-secret-sides' }, randomBytes(32).toString('hex'));
    return id;
  };

  const send = (c: Ctx, body: Record<string, unknown>, cookie = c.owner, projectId = c.projectId) =>
    patch(projectId, body, cookie);
  const read = async (c: Ctx, cookie = c.owner): Promise<ProjectDto> => {
    const res = await t.app.inject({ method: 'GET', url: `/api/projects/${c.projectId}`, headers: { cookie } });
    expect(res.statusCode, res.body).toBe(200);
    return res.json() as ProjectDto;
  };
  const row = async (c: Ctx) =>
    (
      await asOrg(
        c.orgId,
        `select repo_path, board_path, code_connection_id, board_connection_id, default_branch, trigger_mode,
                poll_interval_seconds, code_trigger_mode, code_poll_interval_seconds from projects where id = $1`,
        [c.projectId],
      )
    ).rows[0];
  const cursors = async (c: Ctx) =>
    (
      await asOrg(c.orgId, 'select side, failures, etag from poll_cursors where project_id = $1 order by side', [
        c.projectId,
      ])
    ).rows;
  const seedRun = async (c: Ctx, status: string): Promise<string> => {
    const agent = await asOrg(c.orgId, 'select id from agents where project_id = $1', [c.projectId]);
    const r = await asOrg(
      c.orgId,
      `insert into runs (org_id, project_id, agent_id, command, skill_name, ticket_ref, ticket_kind, checkout_ref,
                         status, trigger_source)
       values ($1, $2, $3, 'fix', 'fix', '1', 'issue', 'main', $4, 'manual') returning id`,
      [c.orgId, c.projectId, String(agent.rows[0]?.id), status],
    );
    return String(r.rows[0]?.id);
  };
  /** A project with a repository on one connection and a board on another. */
  const bothSides = async (c: Ctx) => {
    const code = await connect(c);
    const board = await connect(c);
    const res = await send(c, {
      repository: { connectionId: code, path: 'dev/demo' },
      board: { connectionId: board, path: 'dev/demo-2' },
    });
    expect(res.statusCode, res.body).toBe(200);
    t.temporal.reset();
    return { code, board };
  };

  it('BR-19, BR-51: PATCH repository sets the side, stores the default branch and starts the code poll', async () => {
    const c = await fresh();
    const conn = await connect(c);
    const res = await send(c, { repository: { connectionId: conn, path: 'dev/demo' } });
    expect(res.statusCode, res.body).toBe(200);
    const dto = expectContract('projects.update', res) as ProjectDto;
    expect(dto).toMatchObject({ codeConnectionId: conn, repoPath: 'dev/demo', boardConnectionId: null });
    expect((await row(c))?.default_branch).toBe('main');
    expect((await cursors(c)).map((r) => r.side)).toEqual(['code']);
    expect(t.temporal.callsOfKind('scheduleCreate').map((x) => x.scheduleId)).toEqual([`poll-${c.projectId}`]);
  });

  it('BR-20: PATCH repository or board onto a connector disabled for the org is 409 plugin_unavailable and changes nothing; re-enabled it saves', async () => {
    const c = await fresh();
    const conn = await connect(c);
    const availability = t.app.get<PluginAvailability>(PLUGIN_AVAILABILITY);
    for (const id of ['fake-code', 'fake-board']) await availability.setOrg(c.orgId, id, false, 'test');
    try {
      for (const body of [
        { repository: { connectionId: conn, path: 'dev/demo' } },
        { board: { connectionId: conn, path: 'dev/demo-2' } },
      ]) {
        const res = await send(c, body);
        expect(res.statusCode, res.body).toBe(409);
        expect(res.json()).toMatchObject({ type: PLUGIN_UNAVAILABLE_PROBLEM_TYPE });
      }
      expect(await row(c)).toMatchObject({ code_connection_id: null, board_connection_id: null });
    } finally {
      for (const id of ['fake-code', 'fake-board']) await availability.setOrg(c.orgId, id, true, 'test');
    }
    expect((await send(c, { repository: { connectionId: conn, path: 'dev/demo' } })).statusCode).toBe(200);
  });

  it('BR-18, BR-52: PATCH board switches the board and resets only the board cursor', async () => {
    const c = await fresh();
    const { code } = await bothSides(c);
    await asOrg(c.orgId, "update poll_cursors set failures = 3, etag = 'old' where project_id = $1", [c.projectId]);
    const other = await connect(c);
    const res = await send(c, { board: { connectionId: other, path: 'dev/demo-3' } });
    expect(res.statusCode, res.body).toBe(200);
    expect(res.json()).toMatchObject({ boardConnectionId: other, boardPath: 'dev/demo-3', codeConnectionId: code });
    expect(await cursors(c)).toEqual([
      { side: 'board', failures: 0, etag: null },
      { side: 'code', failures: 3, etag: 'old' },
    ]);
  });

  it('BR-48: PATCH board null clears only the board: its cursor, hook row and trigger settings go, the connection and its Secret stay', async () => {
    const c = await fresh();
    const { board } = await bothSides(c);
    await patch(
      c.projectId,
      { triggerMode: 'webhook', codeTriggerMode: 'polling', pollIntervalSeconds: 1800 },
      c.owner,
    );
    await asOrg(
      c.orgId,
      `insert into poll_cursors (project_id, org_id, side, since) values ($1, $2, 'board', now())
       on conflict (project_id, side) do nothing`,
      [c.projectId, c.orgId],
    );
    t.temporal.reset();
    const res = await send(c, { board: null });
    expect(res.statusCode, res.body).toBe(200);
    expect(res.json()).toMatchObject({ boardConnectionId: null, boardPath: null, repoPath: 'dev/demo' });
    expect(await row(c)).toMatchObject({
      board_connection_id: null,
      board_path: '',
      trigger_mode: 'polling',
      poll_interval_seconds: 300,
      repo_path: 'dev/demo',
    });
    expect((await cursors(c)).map((r) => r.side)).toEqual(['code']);
    const conn = await asOrg(c.orgId, 'select 1 from connections where id = $1', [board]);
    expect(conn.rows).toHaveLength(1);
    expect(await t.secrets.get(connectionSecretName(c.orgId, board))).not.toBeNull();
  });

  it('BR-43: clearing the repository leaves a board-only project with no poll schedule and no cursor', async () => {
    const c = await fresh();
    await bothSides(c);
    const res = await send(c, { repository: null });
    expect(res.statusCode, res.body).toBe(200);
    expect(res.json()).toMatchObject({ codeConnectionId: null, repoPath: null });
    expect(t.temporal.callsOfKind('scheduleDelete').map((x) => x.scheduleId)).toEqual([`poll-${c.projectId}`]);
    expect(await cursors(c)).toEqual([]);
  });

  it('BR-43: setting only a board makes no poll schedule and no cursor', async () => {
    const c = await fresh();
    const conn = await connect(c);
    const res = await send(c, { board: { connectionId: conn, path: 'dev/demo' } });
    expect(res.statusCode, res.body).toBe(200);
    expect(t.temporal.callsOfKind('scheduleCreate')).toEqual([]);
    expect(await cursors(c)).toEqual([]);
  });

  it('null on an empty side answers 200 and changes nothing', async () => {
    const c = await fresh();
    const before = await row(c);
    t.temporal.reset();
    const res = await send(c, { repository: null, board: null });
    expect(res.statusCode, res.body).toBe(200);
    expect(await row(c)).toEqual(before);
    expect(t.temporal.calls).toEqual([]);
  });

  // Limit: there is no run-create route (D12), so the run is seeded straight into the table; this proves the switch
  // side only (refused with the project on the old target, or applied whole), not the run-create path itself.
  it('BR-39 (switch side only, run seeded): a switch and a run in parallel: either the switch is refused and the project stays on the old target, or it applies whole', async () => {
    for (let round = 0; round < 5; round += 1) {
      const c = await fresh();
      const conns = await bothSides(c);
      const before = await row(c);
      const [res] = await Promise.all([
        send(c, { repository: { connectionId: conns.code, path: 'dev/demo-2' } }),
        seedRun(c, 'queued'),
      ]);
      const after = await row(c);
      if (res.statusCode === 409) {
        expect(res.json()).toMatchObject({ type: 'runs-in-progress' });
        expect(after).toEqual(before);
        expect(after?.repo_path).toBe('dev/demo');
        expect(after?.code_connection_id).toBe(conns.code);
      } else {
        expect(res.statusCode, res.body).toBe(200);
        expect(after).toEqual({ ...before, repo_path: 'dev/demo-2' });
      }
      // The run holds no repository stamp until its first start, so it never carries a half-old, half-new pair.
      const stamped = await asOrg(c.orgId, 'select 1 from runs where project_id = $1 and repo_path is not null', [
        c.projectId,
      ]);
      expect(stamped.rows).toEqual([]);
    }
  });

  describe('BR-20: runs in progress', () => {
    const actions: [string, (c: Ctx, conns: { code: string; board: string }) => Record<string, unknown>][] = [
      ['switch the repository', (_c, k) => ({ repository: { connectionId: k.code, path: 'dev/demo-2' } })],
      ['switch the board', (_c, k) => ({ board: { connectionId: k.board, path: 'dev/demo-3' } })],
      ['clear the repository', () => ({ repository: null })],
      ['clear the board', () => ({ board: null })],
    ];

    it.each(['switch', 'clear'] as const)(
      'a refused %s registers no hook and writes no webhook target (BR-20)',
      async (kind) => {
        const c = await fresh();
        const conns = await bothSides(c);
        await seedRun(c, 'running');
        const other = await connect(c);
        const before = await row(c);
        const body =
          kind === 'switch'
            ? { repository: { connectionId: other, path: 'dev/demo-9' }, codeTriggerMode: 'webhook' }
            : { repository: null };
        const res = await send(c, body);
        expect(res.statusCode, res.body).toBe(409);
        expect(res.json()).toMatchObject({ type: 'runs-in-progress' });
        const targets = await asOrg(
          c.orgId,
          'select connection_id from webhook_targets where connection_id in ($1, $2, $3)',
          [other, conns.code, conns.board],
        );
        expect(targets.rows).toEqual([]);
        expect(await row(c)).toEqual(before);
      },
    );

    it('the blocking set is exactly queued, starting, running, idle and paused', () => {
      expect([...IN_PROGRESS_STATUSES].sort()).toEqual(['idle', 'paused', 'queued', 'running', 'starting']);
      for (const status of IN_PROGRESS_STATUSES) expect(RunStatus.options).toContain(status);
    });

    for (const status of ['queued', 'starting', 'running', 'idle', 'paused']) {
      it.each(actions)(`a %s run (${status}) refuses with 409 and changes nothing`, async (_name, body) => {
        const c = await fresh();
        const conns = await bothSides(c);
        await seedRun(c, status);
        const before = await row(c);
        const res = await send(c, body(c, conns));
        expect(res.statusCode, res.body).toBe(409);
        expect(res.headers['content-type']).toContain('application/problem+json');
        expect(res.json()).toMatchObject({ type: 'runs-in-progress', status: 409, runsInProgress: 1 });
        expect((res.json() as { detail: string }).detail).toBe(
          '1 runs are still in progress. Wait for them to finish or stop them, then try again.',
        );
        expect(res.body).not.toContain('fake-secret');
        expect(await row(c)).toEqual(before);
        expect(t.temporal.calls).toEqual([]);
      });
    }

    it.each(RunStatus.options.filter((s) => !(IN_PROGRESS_STATUSES as readonly string[]).includes(s)))(
      'a %s run does not block a switch',
      async (status) => {
        const c = await fresh();
        const conns = await bothSides(c);
        await seedRun(c, status);
        const res = await send(c, { repository: { connectionId: conns.code, path: 'dev/demo-3' } });
        expect(res.statusCode, res.body).toBe(200);
        expect((await row(c))?.repo_path).toBe('dev/demo-3');
      },
    );

    it('BR-47: setting an empty side with a running run succeeds and the run is unchanged', async () => {
      const c = await fresh();
      const code = await connect(c);
      expect((await send(c, { repository: { connectionId: code, path: 'dev/demo' } })).statusCode).toBe(200);
      const runId = await seedRun(c, 'running');
      const board = await connect(c);
      const res = await send(c, { board: { connectionId: board, path: 'dev/demo-2' } });
      expect(res.statusCode, res.body).toBe(200);
      const run = await asOrg(c.orgId, 'select status from runs where id = $1', [runId]);
      expect(run.rows).toEqual([{ status: 'running' }]);
    });

    it('re-saving the same repository while a run is running answers 200 and changes nothing', async () => {
      const c = await fresh();
      const { code } = await bothSides(c);
      await seedRun(c, 'running');
      const before = await row(c);
      const res = await send(c, { repository: { connectionId: code, path: 'dev/demo' } });
      expect(res.statusCode, res.body).toBe(200);
      expect(await row(c)).toEqual(before);
      expect(t.temporal.calls).toEqual([]);
    });
  });

  describe('validation and access', () => {
    it('a connection without the capability answers 400 with a pointer to the side', async () => {
      const c = await fresh();
      const boardOnly = await connect(c, { code: false, board: true });
      const res = await send(c, { repository: { connectionId: boardOnly, path: 'dev/demo' } });
      expect(res.statusCode, res.body).toBe(400);
      expect((res.json() as { errors: { pointer: string }[] }).errors[0]?.pointer).toBe('/repository');
      const codeOnly = await connect(c, { code: true, board: false });
      const res2 = await send(c, { board: { connectionId: codeOnly, path: 'dev/demo' } });
      expect(res2.statusCode, res2.body).toBe(400);
      expect((res2.json() as { errors: { pointer: string }[] }).errors[0]?.pointer).toBe('/board');
      expect((await row(c))?.code_connection_id).toBeNull();
    });

    it('a repository or board the connection does not list answers 400', async () => {
      const c = await fresh();
      const conn = await connect(c);
      const repo = await send(c, { repository: { connectionId: conn, path: 'dev/not-listed' } });
      expect(repo.statusCode, repo.body).toBe(400);
      const bad = await send(c, { repository: { connectionId: conn, path: 'not a path' } });
      expect(bad.statusCode, bad.body).toBe(400);
      const board = await send(c, { board: { connectionId: conn, path: 'dev/not-listed' } });
      expect(board.statusCode, board.body).toBe(400);
      expect((board.json() as { errors: { pointer: string }[] }).errors[0]?.pointer).toBe('/board');
    });

    it("another project's connection answers 404 and nothing changes", async () => {
      const c = await fresh();
      const p2 = await secondProject(c);
      const foreign = await connect(c, { projectId: p2 });
      const before = await row(c);
      const res = await send(c, { repository: { connectionId: foreign, path: 'dev/demo' } });
      expect(res.statusCode, res.body).toBe(404);
      expect(await row(c)).toEqual(before);
    });

    it('a member gets 403 before any lookup, even for a random connection id', async () => {
      const c = await fresh();
      const member = await inviteAndLogin(t, c.orgId, `p8-sides-member`, 'member', { type: 'org' });
      const res = await send(c, { repository: { connectionId: randomUUID(), path: 'dev/demo' } }, member);
      expect(res.statusCode, res.body).toBe(403);
    });

    it('an admin of P1 sets a side on P1 and gets 404 on P2', async () => {
      const c = await fresh();
      const p2 = await secondProject(c);
      const admin = await inviteAndLogin(t, c.orgId, `p8-sides-admin`, 'admin', {
        type: 'project',
        projectIds: [c.projectId],
      });
      const conn = await connect(c);
      const ok = await send(c, { repository: { connectionId: conn, path: 'dev/demo' } }, admin);
      expect(ok.statusCode, ok.body).toBe(200);
      const p2Conn = await connect(c, { projectId: p2 });
      const denied = await send(c, { repository: { connectionId: p2Conn, path: 'dev/demo' } }, admin, p2);
      expect(denied.statusCode, denied.body).toBe(404);
    });

    it('another org gets 404', async () => {
      const c = await fresh();
      const other = await fresh();
      const conn = await connect(c);
      const res = await send(c, { repository: { connectionId: conn, path: 'dev/demo' } }, other.owner);
      expect(res.statusCode, res.body).toBe(404);
      expect((await row(c))?.code_connection_id).toBeNull();
    });
  });

  it('BR-22: POST /api/projects gives both sides null and makes no schedule', async () => {
    const c = await fresh();
    const dto = await read(c);
    expect(dto).toMatchObject({ codeConnectionId: null, boardConnectionId: null, repoPath: null, boardPath: null });
    expect(t.temporal.callsOfKind('scheduleCreate')).toEqual([]);
  });

  it('a board path with quotes is stored and read back verbatim', async () => {
    const c = await fresh();
    const conn = await connect(c);
    const res = await send(c, { board: { connectionId: conn, path: QUOTED_BOARD } });
    expect(res.statusCode, res.body).toBe(200);
    expect((await read(c)).boardPath).toBe(QUOTED_BOARD);
    expect((await row(c))?.board_path).toBe(QUOTED_BOARD);
  });

  it('delete removes the project connections and their Secrets', async () => {
    const c = await fresh();
    const { code, board } = await bothSides(c);
    const res = await t.app.inject({
      method: 'DELETE',
      url: `/api/projects/${c.projectId}`,
      headers: { cookie: c.owner },
    });
    expect(res.statusCode, res.body).toBe(204);
    const left = await asOrg(c.orgId, 'select 1 from connections where id = any($1::uuid[])', [[code, board]]);
    expect(left.rows).toEqual([]);
    for (const id of [code, board]) {
      expect(await t.secrets.get(connectionSecretName(c.orgId, id))).toBeNull();
    }
  });
});

describe('Webhook needs a configured connection (ADR-0106)', () => {
  type Problems = { errors?: { pointer: string; reason?: string }[] };
  let providerCalls: ReturnType<typeof vi.fn>;
  let repoSeq = 0;
  let tokenSeq = 0;
  const fresh = () => installFakeToken(t, alice, `p11tok${(tokenSeq += 1)}`);
  const problems = (res: { json: () => unknown }) => (res.json() as Problems).errors ?? [];
  const checkNow = (id: string, cookie = alice) =>
    t.app.inject({ method: 'POST', url: `/api/projects/${id}/connection/poll`, headers: { cookie } });
  const readView = async (id: string): Promise<ProjectConnectionDto> => {
    const res = await t.app.inject({
      method: 'GET',
      url: `/api/projects/${id}/connection`,
      headers: { cookie: alice },
    });
    expect(res.statusCode, res.body).toBe(200);
    return expectContract('projects.connection', res) as ProjectConnectionDto;
  };
  const savedModes = async (id: string) =>
    (await asOrg(aliceOrg, 'select trigger_mode, code_trigger_mode from projects where id = $1', [id])).rows[0];
  /** A project on one connection, saved as Polling; the connection's webhook is configured or not. */
  async function single(configured: boolean, mode: 'webhook' | 'polling' = 'polling') {
    const conn = await fresh();
    const res = await projectWithSides({
      connectionId: conn.id,
      repoPath: `dev/demo-${(repoSeq += 1)}`,
      triggerMode: mode,
    });
    expect(res.statusCode, res.body).toBe(200);
    if (!configured) await setWebhookConfigured([conn.id], null);
    return { id: (res.json() as ProjectDto).id, conn };
  }
  /** A project whose repository and board are on two connections, both saved as Polling. */
  async function mixed(configured: { board: boolean; code: boolean }) {
    const codeConn = await fresh();
    const boardConn = await fresh();
    const res = await projectWithSides({
      codeConnectionId: codeConn.id,
      boardConnectionId: boardConn.id,
      boardPath: 'dev/demo',
      repoPath: `dev/demo-${(repoSeq += 1)}`,
      triggerMode: 'polling',
      codeTriggerMode: 'polling',
    });
    expect(res.statusCode, res.body).toBe(200);
    if (!configured.board) await setWebhookConfigured([boardConn.id], null);
    if (!configured.code) await setWebhookConfigured([codeConn.id], null);
    return { id: (res.json() as ProjectDto).id, codeConn, boardConn };
  }

  beforeAll(() => {
    const connect = t.app.get<PluginHost>(PLUGIN_HOST).registry.get('fake')?.runtime().connect;
    const original = connect?.registerWebhookTarget;
    if (!connect || !original) throw new Error('the fake plugin cannot register webhook targets');
    const spy = vi.fn(original.bind(connect));
    connect.registerWebhookTarget = spy;
    providerCalls = spy;
  });
  beforeEach(() => {
    providerCalls.mockClear();
  });

  it('Polling to Webhook on a connection that is not configured is 400 webhook_not_configured, mode unchanged', async () => {
    const { id } = await single(false);
    const res = await patch(id, { triggerMode: 'webhook' });
    expect(res.statusCode, res.body).toBe(400);
    expect(problems(res)).toEqual([
      expect.objectContaining({ pointer: '/triggerMode', reason: WEBHOOK_NOT_CONFIGURED }),
    ]);
    expect(await savedModes(id)).toMatchObject({ trigger_mode: 'polling', code_trigger_mode: 'polling' });
    expect(providerCalls).not.toHaveBeenCalled();
  });

  it('names the code side when only the code connection is not configured, and still saves the board side', async () => {
    const { id } = await mixed({ board: true, code: false });
    const refused = await patch(id, { codeTriggerMode: 'webhook' });
    expect(refused.statusCode, refused.body).toBe(400);
    expect(problems(refused)).toEqual([
      expect.objectContaining({ pointer: '/codeTriggerMode', reason: WEBHOOK_NOT_CONFIGURED }),
    ]);
    expect(await savedModes(id)).toMatchObject({ trigger_mode: 'polling', code_trigger_mode: 'polling' });
    const board = await patch(id, { triggerMode: 'webhook' });
    expect(board.statusCode, board.body).toBe(200);
    expect(await savedModes(id)).toMatchObject({ trigger_mode: 'webhook', code_trigger_mode: 'polling' });
  });

  it('names the board side when only the board connection is not configured', async () => {
    const { id } = await mixed({ board: false, code: true });
    const refused = await patch(id, { triggerMode: 'webhook' });
    expect(refused.statusCode, refused.body).toBe(400);
    expect(problems(refused)).toEqual([
      expect.objectContaining({ pointer: '/triggerMode', reason: WEBHOOK_NOT_CONFIGURED }),
    ]);
    expect((await patch(id, { codeTriggerMode: 'webhook' })).statusCode).toBe(200);
  });

  it('Polling to Webhook on a configured connection is 200 and calls no provider', async () => {
    const { id } = await single(true);
    const res = await patch(id, { triggerMode: 'webhook' });
    expect(res.statusCode, res.body).toBe(200);
    expect(res.json()).toMatchObject({ triggerMode: 'webhook', codeTriggerMode: 'polling' });
    expect(providerCalls).not.toHaveBeenCalled();
  });

  it('BR-9: on one connection the repository side moving to Webhook is checked on its own field', async () => {
    const { id } = await single(false);
    const res = await patch(id, { codeTriggerMode: 'webhook' });
    expect(res.statusCode, res.body).toBe(400);
    expect(problems(res)).toEqual([
      expect.objectContaining({ pointer: '/codeTriggerMode', reason: WEBHOOK_NOT_CONFIGURED }),
    ]);
    expect(await savedModes(id)).toMatchObject({ trigger_mode: 'polling', code_trigger_mode: 'polling' });
  });

  it('a side saved as Webhook on a connection that is no longer ready keeps its mode and can go to Polling', async () => {
    const { id, conn } = await single(true, 'webhook');
    await setWebhookConfigured([conn.id], null);
    expect((await patch(id, { triggerMode: 'webhook' })).statusCode).toBe(200);
    expect(await savedModes(id)).toMatchObject({ trigger_mode: 'webhook' });
    const down = await patch(id, { triggerMode: 'polling' });
    expect(down.statusCode, down.body).toBe(200);
    expect(await savedModes(id)).toMatchObject({ trigger_mode: 'polling' });
    expect(providerCalls).not.toHaveBeenCalled();
  });

  it('when the deployment cannot take webhooks, Polling to Webhook is 400 even on a configured connection', async () => {
    const webhook = t.app.get<PluginHost>(PLUGIN_HOST).registry.get('fake')?.runtime().webhook;
    const ready = webhook?.deploymentReady;
    if (!webhook || !ready) throw new Error('the fake plugin has no deploymentReady');
    const { id } = await single(true);
    webhook.deploymentReady = () => false;
    try {
      const res = await patch(id, { triggerMode: 'webhook' });
      expect(res.statusCode, res.body).toBe(400);
      expect(problems(res)).toEqual([expect.objectContaining({ pointer: '/triggerMode' })]);
      expect((await readView(id)).webhookReady).toEqual({ ready: false, reason: 'deployment_not_ready' });
    } finally {
      webhook.deploymentReady = ready;
    }
  });

  it('the trigger view reports webhookReady per side and carries no delivery or registration', async () => {
    const notReady = await single(false);
    const view = await readView(notReady.id);
    expect(view.webhookReady).toEqual({ ready: false, reason: 'not_configured' });
    expect(view.modes).toEqual(['webhook', 'polling', 'none']);
    expect(view).not.toHaveProperty('delivery');
    expect(view).not.toHaveProperty('registration');
    const ready = await readView((await single(true)).id);
    expect(ready.webhookReady).toEqual({ ready: true, reason: null });
    const both = await readView((await mixed({ board: true, code: false })).id);
    expect(both.webhookReady).toEqual({ ready: true, reason: null });
    expect(both.code?.webhookReady).toEqual({ ready: false, reason: 'not_configured' });
    expect(both.code).not.toHaveProperty('registration');
  });

  it('Check now on a Webhook side is 409 "switch to polling", with no provider call and no poll', async () => {
    const { id } = await single(true, 'webhook');
    expect((await patch(id, { codeTriggerMode: 'webhook' })).statusCode).toBe(200);
    t.temporal.reset();
    const res = await checkNow(id);
    expect(res.statusCode, res.body).toBe(409);
    expect((res.json() as { detail: string }).detail).toMatch(/switch to polling to check on demand/i);
    expect(providerCalls).not.toHaveBeenCalled();
    expect(t.temporal.manualPollIds()).toEqual([]);
  });

  it('an admin of P1 only gets 404 on P2 and nothing is saved or called; org B gets 404', async () => {
    const p1 = (await single(true)).id;
    const p2 = (await single(true)).id;
    const p1admin = await inviteAndLogin(t, aliceOrg, 'p11-p1admin', 'admin', { type: 'project', projectIds: [p1] });
    expect((await patch(p2, { triggerMode: 'webhook' }, p1admin)).statusCode).toBe(404);
    expect((await patch(p2, { triggerMode: 'webhook' }, bob)).statusCode).toBe(404);
    expect(await savedModes(p2)).toMatchObject({ trigger_mode: 'polling' });
    expect((await patch(p1, { triggerMode: 'webhook' }, p1admin)).statusCode).toBe(200);
    expect(providerCalls).not.toHaveBeenCalled();
  });

  it('a member cannot switch a side to Webhook (403)', async () => {
    const { id } = await single(true);
    const member = await inviteAndLogin(t, aliceOrg, 'p11-member', 'member', { type: 'org' });
    expect((await patch(id, { triggerMode: 'webhook' }, member)).statusCode).toBe(403);
    expect(await savedModes(id)).toMatchObject({ trigger_mode: 'polling' });
  });
});

describe('GitLab listener mode', () => {
  const SIGNING = 'whsec_c2lnbmluZy1rZXktZm9yLXRlc3Rz';
  type Problems = { errors?: { pointer: string; reason?: string }[] };
  let roleSeq = 0;

  /** A project with its code side on a new GitLab connection, saved as Polling, and who may act on it. */
  async function gitlabProject() {
    const created = await t.app.inject({
      method: 'POST',
      url: '/api/projects',
      headers: { cookie: alice },
      payload: { name: `gitlab-listener-${(roleSeq += 1)}` },
    });
    expect(created.statusCode, created.body).toBe(201);
    const id = (created.json() as ProjectDto).id;
    const { token, path } = glProjectToken();
    const made = await t.app.inject({
      method: 'POST',
      url: `/api/projects/${id}/connections`,
      headers: { cookie: alice },
      payload: { provider: 'gitlab', method: 'bot', fields: { token } },
    });
    expect(made.statusCode, made.body).toBe(201);
    const connection = (made.json() as { id: string }).id;
    const side = await patch(id, { repository: { connectionId: connection, path }, codeTriggerMode: 'polling' });
    expect(side.statusCode, side.body).toBe(200);
    const who = async (name: string, role: 'admin' | 'member' | 'viewer', scoped: boolean) =>
      inviteAndLogin(
        t,
        aliceOrg,
        `gl-${roleSeq}-${name}`,
        role,
        scoped ? { type: 'project', projectIds: [id] } : { type: 'org' },
      );
    return { id, connection, who };
  }
  const saveToken = (project: string, connection: string, secret: string, cookie = alice) =>
    t.app.inject({
      method: 'PUT',
      url: `/api/projects/${project}/connections/${connection}/webhook-configuration`,
      headers: { cookie },
      payload: { secret },
    });
  const codeMode = async (id: string) =>
    (await asOrg(aliceOrg, 'select code_trigger_mode from projects where id = $1', [id])).rows[0]?.code_trigger_mode;

  it('BR-29: Webhook is refused before the signing token is saved and accepted after', async () => {
    const { id, connection } = await gitlabProject();
    const refused = await patch(id, { codeTriggerMode: 'webhook' });
    expect(refused.statusCode, refused.body).toBe(400);
    expect((refused.json() as Problems).errors).toEqual([
      expect.objectContaining({ pointer: '/codeTriggerMode', reason: WEBHOOK_NOT_CONFIGURED }),
    ]);
    expect(await codeMode(id)).toBe('polling');

    expect((await saveToken(id, connection, SIGNING)).statusCode).toBe(200);
    const accepted = await patch(id, { codeTriggerMode: 'webhook' });
    expect(accepted.statusCode, accepted.body).toBe(200);
    expect(await codeMode(id)).toBe('webhook');
  });

  it('BR-29: a value that is not a signing token leaves Webhook refused', async () => {
    const { id, connection } = await gitlabProject();
    expect((await saveToken(id, connection, 'not-a-signing-token-at-all')).statusCode).toBe(400);
    expect((await patch(id, { codeTriggerMode: 'webhook' })).statusCode).toBe(400);
    expect(await codeMode(id)).toBe('polling');
  });

  it('BR-35: an owner and an admin of the project switch to Webhook and back', async () => {
    const { id, connection, who } = await gitlabProject();
    expect((await saveToken(id, connection, SIGNING)).statusCode).toBe(200);
    const admin = await who('adm', 'admin', true);
    for (const cookie of [alice, admin]) {
      const up = await patch(id, { codeTriggerMode: 'webhook' }, cookie);
      expect(up.statusCode, up.body).toBe(200);
      expect(await codeMode(id)).toBe('webhook');
      const down = await patch(id, { codeTriggerMode: 'polling' }, cookie);
      expect(down.statusCode, down.body).toBe(200);
      expect(await codeMode(id)).toBe('polling');
    }
  });

  it('BR-35: a member and a viewer get 403 switching to Webhook and back, and the mode stays', async () => {
    const { id, connection, who } = await gitlabProject();
    expect((await saveToken(id, connection, SIGNING)).statusCode).toBe(200);
    const lower = [await who('mem', 'member', false), await who('vw', 'viewer', false)];
    for (const cookie of lower) {
      expect((await patch(id, { codeTriggerMode: 'webhook' }, cookie)).statusCode).toBe(403);
    }
    expect(await codeMode(id)).toBe('polling');
    expect((await patch(id, { codeTriggerMode: 'webhook' })).statusCode).toBe(200);
    for (const cookie of lower) {
      expect((await patch(id, { codeTriggerMode: 'polling' }, cookie)).statusCode).toBe(403);
    }
    expect(await codeMode(id)).toBe('webhook');
  });
});

describe('a board change on a managed webhook board (BR-11, BR-13, BR-32)', () => {
  let seq = 0;
  /** A project with a fake code connection and a fake-board (managed) board connection, saved in `mode`. */
  async function managed(mode: 'webhook' | 'polling' | 'none') {
    const created = await createBareProject(`p12-managed-${(seq += 1)}`);
    const res = await t.app.inject({
      method: 'POST',
      url: `/api/projects/${created.id}/connections`,
      headers: { cookie: alice },
      payload: {
        provider: 'fake-board',
        method: 'key',
        fields: {
          site: 'https://fake-board.example.test',
          email: `p12-${seq}@example.test`,
          apiKey: 'fake-secret-board1',
          apiSecret: 'fake-secret-s1',
        },
      },
    });
    expect(res.statusCode, res.body).toBeLessThan(300);
    const boardId = (res.json() as { id: string }).id;
    const saved = await projectWithSides(
      {
        codeConnectionId: connectionId,
        boardConnectionId: boardId,
        repoPath: `dev/demo-${seq}`,
        boardPath: 'dev/demo',
        triggerMode: mode,
        codeTriggerMode: 'polling',
      },
      alice,
      created.id,
    );
    expect(saved.statusCode, saved.body).toBe(200);
    return { id: created.id, boardId };
  }
  const state = async (id: string, boardId: string) => ({
    mode: (await asOrg(aliceOrg, 'select trigger_mode from projects where id = $1', [id])).rows[0]?.['trigger_mode'],
    flag: (await asOrg(aliceOrg, 'select webhook_configured_at from connections where id = $1', [boardId])).rows[0]?.[
      'webhook_configured_at'
    ],
  });

  it('changing the board of a Webhook board gives Polling, clears the flag and updates the schedule', async () => {
    const { id, boardId } = await managed('webhook');
    expect(await state(id, boardId)).toMatchObject({ mode: 'webhook', flag: expect.any(Date) });
    t.temporal.reset();
    const res = await patch(id, { board: { connectionId: boardId, path: 'dev/demo-2' } });
    expect(res.statusCode, res.body).toBe(200);
    expect(res.json()).toMatchObject({ triggerMode: 'polling' });
    expect(await state(id, boardId)).toEqual({ mode: 'polling', flag: null });
    expect(t.temporal.calls.some((c) => c.scheduleId?.includes(id))).toBe(true);
  });

  it('changing the board of a board with no automatic trigger keeps it off and clears the flag', async () => {
    const { id, boardId } = await managed('none');
    const res = await patch(id, { board: { connectionId: boardId, path: 'dev/demo-2' } });
    expect(res.statusCode, res.body).toBe(200);
    expect(await state(id, boardId)).toEqual({ mode: 'none', flag: null });
  });

  it('clearing the board does the same', async () => {
    const { id, boardId } = await managed('webhook');
    const res = await patch(id, { board: null });
    expect(res.statusCode, res.body).toBe(200);
    expect(await state(id, boardId)).toEqual({ mode: 'polling', flag: null });
  });

  it('an update that leaves the board alone keeps the mode and the flag', async () => {
    const { id, boardId } = await managed('webhook');
    expect((await patch(id, { name: 'renamed by p12' })).statusCode).toBe(200);
    expect((await patch(id, { board: { connectionId: boardId, path: 'dev/demo' } })).statusCode).toBe(200);
    expect(await state(id, boardId)).toMatchObject({ mode: 'webhook', flag: expect.any(Date) });
  });

  it('Webhook is refused while no webhook exists for the board (BR-11), and a board change leaves Polling', async () => {
    const { id, boardId } = await managed('webhook');
    await patch(id, { board: { connectionId: boardId, path: 'dev/demo-2' } });
    const res = await patch(id, { triggerMode: 'webhook' });
    expect(res.statusCode, res.body).toBe(400);
    expect(await state(id, boardId)).toEqual({ mode: 'polling', flag: null });
  });

  it('a webhook gone at the provider leaves the saved mode (BR-13)', async () => {
    const { id, boardId } = await managed('webhook');
    await setWebhookConfigured([boardId], null);
    expect((await patch(id, { name: 'still webhook' })).statusCode).toBe(200);
    expect(await state(id, boardId)).toEqual({ mode: 'webhook', flag: null });
  });

  it('another project on its own managed board is untouched', async () => {
    const a = await managed('webhook');
    const b = await managed('webhook');
    expect((await patch(a.id, { board: null })).statusCode).toBe(200);
    expect(await state(b.id, b.boardId)).toMatchObject({ mode: 'webhook', flag: expect.any(Date) });
  });
});

describe('connection health and Check now per side', () => {
  // Every connection here is new, so the repo names may repeat other tests' (they must be in WIDE_REPOS).
  let repoSeq = 0;
  let tokenSeq = 0;
  const fresh = () => installFakeToken(t, alice, `p10tok${(tokenSeq += 1)}`);
  const read = (id: string, cookie = alice) =>
    t.app.inject({ method: 'GET', url: `/api/projects/${id}/connection`, headers: { cookie } });
  const readDto = async (id: string): Promise<ProjectConnectionDto> => {
    const res = await read(id);
    expect(res.statusCode, res.body).toBe(200);
    return expectContract('projects.connection', res) as ProjectConnectionDto;
  };
  const checkNow = (id: string, cookie = alice, side?: string) =>
    t.app.inject({
      method: 'POST',
      url: `/api/projects/${id}/connection/poll${side === undefined ? '' : `?side=${side}`}`,
      headers: { cookie },
    });
  /** A project on one connection: one side covers both the repository and the board. */
  async function single(mode: 'webhook' | 'polling') {
    const conn = await fresh();
    const res = await projectWithSides({
      connectionId: conn.id,
      repoPath: `dev/demo-${(repoSeq += 1)}`,
      triggerMode: mode,
    });
    expect(res.statusCode, res.body).toBe(200);
    return { id: (res.json() as ProjectDto).id, conn };
  }
  /** A project whose repository and board are on two connections, each side with its own mode. */
  async function mixed(board: 'webhook' | 'polling', code: 'webhook' | 'polling') {
    const codeConn = await fresh();
    const boardConn = await fresh();
    const res = await projectWithSides({
      codeConnectionId: codeConn.id,
      boardConnectionId: boardConn.id,
      boardPath: 'dev/demo',
      repoPath: `dev/demo-${(repoSeq += 1)}`,
      triggerMode: board,
      codeTriggerMode: code,
    });
    expect(res.statusCode, res.body).toBe(200);
    return { id: (res.json() as ProjectDto).id, codeConn, boardConn };
  }
  const event = (project: string, delivery: string, side: string | null, at: string, action: string) =>
    asOrg(
      aliceOrg,
      `insert into inbound_events (provider, channel, delivery_id, org_id, project_id, outcome, action, received_at, side)
       values ('fake','webhook',$1,$2,$3,'run_started',$4,$5,$6)`,
      [delivery, aliceOrg, project, action, at, side],
    );

  /** A project saved before the choice time was recorded: every delivery counts. */
  const noChoiceTime = (id: string) =>
    asOrg(aliceOrg, 'update projects set board_chosen_at = null, code_chosen_at = null where id = $1', [id]);

  it('no automatic trigger: both sides save, show no webhook or poll, and leave no poll schedule or final poll', async () => {
    const { id } = await mixed('polling', 'polling');
    t.temporal.reset();
    const res = await patch(id, { triggerMode: 'none', codeTriggerMode: 'none' });
    expect(res.statusCode, res.body).toBe(200);
    expect(res.json()).toMatchObject({ triggerMode: 'none', codeTriggerMode: 'none' });
    expect(t.temporal.calls.filter((c) => c.kind !== 'scheduleDelete' && c.scheduleId?.includes(id))).toEqual([]);
    expect(t.temporal.calls.filter((c) => c.workflowId?.includes(id))).toEqual([]);
    const off = { mode: 'none', modes: ['webhook', 'polling', 'none'], webhook: null, polling: null };
    expect(await readDto(id)).toMatchObject({ ...off, code: off });
    const check = await checkNow(id);
    expect(check.statusCode, check.body).toBe(409);
    expect(check.json()).toMatchObject({ detail: expect.stringContaining('no automatic trigger') });
  });

  it('mixed project health reports each side', async () => {
    const { id, codeConn } = await mixed('webhook', 'webhook');
    await noChoiceTime(id);
    await event(id, `old-${id}`, null, '2026-01-01T00:00:00Z', 'created');
    await event(id, `board-${id}`, 'board', '2026-01-02T00:00:00Z', 'edited');
    await event(id, `code-${id}`, 'code', '2026-01-05T00:00:00Z', 'pushed');
    await setWebhookConfigured([codeConn.id], null);
    const dto = await readDto(id);
    expect(dto).toMatchObject({
      mode: 'webhook',
      modes: ['webhook', 'polling', 'none'],
      webhookReady: { ready: true, reason: null },
      webhook: { lastEventAt: '2026-01-02T00:00:00.000Z', lastEventAction: 'edited' },
      polling: null,
      code: {
        mode: 'webhook',
        webhookReady: { ready: false, reason: 'not_configured' },
        webhook: { lastEventAt: '2026-01-05T00:00:00.000Z', lastEventAction: 'pushed' },
        polling: null,
      },
    });
  });

  // "Ready. First check within ..." (#688): the switch time is not a check, so nothing is shown as checked yet.
  it('a side just switched to Polling has no last check yet and the next one an interval after the switch', async () => {
    const { id } = await mixed('webhook', 'webhook');
    const before = Date.now();
    expect((await patch(id, { triggerMode: 'polling' })).statusCode).toBe(200);
    const polling = (await readDto(id)).polling;
    expect(polling?.lastCheckedAt).toBeNull();
    const switched = Date.parse(polling?.nextPollAt ?? '') - (polling?.intervalSeconds ?? 0) * 1000;
    expect(switched).toBeGreaterThanOrEqual(before - 1000);

    // The first real check moves the last poll past `since`.
    await asOrg(
      aliceOrg,
      "update poll_cursors set last_polled_at = since + interval '1 second' where project_id = $1 and side = 'board'",
      [id],
    );
    expect((await readDto(id)).polling?.lastCheckedAt).not.toBeNull();
  });

  // A comment that arrives while the poll runs, or a provider clock ahead of ours, saves a position after the check.
  it('a check whose saved position is later than the check itself still counts as checked', async () => {
    const { id } = await single('polling');
    await asOrg(
      aliceOrg,
      "update poll_cursors set since = now() + interval '1 minute', last_polled_at = now() where project_id = $1",
      [id],
    );
    expect((await readDto(id)).polling?.lastCheckedAt).not.toBeNull();
  });

  it('BR-9: one shared connection: a delivery on either side is reported as heard by both', async () => {
    const { id } = await single('webhook');
    expect((await patch(id, { codeTriggerMode: 'webhook' })).statusCode).toBe(200);
    await noChoiceTime(id);
    expect((await readDto(id)).webhook?.sharedLastEventAt).toBeUndefined();
    await event(id, `board-${id}`, 'board', '2026-01-02T00:00:00Z', 'edited');
    const dto = await readDto(id);
    expect(dto.webhook).toMatchObject({
      lastEventAt: '2026-01-02T00:00:00.000Z',
      sharedLastEventAt: '2026-01-02T00:00:00.000Z',
    });
    // The repository has no comment of its own, but the hook both sides share has delivered.
    expect(dto.code?.webhook).toEqual({
      lastEventAt: null,
      lastEventAction: null,
      sharedLastEventAt: '2026-01-02T00:00:00.000Z',
    });
  });

  // A personal token's webhooks are added by hand, one per repository: another repository's hook is not this one's.
  it('BR-9: one personal token, two repositories: no shared delivery; an app has one hook for both', async () => {
    const conn = await fresh();
    const res = await projectWithSides({
      codeConnectionId: conn.id,
      boardConnectionId: conn.id,
      boardPath: 'dev/demo',
      repoPath: `dev/demo-${(repoSeq += 1)}`,
      triggerMode: 'webhook',
      codeTriggerMode: 'webhook',
    });
    expect(res.statusCode, res.body).toBe(200);
    const id = (res.json() as ProjectDto).id;
    await noChoiceTime(id);
    await event(id, `code-${id}`, 'code', '2026-01-02T00:00:00Z', 'created');
    expect((await readDto(id)).webhook).toEqual({ lastEventAt: null, lastEventAction: null });

    await asOrg(aliceOrg, `update connections set config = config || '{"method":"app"}' where id = $1`, [conn.id]);
    expect((await readDto(id)).webhook?.sharedLastEventAt).toBe('2026-01-02T00:00:00.000Z');
  });

  it('two connections report no shared delivery', async () => {
    const { id } = await mixed('webhook', 'webhook');
    await noChoiceTime(id);
    await event(id, `board-${id}`, 'board', '2026-01-02T00:00:00Z', 'edited');
    expect((await readDto(id)).code?.webhook).toEqual({ lastEventAt: null, lastEventAction: null });
  });

  it('BR-9: one shared connection: a rate limit of the board poll shows on the repository block too', async () => {
    const { id } = await single('polling');
    const until = new Date(Date.now() + 3_600_000).toISOString();
    await asOrg(
      aliceOrg,
      "update poll_cursors set paused_reason = 'rate_limited', next_poll_at = $2 where project_id = $1 and side = 'board'",
      [id, until],
    );
    const dto = await readDto(id);
    expect(dto.polling).toMatchObject({ pausedReason: 'rate_limited', nextPollAt: until });
    expect(dto.code?.polling).toMatchObject({ pausedReason: 'rate_limited', nextPollAt: until });
  });

  it('BR-9: the last comment of a side counts only from its current choice on', async () => {
    const { id, codeConn } = await mixed('webhook', 'webhook');
    await event(id, `before-board-${id}`, 'board', '2026-01-01T00:00:00Z', 'created');
    await event(id, `before-code-${id}`, 'code', '2026-01-01T00:00:00Z', 'created');
    const none = { lastEventAt: null, lastEventAction: null };
    expect((await readDto(id)).webhook).toEqual(none);
    expect((await readDto(id)).code?.webhook).toEqual(none);

    const later = new Date().toISOString();
    await event(id, `after-board-${id}`, 'board', later, 'edited');
    await event(id, `after-code-${id}`, 'code', later, 'pushed');
    expect((await readDto(id)).webhook).toEqual({ lastEventAt: later, lastEventAction: 'edited' });

    // Another repository on the same connection: its own comments only; the board keeps its last one.
    const codeChosenAt = async (): Promise<number> => {
      const res = await asOrg(aliceOrg, 'select code_chosen_at from projects where id = $1', [id]);
      return new Date(res.rows[0]?.['code_chosen_at']).getTime();
    };
    await asOrg(aliceOrg, "update projects set code_chosen_at = now() - interval '1 day' where id = $1", [id]);
    const dayOld = await codeChosenAt();
    const moved = await patch(id, { repository: { connectionId: codeConn.id, path: `dev/demo-${(repoSeq += 1)}` } });
    expect(moved.statusCode, moved.body).toBe(200);
    expect(await codeChosenAt()).toBeGreaterThan(dayOld);
    const dto = await readDto(id);
    expect(dto.code?.webhook).toEqual(none);
    expect(dto.webhook).toEqual({ lastEventAt: later, lastEventAction: 'edited' });
  });

  it('an old event with no side counts for the board side only', async () => {
    const { id } = await mixed('webhook', 'webhook');
    await noChoiceTime(id);
    await event(id, `old-${id}`, null, '2026-01-01T00:00:00Z', 'created');
    const dto = await readDto(id);
    expect(dto.webhook).toEqual({ lastEventAt: '2026-01-01T00:00:00.000Z', lastEventAction: 'created' });
    expect(dto.code?.webhook).toEqual({ lastEventAt: null, lastEventAction: null });
  });

  it('a Polling side shows its own interval and cursor, and no webhook block', async () => {
    const { id } = await mixed('webhook', 'polling');
    // No poll has run yet: setting the side stamped the switch time as its last check, so clear it.
    await asOrg(aliceOrg, "update poll_cursors set last_polled_at = null where project_id = $1 and side = 'code'", [
      id,
    ]);
    const dto = await readDto(id);
    expect(dto.polling).toBeNull();
    expect(dto.code).toMatchObject({
      mode: 'polling',
      webhook: null,
      polling: { intervalSeconds: 600, lastCheckedAt: null, pausedReason: null },
    });
  });

  it('BR-9: one connection: the repository has its own block, with its own comments', async () => {
    const { id } = await single('webhook');
    await noChoiceTime(id);
    await event(id, `board-${id}`, 'board', '2026-01-02T00:00:00Z', 'edited');
    await event(id, `code-${id}`, 'code', '2026-01-05T00:00:00Z', 'pushed');
    const dto = await readDto(id);
    expect(dto.mode).toBe('webhook');
    expect(dto.webhook?.lastEventAction).toBe('edited');
    expect(dto.webhookReady).toEqual({ ready: true, reason: null });
    expect(dto.code).toMatchObject({ mode: 'polling', webhook: null, polling: { intervalSeconds: 600 } });
  });

  describe('a project with a missing side answers 200 with an inert block', () => {
    const inert = (mode: string) => ({
      mode,
      modes: [mode],
      webhookReady: { ready: false, reason: 'not_configured' },
      webhook: null,
      polling: null,
    });
    async function sidesOnly(sides: 'repository' | 'board' | 'none') {
      const created = await createBareProject(`health-${sides}-${(repoSeq += 1)}`);
      if (sides === 'none') return created.id;
      const own = await installFake(t, alice, created.id);
      const path = `dev/demo-${(repoSeq += 1)}`;
      const side = { connectionId: own, path };
      const res = await patch(created.id, { [sides]: side, triggerMode: 'polling' });
      expect(res.statusCode, `${sides}: ${res.body}`).toBe(200);
      return created.id;
    }

    it.each(['member', 'viewer'] as const)(
      'a %s reads a repository-only, a board-only and a sideless project',
      async (role) => {
        const cookie = await inviteAndLogin(t, aliceOrg, `inert-${role}`, role, { type: 'org' });
        for (const sides of ['repository', 'board', 'none'] as const) {
          const id = await sidesOnly(sides);
          const res = await read(id, cookie);
          expect(res.statusCode, `${sides}: ${res.body}`).toBe(200);
          const dto = expectContract('projects.connection', res) as ProjectConnectionDto;
          if (sides === 'repository') {
            // The board is the missing side: the main block is inert, the code side is real.
            expect(dto).toMatchObject(inert(dto.mode));
            expect(dto.code).toMatchObject({ mode: 'polling', webhook: null, polling: { intervalSeconds: 600 } });
          } else if (sides === 'board') {
            expect(dto).toMatchObject({
              mode: 'polling',
              webhook: null,
              polling: { intervalSeconds: 600 },
              code: null,
            });
          } else {
            expect(dto).toMatchObject(inert(dto.mode));
            expect(dto.code).toBeNull();
          }
          expect(JSON.stringify(dto)).not.toContain('fake-secret');
        }
      },
    );

    it('another org gets 404', async () => {
      const id = await sidesOnly('none');
      expect((await read(id, bob)).statusCode).toBe(404);
    });
  });

  it('Check now with no Polling side is 409', async () => {
    const { id } = await mixed('webhook', 'webhook');
    t.temporal.reset();
    const res = await checkNow(id);
    expect(res.statusCode, res.body).toBe(409);
    expect(t.temporal.manualPollIds()).toEqual([]);
  });

  it('Check now with one Polling side triggers the schedule', async () => {
    const { id } = await mixed('webhook', 'polling');
    t.temporal.reset();
    const res = await checkNow(id);
    expect(res.statusCode, res.body).toBe(202);
    expect(t.temporal.manualPollIds()).toEqual([`poll-now-${id}`]);
  });

  it('Check now is 409 when the only Polling side is paused, even if the other side is fine', async () => {
    const { id } = await mixed('webhook', 'polling');
    await asOrg(
      aliceOrg,
      `insert into poll_cursors (project_id, org_id, side, since, paused_reason, next_poll_at)
       values ($1, $2, 'code', now(), 'token_revoked', null)
       on conflict (project_id, side) do update set paused_reason = 'token_revoked'`,
      [id, aliceOrg],
    );
    t.temporal.reset();
    const res = await checkNow(id);
    expect(res.statusCode, res.body).toBe(409);
    expect(t.temporal.manualPollIds()).toEqual([]);
  });

  it('BR-9: Check now of one side starts that side only, and both sides can run at once', async () => {
    const { id } = await mixed('polling', 'polling');
    t.temporal.reset();
    for (const side of ['board', 'code']) {
      const res = await checkNow(id, alice, side);
      expect(res.statusCode, res.body).toBe(202);
    }
    expect(t.temporal.manualPollIds()).toEqual([`poll-now-${id}-board`, `poll-now-${id}-code`]);
    expect(t.temporal.callsOfKind('start').at(-1)?.args[1]).toMatchObject({
      args: [{ orgId: aliceOrg, projectId: id, manual: true, side: 'code' }],
    });
    expect((await checkNow(id, alice, 'both')).statusCode).toBe(400);
  });

  it('BR-9: Check now refusals are for the named side only', async () => {
    const { id } = await mixed('polling', 'polling');
    await asOrg(
      aliceOrg,
      "update poll_cursors set paused_reason = 'token_revoked' where project_id = $1 and side = 'code'",
      [id],
    );
    t.temporal.reset();
    const refused = await checkNow(id, alice, 'code');
    expect(refused.statusCode, refused.body).toBe(409);
    expect((refused.json() as { detail: string }).detail).toContain('revoked');
    expect((await checkNow(id, alice, 'board')).statusCode).toBe(202);
    const hooked = await mixed('webhook', 'polling');
    const webhookSide = await checkNow(hooked.id, alice, 'board');
    expect(webhookSide.statusCode, webhookSide.body).toBe(409);
    expect((webhookSide.json() as { detail: string }).detail).toContain('webhooks');
  });

  it('BR-21: Check now of a side is 202 for a member, 403 for a viewer and 404 outside the project or the org', async () => {
    const p1 = (await single('polling')).id;
    const p2 = (await single('polling')).id;
    const member = await inviteAndLogin(t, aliceOrg, 'p3-mem', 'member', { type: 'project', projectIds: [p1] });
    const viewer = await inviteAndLogin(t, aliceOrg, 'p3-vw', 'viewer', { type: 'org' });
    t.temporal.reset();
    expect((await checkNow(p1, member, 'code')).statusCode).toBe(202);
    expect((await checkNow(p1, viewer, 'code')).statusCode).toBe(403);
    expect((await checkNow(p2, member, 'code')).statusCode).toBe(404);
    expect((await checkNow(p1, bob, 'code')).statusCode).toBe(404);
    expect(t.temporal.manualPollIds()).toEqual([`poll-now-${p1}-code`]);
  });

  it('connection read for P2 by a P1-only admin is 404', async () => {
    const p1 = (await single('webhook')).id;
    const p2 = (await single('webhook')).id;
    const p1admin = await inviteAndLogin(t, aliceOrg, 'p10-p1admin', 'admin', { type: 'project', projectIds: [p1] });
    expect((await read(p1, p1admin)).statusCode).toBe(200);
    expect((await read(p2, p1admin)).statusCode).toBe(404);
    expect((await read(p2, bob)).statusCode).toBe(404);
    expect((await checkNow(p2, p1admin)).statusCode).toBe(404);
  });
});
