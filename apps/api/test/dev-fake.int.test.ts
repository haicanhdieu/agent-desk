import { appendFile, mkdir, rm } from 'node:fs/promises';
import { join } from 'node:path';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import pg from 'pg';
import { eq } from 'drizzle-orm';
import { runs, withOrg } from '@agentdesk/db';
import type { PluginHost } from '@agentdesk/core';
import { FAKE_SIGNATURE_HEADER, fakeSignature } from '@agentdesk/plugin-fake-scm';
import { PLUGIN_HOST } from '../src/providers/plugin-host.module';
import { IntakeService } from '../src/intake/intake.service';
import { FakeStore } from '@agentdesk/plugin-fake-scm/dev';
import { createTestApp, type TestApp } from './helpers/app';
import { createOrg, inviteAndLogin, userIdOf } from './helpers/auth';
import { freshStateDir, installFake } from './helpers/fixtures';

/** A member of the fake provider's default directory. */
const ALICE_PROVIDER_USER = 'fake-user-1';
const PLUGINS = 'github-code,github-board,fake-code,fake-board,fake-board-board';

let t: TestApp;
let admin: pg.Pool;
let stateDir: string;
let orgId: string;
let alice: string;
let codeConnectionId: string;
let boardConnectionId: string;
let projectId: string;

const post = (url: string, payload: object = {}, cookie: string | null = alice) =>
  t.app.inject({ method: 'POST', url, headers: cookie === null ? {} : { cookie }, payload });
const get = (url: string, cookie: string | null = alice) =>
  t.app.inject({ method: 'GET', url, headers: cookie === null ? {} : { cookie } });

async function externalIdOf(id: string): Promise<string> {
  const r = await admin.query<{ external_id: string }>('select external_id from connections where id = $1', [id]);
  return r.rows[0]?.external_id ?? '';
}

async function healthOf(id: string): Promise<string | undefined> {
  const res = await get(`/api/projects/${projectId}/connections`);
  return (res.json() as { id: string; health: string }[]).find((c) => c.id === id)?.health;
}

beforeAll(async () => {
  stateDir = freshStateDir();
  t = await createTestApp({ env: { FAKE_STATE_DIR: stateDir, PROVIDER_PLUGINS: PLUGINS } });
  const u = new URL(t.pg.adminUrl);
  u.pathname = '/agentdesk';
  admin = new pg.Pool({ connectionString: u.toString() });
  orgId = (await createOrg(t, 'Alice', 'alice')).id;
  alice = await inviteAndLogin(t, orgId, 'alice', 'owner', { type: 'org' });
  const created = await post('/api/projects', { name: 'Dev fake' });
  if (created.statusCode !== 201) throw new Error(`project create failed: ${created.body}`);
  projectId = (created.json() as { id: string }).id;
  codeConnectionId = await installFake(t, alice, projectId);
  const board = await post(`/api/projects/${projectId}/connections`, {
    provider: 'fake-board',
    method: 'key',
    fields: {
      site: 'https://fake-board.example.test',
      email: 'kim@example.test',
      apiKey: 'fake-secret-board1',
      apiSecret: 'fake-api-secret',
    },
  });
  if (board.statusCode !== 201) throw new Error(`board connect failed: ${board.body}`);
  boardConnectionId = (board.json() as { id: string }).id;
  // Alice's provider user on the fake board is mapped to her, so a comment by that provider user has an Agent Desk owner.
  const mapped = await post(`/api/projects/${projectId}/connections/${boardConnectionId}/user-mappings`, {
    providerUserId: ALICE_PROVIDER_USER,
    userId: await userIdOf(t, 'alice'),
  });
  if (mapped.statusCode !== 201) throw new Error(`mapping create failed: ${mapped.body}`);
  // A side can take Webhook only once its connection's webhook is set up: the code side by hand, the board (a managed
  // provider) by Agent Desk once the board is chosen.
  const hand = await t.app.inject({
    method: 'PUT',
    url: `/api/projects/${projectId}/connections/${codeConnectionId}/webhook-configuration`,
    headers: { cookie: alice },
    payload: { secret: 'a-good-secret-of-16-chars' },
  });
  if (hand.statusCode !== 200) throw new Error(`webhook configuration failed: ${hand.body}`);
  const patch = async (payload: object) => {
    const res = await t.app.inject({
      method: 'PATCH',
      url: `/api/projects/${projectId}`,
      headers: { cookie: alice },
      payload,
    });
    if (res.statusCode !== 200) throw new Error(`project sides failed: ${res.body}`);
  };
  await patch({
    repository: { connectionId: codeConnectionId, path: 'dev/demo' },
    board: { connectionId: boardConnectionId, path: 'dev/demo' },
    codeTriggerMode: 'webhook',
  });
  const hook = await post(`/api/projects/${projectId}/webhooks`, { connectionId: boardConnectionId });
  if (hook.statusCode !== 201) throw new Error(`managed webhook failed: ${hook.body}`);
  await patch({ triggerMode: 'webhook' });
  const skill = await t.app.inject({
    method: 'PUT',
    url: `/api/projects/${projectId}/skills/fix`,
    headers: { cookie: alice },
    payload: { body: 'x', message: 'm' },
  });
  if (skill.statusCode >= 300) throw new Error(`skill create failed: ${skill.body}`);
  const rule = await post(`/api/projects/${projectId}/rules`, {
    trigger: { type: 'command', command: 'fix', labelFilter: [], target: 'any' },
    kind: 'skill',
    skillName: 'fix',
    enabled: true,
  });
  if (rule.statusCode !== 201) throw new Error(`rule create failed: ${rule.body}`);
});
afterAll(async () => {
  await admin.end();
  await t.close();
});

describe('dev fake routes on the fake plugin package', () => {
  it('fake-board comment by webhook reaches intake with ref FB-12', async () => {
    const ticket = await post('/dev/fake/tickets', {
      repoPath: 'dev/demo',
      number: 12,
      kind: 'issue',
      title: 'Board ticket',
      refStyle: 'key',
    });
    expect(ticket.statusCode).toBe(201);
    const res = await post('/dev/fake/comments', {
      provider: 'fake-board',
      repoPath: 'dev/demo',
      ticketRef: 'FB-12',
      body: '/fix please',
      author: 'alice',
      authorId: ALICE_PROVIDER_USER,
      deliver: 'webhook',
      projectId,
    });
    expect(res.statusCode, res.body).toBe(201);
    const body = res.json() as { outcome: string; runId: string };
    expect(body.outcome).toBe('run_created');
    const [row] = await withOrg(t.db, orgId, (tx) => tx.select().from(runs).where(eq(runs.id, body.runId)));
    expect(row).toMatchObject({ ticketRef: 'FB-12', ticketTitle: 'Board ticket' });
  });

  it('a fake code-side comment by webhook finds the project through its code connection', async () => {
    const ticket = await post('/dev/fake/tickets', {
      repoPath: 'dev/demo',
      number: 13,
      kind: 'pr',
      title: 'Change request',
    });
    expect(ticket.statusCode).toBe(201);
    const res = await post('/dev/fake/comments', {
      provider: 'fake',
      repoPath: 'dev/demo',
      ticketNumber: 13,
      body: '/fix please',
      author: 'alice',
      deliver: 'webhook',
      projectId,
    });
    expect(res.statusCode, res.body).toBe(201);
    expect(res.json()).toMatchObject({ outcome: expect.any(String) });
  });

  it('a fake code-host issue comment in a mixed project starts a run on the repository side (BR-3)', async () => {
    const ticket = await post('/dev/fake/tickets', {
      repoPath: 'dev/demo',
      number: 14,
      kind: 'issue',
      title: 'Code-host issue',
    });
    expect(ticket.statusCode).toBe(201);
    const mapped = await post(`/api/projects/${projectId}/connections/${codeConnectionId}/user-mappings`, {
      providerUserId: ALICE_PROVIDER_USER,
      userId: await userIdOf(t, 'alice'),
    });
    expect(mapped.statusCode, mapped.body).toBe(201);
    const res = await post('/dev/fake/comments', {
      provider: 'fake',
      repoPath: 'dev/demo',
      ticketNumber: 14,
      body: '/fix please',
      author: 'alice',
      authorId: ALICE_PROVIDER_USER,
      deliver: 'webhook',
      projectId,
    });
    expect(res.statusCode, res.body).toBe(201);
    const body = res.json() as { outcome: string; runId: string };
    expect(body.outcome).toBe('run_created');
    const [row] = await withOrg(t.db, orgId, (tx) => tx.select().from(runs).where(eq(runs.id, body.runId)));
    expect(row).toMatchObject({ ticketSide: 'code', ticketKind: 'issue', ticketTitle: 'Code-host issue' });
  });

  it('a webhook on a pull request that the plugin reports on the board side still finds the mixed project through its code connection', async () => {
    // The GitHub plugin reports every issue_comment on the board side, pull requests included.
    const part = t.app.get<PluginHost>(PLUGIN_HOST).registry.get('fake')?.runtime().webhook;
    if (!part) throw new Error('fake webhook part missing');
    const original = part.parseWebhook.bind(part);
    const spy = vi.spyOn(part, 'parseWebhook').mockImplementation(async (input) => {
      const parsed = await original(input);
      return parsed === null ? null : { ...parsed, side: 'board' };
    });
    try {
      const raw = JSON.stringify({
        deliveryId: 'wh-mixed-pr-1',
        commentId: 'wc-mixed-pr-1',
        repoPath: 'dev/demo',
        ticketRef: '#13',
        ticketKind: 'pr',
        body: '/fix please',
        author: 'alice',
        authorTrusted: true,
        externalId: await externalIdOf(codeConnectionId),
      });
      const res = await t.app.inject({
        method: 'POST',
        url: '/webhooks/fake',
        headers: {
          'content-type': 'application/json',
          [FAKE_SIGNATURE_HEADER]: fakeSignature(t.config.FAKE_WEBHOOK_SECRET, raw),
        },
        payload: raw,
      });
      expect(res.statusCode, res.body).toBeLessThan(300);
      expect((res.json() as { outcome: string }).outcome).not.toBe('ignored_unknown_project');
      const rows = await admin.query('select project_id from inbound_events where delivery_id = $1', ['wh-mixed-pr-1']);
      expect(rows.rows).toEqual([{ project_id: projectId }]);
    } finally {
      spy.mockRestore();
    }
  });

  it('a fake comment from an untrusted author reaches intake as untrusted and starts no run', async () => {
    const own = await post('/api/projects', { name: 'Dev fake untrusted' });
    expect(own.statusCode, own.body).toBe(201);
    const ownId = (own.json() as { id: string }).id;
    const ownConnection = await installFake(t, alice, ownId);
    const configured = await t.app.inject({
      method: 'PUT',
      url: `/api/projects/${ownId}/connections/${ownConnection}/webhook-configuration`,
      headers: { cookie: alice },
      payload: { secret: 'a-good-secret-of-16-chars' },
    });
    expect(configured.statusCode, configured.body).toBe(200);
    const sides = await t.app.inject({
      method: 'PATCH',
      url: `/api/projects/${ownId}`,
      headers: { cookie: alice },
      payload: {
        repository: { connectionId: ownConnection, path: 'dev/demo-2' },
        board: { connectionId: ownConnection, path: 'dev/demo-2' },
        triggerMode: 'webhook',
      },
    });
    expect(sides.statusCode, sides.body).toBe(200);
    await post('/dev/fake/tickets', { repoPath: 'dev/demo-2', number: 5, kind: 'issue', title: 'Hash ticket' });
    const send = (trusted: boolean) =>
      post('/dev/fake/comments', {
        repoPath: 'dev/demo-2',
        ticketNumber: 5,
        body: '/fix please',
        deliver: 'webhook',
        trusted,
        projectId: ownId,
      });
    const untrusted = await send(false);
    expect(untrusted.statusCode, untrusted.body).toBe(201);
    expect((untrusted.json() as { runId?: string }).runId).toBeUndefined();
    expect((untrusted.json() as { outcome: string }).outcome).toBe('ignored_unauthorized');
  });

  describe('a comment author id and kind', () => {
    const send = (deliver: 'webhook' | 'poll', extra: object) =>
      post('/dev/fake/comments', {
        repoPath: 'dev/demo',
        ticketRef: 'FB-12',
        provider: 'fake-board',
        body: 'hello',
        deliver,
        projectId,
        ...extra,
      });
    const storedFor = async (commentId: string) =>
      (await new FakeStore(stateDir).listComments()).find((c) => c.id === commentId);
    /** The `authorId` of the event the webhook route handed to intake. */
    async function webhookAuthorId(extra: object): Promise<string | undefined> {
      const spy = vi.spyOn(t.app.get(IntakeService), 'process');
      try {
        const res = await send('webhook', extra);
        expect(res.statusCode, res.body).toBe(201);
        return (spy.mock.calls[0]?.[0] as { authorId?: string } | undefined)?.authorId;
      } finally {
        spy.mockRestore();
      }
    }

    it('a user author id reaches the emitted event, by webhook and by poll', async () => {
      await post('/dev/fake/tickets', { repoPath: 'dev/demo', ticketRef: 'FB-12', kind: 'issue', title: 'T' });
      expect(await webhookAuthorId({ author: 'kim', authorId: 'fake-user-7', authorKind: 'user' })).toBe('fake-user-7');
      const polled = await send('poll', { author: 'kim', authorId: 'fake-user-7', authorKind: 'user' });
      expect(polled.statusCode, polled.body).toBe(201);
      const stored = await storedFor((polled.json() as { commentId: string }).commentId);
      expect(stored).toMatchObject({ author: 'kim', authorId: 'fake-user-7', authorKind: 'user' });
    });

    it.each(['bot', 'app', 'ghost'] as const)(
      'a %s author carries no author id, by webhook and by poll',
      async (kind) => {
        expect(await webhookAuthorId({ author: 'robo', authorId: 'fake-bot-1', authorKind: kind })).toBeUndefined();
        const polled = await send('poll', { author: 'robo', authorId: 'fake-bot-1', authorKind: kind });
        expect(polled.statusCode, polled.body).toBe(201);
        const stored = await storedFor((polled.json() as { commentId: string }).commentId);
        expect(stored?.authorKind).toBe(kind);
        expect(stored?.authorId).toBeUndefined();
      },
    );
  });

  it('lists the bot comments of a repo, filtered by ticketRef', async () => {
    const store = new FakeStore(stateDir);
    await store.postBotComment('dev/demo', 'FB-12', 'Run finished');
    await store.postBotComment('dev/demo', '#3', 'Other ticket');
    const res = await get('/dev/fake/posted?repoPath=dev/demo&ticketRef=FB-12');
    expect(res.statusCode).toBe(200);
    expect((res.json() as { body: string }[]).map((c) => c.body)).toEqual(['Run finished']);
    expect((await get('/dev/fake/posted?repoPath=dev/demo&ticketRef=../x')).statusCode).toBe(400);
  });

  it('lists the branches pushed to a repo behind the session', async () => {
    await appendFile(
      join(stateDir, 'pushed-branches.jsonl'),
      `${JSON.stringify({ repoPath: 'dev/demo', branch: 'feat/x' })}\n`,
    );
    const res = await get('/dev/fake/pushed-branches?repoPath=dev/demo');
    expect(res.statusCode).toBe(200);
    expect(res.json()).toEqual(['feat/x']);
    expect((await get('/dev/fake/pushed-branches?repoPath=../x')).statusCode).toBe(400);
    expect((await get('/dev/fake/pushed-branches?repoPath=dev/demo', null)).statusCode).toBe(401);
  });

  it('lists the comments posted on one card behind the session', async () => {
    const store = new FakeStore(stateDir);
    await store.postBotComment('dev/demo', 'FB-31', 'From a pod');
    await store.postBotComment('dev/demo', '#32', 'Other card');
    const res = await get('/dev/fake/posted-comments?repoPath=dev/demo&ticketRef=FB-31');
    expect(res.statusCode).toBe(200);
    expect((res.json() as { body: string }[]).map((c) => c.body)).toEqual(['From a pod']);
    expect((await get('/dev/fake/posted-comments?repoPath=dev/demo')).statusCode).toBe(400);
    expect((await get('/dev/fake/posted-comments?repoPath=dev/demo&ticketRef=FB-31', null)).statusCode).toBe(401);
  });

  it('revoke then restore flips connection health', async () => {
    const externalId = await externalIdOf(codeConnectionId);
    expect(await healthOf(codeConnectionId)).toBe('working');

    expect((await post(`/dev/fake/connections/${externalId}/revoke`)).statusCode).toBe(204);
    expect(await new FakeStore(stateDir).isRevoked(externalId)).toBe(true);
    await get(`/api/projects/${projectId}/skills`); // the next call through the connection meets the revoked credential
    expect(await healthOf(codeConnectionId)).toBe('needs_reconnect');

    expect((await post(`/dev/fake/connections/${externalId}/restore`)).statusCode).toBe(204);
    expect(await new FakeStore(stateDir).isRevoked(externalId)).toBe(false);
    // Reconnecting the restored credential: a redirect request for the connection, then the provider's callback.
    const request = await post(`/api/projects/${projectId}/connection-requests`, {
      provider: 'fake',
      connectionId: codeConnectionId,
      setup: { appId: '123', privateKey: '-----BEGIN PRIVATE KEY-----\nMIIfake\n-----END PRIVATE KEY-----' },
    });
    expect(request.statusCode, request.body).toBe(201);
    const start = new URL((request.json() as { url: string }).url);
    const callback = await get(
      `${new URL(start.searchParams.get('redirect_uri') ?? '').pathname}?state=${encodeURIComponent(start.searchParams.get('state') ?? '')}&account=1`,
    );
    expect(callback.statusCode, callback.body).toBe(302);
    expect(await healthOf(codeConnectionId)).toBe('working');
  });

  it('revoke refuses an external id that is no connection of the session org', async () => {
    expect((await post('/dev/fake/connections/fake-nobody/revoke')).statusCode).toBe(404);
    expect((await post('/dev/fake/connections/a%2Fb/revoke')).statusCode).toBe(400);
  });

  it('webhook-outcome scripts the outcome for the whole connection and for one path', async () => {
    const externalId = await externalIdOf(codeConnectionId);
    const url = `/dev/fake/connections/${externalId}/webhook-outcome`;
    const store = new FakeStore(stateDir);

    expect((await post(url, { outcome: 'rate_limited:30' })).statusCode).toBe(204);
    expect(await store.webhookOutcome(externalId, 'dev/other')).toEqual({ kind: 'rate_limited', seconds: 30 });

    expect((await post(url, { path: 'dev/demo', outcome: 'registered' })).statusCode).toBe(204);
    expect(await store.webhookOutcome(externalId, 'dev/demo')).toEqual({ kind: 'registered' });
    expect(await store.webhookOutcome(externalId, 'dev/other')).toEqual({ kind: 'rate_limited', seconds: 30 });
    await post(url, { outcome: 'registered' });
  });

  it('webhook-outcome refuses an unknown outcome, a bad body and a connection of no org', async () => {
    const externalId = await externalIdOf(codeConnectionId);
    const url = `/dev/fake/connections/${externalId}/webhook-outcome`;
    expect((await post(url, { outcome: 'exploded' })).statusCode).toBe(400);
    expect((await post(url, {})).statusCode).toBe(400);
    expect((await post(url, { outcome: 'registered', path: '' })).statusCode).toBe(400);
    const nobody = await post('/dev/fake/connections/fake-nobody/webhook-outcome', { outcome: 'registered' });
    expect(nobody.statusCode).toBe(404);
  });

  it('webhook-outcome lets a store write failure surface instead of calling it a bad outcome', async () => {
    const externalId = await externalIdOf(codeConnectionId);
    // A folder where the outcome file belongs makes the write fail, though the outcome itself is valid.
    await rm(join(stateDir, 'webhook-outcome', externalId, 'all'), { force: true });
    await mkdir(join(stateDir, 'webhook-outcome', externalId, 'all'), { recursive: true });
    const res = await post(`/dev/fake/connections/${externalId}/webhook-outcome`, { outcome: 'registered' });
    expect(res.statusCode).toBe(500);
    await rm(join(stateDir, 'webhook-outcome', externalId), { recursive: true, force: true });
  });

  it('hooks lists the hooks registered for a connection, and refuses a connection of no org', async () => {
    const externalId = await externalIdOf(codeConnectionId);
    const before = await get(`/dev/fake/hooks?externalId=${externalId}`);
    expect(before.statusCode).toBe(200);
    const existing = (before.json() as { hooks: { path: string; url: string }[] }).hooks;

    await new FakeStore(stateDir).recordHook({ externalId, path: 'dev/hooked', url: 'https://hooks.example.test/h1' });
    const after = await get(`/dev/fake/hooks?externalId=${externalId}`);
    expect((after.json() as { hooks: unknown[] }).hooks).toEqual([
      ...existing,
      { path: 'dev/hooked', url: 'https://hooks.example.test/h1' },
    ]);

    expect((await get('/dev/fake/hooks?externalId=fake-nobody')).statusCode).toBe(404);
    expect((await get('/dev/fake/hooks')).statusCode).toBe(400);
  });

  it('authorize redirects to the callback with the state unchanged and account n', async () => {
    const redirectUri = `${t.config.PUBLIC_ORIGIN}/api/connections/fake/callback`;
    const q = new URLSearchParams({ kind: 'connect', state: 'st.ate-1', redirect_uri: redirectUri, account: '3' });
    const page = await get(`/dev/fake/authorize?${q.toString()}`);
    expect(page.statusCode).toBe(200);
    expect(page.headers['content-type']).toContain('text/html');
    expect(page.body).toContain('Continue');

    const go = await get(`/dev/fake/authorize?${q.toString()}&continue=1`);
    expect(go.statusCode).toBe(302);
    const to = new URL(String(go.headers['location']));
    expect(`${to.origin}${to.pathname}`).toBe(redirectUri);
    expect(to.searchParams.get('state')).toBe('st.ate-1');
    expect(to.searchParams.get('account')).toBe('3');
  });

  it('authorize refuses a bad account, a foreign redirect and a missing state', async () => {
    const redirectUri = `${t.config.PUBLIC_ORIGIN}/cb`;
    const base = { state: 's', redirect_uri: redirectUri, continue: '1' };
    const url = (over: Record<string, string>) => `/dev/fake/authorize?${new URLSearchParams({ ...base, ...over })}`;
    expect((await get(url({ account: '0' }))).statusCode).toBe(400);
    expect((await get(url({ account: 'x' }))).statusCode).toBe(400);
    expect((await get(url({ redirect_uri: 'https://evil.example/cb' }))).statusCode).toBe(400);
    expect((await get('/dev/fake/authorize?redirect_uri=' + encodeURIComponent(redirectUri))).statusCode).toBe(400);
  });

  it('the install page records an App install and sends nobody back', async () => {
    const page = await get('/dev/fake/install?app=991');
    expect(page.statusCode).toBe(200);
    expect(page.body).toContain('/dev/fake/install?app=991&amp;account=2&amp;install=1');
    const store = new FakeStore(stateDir);
    expect(await store.appInstalls('991')).toEqual([]);
    const done = await get('/dev/fake/install?app=991&account=2&install=1');
    expect(done.statusCode).toBe(200);
    expect(done.headers['location']).toBeUndefined();
    expect(done.body).toContain('installed on account 2');
    expect(await store.appInstalls('991')).toEqual([2]);
    expect((await get('/dev/fake/install?app=<b>')).statusCode).toBe(400);
    expect((await get('/dev/fake/install?app=991&account=0&install=1')).statusCode).toBe(400);
    expect((await get('/dev/fake/install?app=991', null)).statusCode).toBe(401);
  });

  it('every dev route needs a session', async () => {
    expect((await post('/dev/fake/tickets', {}, null)).statusCode).toBe(401);
    expect((await post('/dev/fake/connections/fake-1/revoke', {}, null)).statusCode).toBe(401);
    expect((await get('/dev/fake/authorize', null)).statusCode).toBe(401);
  });

  it('every /dev route answers 404 when dev routes are off', async () => {
    const off = await createTestApp({ env: { PROVIDER_PLUGINS: 'github-code,github-board' } });
    try {
      const offOrg = await createOrg(off, 'Carol', 'carol');
      const cookie = await inviteAndLogin(off, offOrg.id, 'carol', 'owner', { type: 'org' });
      const call = (method: 'GET' | 'POST', url: string, payload?: object) =>
        off.app.inject({ method, url, headers: { cookie }, ...(payload ? { payload } : {}) });
      const answers = [
        await call('POST', '/dev/fake/tickets', { repoPath: 'a/b', number: 1, kind: 'issue', title: 't' }),
        await call('POST', '/dev/fake/tickets', {}),
        await call('POST', '/dev/fake/comments', {}),
        await call('GET', '/dev/fake/posted?repoPath=a/b'),
        await call('GET', '/dev/fake/posted'),
        await call('GET', '/dev/fake/pushed-branches?repoPath=a/b'),
        await call('GET', '/dev/fake/posted-comments?repoPath=a/b&ticketRef=1'),
        await call('POST', '/dev/fake/connections/fake-1/revoke'),
        await call('POST', '/dev/fake/connections/fake-1/restore'),
        await call('GET', '/dev/fake/authorize?state=s&redirect_uri=http://localhost/cb&continue=1'),
        await call('GET', '/dev/fake/authorize'),
      ];
      expect(answers.map((r) => r.statusCode)).toEqual(answers.map(() => 404));
    } finally {
      await off.close();
    }
  });

  it("a dev comment reaches only the session org's projects, not another org's project on the same repository", async () => {
    // Orgs may share one installation and one repository path (ADR-0106): the dev route stands for one org's connection,
    // as the per-connection webhook route does, so it must not run (or start a run in) another org's project.
    const bobOrg = (await createOrg(t, 'Bob', 'bob-shared')).id;
    const bob = await inviteAndLogin(t, bobOrg, 'bob-shared', 'owner', { type: 'org' });
    const bobConnection = await installFake(t, bob);
    const bobProject = await post(
      '/api/projects',
      { connectionId: bobConnection, repoPath: 'dev/demo', triggerMode: 'webhook' },
      bob,
    );
    expect(bobProject.statusCode, bobProject.body).toBe(201);
    const eventsOf = async (org: string): Promise<number> =>
      Number(
        (await admin.query<{ n: string }>('select count(*) n from inbound_events where org_id = $1', [org])).rows[0]?.n,
      );
    const before = await eventsOf(bobOrg);

    const res = await post('/dev/fake/comments', {
      provider: 'fake',
      repoPath: 'dev/demo',
      ticketRef: '77',
      body: 'hello',
      author: 'alice',
      authorId: ALICE_PROVIDER_USER,
      deliver: 'webhook',
      projectId,
    });
    expect(res.statusCode, res.body).toBe(201);
    expect(await eventsOf(bobOrg), "Bob's project saw no event").toBe(before);
  });
});

describe('dev fake routes org header check', () => {
  it('refuses a /dev request whose org header is not the session org with 409 org-mismatch', async () => {
    const res = await t.app.inject({
      method: 'GET',
      url: '/dev/fake/posted?repoPath=dev/demo&ticketRef=FB-12',
      headers: { cookie: alice, 'x-org-id': '00000000-0000-4000-8000-000000000000' },
    });
    expect(res.statusCode).toBe(409);
    expect(res.body).toContain('org-mismatch');
  });
});
