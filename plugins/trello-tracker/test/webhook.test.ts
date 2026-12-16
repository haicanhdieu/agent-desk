import { createHmac } from 'node:crypto';
import { readFileSync } from 'node:fs';
import type { ConnectionContext, PluginDeps, WebhookAdminPart, WebhookPart } from '@agentdesk/plugin-sdk';
import { describe, expect, it } from 'vitest';
import { trelloProvider } from '../src/index';

const API_SECRET = 'app-secret-for-tests';
const CALLBACK = 'https://desk.test/api/webhooks/trello/c1';
const BOARD = '5f1a2b3c4d5e6f7a8b9c0d1e';
const TOKEN = `ATTA${'a'.repeat(64)}`;
const API_KEY = 'k'.repeat(32);
const rawBody = readFileSync(new URL('./fixtures/action.commentCard.json', import.meta.url), 'utf8');
const listFixture: unknown = JSON.parse(
  readFileSync(new URL('./fixtures/webhooks.list.json', import.meta.url), 'utf8'),
);
const createdFixture: object = JSON.parse(
  readFileSync(new URL('./fixtures/webhook.created.json', import.meta.url), 'utf8'),
) as object;

const ctx: ConnectionContext = {
  connectionId: 'c1',
  externalId: '5e1a2b3c4d5e6f7a8b9c0001',
  config: {},
  credential: { apiKey: API_KEY, token: TOKEN },
};

function depsOf(fetchImpl: typeof fetch): PluginDeps {
  return {
    config: {},
    fetch: fetchImpl,
    now: () => new Date('2026-11-12T10:00:00Z'),
    publicOrigin: 'https://desk.test',
    log: { warn: () => undefined },
  };
}

const noNetwork: typeof fetch = () => Promise.reject(new Error('no network in tests'));

function webhookOf(): WebhookPart {
  const part = trelloProvider.create(depsOf(noNetwork)).webhook;
  if (!part) throw new Error('trello has no webhook part');
  return part;
}

interface Call {
  method: string;
  url: string;
  body?: unknown;
}

interface Hook {
  id: string;
  callbackURL: string;
  idModel: string;
}

/** A tiny stateful Trello: webhooks live in memory, every call is recorded. */
function adminOf(
  opts: {
    postStatus?: number;
    listStatus?: number;
    deleteStatus?: number;
    racedHook?: boolean;
    relistStatus?: number;
  } = {},
): {
  admin: WebhookAdminPart;
  calls: Call[];
  hooks: Hook[];
} {
  const calls: Call[] = [];
  const hooks: Hook[] = [];
  let listCalls = 0;
  const json = (status: number, body: unknown): Response => new Response(JSON.stringify(body), { status });
  const fetchImpl: typeof fetch = (input, init) => {
    const url = String(input);
    const method = (init?.method ?? 'GET').toUpperCase();
    const body: unknown = typeof init?.body === 'string' ? JSON.parse(init.body) : undefined;
    calls.push({ method, url, body });
    if (method === 'GET' && url.includes('/tokens/')) {
      listCalls += 1;
      // The re-list after a refused create is the second list call.
      if (opts.relistStatus && listCalls > 1) return Promise.resolve(json(opts.relistStatus, {}));
      return Promise.resolve(json(opts.listStatus ?? 200, opts.listStatus ? {} : hooks));
    }
    if (method === 'POST' && url.endsWith('/webhooks')) {
      const b = body as { callbackURL: string; idModel: string };
      // A concurrent create won the race: its hook exists by the time this POST is refused.
      if (opts.racedHook)
        hooks.push({ id: '6021c0ffee0123456789a999', callbackURL: b.callbackURL, idModel: b.idModel });
      if (opts.postStatus) return Promise.resolve(json(opts.postStatus, 'invalid URL'));
      const hook: Hook = { id: `6021c0ffee0123456789a${String(hooks.length + 100)}`, ...b };
      hooks.push(hook);
      return Promise.resolve(json(200, { ...createdFixture, ...hook }));
    }
    if (method === 'DELETE') return Promise.resolve(json(opts.deleteStatus ?? 200, {}));
    return Promise.resolve(json(404, {}));
  };
  const admin = trelloProvider.create(depsOf(fetchImpl)).webhookAdmin;
  if (!admin) throw new Error('trello has no webhookAdmin');
  return { admin, calls, hooks };
}

const sign = (body: string, url: string, key = API_SECRET): string =>
  createHmac('sha1', key)
    .update(body + url)
    .digest('base64');

describe('verifyWebhook', () => {
  const verify = (
    headers: Record<string, string>,
    secret: string | null,
    callbackUrl = CALLBACK,
    body = rawBody,
  ): Promise<'ok' | 'bad_signature'> =>
    webhookOf().verifyWebhook({ headers, rawBody: body, secret, ...(callbackUrl ? { callbackUrl } : {}) });

  it('accepts a delivery signed with the connection secret', async () => {
    await expect(verify({ 'X-Trello-Webhook': sign(rawBody, CALLBACK) }, API_SECRET)).resolves.toBe('ok');
  });

  it('refuses a delivery signed with another secret', async () => {
    await expect(verify({ 'x-trello-webhook': sign(rawBody, CALLBACK, 'other-secret') }, API_SECRET)).resolves.toBe(
      'bad_signature',
    );
  });

  it('refuses a body that changed after signing', async () => {
    await expect(
      verify({ 'x-trello-webhook': sign(rawBody, CALLBACK) }, API_SECRET, CALLBACK, `${rawBody} `),
    ).resolves.toBe('bad_signature');
  });

  it('refuses a delivery signed for another callback URL', async () => {
    await expect(verify({ 'x-trello-webhook': sign(rawBody, `${CALLBACK}x`) }, API_SECRET)).resolves.toBe(
      'bad_signature',
    );
  });

  it('refuses when the header, the callback URL or the connection secret is missing', async () => {
    const headers = { 'x-trello-webhook': sign(rawBody, CALLBACK) };
    await expect(verify({}, API_SECRET)).resolves.toBe('bad_signature');
    await expect(verify(headers, API_SECRET, '')).resolves.toBe('bad_signature');
    await expect(verify(headers, null)).resolves.toBe('bad_signature');
    await expect(verify(headers, '')).resolves.toBe('bad_signature');
  });
});

describe('deployment readiness', () => {
  it('the webhook part no longer depends on a deployment-wide secret', () => {
    expect(webhookOf().deploymentReady).toBeUndefined();
  });
});

describe('webhookAdmin.list', () => {
  it('returns only the webhooks whose callback URL equals the given url', async () => {
    const admin = trelloProvider.create(
      depsOf(() => Promise.resolve(new Response(JSON.stringify(listFixture), { status: 200 }))),
    ).webhookAdmin;
    await expect(admin?.list(ctx, { url: CALLBACK })).resolves.toEqual([
      { id: '6021c0ffee0123456789a001', path: BOARD },
    ]);
  });

  it('lists nothing when no webhook has that url', async () => {
    const { admin, calls } = adminOf();
    await expect(admin.list(ctx, { url: CALLBACK })).resolves.toEqual([]);
    expect(calls[0]?.url).toContain('/tokens/');
  });

  it('surfaces a rate limit as the existing rate-limited reason', async () => {
    const { admin } = adminOf({ listStatus: 429 });
    await expect(admin.list(ctx, { url: CALLBACK })).rejects.toMatchObject({ code: 'rate_limited' });
  });
});

describe('webhookAdmin.create', () => {
  it('creates a webhook for the board and lists it afterwards', async () => {
    const { admin, calls } = adminOf();
    const { id } = await admin.create(ctx, { url: CALLBACK, path: BOARD });
    await expect(admin.list(ctx, { url: CALLBACK })).resolves.toEqual([{ id, path: BOARD }]);
    const post = calls.find((c) => c.method === 'POST');
    expect(post?.body).toMatchObject({ callbackURL: CALLBACK, idModel: BOARD });
  });

  it('creating twice leaves one webhook and returns the same id', async () => {
    const { admin, hooks } = adminOf();
    const first = await admin.create(ctx, { url: CALLBACK, path: BOARD });
    const second = await admin.create(ctx, { url: CALLBACK, path: BOARD });
    expect(second).toEqual(first);
    expect(hooks).toHaveLength(1);
  });

  it('maps a Trello 400 to webhook_unreachable', async () => {
    const { admin } = adminOf({ postStatus: 400 });
    await expect(admin.create(ctx, { url: CALLBACK, path: BOARD })).rejects.toMatchObject({
      code: 'conflict',
      reason: 'webhook_unreachable',
    });
  });

  it('a 400 caused by a concurrent create reuses the hook that won', async () => {
    const { admin, hooks } = adminOf({ postStatus: 400, racedHook: true });
    await expect(admin.create(ctx, { url: CALLBACK, path: BOARD })).resolves.toEqual({
      id: '6021c0ffee0123456789a999',
    });
    expect(hooks).toHaveLength(1);
  });

  it('a failed re-list after a 400 still reports webhook_unreachable', async () => {
    const { admin } = adminOf({ postStatus: 400, relistStatus: 401 });
    await expect(admin.create(ctx, { url: CALLBACK, path: BOARD })).rejects.toMatchObject({
      code: 'conflict',
      reason: 'webhook_unreachable',
    });
  });

  it('surfaces a rate limit as the existing rate-limited reason', async () => {
    const { admin } = adminOf({ postStatus: 429 });
    await expect(admin.create(ctx, { url: CALLBACK, path: BOARD })).rejects.toMatchObject({ code: 'rate_limited' });
  });

  it('refuses a board path that is not an id, with no call', async () => {
    const { admin, calls } = adminOf();
    await expect(admin.create(ctx, { url: CALLBACK, path: '../x' })).rejects.toMatchObject({ code: 'not_found' });
    expect(calls).toEqual([]);
  });

  it('never puts the key or token in a thrown error', async () => {
    const { admin } = adminOf({ postStatus: 400 });
    const err = (await admin.create(ctx, { url: CALLBACK, path: BOARD }).catch((e: unknown) => e)) as Error;
    expect(err.message).not.toContain(TOKEN);
    expect(err.message).not.toContain(API_KEY);
    expect(JSON.stringify(err)).not.toContain(TOKEN);
  });
});

describe('webhookAdmin.remove', () => {
  it('deletes a webhook by its 24-hex id', async () => {
    const { admin, calls } = adminOf();
    await admin.remove(ctx, { id: '6021c0ffee0123456789a001' });
    expect(calls).toHaveLength(1);
    expect(calls[0]).toMatchObject({ method: 'DELETE' });
    expect(calls[0]?.url).toContain('/webhooks/6021c0ffee0123456789a001');
  });

  it('refuses an id with a path segment, with no call', async () => {
    const { admin, calls } = adminOf();
    for (const id of ['../tokens/x', '6021c0ffee0123456789a001/x', 'abc', '']) {
      await expect(admin.remove(ctx, { id })).rejects.toMatchObject({ code: 'not_found' });
    }
    expect(calls).toEqual([]);
  });

  it('maps a Trello not found to not_found', async () => {
    const { admin } = adminOf({ deleteStatus: 404 });
    await expect(admin.remove(ctx, { id: '6021c0ffee0123456789a001' })).rejects.toMatchObject({ code: 'not_found' });
  });
});

describe('parseWebhook', () => {
  it('a commentCard action parses to side board with the card short id', async () => {
    const parsed = await webhookOf().parseWebhook({
      headers: {},
      rawBody,
      connection: { connectionId: 'c1', externalId: 'member-1' },
    });
    expect(parsed).toEqual({
      side: 'board',
      event: {
        deliveryId: '6021c0ffee0123456789abcd',
        commentId: '6021c0ffee0123456789abcd',
        externalId: 'member-1',
        path: '5f1a2b3c4d5e6f7a8b9c0d1e',
        ticketRef: '12',
        ticketKind: 'issue',
        body: '@agent-desk please look at this\n\n```\n$(rm -rf /)\n```',
        author: 'jdoe',
        authorId: '5e1a2b3c4d5e6f7a8b9c0001',
        authorIsDesk: false,
        authorTrusted: true,
        createdAt: '2026-11-12T09:30:00.000Z',
      },
    });
  });

  it('only the connection member (by member id) is the desk, whatever the username says', async () => {
    const body = JSON.parse(rawBody) as { action: { memberCreator: { username: string } } };
    body.action.memberCreator.username = 'agentdesk';
    const raw = JSON.stringify(body);
    const as = (externalId?: string) =>
      webhookOf().parseWebhook({
        headers: {},
        rawBody: raw,
        ...(externalId === undefined ? {} : { connection: { connectionId: 'c1', externalId } }),
      });
    expect((await as('5e1a2b3c4d5e6f7a8b9c0099'))?.event.authorIsDesk).toBe(false);
    expect((await as())?.event.authorIsDesk).toBe(false);
    expect((await as('5e1a2b3c4d5e6f7a8b9c0001'))?.event.authorIsDesk).toBe(true);
  });

  it('a comment by a member Trello no longer knows has no authorId', async () => {
    const body = JSON.parse(rawBody) as { action: { memberCreator?: unknown } };
    delete body.action.memberCreator;
    const parsed = await webhookOf().parseWebhook({ headers: {}, rawBody: JSON.stringify(body) });
    expect(parsed?.event.author).toBe('unknown');
    expect(parsed?.event).not.toHaveProperty('authorId');
  });

  it('falls back to the board id as external id when the route names no connection', async () => {
    const parsed = await webhookOf().parseWebhook({ headers: {}, rawBody });
    expect(parsed?.event.externalId).toBe('5f1a2b3c4d5e6f7a8b9c0d1e');
  });

  it('ignores actions that are not a new comment', async () => {
    const other = rawBody.replace('"commentCard"', '"updateCard"');
    await expect(webhookOf().parseWebhook({ headers: {}, rawBody: other })).resolves.toBeNull();
  });

  it('ignores a body that is not JSON or not an action', async () => {
    await expect(webhookOf().parseWebhook({ headers: {}, rawBody: 'nope' })).resolves.toBeNull();
    await expect(webhookOf().parseWebhook({ headers: {}, rawBody: '{"action":{}}' })).resolves.toBeNull();
  });
});
