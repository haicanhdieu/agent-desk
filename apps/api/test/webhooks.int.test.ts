import { createHmac } from 'node:crypto';
import type { AddressInfo } from 'node:net';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import pg from 'pg';
import { WebSocket } from 'ws';
import { and, eq } from 'drizzle-orm';
import { connections, projects, providerUserMappings, runCommentClaims, runs, withOrg } from '@agentdesk/db';
import {
  SIGNAL,
  connectionWebhookSecretName,
  runPodConfigFrom,
  settleWaitingPendingTriggers,
  systemClock,
  type KubeGateway,
  type PluginAvailability,
  type PluginHost,
  type SecretStore,
} from '@agentdesk/core';
import { FAKE_SIGNATURE_HEADER, fakeSignature } from '@agentdesk/plugin-fake-scm';
import { FakeStore } from '@agentdesk/plugin-fake-scm/dev';
import { IntakeService } from '../src/intake/intake.service';
import { KUBE_GATEWAY } from '../src/kube/kube-gateway.module';
import { PLUGIN_HOST } from '../src/providers/plugin-host.module';
import { PLUGIN_AVAILABILITY } from '../src/plugins/plugins.service';
import { SECRET_STORE } from '../src/secrets/secret-store.module';
import { createTestApp, type TestApp } from './helpers/app';
import { createOrg, inviteAndLogin, userIdOf } from './helpers/auth';
import { DEVELOP_REPO, adoptConnection, freshStateDir, installFake, makeProject } from './helpers/fixtures';

// Plugins get the guarded fetch, which calls undici directly and not the global fetch: the Trello stand-in sits at that call.
vi.mock('../../../packages/core/node_modules/undici', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../../packages/core/node_modules/undici')>();
  return {
    ...actual,
    fetch: ((input: Parameters<typeof actual.fetch>[0], init?: Parameters<typeof actual.fetch>[1]) =>
      new URL(String(input)).hostname === 'api.trello.com'
        ? trelloStandIn(input as URL, init as RequestInit)
        : actual.fetch(input, init)) as typeof actual.fetch,
  };
});

let t: TestApp;
let alice: string;
let projectId: string;
let repoPath: string;
let orgId: string;
let externalId: string;
let admin: pg.Pool;
let stateDir: string;
let connectionId: string;

/** What the Trello stand-in saw and holds: no test reaches the network. */
const trello = {
  calls: [] as { method: string; path: string }[],
  hooks: [] as { id: string; callbackURL: string; idModel: string }[],
  nextHook: 0,
};
const realFetch = globalThis.fetch;
const TRELLO_BOARD = '5f1a2b3c4d5e6f7a8b9c0d1e';

const jsonResponse = (data: unknown, status = 200): Response =>
  new Response(JSON.stringify(data), { status, headers: { 'content-type': 'application/json' } });

/** Answers the few api.trello.com calls the plugin makes here; every other address goes to the real fetch. */
async function trelloStandIn(input: string | URL | Request, init?: RequestInit): Promise<Response> {
  const url = new URL(input instanceof Request ? input.url : input.toString());
  if (url.hostname !== 'api.trello.com') return realFetch(input, init);
  const method = init?.method ?? 'GET';
  const path = url.pathname.replace(/^\/1/, '');
  trello.calls.push({ method, path });
  if (method === 'GET' && /^\/tokens\/[^/]+\/webhooks$/.test(path)) return jsonResponse(trello.hooks);
  if (method === 'POST' && path === '/webhooks') {
    const body = JSON.parse(String(init?.body)) as { callbackURL: string; idModel: string };
    trello.nextHook += 1;
    const id = trello.nextHook.toString(16).padStart(24, '0');
    trello.hooks.push({ id, callbackURL: body.callbackURL, idModel: body.idModel });
    return jsonResponse({ id });
  }
  const removed = /^\/webhooks\/([0-9a-f]{24})$/.exec(path);
  if (method === 'DELETE' && removed) {
    trello.hooks = trello.hooks.filter((h) => h.id !== removed[1]);
    return jsonResponse({});
  }
  const card = /^\/boards\/[^/]+\/cards\/(\d+)$/.exec(path);
  if (method === 'GET' && card) {
    return jsonResponse({
      id: '5f1a2b3c4d5e6f7a8b9c0d77',
      idShort: Number(card[1]),
      idBoard: TRELLO_BOARD,
      name: 'Fix login',
      shortUrl: 'https://trello.com/c/x1y2z3Q9',
      labels: [],
    });
  }
  return jsonResponse({ message: 'not stubbed' }, 404);
}

/** What the gitlab.com stand-in saw: every request, as `METHOD path`. */
const gl = { calls: [] as string[] };
const GL_PEOPLE: Record<string, { username: string; access: number }> = {
  '1': { username: 'john_smith', access: 30 },
  '2': { username: 'raymond_smith', access: 20 },
  // The connection's own project bot (GET /user answers id 43 for GL_TOKEN): a Developer on the project whose comments the desk must not answer.
  '43': { username: 'project_3_bot_x3', access: 30 },
};
const GL_TOKEN = 'glpat-hook0001aaaaaaaaaaaa';
const GL_TOKEN_OTHER = 'glpat-hook0002aaaaaaaaaaaa';

/** Answers the few gitlab.com calls the plugin makes here (the token is the project's bot); any other host is refused. */
function gitlabStandIn(url: URL, init?: RequestInit): Promise<Response> {
  const method = init?.method ?? 'GET';
  const path = url.pathname.replace(/^\/api\/v4/, '');
  gl.calls.push(`${method} ${path}`);
  const answer = (data: unknown, status = 200): Promise<Response> => Promise.resolve(jsonResponse(data, status));
  const bearer = (new Headers(init?.headers).get('authorization') ?? '').replace(/^Bearer /, '');
  const id = bearer === GL_TOKEN ? 3 : bearer === GL_TOKEN_OTHER ? 4 : 0;
  if (id === 0) return answer({ message: '401 Unauthorized' }, 401);
  if (path === '/user') return answer({ id: 40 + id, username: `project_${id}_bot_x${id}`, bot: true });
  if (path === '/personal_access_tokens/self') {
    return answer({ scopes: ['api', 'write_repository'], active: true, revoked: false, expires_at: '2099-06-30' });
  }
  if (path === `/projects/${id}`) {
    return answer({ id, path_with_namespace: id === 3 ? 'acme/widgets' : 'acme/other', default_branch: 'main' });
  }
  if (path === '/projects') {
    return answer([
      {
        id: 3,
        path_with_namespace: 'acme/widgets',
        visibility: 'private',
        default_branch: 'main',
        last_activity_at: '2026-11-10T09:30:00.000Z',
        open_issues_count: 2,
        namespace: { full_path: 'acme' },
      },
    ]);
  }
  if (path === '/users') {
    const who = Object.entries(GL_PEOPLE).find(([, p]) => p.username === url.searchParams.get('username'));
    return answer(
      who ? [{ id: Number(who[0]), username: who[1].username, name: who[1].username, state: 'active' }] : [],
    );
  }
  if (/^\/projects\/\d+\/members\/all$/.test(path)) {
    const wanted = url.searchParams.get('user_ids') ?? '';
    const person = GL_PEOPLE[wanted];
    return answer(
      person ? [{ id: Number(wanted), username: person.username, state: 'active', access_level: person.access }] : [],
    );
  }
  const ticket = /^\/projects\/\d+\/(issues|merge_requests)\/(\d+)$/.exec(path);
  if (ticket) {
    return answer({ iid: Number(ticket[2]), title: 'Retry logic', description: '', state: 'opened', labels: [] });
  }
  return answer({ message: '404 Not Found' }, 404);
}

// Jira deliveries (BR-12, BR-14). Jira is not installed in the app above (its not-installed 404 cases use it), so this
// describe boots an app of its own on the same database, with an acme.atlassian.net stand-in at the plugin's fetch.
const JIRA_HOST = 'acme.atlassian.net';
const JIRA_TOKEN = 'jira-hook-token-0001';
const JIRA_EMAIL = 'mia@example.test';
const JIRA_ACCOUNT = '5b10a2844c20165700ede21g';
const jira = { calls: [] as string[] };

function jiraStandIn(input: string | URL | Request, init?: RequestInit): Promise<Response> {
  const url = new URL(input instanceof Request ? input.url : input.toString());
  if (url.hostname !== JIRA_HOST) return Promise.reject(new Error(`no network in tests: ${url.hostname}`));
  jira.calls.push(`${init?.method ?? 'GET'} ${url.pathname}`);
  const answer = (data: unknown, status = 200): Promise<Response> => Promise.resolve(jsonResponse(data, status));
  const wanted = `Basic ${Buffer.from(`${JIRA_EMAIL}:${JIRA_TOKEN}`).toString('base64')}`;
  if ((new Headers(init?.headers).get('authorization') ?? '') !== wanted) return answer({}, 401);
  const person = { accountId: JIRA_ACCOUNT, displayName: 'Mia Krystof', active: true, accountType: 'atlassian' };
  if (url.pathname === '/rest/api/3/myself') return answer({ ...person, emailAddress: JIRA_EMAIL });
  if (url.pathname === '/rest/api/3/user') return answer(person);
  const issue = /^\/rest\/api\/3\/issue\/([A-Z]+-\d+)$/.exec(url.pathname);
  if (issue?.[1]) {
    return answer({ id: '10002', key: issue[1], fields: { summary: 'Login page returns 500', labels: [] } });
  }
  return answer({ errorMessages: ['Not found'] }, 404);
}

describe('Jira signed deliveries', () => {
  const SECRET = 'jira-int-webhook-secret';
  let j: TestApp;
  let cookie: string;
  let jOrg: string;
  let jProject: string;
  let jConnection: string;
  let seq = 8000;

  const rows = async (): Promise<number> =>
    Number(
      (
        (await admin.query('select count(*) as n from runs where project_id = $1', [jProject])).rows[0] as {
          n: string;
        }
      ).n,
    );

  beforeAll(async () => {
    j = await createTestApp({
      pg: t.pg,
      seedDevAdmin: false,
      env: { FAKE_STATE_DIR: stateDir, PROVIDER_PLUGINS: 'github-code,github-board,fake-code,fake-board,jira-board' },
      pluginFetch: jiraStandIn,
    });
    jOrg = (await createOrg(j, 'Jira Deliveries', 'jira-deliveries')).id;
    cookie = await inviteAndLogin(j, jOrg, 'jira-owner', 'owner', { type: 'org' });
    const made = await j.app.inject({
      method: 'POST',
      url: '/api/projects',
      headers: { cookie },
      payload: { name: 'abc' },
    });
    if (made.statusCode !== 201) throw new Error(`project create failed: ${made.body}`);
    jProject = (made.json() as { id: string }).id;
    const connected = await j.app.inject({
      method: 'POST',
      url: `/api/projects/${jProject}/connections`,
      headers: { cookie },
      payload: {
        provider: 'jira',
        method: 'token',
        fields: { site: `https://${JIRA_HOST}`, email: JIRA_EMAIL, apiToken: JIRA_TOKEN },
      },
    });
    if (connected.statusCode !== 201) throw new Error(`jira connect failed: ${connected.body}`);
    jConnection = (connected.json() as { id: string }).id;
    const saved = await j.app.inject({
      method: 'PUT',
      url: `/api/projects/${jProject}/connections/${jConnection}/webhook-configuration`,
      headers: { cookie },
      payload: { secret: SECRET },
    });
    if (saved.statusCode !== 200) throw new Error(`webhook secret failed: ${saved.body}`);
    // Jira has no code side: the project's repository is on a fake code connection, and only its board is Jira.
    const code = await installFake(j, cookie, jProject);
    await admin.query(
      `update projects set code_connection_id = $1, repo_path = 'dev/jira-repo', board_connection_id = $2,
         board_path = 'ABC', trigger_mode = 'webhook' where id = $3`,
      [code, jConnection, jProject],
    );
    const rule = await j.app.inject({
      method: 'POST',
      url: `/api/projects/${jProject}/rules`,
      headers: { cookie },
      payload: {
        trigger: { type: 'command', command: 'fix', labelFilter: [], target: 'any' },
        kind: 'prompt',
        prompt: 'Fix it',
        enabled: true,
      },
    });
    if (rule.statusCode !== 201) throw new Error(`rule create failed: ${rule.body}`);
    // The commenter is the Atlassian account an admin mapped to the org owner.
    const mapped = await j.app.inject({
      method: 'POST',
      url: `/api/projects/${jProject}/connections/${jConnection}/user-mappings`,
      headers: { cookie },
      payload: { providerUserId: JIRA_ACCOUNT, userId: await userIdOf(j, 'jira-owner') },
    });
    if (mapped.statusCode !== 201) throw new Error(`mapping create failed: ${mapped.body}`);
  });
  afterAll(async () => {
    await j.close();
  });

  /** A Jira comment_created webhook for ABC-<n>, signed the way Jira signs: `X-Hub-Signature: sha256=<hmac of the raw body>`. */
  function comment(over: { text?: string; commentId?: string } = {}) {
    seq += 1;
    const raw = JSON.stringify({
      timestamp: 1763024400000,
      webhookEvent: 'comment_created',
      comment: {
        id: over.commentId ?? String(seq),
        author: { accountId: JIRA_ACCOUNT, displayName: 'Mia Krystof', accountType: 'atlassian' },
        body: over.text ?? '/fix please',
        created: '2026-11-12T09:00:00.000+0000',
      },
      issue: { id: '10002', key: `ABC-${seq}`, fields: { project: { id: '10001', key: 'ABC' } } },
    });
    const send = (opts: { id?: string; secret?: string; sign?: boolean; header?: string } = {}) => {
      seq += 1;
      const signature = `sha256=${createHmac('sha256', opts.secret ?? SECRET)
        .update(raw)
        .digest('hex')}`;
      return j.app.inject({
        method: 'POST',
        url: `/webhooks/jira/${jOrg}/${jConnection}`,
        headers: {
          'content-type': 'application/json',
          'x-atlassian-webhook-identifier': opts.id ?? `jira-wh-${seq}`,
          ...(opts.sign === false ? {} : { 'x-hub-signature': opts.header ?? signature }),
        },
        payload: raw,
      });
    };
    return { raw, send };
  }

  it('BR-12: a delivery signed with the connection secret starts one run', async () => {
    j.temporal.reset();
    const before = await rows();
    const res = await comment().send();
    expect(res.statusCode, res.body).toBe(202);
    expect(res.json()).toEqual({ outcome: 'run_created' });
    expect(await rows()).toBe(before + 1);
    expect(j.temporal.callsOfKind('start')).toHaveLength(1);
  });

  it('BR-12: a wrong, missing, sha1 or stale-body signature is 401 and starts nothing', async () => {
    j.temporal.reset();
    const before = await rows();
    const events = await inboundCount();
    jira.calls.length = 0;
    const d = comment();
    const sha1 = `sha1=${createHmac('sha1', SECRET).update(d.raw).digest('hex')}`;
    const attempts: Record<string, () => Promise<{ statusCode: number }>> = {
      wrong: () => d.send({ secret: 'not-the-secret' }),
      missing: () => d.send({ sign: false }),
      sha1: () => d.send({ header: sha1 }),
      empty: () => d.send({ header: '' }),
    };
    for (const [name, attempt] of Object.entries(attempts)) expect((await attempt()).statusCode, name).toBe(401);
    expect(await rows()).toBe(before);
    expect(await inboundCount()).toBe(events);
    expect(j.temporal.callsOfKind('start')).toHaveLength(0);
    expect(jira.calls).toEqual([]);
  });

  it('BR-14: the same delivery twice starts one run', async () => {
    j.temporal.reset();
    const before = await rows();
    const d = comment();
    const first = await d.send({ id: 'jira-wh-repeat' });
    expect(first.statusCode, first.body).toBe(202);
    const again = await d.send({ id: 'jira-wh-repeat' });
    expect(again.statusCode, again.body).toBe(200);
    expect(await rows()).toBe(before + 1);
    expect(j.temporal.callsOfKind('start')).toHaveLength(1);
  });

  it('BR-14: the same comment seen again under another delivery id (webhook after a poll) starts one run', async () => {
    j.temporal.reset();
    const before = await rows();
    const d = comment({ commentId: '777001' });
    expect((await d.send({ id: 'jira-wh-a' })).statusCode).toBe(202);
    const again = await d.send({ id: 'jira-wh-b' });
    expect(again.statusCode, again.body).toBeLessThan(300);
    expect(await rows()).toBe(before + 1);
    expect(j.temporal.callsOfKind('start')).toHaveLength(1);
  });
});

/** The `fetch` every plugin gets here: gitlab.com and api.trello.com have stand-ins, any other host is refused. */
function pluginStandIn(input: string | URL | Request, init?: RequestInit): Promise<Response> {
  const url = new URL(input instanceof Request ? input.url : input.toString());
  if (url.hostname === 'gitlab.com') return gitlabStandIn(url, init);
  if (url.hostname === 'api.trello.com') return trelloStandIn(input, init);
  return Promise.reject(new Error(`no network in tests: ${url.hostname}`));
}

/** A project that owns the connection with its repository set on it: a project is created with no repository. */
async function sidedProject(cookie: string, connection: string): Promise<{ projectId: string; repoPath: string }> {
  const p = await makeProject(t, cookie, connection);
  await setSides(cookie, connection, p.projectId, p.repoPath);
  return p;
}

/** Sets the repository through PATCH and seeds the board on the same path: the fake plugin lists only three boards. */
async function setSides(cookie: string, connection: string, project: string, path: string): Promise<void> {
  const set = await t.app.inject({
    method: 'PATCH',
    url: `/api/projects/${project}`,
    headers: { cookie },
    payload: { repository: { connectionId: connection, path } },
  });
  if (set.statusCode !== 200) throw new Error(`setting the repository failed: ${set.body}`);
  // Both sides on Webhook (each side has its own mode).
  await admin.query(
    `update projects set board_connection_id = $1, board_path = $2, trigger_mode = 'webhook', code_trigger_mode = 'webhook'
     where id = $3`,
    [connection, path, project],
  );
}

/** The external id the plugin gave the connection at install; webhook events must carry it. */
/** A comment has an owner only as a provider user an admin mapped to a person: this maps `pu-<login>` on a connection. */
async function mapAuthor(
  cookie: string,
  project: string,
  connection: string,
  login: string,
  userId: string,
): Promise<void> {
  const roster = new FakeStore(stateDir);
  const members = await roster.listMembers();
  if (!members.some((m) => m.providerUserId === `pu-${login}`)) {
    await roster.setMembers([
      ...members,
      { providerUserId: `pu-${login}`, login, displayName: login, kind: 'user' as const },
    ]);
  }
  const mapped = await t.app.inject({
    method: 'POST',
    url: `/api/projects/${project}/connections/${connection}/user-mappings`,
    headers: { cookie },
    payload: { providerUserId: `pu-${login}`, userId },
  });
  if (mapped.statusCode !== 201) throw new Error(`mapping create failed: ${mapped.body}`);
}

async function externalIdOf(id: string): Promise<string> {
  const r = await admin.query<{ external_id: string }>('select external_id from connections where id = $1', [id]);
  return r.rows[0]?.external_id ?? '';
}

beforeAll(async () => {
  stateDir = freshStateDir();
  // The plugin host reads its plugin config from process.env (not the test config), so the fake plugin needs the dir there too.
  process.env.FAKE_STATE_DIR = stateDir;
  // The Trello plugin reads `fetch` when its runtime is made, so the stand-in is in place before the app boots.
  vi.stubGlobal('fetch', trelloStandIn);
  t = await createTestApp({
    env: {
      FAKE_STATE_DIR: stateDir,
      PROVIDER_PLUGINS: 'github-code,github-board,fake-code,fake-board,trello-board,gitlab-code,gitlab-board',
    },
    wideFakeRepos: true,
    pluginFetch: pluginStandIn,
  });
  const u = new URL(t.pg.adminUrl);
  u.pathname = '/agentdesk';
  admin = new pg.Pool({ connectionString: u.toString() });
  orgId = (await createOrg(t, 'Alice', 'alice')).id;
  alice = await inviteAndLogin(t, orgId, 'alice', 'owner', { type: 'org' });
  connectionId = await installFake(t, alice);
  ({ projectId, repoPath } = await sidedProject(alice, connectionId));
  await mapAuthor(alice, projectId, connectionId, 'alice', await userIdOf(t, 'alice'));
  externalId = await externalIdOf(connectionId);
  await t.app.inject({
    method: 'PUT',
    url: `/api/projects/${projectId}/skills/fix`,
    headers: { cookie: alice },
    payload: { body: 'x', message: 'm' },
  });
  const rule = await t.app.inject({
    method: 'POST',
    url: `/api/projects/${projectId}/rules`,
    headers: { cookie: alice },
    payload: {
      trigger: { type: 'command', command: 'fix', labelFilter: [], target: 'any' },
      kind: 'skill',
      skillName: 'fix',
      enabled: true,
    },
  });
  if (rule.statusCode !== 201) throw new Error(`rule create failed: ${rule.body}`);
  await new FakeStore(stateDir).addTicket({ repoPath, number: 7, kind: 'issue', title: 'Broken', labels: [] });
});
afterAll(async () => {
  vi.unstubAllGlobals();
  await admin.end();
  await t.close();
});

const inboundCount = async (): Promise<number> =>
  Number(((await admin.query('select count(*) as n from inbound_events')).rows[0] as { n: string }).n);

let seq = 0;
/** Associations the fake plugin's `authorTrusted` stands for (owner, member, collaborator). */
const TRUSTED_ASSOCIATIONS = ['OWNER', 'MEMBER', 'COLLABORATOR'];

function webhook(over: Record<string, unknown> = {}, signWith = t.config.FAKE_WEBHOOK_SECRET) {
  seq += 1;
  const { authorAssociation = 'OWNER', ...rest } = over;
  const author = typeof over.author === 'string' ? over.author : 'alice';
  const raw = JSON.stringify({
    deliveryId: `wh-${seq}-${Date.now()}`,
    commentId: `wc-${seq}-${Date.now()}`,
    repoPath,
    ticketRef: '#7',
    ticketKind: 'issue',
    body: '/fix now',
    author,
    authorId: `pu-${author}`,
    authorTrusted: TRUSTED_ASSOCIATIONS.includes(String(authorAssociation)),
    externalId,
    ...rest,
  });
  return {
    raw,
    send: (headers: Record<string, string> = {}) =>
      t.app.inject({
        method: 'POST',
        url: '/webhooks/fake',
        headers: {
          'content-type': 'application/json',
          [FAKE_SIGNATURE_HEADER]: fakeSignature(signWith, raw),
          ...headers,
        },
        payload: raw,
      }),
  };
}

describe('POST /webhooks/:provider', () => {
  it('bad signature is 401 problem+json and writes no row', async () => {
    const before = await inboundCount();
    const res = await webhook({}, 'wrong-secret').send();
    expect(res.statusCode).toBe(401);
    expect(res.headers['content-type']).toContain('application/problem+json');
    const missing = await webhook().send({ [FAKE_SIGNATURE_HEADER]: '' });
    expect(missing.statusCode).toBe(401);
    expect(await inboundCount()).toBe(before);
  });

  describe('BR-9: one connection with a different trigger mode on each side', () => {
    it.each([
      { webhookSide: 'board', board: 'webhook', code: 'polling', own: 'issue', other: 'pr' },
      { webhookSide: 'code', board: 'polling', code: 'webhook', own: 'pr', other: 'issue' },
    ])(
      'Webhook on the $webhookSide side only: its comment is taken by webhook and the other side ignores it',
      async (c) => {
        const p = await sidedProject(alice, await installFake(t, alice));
        await admin.query(`update projects set trigger_mode = $2, code_trigger_mode = $3 where id = $1`, [
          p.projectId,
          c.board,
          c.code,
        ]);
        for (const ticketKind of [c.own, c.other]) {
          const res = await webhook({ repoPath: p.repoPath, ticketKind }).send();
          expect(res.statusCode, res.body).toBeLessThan(300);
        }
        const rows = await admin.query(
          `select side, outcome = 'ignored_side_polling' as polled from inbound_events
           where project_id = $1 order by polled`,
          [p.projectId],
        );
        const otherSide = c.webhookSide === 'board' ? 'code' : 'board';
        expect(rows.rows).toEqual([
          { side: c.webhookSide, polled: false },
          { side: otherSide, polled: true },
        ]);
      },
    );
  });

  describe('a project whose sides use polling', () => {
    async function pollingProject(): Promise<{ projectId: string; repoPath: string }> {
      const p = await sidedProject(alice, await installFake(t, alice));
      await admin.query(`update projects set trigger_mode = 'polling', code_trigger_mode = 'polling' where id = $1`, [
        p.projectId,
      ]);
      return p;
    }

    it('a delivery for a Polling side starts no run and is recorded ignored_side_polling', async () => {
      const p = await pollingProject();
      const res = await webhook({ repoPath: p.repoPath }).send();
      expect(res.statusCode).toBe(200);
      expect((res.json() as { outcome: string }).outcome).toBe('ignored_side_polling');
      const rows = await admin.query(`select outcome, detail, side from inbound_events where project_id = $1`, [
        p.projectId,
      ]);
      expect(rows.rows).toEqual([{ outcome: 'ignored_side_polling', detail: 'side uses polling', side: 'board' }]);
      const started = await admin.query(`select count(*)::int as n from runs where project_id = $1`, [p.projectId]);
      expect(started.rows[0]).toEqual({ n: 0 });
    });

    it('a bad signature to a Polling side is 401 and writes no inbound row', async () => {
      const p = await pollingProject();
      const res = await webhook({ repoPath: p.repoPath }, 'wrong-secret').send();
      expect(res.statusCode).toBe(401);
      const rows = await admin.query(`select count(*)::int as n from inbound_events where project_id = $1`, [
        p.projectId,
      ]);
      expect(rows.rows[0]).toEqual({ n: 0 });
    });
  });

  it('a signature over different bytes is rejected (raw body is what is verified)', async () => {
    const w = webhook();
    const res = await t.app.inject({
      method: 'POST',
      url: '/webhooks/fake',
      headers: { 'content-type': 'application/json', [FAKE_SIGNATURE_HEADER]: fakeSignature('dev', w.raw) },
      payload: w.raw.replace('/fix now', '/fix  now'),
    });
    expect(res.statusCode).toBe(401);
  });

  it('valid delivery is 202, starts run-<id> and records workflow_id; replay is 200 duplicate', async () => {
    t.temporal.reset();
    const w = webhook();
    const res = await w.send();
    expect(res.statusCode).toBe(202);
    expect(res.json()).toEqual({ outcome: 'run_created' });
    const rows = await withOrg(t.db, orgId, (tx) => tx.select().from(runs).where(eq(runs.projectId, projectId)));
    const run = rows.find((r) => r.ticketRef === '#7');
    expect(run).toMatchObject({
      status: 'queued',
      command: 'fix',
      ticketTitle: 'Broken',
      workflowId: `run-${run?.id}`,
    });
    const starts = t.temporal.callsOfKind('start');
    expect(starts).toHaveLength(1);
    expect(starts[0]?.workflowId).toBe(`run-${run?.id}`);
    expect(starts[0]?.args[0]).toBe('RunWorkflow');
    expect(starts[0]?.args[1]).toMatchObject({ taskQueue: 'agentdesk', args: [{ orgId, runId: run?.id }] });

    expect(run?.ownerUserId).toBe(await userIdOf(t, 'alice'));

    const again = await w.send();
    expect(again.statusCode).toBe(200);
    expect(again.json()).toEqual({ outcome: 'duplicate' });
    expect(t.temporal.callsOfKind('start')).toHaveLength(1);
  });

  it('a signed /reply on a waiting run sends the replyRun update and starts no run; a bad signature does neither', async () => {
    t.temporal.reset();
    const aliceId = await userIdOf(t, 'alice');
    const [waiting] = await withOrg(t.db, orgId, (tx) =>
      tx
        .insert(runs)
        .values({
          orgId,
          projectId,
          command: 'fix',
          ticketRef: '#11',
          ticketKind: 'issue',
          checkoutRef: 'main',
          triggerSource: 'webhook',
          status: 'idle',
          idleSince: new Date(Date.now() - 3_600_000),
          ownerUserId: aliceId,
        })
        .returning({ id: runs.id }),
    );
    const bad = await webhook({ ticketRef: '#11', body: '/reply Use Postgres' }, 'wrong-secret').send();
    expect(bad.statusCode).toBe(401);
    expect(t.temporal.callsOfKind('update')).toHaveLength(0);

    const res = await webhook({ ticketRef: '#11', body: '/reply Use Postgres' }).send();
    expect(res.json()).toEqual({ outcome: 'reply_delivered' });
    expect(t.temporal.callsOfKind('start')).toHaveLength(0);
    const updates = t.temporal.callsOfKind('update');
    expect(updates).toHaveLength(1);
    expect(updates[0]?.workflowId).toBe(`run-${waiting?.id}`);
    expect(updates[0]?.args[0]).toBe('replyRun');
  });

  it('a /reply with a terminal open reaches the workflow update, and a workflow refusal is ignored_reply_not_waiting', async () => {
    t.temporal.reset();
    const aliceId = await userIdOf(t, 'alice');
    const [waiting] = await withOrg(t.db, orgId, (tx) =>
      tx
        .insert(runs)
        .values({
          orgId,
          projectId,
          command: 'fix',
          ticketRef: '#12',
          ticketKind: 'issue',
          checkoutRef: 'main',
          triggerSource: 'webhook',
          status: 'idle',
          idleSince: new Date(Date.now() - 3_600_000),
          ownerUserId: aliceId,
        })
        .returning({ id: runs.id }),
    );
    if (!waiting) throw new Error('no row');
    // A pod and an exec session that stays open, so a real terminal socket attaches to the run.
    const kube = t.app.get<KubeGateway>(KUBE_GATEWAY);
    const getRunPod = vi.spyOn(kube, 'getRunPod').mockResolvedValue({
      name: 'pod',
      phase: 'Running',
      pendingSince: null,
      reason: null,
      exitCode: null,
    });
    const exec = vi.spyOn(kube, 'exec').mockResolvedValue({
      write: () => undefined,
      resize: () => undefined,
      onData: () => undefined,
      onClose: () => undefined,
      close: () => undefined,
    });
    await t.app.listen({ port: 0, host: '127.0.0.1' });
    const { port } = t.app.getHttpServer().address() as AddressInfo;
    const ws = new WebSocket(`ws://127.0.0.1:${port}/api/runs/${waiting.id}/terminal`, {
      headers: { cookie: alice, origin: 'http://localhost:5173' },
    });
    try {
      await vi.waitFor(() => expect(t.temporal.callsOfKind('signal')[0]?.args[0]).toBe(SIGNAL.terminalAttached), {
        timeout: 8000,
      });

      const res = await webhook({ ticketRef: '#12', body: '/reply Use Postgres' }).send();
      expect(res.json()).toEqual({ outcome: 'reply_delivered' });
      expect(t.temporal.callsOfKind('update').map((u) => [u.workflowId, u.args[0]])).toEqual([
        [`run-${waiting.id}`, 'replyRun'],
      ]);

      t.temporal.updateFailure = () => Object.assign(new Error('refused'), { cause: { type: 'NotWaiting' } });
      const refused = await webhook({ ticketRef: '#12', body: '/reply Use MySQL' }).send();
      expect(refused.json()).toEqual({ outcome: 'ignored_reply_not_waiting' });
    } finally {
      t.temporal.updateFailure = undefined;
      ws.close();
      getRunPod.mockRestore();
      exec.mockRestore();
    }
  });

  it('one delivery for an installation two orgs link starts a run in each org and nothing leaks between them', async () => {
    t.temporal.reset();
    const orgB = (await createOrg(t, 'Alice Two', 'alice-two')).id;
    // Alice may run commands in org B too; carol sets org B up.
    await inviteAndLogin(t, orgB, 'alice', 'member', { type: 'org' });
    const aliceB = await inviteAndLogin(t, orgB, 'carol', 'owner', { type: 'org' });
    const connB = await installFake(t, aliceB);
    const projectB = await sidedProject(aliceB, connB);
    await mapAuthor(aliceB, projectB.projectId, connB, 'alice', await userIdOf(t, 'alice'));
    // Org B links the same installation and the same repo as org A (ADR-0106).
    await admin.query('update connections set external_id = $1 where id = $2', [externalId, connB]);
    await admin.query('update projects set repo_path = $1, board_path = $1 where id = $2', [
      repoPath,
      projectB.projectId,
    ]);
    await t.app.inject({
      method: 'PUT',
      url: `/api/projects/${projectB.projectId}/skills/fix`,
      headers: { cookie: aliceB },
      payload: { body: 'x', message: 'm' },
    });
    const rule = await t.app.inject({
      method: 'POST',
      url: `/api/projects/${projectB.projectId}/rules`,
      headers: { cookie: aliceB },
      payload: {
        trigger: { type: 'command', command: 'fix', labelFilter: [], target: 'any' },
        kind: 'skill',
        skillName: 'fix',
        enabled: true,
      },
    });
    expect(rule.statusCode).toBe(201);

    await new FakeStore(stateDir).addTicket({ repoPath, number: 71, kind: 'issue', title: 'Shared', labels: [] });
    const w = webhook({ ticketRef: '#71' });
    const res = await w.send();
    expect(res.statusCode).toBe(202);
    expect(res.json()).toEqual({ outcome: 'run_created' });
    const runsIn = (org: string, project: string) =>
      withOrg(t.db, org, (tx) => tx.select().from(runs).where(eq(runs.projectId, project)));
    const commentId = (JSON.parse(w.raw) as { commentId: string }).commentId;
    const runA = (await runsIn(orgId, projectId)).find((r) => r.triggerCommentId === commentId);
    const runB = (await runsIn(orgB, projectB.projectId)).find((r) => r.triggerCommentId === commentId);
    expect(runA).toMatchObject({ orgId, projectId });
    expect(runB).toMatchObject({ orgId: orgB, projectId: projectB.projectId });
    expect(t.temporal.callsOfKind('start')).toHaveLength(2);
    // Each org's scope holds only its own project's runs.
    expect(await runsIn(orgB, projectId)).toHaveLength(0);
    expect(await runsIn(orgId, projectB.projectId)).toHaveLength(0);

    const again = await w.send();
    expect(again.statusCode).toBe(200);
    expect(again.json()).toEqual({ outcome: 'duplicate' });
    expect(t.temporal.callsOfKind('start')).toHaveLength(2);
    // Unlink org B again so the rest of the file sees a single org on this installation.
    await admin.query('update connections set external_id = $1 where id = $2', [`unlinked-${orgB}`, connB]);
  });

  it('a commenter who is not linked to a user is 200 ignored_owner_unlinked and starts nothing', async () => {
    t.temporal.reset();
    const res = await webhook({ author: 'nobody-linked', ticketRef: '#31' }).send();
    expect(res.statusCode).toBe(200);
    expect(res.json()).toEqual({ outcome: 'ignored_owner_unlinked' });
    const rows = await withOrg(t.db, orgId, (tx) => tx.select().from(runs).where(eq(runs.ticketRef, '#31')));
    expect(rows).toHaveLength(0);
    expect(t.temporal.callsOfKind('start')).toHaveLength(0);
  });

  it('a linked viewer is 200 ignored_owner_not_permitted and starts nothing', async () => {
    t.temporal.reset();
    await inviteAndLogin(t, orgId, 'vera', 'viewer', { type: 'org' });
    await mapAuthor(alice, projectId, connectionId, 'vera', await userIdOf(t, 'vera'));
    const res = await webhook({ author: 'vera', authorAssociation: 'MEMBER', ticketRef: '#32' }).send();
    expect(res.statusCode).toBe(200);
    expect(res.json()).toEqual({ outcome: 'ignored_owner_not_permitted' });
    const rows = await withOrg(t.db, orgId, (tx) => tx.select().from(runs).where(eq(runs.ticketRef, '#32')));
    expect(rows).toHaveLength(0);
    expect(t.temporal.callsOfKind('start')).toHaveLength(0);
  });

  it("an issue run checks out the repository's default branch recorded at project creation", async () => {
    const devConnectionId = await installFake(t, alice);
    // Its own external id, so the delivery below finds this connection and not the main one.
    const devExternalId = 'fake-1-dev';
    await admin.query('update connections set external_id = $1 where id = $2', [devExternalId, devConnectionId]);
    const created = await t.app.inject({
      method: 'POST',
      url: '/api/projects',
      headers: { cookie: alice },
      payload: { name: 'Develop' },
    });
    expect(created.statusCode).toBe(201);
    const devProjectId = (created.json() as { id: string }).id;
    await adoptConnection(t, alice, devConnectionId, devProjectId);
    await setSides(alice, devConnectionId, devProjectId, DEVELOP_REPO);
    await mapAuthor(alice, devProjectId, devConnectionId, 'alice', await userIdOf(t, 'alice'));
    await t.app.inject({
      method: 'PUT',
      url: `/api/projects/${devProjectId}/skills/fix`,
      headers: { cookie: alice },
      payload: { body: 'x', message: 'm' },
    });
    const rule = await t.app.inject({
      method: 'POST',
      url: `/api/projects/${devProjectId}/rules`,
      headers: { cookie: alice },
      payload: {
        trigger: { type: 'command', command: 'fix', labelFilter: [], target: 'any' },
        kind: 'skill',
        skillName: 'fix',
        enabled: true,
      },
    });
    expect(rule.statusCode).toBe(201);
    await new FakeStore(stateDir).addTicket({
      repoPath: DEVELOP_REPO,
      number: 3,
      kind: 'issue',
      title: 'T',
      labels: [],
    });
    const res = await webhook({ repoPath: DEVELOP_REPO, ticketRef: '#3', externalId: devExternalId }).send();
    expect(res.statusCode).toBe(202);
    const [row] = await withOrg(t.db, orgId, (tx) => tx.select().from(runs).where(eq(runs.projectId, devProjectId)));
    expect(row?.checkoutRef).toBe('develop');
  });

  it('Temporal down: still 202, run stays queued without workflow_id', async () => {
    t.temporal.reset();
    t.temporal.failing = true;
    const res = await webhook({ ticketRef: '#8', ticketKind: 'issue' }).send();
    t.temporal.failing = false;
    expect(res.statusCode).toBe(202);
    const rows = await withOrg(t.db, orgId, (tx) => tx.select().from(runs).where(eq(runs.ticketRef, '#8')));
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({ status: 'queued', workflowId: null });
  });

  it('ignored and unknown deliveries are 200', async () => {
    const ignored = await webhook({ body: 'no command here', ticketRef: '#9' }).send();
    expect(ignored.statusCode).toBe(200);
    expect(ignored.json()).toEqual({ outcome: 'ignored_no_command' });
    const unknown = await webhook({ externalId: 'fake-nobody' }).send();
    expect(unknown.statusCode).toBe(200);
    expect(unknown.json()).toEqual({ outcome: 'ignored_unknown_project' });
    const notAnEvent = await webhook({ deliveryId: '' }).send();
    expect(notAnEvent.statusCode).toBe(200);
    expect(notAnEvent.json()).toEqual({ outcome: 'ignored' });
  });

  it('unknown or unregistered provider is 404; the route is public', async () => {
    // github and gitlab are installed by this file's env, so the "not installed" provider is jira.
    const jira = await t.app.inject({ method: 'POST', url: '/webhooks/jira', payload: {} });
    expect(jira.statusCode).toBe(404);
    const nonsense = await t.app.inject({ method: 'POST', url: '/webhooks/nope', payload: {} });
    expect(nonsense.statusCode).toBe(404);
  });

  it('HEAD answers 200 with no body for an installed provider (Trello checks the callback before it registers) and 404 for an unknown one', async () => {
    const deployment = await t.app.inject({ method: 'HEAD', url: '/webhooks/fake' });
    expect(deployment.statusCode).toBe(200);
    const perConnection = await t.app.inject({ method: 'HEAD', url: `/webhooks/fake/${orgId}/${connectionId}` });
    expect(perConnection.statusCode).toBe(200);
    expect(perConnection.body).toBe('');
    expect((await t.app.inject({ method: 'HEAD', url: '/webhooks/nope' })).statusCode).toBe(404);
    expect((await t.app.inject({ method: 'HEAD', url: `/webhooks/nope/${orgId}/${connectionId}` })).statusCode).toBe(
      404,
    );
  });

  it('HEAD on a per-connection route reveals nothing about the connection (an unknown id answers the same 200) and starts nothing', async () => {
    const before = await inboundCount();
    const unknown = await t.app.inject({
      method: 'HEAD',
      url: '/webhooks/fake/00000000-0000-4000-8000-000000000000/00000000-0000-4000-8000-000000000001',
    });
    expect(unknown.statusCode).toBe(200);
    expect(await inboundCount()).toBe(before);
  });

  it('oversized bodies are rejected with 413 before verification', async () => {
    const res = await t.app.inject({
      method: 'POST',
      url: '/webhooks/fake',
      headers: { 'content-type': 'application/json', [FAKE_SIGNATURE_HEADER]: 'a'.repeat(64) },
      payload: JSON.stringify({ pad: 'x'.repeat(1_100_000) }),
    });
    expect(res.statusCode).toBe(413);
  });

  it('a declared Content-Length over the limit is rejected up front', async () => {
    const res = await t.app.inject({
      method: 'POST',
      url: '/webhooks/fake',
      headers: {
        'content-type': 'application/json',
        'content-length': '2000000',
        [FAKE_SIGNATURE_HEADER]: 'a'.repeat(64),
      },
      payload: '{}',
    });
    expect(res.statusCode).toBe(413);
  });

  it('a routing error is a 200 with outcome error (no provider retry storm)', async () => {
    const rule = await t.app.inject({
      method: 'POST',
      url: `/api/projects/${projectId}/rules`,
      headers: { cookie: alice },
      payload: {
        trigger: { type: 'command', command: 'lbl', labelFilter: ['bug'], target: 'any' },
        kind: 'skill',
        skillName: 'fix',
        enabled: true,
      },
    });
    expect(rule.statusCode).toBe(201);
    // ticket 4040 does not exist on the fake board, so fetching its labels fails
    const res = await webhook({ body: '/lbl', ticketRef: '#4040' }).send();
    expect(res.statusCode).toBe(200);
    expect(res.json()).toEqual({ outcome: 'error' });
  });

  it('JSON parsing elsewhere is unaffected', async () => {
    const res = await t.app.inject({
      method: 'POST',
      url: '/api/projects/' + projectId + '/rules',
      headers: { cookie: alice },
      payload: {
        trigger: { type: 'command', command: 'other', labelFilter: [], target: 'any' },
        kind: 'skill',
        skillName: 'fix',
        enabled: true,
      },
    });
    expect(res.statusCode).toBe(201);
  });
});

describe('webhook signature comes before any mapping lookup', () => {
  it('BR-22: a bad signature from a mapped author opens no connection and runs no query, so no mapping is read', async () => {
    const connect = vi.spyOn(t.db.pool, 'connect');
    const query = vi.spyOn(t.db.pool, 'query');
    try {
      const res = await webhook({ authorId: 'fake-user-1' }, 'wrong-secret').send();
      expect(res.statusCode).toBe(401);
      expect(connect).toHaveBeenCalledTimes(0);
      expect(query).toHaveBeenCalledTimes(0);
    } finally {
      connect.mockRestore();
      query.mockRestore();
    }
  });
});

describe('POST /webhooks/:provider for a suspended organization', () => {
  const setStatus = (status: 'active' | 'suspended') =>
    admin.query(
      `update organization set status = $1, suspended_at = case when $1 = 'suspended' then now() end where id = $2`,
      [status, orgId],
    );

  it('a bad signature is refused first: no intake and no database access at all (so no org-status read)', async () => {
    await setStatus('suspended');
    const spy = vi.spyOn(t.app.get(IntakeService), 'process');
    const connect = vi.spyOn(t.db.pool, 'connect');
    const query = vi.spyOn(t.db.pool, 'query');
    try {
      const before = await inboundCount();
      const res = await webhook({ ticketRef: '#61' }, 'wrong-secret').send();
      expect(res.statusCode).toBe(401);
      expect(spy).toHaveBeenCalledTimes(0);
      expect(connect).toHaveBeenCalledTimes(0);
      expect(query).toHaveBeenCalledTimes(0);
      expect(await inboundCount()).toBe(before);
    } finally {
      spy.mockRestore();
      connect.mockRestore();
      query.mockRestore();
      await setStatus('active');
    }
  });

  it('a verified delivery is 200 with the plain { outcome: ignored } body (a null-parse body), and starts nothing', async () => {
    t.temporal.reset();
    await setStatus('suspended');
    try {
      const res = await webhook({ ticketRef: '#62' }).send();
      expect(res.statusCode).toBe(200);
      expect(res.json()).toEqual({ outcome: 'ignored' });
      expect(t.temporal.callsOfKind('start')).toHaveLength(0);
      const rows = await admin.query(`select outcome from inbound_events where ticket_ref = '#62' and org_id = $1`, [
        orgId,
      ]);
      expect(rows.rows).toEqual([{ outcome: 'ignored_org_suspended' }]);
      const made = await withOrg(t.db, orgId, (tx) => tx.select().from(runs).where(eq(runs.ticketRef, '#62')));
      expect(made).toHaveLength(0);
    } finally {
      await setStatus('active');
    }
  });

  it('after reactivation a new delivery starts a run again', async () => {
    t.temporal.reset();
    const res = await webhook({ ticketRef: '#63' }).send();
    expect(res.statusCode).toBe(202);
  });
});

describe('POST /webhooks/:provider/:orgId/:connectionId', () => {
  const CONNECTION_SECRET = 'per-connection-secret';
  const none = '00000000-0000-4000-8000-000000000001';
  let secrets: SecretStore;
  let ticket = 700;

  beforeAll(async () => {
    secrets = t.app.get<SecretStore>(SECRET_STORE);
    await secrets.put(connectionWebhookSecretName(orgId, connectionId), { secret: CONNECTION_SECRET });
  });

  async function delivery(over: Record<string, unknown> = {}, signWith = CONNECTION_SECRET) {
    ticket += 1;
    await new FakeStore(stateDir).addTicket({ repoPath, number: ticket, kind: 'issue', title: 'Conn', labels: [] });
    const raw = JSON.stringify({
      deliveryId: `cw-${ticket}-${Date.now()}`,
      commentId: `cc-${ticket}-${Date.now()}`,
      repoPath,
      ticketRef: String(ticket),
      ticketKind: 'issue',
      body: '/fix now',
      author: 'alice',
      authorId: 'pu-alice',
      externalId,
      ...over,
    });
    return {
      raw,
      send: (url = `/webhooks/fake/${orgId}/${connectionId}`) =>
        t.app.inject({
          method: 'POST',
          url,
          headers: { 'content-type': 'application/json', [FAKE_SIGNATURE_HEADER]: fakeSignature(signWith, raw) },
          payload: raw,
        }),
    };
  }

  it("BR-14 a connection verifies with its own secret before any database read: another connection's secret does nothing", async () => {
    t.temporal.reset();
    const other = await installFake(t, alice);
    await secrets.put(connectionWebhookSecretName(orgId, other), { secret: 'the-other-connection-secret' });
    const before = await inboundCount();
    const d = await delivery({}, 'the-other-connection-secret');
    expect(await noDatabaseAccess(() => d.send())).toBe(401);
    expect(await inboundCount()).toBe(before);
    expect(t.temporal.callsOfKind('start')).toHaveLength(0);
  });

  it('BR-33 a delivery for a removed connection answers 401 or 404 and starts nothing', async () => {
    const owned = await installFake(t, alice);
    const removable = await sidedProject(alice, owned);
    await mapAuthor(alice, removable.projectId, owned, 'alice', await userIdOf(t, 'alice'));
    await secrets.put(connectionWebhookSecretName(orgId, owned), { secret: CONNECTION_SECRET });
    t.temporal.reset();
    const gone = await t.app.inject({
      method: 'DELETE',
      url: `/api/projects/${removable.projectId}/connections/${owned}`,
      headers: { cookie: alice },
    });
    expect(gone.statusCode, gone.body).toBe(204);
    const before = await inboundCount();
    const d = await delivery({ repoPath: removable.repoPath });
    expect([401, 404]).toContain((await d.send(`/webhooks/fake/${orgId}/${owned}`)).statusCode);
    expect(await inboundCount()).toBe(before);
    expect(t.temporal.callsOfKind('start')).toHaveLength(0);
    expect(
      (await admin.query('select count(*)::int as n from runs where project_id = $1', [removable.projectId])).rows[0],
    ).toEqual({ n: 0 });
  });

  it('the deployment GitHub route rejects deliveries: it has no secret to verify them with', async () => {
    const before = await inboundCount();
    const raw = JSON.stringify({ action: 'created', comment: { id: 1, body: '/fix' }, issue: { number: 1 } });
    const res = await t.app.inject({
      method: 'POST',
      url: '/webhooks/github',
      headers: {
        'content-type': 'application/json',
        'x-github-event': 'issue_comment',
        'x-hub-signature-256': `sha256=${'0'.repeat(64)}`,
      },
      payload: raw,
    });
    expect(res.statusCode).toBe(401);
    expect(await inboundCount()).toBe(before);
  });

  const noDatabaseAccess = async (send: () => Promise<{ statusCode: number }>): Promise<number> => {
    const connect = vi.spyOn(t.db.pool, 'connect');
    const query = vi.spyOn(t.db.pool, 'query');
    try {
      const { statusCode } = await send();
      expect(connect).toHaveBeenCalledTimes(0);
      expect(query).toHaveBeenCalledTimes(0);
      return statusCode;
    } finally {
      connect.mockRestore();
      query.mockRestore();
    }
  };

  it('a valid delivery signed with the connection secret creates a run (202)', async () => {
    t.temporal.reset();
    const d = await delivery();
    const res = await d.send();
    expect(res.statusCode).toBe(202);
    expect(res.json()).toEqual({ outcome: 'run_created' });
    expect(t.temporal.callsOfKind('start')).toHaveLength(1);
  });

  it('the deployment secret does not open a per-connection route', async () => {
    const d = await delivery({}, t.config.FAKE_WEBHOOK_SECRET);
    expect((await d.send()).statusCode).toBe(401);
  });

  it('a wrong signature answers 401 and runs no query', async () => {
    const before = await inboundCount();
    const d = await delivery({}, 'wrong-secret');
    expect(await noDatabaseAccess(() => d.send())).toBe(401);
    expect(await inboundCount()).toBe(before);
  });

  it('a connection with no webhook secret answers 401 and runs no query', async () => {
    const d = await delivery();
    expect(await noDatabaseAccess(() => d.send(`/webhooks/fake/${orgId}/${none}`))).toBe(401);
  });

  it('an unknown provider answers 404', async () => {
    const d = await delivery();
    expect((await d.send(`/webhooks/nope/${orgId}/${connectionId}`)).statusCode).toBe(404);
  });

  it("a removed plugin's provider answers 404", async () => {
    const d = await delivery();
    expect((await d.send(`/webhooks/jira/${orgId}/${connectionId}`)).statusCode).toBe(404);
    expect((await t.app.inject({ method: 'POST', url: '/webhooks/jira', payload: {} })).statusCode).toBe(404);
  });

  describe('BR-15: a connector plugin that is disabled is refused like a removed plugin', () => {
    const CAPABILITIES = ['fake-code', 'fake-board'];
    const availabilityOf = () => t.app.get<PluginAvailability>(PLUGIN_AVAILABILITY);
    const runCount = async (): Promise<number> =>
      (
        (await admin.query('select count(*)::int as n from runs where project_id = $1', [projectId])).rows[0] as {
          n: number;
        }
      ).n;

    for (const level of ['platform', 'org'] as const) {
      it(`a signed delivery for a connector disabled at the ${level} is the 404 of an unknown provider and records nothing; enabled again it runs`, async () => {
        const by = await userIdOf(t, 'alice');
        const set = async (enabled: boolean) => {
          for (const id of CAPABILITIES) {
            if (level === 'platform') await availabilityOf().setPlatform(id, enabled, by);
            else await availabilityOf().setOrg(orgId, id, enabled, by);
          }
        };
        const unknown = await (await delivery()).send(`/webhooks/nope/${orgId}/${connectionId}`);
        t.temporal.reset();
        const events = await inboundCount();
        const runsBefore = await runCount();
        await set(false);
        try {
          const res = await (await delivery()).send();
          expect(res.statusCode).toBe(404);
          expect(res.json()).toMatchObject({ detail: (unknown.json() as { detail: string }).detail });
          expect(await inboundCount()).toBe(events);
          expect(await runCount()).toBe(runsBefore);
          expect(t.temporal.callsOfKind('start')).toHaveLength(0);
        } finally {
          await set(true);
        }
        const again = await (await delivery()).send();
        expect(again.statusCode).toBe(202);
        expect(t.temporal.callsOfKind('start')).toHaveLength(1);
      });
    }

    it('a wrong signature is still 401 for a disabled connector: the signature is checked first', async () => {
      const by = await userIdOf(t, 'alice');
      for (const id of CAPABILITIES) await availabilityOf().setOrg(orgId, id, false, by);
      try {
        const d = await delivery({}, 'wrong-secret');
        expect((await d.send()).statusCode).toBe(401);
      } finally {
        for (const id of CAPABILITIES) await availabilityOf().setOrg(orgId, id, true, by);
      }
    });

    it('intake for a connector disabled in the org starts nothing and stores nothing', async () => {
      const by = await userIdOf(t, 'alice');
      for (const id of CAPABILITIES) await availabilityOf().setOrg(orgId, id, false, by);
      try {
        t.temporal.reset();
        const events = await inboundCount();
        const stamp = Date.now();
        const result = await t.app.get(IntakeService).process(
          {
            provider: 'fake',
            side: 'board',
            deliveryId: `bd-${stamp}`,
            commentId: `bc-${stamp}`,
            externalId,
            path: repoPath,
            ticketRef: '1',
            ticketKind: 'issue',
            body: '/fix now',
            author: 'alice',
            authorId: 'pu-alice',
            authorTrusted: true,
            createdAt: new Date().toISOString(),
          },
          'poll',
          orgId,
        );
        expect(result.outcome).toBe('ignored');
        expect(await inboundCount()).toBe(events);
        expect(t.temporal.callsOfKind('start')).toHaveLength(0);
      } finally {
        for (const id of CAPABILITIES) await availabilityOf().setOrg(orgId, id, true, by);
      }
    });
  });

  it('a non-uuid orgId or connectionId answers 404', async () => {
    const d = await delivery();
    expect((await d.send(`/webhooks/fake/not-a-uuid/${connectionId}`)).statusCode).toBe(404);
    expect((await d.send(`/webhooks/fake/${orgId}/not-a-uuid`)).statusCode).toBe(404);
  });

  it('an event whose externalId differs from the connection answers 401 and starts nothing', async () => {
    t.temporal.reset();
    const d = await delivery({ externalId: 'fake-someone-else' });
    expect((await d.send()).statusCode).toBe(401);
    expect(t.temporal.callsOfKind('start')).toHaveLength(0);
  });

  it("a delivery on org A's route starts nothing in org B, which links the same installation and repo (R1-2)", async () => {
    t.temporal.reset();
    const orgB = (await createOrg(t, 'Alice Three', 'alice-three')).id;
    const aliceB = await inviteAndLogin(t, orgB, 'carol', 'owner', { type: 'org' });
    const connB = await installFake(t, aliceB);
    const projectB = await sidedProject(aliceB, connB);
    await admin.query('update connections set external_id = $1 where id = $2', [externalId, connB]);
    await admin.query('update projects set repo_path = $1, board_path = $1 where id = $2', [
      repoPath,
      projectB.projectId,
    ]);
    // Org B has the same command rule, so without the org filter a run would start there too.
    await t.app.inject({
      method: 'PUT',
      url: `/api/projects/${projectB.projectId}/skills/fix`,
      headers: { cookie: aliceB },
      payload: { body: 'x', message: 'm' },
    });
    const rule = await t.app.inject({
      method: 'POST',
      url: `/api/projects/${projectB.projectId}/rules`,
      headers: { cookie: aliceB },
      payload: {
        trigger: { type: 'command', command: 'fix', labelFilter: [], target: 'any' },
        kind: 'skill',
        skillName: 'fix',
        enabled: true,
      },
    });
    expect(rule.statusCode).toBe(201);
    try {
      const d = await delivery();
      const res = await d.send();
      expect(res.statusCode).toBe(202);
      const runsB = await withOrg(t.db, orgB, (tx) =>
        tx.select().from(runs).where(eq(runs.projectId, projectB.projectId)),
      );
      expect(runsB).toHaveLength(0);
      expect(t.temporal.callsOfKind('start')).toHaveLength(1);
    } finally {
      await admin.query('update connections set external_id = $1 where id = $2', [`unlinked-${orgB}`, connB]);
    }
  });

  it("a delivery on P1's connection route starts nothing in P2 of the same org, which links the same installation and repo", async () => {
    t.temporal.reset();
    const connP2 = await installFake(t, alice);
    const projectP2 = await sidedProject(alice, connP2);
    await admin.query('update connections set external_id = $1 where id = $2', [externalId, connP2]);
    await admin.query('update projects set repo_path = $1, board_path = $1 where id = $2', [
      repoPath,
      projectP2.projectId,
    ]);
    await mapAuthor(alice, projectP2.projectId, connP2, 'alice', await userIdOf(t, 'alice'));
    // P2 has the same command rule, so without the owner-project filter a run would start there too.
    await t.app.inject({
      method: 'PUT',
      url: `/api/projects/${projectP2.projectId}/skills/fix`,
      headers: { cookie: alice },
      payload: { body: 'x', message: 'm' },
    });
    const rule = await t.app.inject({
      method: 'POST',
      url: `/api/projects/${projectP2.projectId}/rules`,
      headers: { cookie: alice },
      payload: {
        trigger: { type: 'command', command: 'fix', labelFilter: [], target: 'any' },
        kind: 'skill',
        skillName: 'fix',
        enabled: true,
      },
    });
    expect(rule.statusCode).toBe(201);
    try {
      const d = await delivery();
      const res = await d.send();
      expect(res.statusCode).toBe(202);
      const runsP2 = await withOrg(t.db, orgId, (tx) =>
        tx.select().from(runs).where(eq(runs.projectId, projectP2.projectId)),
      );
      expect(runsP2).toHaveLength(0);
      expect(t.temporal.callsOfKind('start')).toHaveLength(1);
    } finally {
      await admin.query('update connections set external_id = $1 where id = $2', [`unlinked-${connP2}`, connP2]);
    }
  });

  it('a connection with no owner project starts nothing: the project filter never falls open (R2-4)', async () => {
    t.temporal.reset();
    const before = await admin.query('select owner_project_id from connections where id = $1', [connectionId]);
    const owner = (before.rows[0] as { owner_project_id: string | null }).owner_project_id;
    await admin.query('update connections set owner_project_id = null where id = $1', [connectionId]);
    try {
      const d = await delivery();
      const res = await d.send();
      expect(res.statusCode).toBe(200);
      expect(res.json()).toEqual({ outcome: 'ignored' });
      expect(t.temporal.callsOfKind('start')).toHaveLength(0);
    } finally {
      await admin.query('update connections set owner_project_id = $1 where id = $2', [owner, connectionId]);
    }
  });

  it("a delivery for another org's connection id answers 401 or 404 and starts nothing", async () => {
    t.temporal.reset();
    await secrets.put(connectionWebhookSecretName(none, connectionId), { secret: CONNECTION_SECRET });
    const d = await delivery();
    expect([401, 404]).toContain((await d.send(`/webhooks/fake/${none}/${connectionId}`)).statusCode);
    expect(t.temporal.callsOfKind('start')).toHaveLength(0);
  });
});

describe('dev fake routes', () => {
  const post = (url: string, payload: object, cookie: string | null = alice) =>
    t.app.inject({ method: 'POST', url, headers: cookie === null ? {} : { cookie }, payload });

  it('require a session', async () => {
    expect((await post('/dev/fake/tickets', {}, null)).statusCode).toBe(401);
    expect((await t.app.inject({ method: 'GET', url: `/dev/fake/posted?repoPath=${repoPath}` })).statusCode).toBe(401);
  });

  it('create a ticket, then a webhook-delivered comment starts a run; poll delivery only stores the comment', async () => {
    t.temporal.reset();
    const tk = await post('/dev/fake/tickets', {
      repoPath,
      number: 21,
      kind: 'issue',
      title: 'Dev ticket',
      labels: ['bug', { name: 'p1', color: 'ff0000' }],
    });
    expect(tk.statusCode).toBe(201);
    const c = await post('/dev/fake/comments', {
      repoPath,
      ticketNumber: 21,
      body: '/fix please',
      author: 'alice',
      authorId: 'pu-alice',
      deliver: 'webhook',
      projectId,
    });
    expect(c.statusCode).toBe(201);
    const body = c.json() as { outcome: string; runId: string; commentId: string };
    expect(body.outcome).toBe('run_created');
    const [row] = await withOrg(t.db, orgId, (tx) => tx.select().from(runs).where(eq(runs.id, body.runId)));
    expect(row).toMatchObject({
      ticketTitle: 'Dev ticket',
      ownerUserId: await userIdOf(t, 'alice'),
      ticketLabels: [
        { name: 'bug', color: '888888' },
        { name: 'p1', color: 'ff0000' },
      ],
      triggerCommentId: body.commentId,
    });
    expect(t.temporal.callsOfKind('start')).toHaveLength(1);

    const polled = await post('/dev/fake/comments', {
      repoPath,
      ticketNumber: 21,
      body: '/fix again',
      deliver: 'poll',
    });
    expect(polled.json()).toMatchObject({ outcome: 'queued_for_poll' });
    expect(t.temporal.callsOfKind('start')).toHaveLength(1);
  });

  it('POST /dev/fake/tickets accepts linked on PRs and issues', async () => {
    const pr = await post('/dev/fake/tickets', { repoPath, number: 31, kind: 'pr', title: 'PR', linked: [30] });
    const issue = await post('/dev/fake/tickets', {
      repoPath,
      number: 30,
      kind: 'issue',
      title: 'Issue',
      linked: [31],
    });
    expect(pr.statusCode).toBe(201);
    expect(issue.statusCode).toBe(201);
    const store = new FakeStore(stateDir);
    expect((await store.getTicket(repoPath, 31))?.linked).toEqual([30]);
    expect((await store.getTicket(repoPath, 30))?.linked).toEqual([31]);
  });

  it('POST /dev/fake/tickets accepts prState on PRs', async () => {
    const res = await post('/dev/fake/tickets', { repoPath, number: 33, kind: 'pr', title: 'PR', prState: 'merged' });
    expect(res.statusCode).toBe(201);
    expect((await new FakeStore(stateDir).getTicket(repoPath, 33))?.prState).toBe('merged');
  });

  it('rejects prState on an issue or an unknown value', async () => {
    const onIssue = await post('/dev/fake/tickets', {
      repoPath,
      number: 34,
      kind: 'issue',
      title: 'I',
      prState: 'open',
    });
    const unknown = await post('/dev/fake/tickets', {
      repoPath,
      number: 35,
      kind: 'pr',
      title: 'PR',
      prState: 'bogus',
    });
    expect(onIssue.statusCode).toBe(400);
    expect(unknown.statusCode).toBe(400);
  });

  it('rejects linked with 0, -1, 1.5, a string, a number above 1e9 or 11 numbers', async () => {
    const bad: unknown[] = [[0], [-1], [1.5], ['3'], [1_000_000_001], Array.from({ length: 11 }, (_, i) => i + 1)];
    for (const linked of bad) {
      const res = await post('/dev/fake/tickets', { repoPath, number: 32, kind: 'pr', title: 'PR', linked });
      expect(res.statusCode).toBe(400);
      expect(res.headers['content-type']).toContain('application/problem+json');
      const { errors } = res.json<{ errors: { pointer: string }[] }>();
      expect(errors.some((e) => e.pointer.startsWith('/linked'))).toBe(true);
    }
  });

  it('lists the bot comments of a repo', async () => {
    await new FakeStore(stateDir).postBotComment(repoPath, '21', 'Run finished');
    await new FakeStore(stateDir).postBotComment('other/repo', '1', 'not mine');
    const res = await t.app.inject({
      method: 'GET',
      url: `/dev/fake/posted?repoPath=${repoPath}`,
      headers: { cookie: alice },
    });
    expect(res.statusCode).toBe(200);
    expect((res.json() as { body: string }[]).map((c) => c.body)).toEqual(['Run finished']);
  });

  it('validates untrusted input strictly', async () => {
    for (const bad of ['../etc', 'a/b/c', 'a/..', 'a b/c', '']) {
      const res = await post('/dev/fake/tickets', { repoPath: bad, number: 1, kind: 'issue', title: 't' });
      expect(res.statusCode, bad).toBe(400);
    }
    const res = await post('/dev/fake/comments', { repoPath, ticketNumber: 0, body: 'x', deliver: 'webhook' });
    expect(res.statusCode).toBe(400);
    const badPosted = await t.app.inject({
      method: 'GET',
      url: '/dev/fake/posted?repoPath=../x',
      headers: { cookie: alice },
    });
    expect(badPosted.statusCode).toBe(400);
  });

  it('webhook delivery for a repo with no project in the session org is 404', async () => {
    const res = await post('/dev/fake/comments', {
      repoPath: 'nobody/home',
      ticketNumber: 1,
      body: '/fix',
      deliver: 'webhook',
    });
    expect(res.statusCode).toBe(404);
  });

  it('is absent (404) when the fake provider is disabled', async () => {
    const off = await createTestApp({ env: { PROVIDER_PLUGINS: 'github-code,github-board' } });
    try {
      const offOrg = await createOrg(off, 'Carol', 'carol');
      const cookie = await inviteAndLogin(off, offOrg.id, 'carol', 'owner', { type: 'org' });
      const res = await off.app.inject({
        method: 'POST',
        url: '/dev/fake/tickets',
        headers: { cookie },
        payload: { repoPath: 'a/b', number: 1, kind: 'issue', title: 't' },
      });
      expect(res.statusCode).toBe(404);
    } finally {
      await off.close();
    }
  });
});

describe('run owner by webhook', () => {
  interface OwnerCtx {
    orgId: string;
    externalId: string;
    p1: { id: string; repoPath: string };
    p2: { id: string; repoPath: string };
    o: string;
    b: string;
    ids: { b: string; v: string; a: string };
    p1Assignment: string;
  }
  let c: OwnerCtx;
  let ticketSeq = 100;
  const bot = (): string => t.config.BOT_NAME;

  async function projectWithRules(cookie: string, connection: string): Promise<{ id: string; repoPath: string }> {
    const p = await sidedProject(cookie, connection);
    // Two commands on two skills: a live run of one must not block the other (the active-run guard is per skill).
    for (const command of ['fix', 'second']) {
      await t.app.inject({
        method: 'PUT',
        url: `/api/projects/${p.projectId}/skills/${command}`,
        headers: { cookie },
        payload: { body: 'x', message: 'm' },
      });
      const rule = await t.app.inject({
        method: 'POST',
        url: `/api/projects/${p.projectId}/rules`,
        headers: { cookie },
        payload: {
          trigger: { type: 'command', command, labelFilter: [], target: 'any' },
          kind: 'skill',
          skillName: command,
          enabled: true,
        },
      });
      if (rule.statusCode !== 201) throw new Error(`rule create failed: ${rule.body}`);
    }
    return { id: p.projectId, repoPath: p.repoPath };
  }

  beforeAll(async () => {
    const org = await createOrg(t, 'Owners', 'owners');
    const o = await inviteAndLogin(t, org.id, 'own-o', 'owner', { type: 'org' });
    // Each project owns its connection (ADR-0105).
    const connection = await installFake(t, o);
    const connection2 = await installFake(t, o);
    const p1 = await projectWithRules(o, connection);
    const p2 = await projectWithRules(o, connection2);
    const b = await inviteAndLogin(t, org.id, 'own-b', 'member', { type: 'project', projectIds: [p1.id, p2.id] });
    await inviteAndLogin(t, org.id, 'own-v', 'viewer', { type: 'project', projectIds: [p1.id] });
    await inviteAndLogin(t, org.id, 'own-a', 'admin', { type: 'project', projectIds: [p1.id] });
    const ids = { b: await userIdOf(t, 'own-b'), v: await userIdOf(t, 'own-v'), a: await userIdOf(t, 'own-a') };
    // A comment has an owner only as a provider user mapped to a person: the org owner maps one provider user to each.
    const roster = new FakeStore(stateDir);
    const people = { 'own-b': ids.b, 'own-v': ids.v, 'own-a': ids.a };
    await roster.setMembers([
      ...(await roster.listMembers()),
      ...Object.keys(people).map((login) => ({
        providerUserId: `pu-${login}`,
        login,
        displayName: login,
        kind: 'user' as const,
      })),
    ]);
    for (const [conn, project] of [
      [connection, p1.id],
      [connection2, p2.id],
    ] as const) {
      for (const [login, userId] of Object.entries(people)) {
        const mapped = await t.app.inject({
          method: 'POST',
          url: `/api/projects/${project}/connections/${conn}/user-mappings`,
          headers: { cookie: o },
          payload: { providerUserId: `pu-${login}`, userId },
        });
        if (mapped.statusCode !== 201) throw new Error(`mapping create failed: ${mapped.body}`);
      }
    }
    const list = await t.app.inject({
      method: 'GET',
      url: `/api/orgs/${org.id}/assignments?projectId=${p1.id}`,
      headers: { cookie: o },
    });
    const mine = (list.json() as { items: { id: string; userId: string; role: { key: string } }[] }).items.find(
      (a) => a.userId === ids.b,
    );
    if (!mine) throw new Error('own-b has no assignment on P1');
    c = { orgId: org.id, externalId: await externalIdOf(connection), p1, p2, o, b, ids, p1Assignment: mine.id };
  });

  /** A fresh ticket on the project's repo; every scenario uses its own so rules and counts never interfere. */
  async function newTicket(p: { repoPath: string }): Promise<string> {
    ticketSeq += 1;
    await new FakeStore(stateDir).addTicket({
      repoPath: p.repoPath,
      number: ticketSeq,
      kind: 'issue',
      title: `T${ticketSeq}`,
      labels: [],
    });
    return `#${ticketSeq}`;
  }

  /** The author is `login` (own-b, own-v, own-a are mapped to people; anyone else is not); the bot has no provider user id. */
  const comment = (p: { repoPath: string }, ticketRef: string, over: Record<string, unknown>) => {
    const author = String(over['author']);
    const mapped = ['own-b', 'own-v', 'own-a'].includes(author);
    return webhook({
      repoPath: p.repoPath,
      ticketRef,
      externalId: c.externalId,
      authorAssociation: 'MEMBER',
      ...(mapped ? { authorId: `pu-${author}` } : {}),
      ...over,
    }).send();
  };

  const ignoredFor = async (
    p: { id: string },
    ticketRef: string,
  ): Promise<{ outcome: string; detail: string | null }[]> => {
    const res = await t.app.inject({
      method: 'GET',
      url: `/api/projects/${p.id}/ignored`,
      headers: { cookie: c.o },
    });
    return (res.json() as { items: { ticketRef: string; outcome: string; detail: string | null }[] }).items.filter(
      (i) => i.ticketRef === ticketRef,
    );
  };

  const runsOn = (p: { id: string }, ticketRef: string) =>
    withOrg(t.db, c.orgId, (tx) =>
      tx
        .select()
        .from(runs)
        .where(and(eq(runs.projectId, p.id), eq(runs.ticketRef, ticketRef))),
    );

  /** Marks a run as live right now: started an hour ago, not finished. */
  const makeLive = (runId: string) =>
    admin.query(`update runs set status = 'running', started_at = now() - interval '1 hour' where id = $1`, [runId]);

  /** A run says it posted the comment: one `run_comment_claims` row, in the run's own project. */
  const claimBy = (runId: string, p: { id: string }, commentId: string) =>
    withOrg(t.db, c.orgId, (tx) =>
      tx.insert(runCommentClaims).values({ orgId: c.orgId, projectId: p.id, runId, commentId }),
    );

  /** Runs out the hold of every waiting bot command and sweeps: no claim by then means refused as unlinked. */
  const endHold = async () => {
    await admin.query(
      "update pending_triggers set hold_until = now() - interval '1 minute' where org_id = $1 and status = 'waiting'",
      [c.orgId],
    );
    return settleWaitingPendingTriggers({
      db: t.db,
      host: t.app.get<PluginHost>(PLUGIN_HOST),
      clock: systemClock,
      botLogin: bot(),
      pod: runPodConfigFrom(t.config),
      startRun: async () => {},
    });
  };

  /** Ends every live run so the next scenario's bot comment has no stale origin candidates. */
  const endAllRuns = () =>
    admin.query(
      `update runs set status = 'succeeded', finished_at = now() - interval '30 minutes' where status = 'running' and org_id = $1`,
      [c.orgId],
    );

  const runDto = async (runId: string, cookie: string) =>
    (await t.app.inject({ method: 'GET', url: `/api/runs/${runId}`, headers: { cookie } })).json() as {
      ownerUserId: string | null;
    };

  it('BR-26: an association outside owner, member and collaborator starts nothing', async () => {
    t.temporal.reset();
    const ref = await newTicket(c.p1);
    const res = await comment(c.p1, ref, { author: 'own-b', authorAssociation: 'NONE', body: '/fix' });
    expect(res.json()).toEqual({ outcome: 'ignored_unauthorized' });
    expect(await runsOn(c.p1, ref)).toHaveLength(0);
    expect(t.temporal.callsOfKind('start')).toHaveLength(0);
  });

  it('BR-50: a linked member with run:create starts a run that shows them as owner', async () => {
    t.temporal.reset();
    const ref = await newTicket(c.p1);
    const res = await comment(c.p1, ref, { author: 'own-b', body: '/fix' });
    expect(res.statusCode).toBe(202);
    expect(res.json()).toEqual({ outcome: 'run_created' });
    const [row] = await runsOn(c.p1, ref);
    expect(row?.ownerUserId).toBe(c.ids.b);
    expect(await runDto(row?.id ?? '', c.b)).toMatchObject({ ownerUserId: c.ids.b });
    expect(t.temporal.callsOfKind('start')).toHaveLength(1);
  });

  it('BR-51: a viewer on P1 and an admin scoped only to P1 commenting on P2 are ignored as not permitted', async () => {
    t.temporal.reset();
    const refViewer = await newTicket(c.p1);
    const viewer = await comment(c.p1, refViewer, { author: 'own-v', body: '/fix' });
    expect(viewer.json()).toEqual({ outcome: 'ignored_owner_not_permitted' });
    expect(await runsOn(c.p1, refViewer)).toHaveLength(0);
    expect(await ignoredFor(c.p1, refViewer)).toMatchObject([{ outcome: 'ignored_owner_not_permitted' }]);

    const refAdmin = await newTicket(c.p2);
    const outOfScope = await comment(c.p2, refAdmin, { author: 'own-a', body: '/fix' });
    expect(outOfScope.json()).toEqual({ outcome: 'ignored_owner_not_permitted' });
    expect(await runsOn(c.p2, refAdmin)).toHaveLength(0);
    expect(await ignoredFor(c.p2, refAdmin)).toMatchObject([{ outcome: 'ignored_owner_not_permitted' }]);
    expect(t.temporal.callsOfKind('start')).toHaveLength(0);
  });

  it('BR-52: a commenter not linked to any user is ignored as not linked', async () => {
    t.temporal.reset();
    const ref = await newTicket(c.p1);
    const res = await comment(c.p1, ref, { author: 'stranger', body: '/fix' });
    expect(res.json()).toEqual({ outcome: 'ignored_owner_unlinked' });
    expect(await runsOn(c.p1, ref)).toHaveLength(0);
    expect(await ignoredFor(c.p1, ref)).toMatchObject([{ outcome: 'ignored_owner_unlinked' }]);
    expect(t.temporal.callsOfKind('start')).toHaveLength(0);
  });

  it("BR-53: a bot trigger that B's live run claimed starts a follow-up run owned by B", async () => {
    await endAllRuns();
    const ref = await newTicket(c.p1);
    await comment(c.p1, ref, { author: 'own-b', body: '/fix' });
    const [origin] = await runsOn(c.p1, ref);
    await makeLive(origin?.id ?? '');
    t.temporal.reset();
    await claimBy(origin?.id ?? '', c.p1, 'bot-br53');
    const res = await comment(c.p1, ref, {
      author: bot(),
      authorAssociation: '',
      commentId: 'bot-br53',
      body: '/second',
      createdAt: new Date().toISOString(),
    });
    expect(res.statusCode).toBe(202);
    const followUp = (await runsOn(c.p1, ref)).find((r) => r.id !== origin?.id);
    expect(followUp).toMatchObject({ ownerUserId: c.ids.b, originRunId: origin?.id });
    expect(await runDto(followUp?.id ?? '', c.b)).toMatchObject({ ownerUserId: c.ids.b });
    expect(t.temporal.callsOfKind('start')).toHaveLength(1);
  });

  describe('BR-71: a bot trigger without a single same-project origin', () => {
    let botSeq = 0;
    const botComment = (p: { repoPath: string }, ref: string) => {
      botSeq += 1;
      return comment(p, ref, {
        author: bot(),
        authorAssociation: '',
        commentId: `bot-br71-${botSeq}`,
        body: '/second',
        createdAt: new Date().toISOString(),
      });
    };

    it('with no run that claimed it is held, then refused as unlinked, and starts nothing', async () => {
      await endAllRuns();
      t.temporal.reset();
      const ref = await newTicket(c.p1);
      expect((await botComment(c.p1, ref)).json()).toEqual({ outcome: 'pending_owner' });
      expect(await runsOn(c.p1, ref)).toHaveLength(0);
      await endHold();
      expect(await runsOn(c.p1, ref)).toHaveLength(0);
      expect(await ignoredFor(c.p1, ref)).toMatchObject([{ outcome: 'ignored_owner_unlinked' }]);
      expect(t.temporal.callsOfKind('start')).toHaveLength(0);
    });

    it('whose only claiming run is in P1 while it comments on P2 is held, then refused, and starts nothing', async () => {
      await endAllRuns();
      const origin = await newTicket(c.p1);
      await comment(c.p1, origin, { author: 'own-b', body: '/fix' });
      const p1Run = (await runsOn(c.p1, origin))[0]?.id ?? '';
      await makeLive(p1Run);
      await claimBy(p1Run, c.p1, `bot-br71-${botSeq + 1}`);
      t.temporal.reset();
      const ref = await newTicket(c.p2);
      expect((await botComment(c.p2, ref)).json()).toEqual({ outcome: 'pending_owner' });
      expect(await runsOn(c.p2, ref)).toHaveLength(0);
      await endHold();
      expect(await runsOn(c.p2, ref)).toHaveLength(0);
      expect(await ignoredFor(c.p2, ref)).toMatchObject([{ outcome: 'ignored_owner_unlinked' }]);
      expect(t.temporal.callsOfKind('start')).toHaveLength(0);
    });

    it('whose origin run has no owner (owner set null by SQL) starts nothing', async () => {
      await endAllRuns();
      const ref = await newTicket(c.p1);
      await comment(c.p1, ref, { author: 'own-b', body: '/fix' });
      const [origin] = await runsOn(c.p1, ref);
      await makeLive(origin?.id ?? '');
      await admin.query('update runs set owner_user_id = null where id = $1', [origin?.id]);
      await claimBy(origin?.id ?? '', c.p1, `bot-br71-${botSeq + 1}`);
      t.temporal.reset();
      expect((await botComment(c.p1, ref)).json()).toEqual({ outcome: 'ignored_owner_unlinked' });
      expect(await runsOn(c.p1, ref)).toHaveLength(1);
      expect(await ignoredFor(c.p1, ref)).toMatchObject([{ outcome: 'ignored_owner_unlinked' }]);
      expect(t.temporal.callsOfKind('start')).toHaveLength(0);
    });
  });

  it("BR-72: after B's P1 assignment is revoked, a bot trigger that B's P1 run claimed is not permitted", async () => {
    await endAllRuns();
    const ref = await newTicket(c.p1);
    await comment(c.p1, ref, { author: 'own-b', body: '/fix' });
    const [origin] = await runsOn(c.p1, ref);
    await makeLive(origin?.id ?? '');
    const revoked = await t.app.inject({
      method: 'DELETE',
      url: `/api/orgs/${c.orgId}/assignments/${c.p1Assignment}`,
      headers: { cookie: c.o },
    });
    expect(revoked.statusCode).toBe(204);
    await claimBy(origin?.id ?? '', c.p1, 'bot-br72');
    t.temporal.reset();
    const res = await comment(c.p1, ref, {
      author: bot(),
      authorAssociation: '',
      commentId: 'bot-br72',
      body: '/second',
      createdAt: new Date().toISOString(),
    });
    expect(res.json()).toEqual({ outcome: 'ignored_owner_not_permitted' });
    expect(await runsOn(c.p1, ref)).toHaveLength(1);
    expect(await ignoredFor(c.p1, ref)).toMatchObject([{ outcome: 'ignored_owner_not_permitted' }]);
    expect(t.temporal.callsOfKind('start')).toHaveLength(0);
  });

  it("N6: an unlinked human comment naming a live run's id still gets no owner", async () => {
    await endAllRuns();
    const ref = await newTicket(c.p2);
    await comment(c.p2, ref, { author: 'own-b', body: '/fix' });
    const [origin] = await runsOn(c.p2, ref);
    await makeLive(origin?.id ?? '');
    t.temporal.reset();
    const res = await comment(c.p2, ref, {
      author: 'stranger',
      body: `/second ${origin?.id}`,
      createdAt: new Date().toISOString(),
    });
    expect(res.json()).toEqual({ outcome: 'ignored_owner_unlinked' });
    expect(await runsOn(c.p2, ref)).toHaveLength(1);
    expect(t.temporal.callsOfKind('start')).toHaveLength(0);
  });
});

describe('Trello board on the intake route (managed webhook)', () => {
  const MEMBER = '5e1a2b3c4d5e6f7a8b9c0001';
  let n = 0;
  let cardSeq = 40;
  let secrets: SecretStore;
  let aliceUserId: string;

  interface TrelloProject {
    projectId: string;
    connectionId: string;
    secret: string;
  }

  beforeAll(async () => {
    secrets = t.app.get<SecretStore>(SECRET_STORE);
    aliceUserId = await userIdOf(t, 'alice');
  });

  /** A project on its own Trello connection (credential and API secret stored), the board picked, on Polling, with the `/fix` rule. */
  async function trelloProject(): Promise<TrelloProject> {
    n += 1;
    // A run checks out code, so the project keeps a code connection and repository; only its board is Trello.
    const codeConnection = await installFake(t, alice);
    const { projectId, repoPath: repo } = await makeProject(t, alice, codeConnection, { sides: false });
    const repository = await t.app.inject({
      method: 'PATCH',
      url: `/api/projects/${projectId}`,
      headers: { cookie: alice },
      payload: { repository: { connectionId: codeConnection, path: repo } },
    });
    if (repository.statusCode !== 200) throw new Error(`setting the repository failed: ${repository.body}`);
    const secret = `trello-api-secret-${n}`;
    const connection = await withOrg(t.db, orgId, async (tx) => {
      const [conn] = await tx
        .insert(connections)
        .values({
          orgId,
          provider: 'trello',
          capabilities: { code: false, board: true },
          // Never the commenter's own id (MEMBER): the desk's own account is told apart by that id.
          externalId: `${MEMBER.slice(0, -2)}${String(n + 1).padStart(2, '0')}`,
          accountName: 'jdoe',
          config: { method: 'key' },
          linkedByUserId: aliceUserId,
          ownerProjectId: projectId,
        })
        .returning({ id: connections.id, externalId: connections.externalId });
      if (!conn) throw new Error('connection insert returned no row');
      await tx
        .update(projects)
        .set({ boardConnectionId: conn.id, boardPath: TRELLO_BOARD })
        .where(eq(projects.id, projectId));
      await tx.insert(providerUserMappings).values({
        orgId,
        connectionId: conn.id,
        providerUserId: MEMBER,
        label: 'jdoe',
        userId: aliceUserId,
        createdBy: aliceUserId,
      });
      return conn;
    });
    await t.app
      .get<PluginHost>(PLUGIN_HOST)
      .saveCredential(orgId, connection.id, { apiKey: `key-${n}`, token: `token-${n}` }, secret);
    await t.app.inject({
      method: 'PUT',
      url: `/api/projects/${projectId}/skills/fix`,
      headers: { cookie: alice },
      payload: { body: 'x', message: 'm' },
    });
    const rule = await t.app.inject({
      method: 'POST',
      url: `/api/projects/${projectId}/rules`,
      headers: { cookie: alice },
      payload: {
        trigger: { type: 'command', command: 'fix', labelFilter: [], target: 'any' },
        kind: 'skill',
        skillName: 'fix',
        enabled: true,
      },
    });
    if (rule.statusCode !== 201) throw new Error(`rule create failed: ${rule.body}`);
    return { projectId, connectionId: connection.id, secret };
  }

  /** The webhook the desk creates at Trello, then Webhook mode on the board: the way a person turns it on. */
  async function turnWebhookOn(p: TrelloProject): Promise<void> {
    const made = await t.app.inject({
      method: 'POST',
      url: `/api/projects/${p.projectId}/webhooks`,
      headers: { cookie: alice },
      payload: { connectionId: p.connectionId },
    });
    expect(made.statusCode, made.body).toBe(201);
    const mode = await t.app.inject({
      method: 'PATCH',
      url: `/api/projects/${p.projectId}`,
      headers: { cookie: alice },
      payload: { triggerMode: 'webhook' },
    });
    expect(mode.statusCode, mode.body).toBe(200);
  }

  const callbackOf = (connection: string): string =>
    new URL(`/webhooks/trello/${orgId}/${connection}`, t.config.PUBLIC_ORIGIN).toString();

  /** Trello's signature: HMAC-SHA1 over the body and the callback URL, keyed by the app secret, as base64. */
  const trelloSign = (raw: string, callback: string, secret: string): string =>
    createHmac('sha1', secret)
      .update(raw + callback)
      .digest('base64');

  /** A `commentCard` delivery for the project's board; `signWith` and `callback` say what the signature is made from. */
  function trelloDelivery(
    p: TrelloProject,
    over: { signWith?: string; callback?: string; header?: string | null; url?: string } = {},
  ) {
    cardSeq += 1;
    const raw = JSON.stringify({
      model: { id: TRELLO_BOARD },
      action: {
        id: `act-${cardSeq}-${Date.now()}`,
        idMemberCreator: MEMBER,
        type: 'commentCard',
        date: new Date().toISOString(),
        data: { text: '/fix now', card: { idShort: cardSeq }, board: { id: TRELLO_BOARD } },
        memberCreator: { username: 'jdoe' },
      },
    });
    const signature = trelloSign(raw, over.callback ?? callbackOf(p.connectionId), over.signWith ?? p.secret);
    return {
      raw,
      cardNumber: cardSeq,
      send: () =>
        t.app.inject({
          method: 'POST',
          url: over.url ?? `/webhooks/trello/${orgId}/${p.connectionId}`,
          headers: {
            'content-type': 'application/json',
            ...(over.header === null ? {} : { 'x-trello-webhook': over.header ?? signature }),
          },
          payload: raw,
        }),
    };
  }

  const runsOf = (projectId: string) =>
    withOrg(t.db, orgId, (tx) => tx.select().from(runs).where(eq(runs.projectId, projectId)));

  it('BR-22: on a Webhook board a /command comment signed with the connection secret starts a run', async () => {
    const p = await trelloProject();
    await turnWebhookOn(p);
    t.temporal.reset();
    const d = trelloDelivery(p);
    const res = await d.send();
    expect(res.statusCode, res.body).toBe(202);
    expect(res.json()).toEqual({ outcome: 'run_created' });
    const [run] = await runsOf(p.projectId);
    expect(run).toMatchObject({ ticketRef: String(d.cardNumber), command: 'fix', ownerUserId: aliceUserId });
    expect(t.temporal.callsOfKind('start')).toHaveLength(1);
  });

  describe('BR-22: a delivery that is not signed with this connection secret starts nothing and writes nothing', () => {
    let p: TrelloProject;
    let other: TrelloProject;

    beforeAll(async () => {
      p = await trelloProject();
      await turnWebhookOn(p);
      other = await trelloProject();
    });

    const expectRefused = async (send: () => Promise<{ statusCode: number }>): Promise<void> => {
      t.temporal.reset();
      const before = await inboundCount();
      expect((await send()).statusCode).toBe(401);
      expect(await inboundCount()).toBe(before);
      expect(await runsOf(p.projectId)).toHaveLength(0);
      expect(t.temporal.callsOfKind('start')).toHaveLength(0);
    };

    it('a wrong signature answers 401', async () => {
      await expectRefused(() => trelloDelivery(p, { signWith: 'not-the-secret' }).send());
    });

    it('a missing signature answers 401', async () => {
      await expectRefused(() => trelloDelivery(p, { header: null }).send());
    });

    it("another project's secret answers 401", async () => {
      await expectRefused(() => trelloDelivery(p, { signWith: other.secret }).send());
    });

    it("a signature made for another project's callback URL answers 401", async () => {
      await expectRefused(() => trelloDelivery(p, { callback: callbackOf(other.connectionId) }).send());
    });

    it("another project's route with this project's secret answers 401", async () => {
      await expectRefused(() => trelloDelivery(p, { url: `/webhooks/trello/${orgId}/${other.connectionId}` }).send());
    });

    it('a connection with no stored secret answers 401', async () => {
      await secrets.delete(connectionWebhookSecretName(orgId, p.connectionId));
      try {
        await expectRefused(() => trelloDelivery(p).send());
      } finally {
        await secrets.put(connectionWebhookSecretName(orgId, p.connectionId), { secret: p.secret });
      }
    });

    it('POST /webhooks/trello is refused: the deployment route has no secret to verify with', async () => {
      await expectRefused(() => trelloDelivery(p, { url: '/webhooks/trello' }).send());
    });
  });

  it('BR-25: a Polling board starts a run from a polled comment, with no webhook at Trello', async () => {
    const p = await trelloProject();
    t.temporal.reset();
    const callsBefore = trello.calls.length;
    const [conn] = await withOrg(t.db, orgId, (tx) =>
      tx.select({ externalId: connections.externalId }).from(connections).where(eq(connections.id, p.connectionId)),
    );
    cardSeq += 1;
    const result = await t.app.get(IntakeService).process(
      {
        provider: 'trello',
        side: 'board',
        deliveryId: `poll-act-${cardSeq}`,
        commentId: `act-${cardSeq}`,
        externalId: conn?.externalId ?? '',
        path: TRELLO_BOARD,
        ticketRef: String(cardSeq),
        ticketKind: 'issue',
        body: '/fix now',
        author: 'jdoe',
        authorId: MEMBER,
        authorTrusted: true,
        createdAt: new Date().toISOString(),
      },
      'poll',
      orgId,
      p.projectId,
    );
    expect(result.outcome).toBe('run_created');
    const [run] = await runsOf(p.projectId);
    expect(run).toMatchObject({ ticketRef: String(cardSeq), command: 'fix', triggerSource: 'polling' });
    expect(t.temporal.callsOfKind('start')).toHaveLength(1);
    expect(trello.hooks.filter((h) => h.callbackURL === callbackOf(p.connectionId))).toEqual([]);
    expect(trello.calls.slice(callsBefore).filter((c) => c.method !== 'GET')).toEqual([]);
    const row = await admin.query(
      'select c.webhook_configured_at as at, p.trigger_mode as mode from connections c, projects p where c.id = $1 and p.id = $2',
      [p.connectionId, p.projectId],
    );
    expect(row.rows[0]).toEqual({ at: null, mode: 'polling' });
  });

  it('T8: deleting the project makes no call to Trello, and a later delivery to the old URL is refused', async () => {
    const p = await trelloProject();
    await turnWebhookOn(p);
    expect(trello.hooks.map((h) => h.callbackURL)).toContain(callbackOf(p.connectionId));
    const hooksBefore = trello.hooks.length;
    const callsBefore = trello.calls.length;
    t.temporal.reset();

    const gone = await t.app.inject({
      method: 'DELETE',
      url: `/api/projects/${p.projectId}`,
      headers: { cookie: alice },
    });
    expect(gone.statusCode, gone.body).toBe(204);

    expect(trello.calls.slice(callsBefore)).toEqual([]);
    expect(trello.hooks).toHaveLength(hooksBefore);
    const before = await inboundCount();
    const late = await trelloDelivery(p).send();
    expect([401, 404]).toContain(late.statusCode);
    expect(await inboundCount()).toBe(before);
    expect(t.temporal.callsOfKind('start')).toHaveLength(0);
    expect(await runsOf(p.projectId)).toHaveLength(0);
  });
});

describe('GitLab signed deliveries', () => {
  const SIGNING = `whsec_${Buffer.from('gitlab-int-signing-key-000000001').toString('base64')}`;
  const SIGNING_OTHER = `whsec_${Buffer.from('gitlab-int-signing-key-000000002').toString('base64')}`;
  let cookie: string;
  let glOrg: string;
  let glProject: string;
  let glConnection: string;
  let otherConnection: string;
  let noteSeq = 5000;
  let msgSeq = 0;

  const rows = async (): Promise<number> =>
    Number(
      (
        (await admin.query('select count(*) as n from runs where project_id = $1', [glProject])).rows[0] as {
          n: string;
        }
      ).n,
    );

  async function connectGitlab(project: string, token: string, signing: string): Promise<string> {
    const made = await t.app.inject({
      method: 'POST',
      url: `/api/projects/${project}/connections`,
      headers: { cookie },
      payload: { provider: 'gitlab', method: 'bot', fields: { token } },
    });
    if (made.statusCode !== 201) throw new Error(`gitlab connect failed: ${made.body}`);
    const id = (made.json() as { id: string }).id;
    const saved = await t.app.inject({
      method: 'PUT',
      url: `/api/projects/${project}/connections/${id}/webhook-configuration`,
      headers: { cookie },
      payload: { secret: signing },
    });
    if (saved.statusCode !== 200) throw new Error(`signing token failed: ${saved.body}`);
    return id;
  }

  async function newProject(name: string): Promise<string> {
    const res = await t.app.inject({ method: 'POST', url: '/api/projects', headers: { cookie }, payload: { name } });
    if (res.statusCode !== 201) throw new Error(`project create failed: ${res.body}`);
    return (res.json() as { id: string }).id;
  }

  beforeAll(async () => {
    glOrg = (await createOrg(t, 'Gitlab Deliveries', 'gl-deliveries')).id;
    cookie = await inviteAndLogin(t, glOrg, 'gl-owner', 'owner', { type: 'org' });
    glProject = await newProject('acme/widgets');
    glConnection = await connectGitlab(glProject, GL_TOKEN, SIGNING);
    const second = await newProject('acme/other');
    otherConnection = await connectGitlab(second, GL_TOKEN_OTHER, SIGNING_OTHER);
    // One connection serves both sides, in Webhook mode, on the project path the deliveries name.
    await admin.query(
      `update projects set code_connection_id = $1, repo_path = 'acme/widgets', board_connection_id = $1,
         board_path = 'acme/widgets', trigger_mode = 'webhook', code_trigger_mode = 'webhook' where id = $2`,
      [glConnection, glProject],
    );
    const rule = await t.app.inject({
      method: 'POST',
      url: `/api/projects/${glProject}/rules`,
      headers: { cookie },
      payload: {
        trigger: { type: 'command', command: 'fix', labelFilter: [], target: 'any' },
        kind: 'prompt',
        prompt: 'Fix it',
        enabled: true,
      },
    });
    if (rule.statusCode !== 201) throw new Error(`rule create failed: ${rule.body}`);
    // A mapped Developer: GitLab user 1 (john_smith, Developer) is the org owner's own person.
    const mapped = await t.app.inject({
      method: 'POST',
      url: `/api/projects/${glProject}/connections/${glConnection}/user-mappings`,
      headers: { cookie },
      payload: { providerUserId: 'john_smith', userId: await userIdOf(t, 'gl-owner') },
    });
    if (mapped.statusCode !== 201) throw new Error(`mapping create failed: ${mapped.body}`);
  });

  /** A GitLab Note Hook for the project, signed the way GitLab signs: `<id>.<timestamp>.<raw body>`, HMAC-SHA256. */
  function note(
    kind: 'Issue' | 'MergeRequest',
    over: { text?: string; space?: number; user?: number; iid?: number; at?: string } = {},
  ) {
    noteSeq += 1;
    const iid = over.iid ?? noteSeq;
    const user = over.user ?? 1;
    const payload = {
      object_kind: 'note',
      event_type: 'note',
      user: { id: user, name: GL_PEOPLE[String(user)]?.username, username: GL_PEOPLE[String(user)]?.username },
      project_id: 3,
      project: {
        id: 3,
        name: 'Widgets',
        path_with_namespace: 'acme/widgets',
        web_url: 'https://gitlab.com/acme/widgets',
      },
      object_attributes: {
        id: noteSeq,
        note: over.text ?? '/fix please',
        noteable_type: kind,
        author_id: user,
        created_at: over.at ?? '2026-11-12 09:00:00 UTC',
        project_id: 3,
        system: false,
      },
      ...(kind === 'Issue'
        ? { issue: { id: iid, iid, title: 'Retry logic', state: 'opened' } }
        : { merge_request: { id: iid, iid, title: 'Retry fix', state: 'opened' } }),
    };
    const raw = JSON.stringify(payload, null, over.space);
    const send = (
      opts: { id?: string; at?: number; token?: string; headers?: Record<string, string>; sign?: boolean } = {},
      url = `/webhooks/gitlab/${glOrg}/${glConnection}`,
    ) => {
      msgSeq += 1;
      const id = opts.id ?? `msg_gl_${msgSeq}`;
      const stamp = String(opts.at ?? Math.floor(Date.now() / 1000));
      const key = Buffer.from((opts.token ?? SIGNING).slice('whsec_'.length), 'base64');
      const signature = `v1,${createHmac('sha256', key).update(`${id}.${stamp}.${raw}`).digest('base64')}`;
      return t.app.inject({
        method: 'POST',
        url,
        headers: {
          'content-type': 'application/json',
          'x-gitlab-event': 'Note Hook',
          ...(opts.sign === false
            ? {}
            : { 'webhook-id': id, 'webhook-timestamp': stamp, 'webhook-signature': signature }),
          ...opts.headers,
        },
        payload: raw,
      });
    };
    return { raw, send };
  }

  const noDatabaseAccess = async (send: () => Promise<{ statusCode: number }>): Promise<number> => {
    const connect = vi.spyOn(t.db.pool, 'connect');
    const query = vi.spyOn(t.db.pool, 'query');
    try {
      const { statusCode } = await send();
      expect(connect).toHaveBeenCalledTimes(0);
      expect(query).toHaveBeenCalledTimes(0);
      return statusCode;
    } finally {
      connect.mockRestore();
      query.mockRestore();
    }
  };

  it('BR-27 BR-33: a signed issue note and a signed merge request note from a mapped Developer each start one run, with no poll', async () => {
    t.temporal.reset();
    gl.calls.length = 0;
    const before = await rows();
    const issue = await note('Issue').send();
    expect(issue.statusCode, issue.body).toBe(202);
    expect(issue.json()).toEqual({ outcome: 'run_created' });
    expect(await rows()).toBe(before + 1);
    const mr = await note('MergeRequest').send();
    expect(mr.statusCode, mr.body).toBe(202);
    expect(mr.json()).toEqual({ outcome: 'run_created' });
    expect(await rows()).toBe(before + 2);
    expect(t.temporal.callsOfKind('start')).toHaveLength(2);
    // Nothing listed the notes or the events of a ticket: the delivery alone started the run.
    expect(gl.calls.filter((c) => /\/notes|\/events/.test(c))).toEqual([]);
  });

  it('BR-27: a non-ASCII, irregularly spaced raw body is verified on the exact bytes and starts a run', async () => {
    t.temporal.reset();
    const before = await rows();
    const d = note('Issue', { text: '/fix naïve  réessai 日本語   now', space: 3 });
    expect(d.raw).toContain('   ');
    const res = await d.send();
    expect(res.statusCode, res.body).toBe(202);
    expect(await rows()).toBe(before + 1);
  });

  it('BR-30: a wrong, missing or stale signature, or X-Gitlab-Token alone, is 401 with no event, no run, no GitLab request and no database access', async () => {
    t.temporal.reset();
    const events = await inboundCount();
    const before = await rows();
    gl.calls.length = 0;
    const hourAgo = Math.floor(Date.now() / 1000) - 3600;
    const attempts: Record<string, () => Promise<{ statusCode: number }>> = {
      wrong: () => note('Issue').send({ token: SIGNING_OTHER }),
      missing: () => note('Issue').send({ sign: false }),
      stale: () => note('Issue').send({ at: hourAgo }),
      'X-Gitlab-Token alone': () => note('Issue').send({ sign: false, headers: { 'x-gitlab-token': SIGNING } }),
    };
    for (const [name, attempt] of Object.entries(attempts)) {
      expect(await noDatabaseAccess(attempt), name).toBe(401);
    }
    expect(await inboundCount()).toBe(events);
    expect(await rows()).toBe(before);
    expect(t.temporal.callsOfKind('start')).toHaveLength(0);
    expect(gl.calls).toEqual([]);
  });

  it('BR-27: the same webhook-id twice starts one run', async () => {
    t.temporal.reset();
    const before = await rows();
    const d = note('Issue');
    const first = await d.send({ id: 'msg_gl_repeat' });
    expect(first.statusCode, first.body).toBe(202);
    const again = await d.send({ id: 'msg_gl_repeat' });
    expect(again.statusCode, again.body).toBe(200);
    expect(await rows()).toBe(before + 1);
    expect(t.temporal.callsOfKind('start')).toHaveLength(1);
  });

  it('BR-31: after a reconnect, a delivery signed with the kept signing token still starts a run (202)', async () => {
    const replaced = await t.app.inject({
      method: 'PUT',
      url: `/api/projects/${glProject}/connections/${glConnection}/credential`,
      headers: { cookie },
      payload: { method: 'bot', fields: { token: GL_TOKEN } },
    });
    expect(replaced.statusCode, replaced.body).toBe(200);
    t.temporal.reset();
    const before = await rows();
    const res = await note('Issue').send();
    expect(res.statusCode, res.body).toBe(202);
    expect(res.json()).toEqual({ outcome: 'run_created' });
    expect(await rows()).toBe(before + 1);
  });

  it("BR-27: a signed note from the connection's own bot (the user id saved at connect) takes the run's owner, and is an untrusted commenter if the saved id differs", async () => {
    t.temporal.reset();
    const before = await rows();
    const iid = 9100;
    // A mapped person starts a run on the ticket, so a comment by the desk's own account has an originating run to inherit.
    const first = await note('Issue', { user: 1, iid }).send();
    expect(first.statusCode, first.body).toBe(202);
    expect(await rows()).toBe(before + 1);
    await admin.query(
      "update runs set started_at = now() - interval '1 minute' where project_id = $1 and ticket_ref = '#9100'",
      [glProject],
    );
    // The bot is not mapped to anyone: only the saved bot id lets its comment take the run's owner. Without the saved id
    // it is an unmapped commenter and gets `ignored_owner_unlinked`.
    const at = `${new Date(Date.now() + 60_000).toISOString().slice(0, 19).replace('T', ' ')} UTC`;
    const botNote = note('Issue', { user: 43, iid, at });
    // The first run claims the bot's comment (GitLab note ids are the comment ids), so the comment takes its owner.
    const [claimer] = (
      await admin.query('select id from runs where project_id = $1 and ticket_ref = $2', [glProject, '#9100'])
    ).rows as { id: string }[];
    await admin.query(
      'insert into run_comment_claims (org_id, project_id, run_id, comment_id) values ($1, $2, $3, $4)',
      [glOrg, glProject, claimer?.id, String(noteSeq)],
    );
    const bot = await botNote.send();
    expect(bot.json()).toEqual({ outcome: 'ignored_active_run' });
    // The same comment is an unmapped commenter's when the saved id is another account's.
    const saved = (await admin.query('select config from connections where id = $1', [glConnection])).rows[0] as {
      config: Record<string, unknown>;
    };
    await admin.query('update connections set config = $1 where id = $2', [
      { ...saved.config, userId: '999' },
      glConnection,
    ]);
    try {
      const other = await note('Issue', { user: 43, iid, at }).send();
      expect(other.json()).toEqual({ outcome: 'ignored_unauthorized' });
    } finally {
      await admin.query('update connections set config = $1 where id = $2', [saved.config, glConnection]);
    }
  });

  it("BR-30: a delivery signed with another connection's token is 401 and starts nothing", async () => {
    t.temporal.reset();
    const before = await rows();
    const d = note('Issue');
    expect(await noDatabaseAccess(() => d.send({ token: SIGNING_OTHER }))).toBe(401);
    // The other connection's own route accepts its own token only: this one's token does nothing there.
    expect(otherConnection).not.toBe(glConnection);
    expect(await noDatabaseAccess(() => d.send({}, `/webhooks/gitlab/${glOrg}/${otherConnection}`))).toBe(401);
    expect(await rows()).toBe(before);
    expect(t.temporal.callsOfKind('start')).toHaveLength(0);
  });
});
