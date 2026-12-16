import { createHmac } from 'node:crypto';
import { readFileSync } from 'node:fs';
import type { PluginDeps, WebhookPart } from '@agentdesk/plugin-sdk';
import { describe, expect, it } from 'vitest';
import { gitlabProvider } from '../src/index';

const SECRET = 'whsec_c2lnbmluZy1rZXktZm9yLXRlc3Rz';
const raw = (name: string): string => readFileSync(new URL(`./fixtures/${name}`, import.meta.url), 'utf8');

function webhookPart(
  fetchImpl: typeof fetch = () => Promise.reject(new Error('no network in webhook tests')),
): WebhookPart {
  const deps: PluginDeps = {
    config: {},
    fetch: fetchImpl,
    now: () => new Date('2026-11-12T10:00:00Z'),
    publicOrigin: 'https://desk.test',
    log: { warn: () => undefined },
  };
  const part = gitlabProvider.create(deps).webhook;
  if (!part) throw new Error('gitlab has no webhook part');
  return part;
}

const CREDENTIAL = { token: `glpat-${'a'.repeat(20)}` };
const CONNECTION = { connectionId: 'c1', externalId: 'conn-ext-9' };

interface Sent {
  url: string;
  authorization: string | undefined;
}

/** A fetch that answers the members lookup with `reply` and records what it was asked. */
function membersFetch(reply: () => Response | Promise<Response>): { fetch: typeof fetch; sent: Sent[] } {
  const sent: Sent[] = [];
  const f: typeof fetch = (input, init) => {
    const headers = new Headers(init?.headers);
    sent.push({ url: String(input), authorization: headers.get('authorization') ?? undefined });
    return Promise.resolve(reply());
  };
  return { fetch: f, sent };
}

const membersReply = (): Response =>
  new Response(raw('project.members.json'), { status: 200, headers: { 'content-type': 'application/json' } });

const NOW_SECONDS = Date.parse('2026-11-12T10:00:00Z') / 1000;

const sign = (id: string, timestamp: string, body: string | Buffer, secret = SECRET): string => {
  const key = Buffer.from(secret.slice('whsec_'.length), 'base64');
  const signed = Buffer.concat([Buffer.from(`${id}.${timestamp}.`), Buffer.from(body)]);
  return `v1,${createHmac('sha256', key).update(signed).digest('base64')}`;
};

/** The three signing headers for `rawBody` (and the event header), each overridable. */
const signed = (rawBody: string, over: Record<string, string> = {}): Record<string, string> => {
  const id = over['webhook-id'] ?? 'msg_1';
  const timestamp = over['webhook-timestamp'] ?? String(NOW_SECONDS);
  return {
    'webhook-id': id,
    'webhook-timestamp': timestamp,
    'webhook-signature': sign(id, timestamp, rawBody),
    'x-gitlab-event': 'Note Hook',
    ...over,
  };
};

const headers = (over: Record<string, string> = {}): Record<string, string> => ({
  'webhook-id': 'msg_1',
  'webhook-timestamp': String(NOW_SECONDS),
  'webhook-signature': 'v1,unchecked',
  'x-gitlab-event': 'Note Hook',
  ...over,
});

describe('verifyWebhook', () => {
  const rawBody = '{"object_kind":"note"}';

  it('accepts the hard-coded signature vector', async () => {
    await expect(
      webhookPart().verifyWebhook({
        headers: {
          'webhook-id': 'msg_vector_1',
          'webhook-timestamp': '1794477600',
          'webhook-signature': 'v1,W47gHCYEv37NZXUBVOrKLF0/d9hv18V9PPHctLEKyPY=',
        },
        rawBody,
        secret: SECRET,
      }),
    ).resolves.toBe('ok');
  });

  it('accepts a valid signature, one valid entry among several, and headers in any case', async () => {
    const part = webhookPart();
    const h = signed(rawBody);
    await expect(part.verifyWebhook({ headers: h, rawBody, secret: SECRET })).resolves.toBe('ok');
    const several = { ...h, 'webhook-signature': `v1,AAAA ${h['webhook-signature']} v1,BBBB` };
    await expect(part.verifyWebhook({ headers: several, rawBody, secret: SECRET })).resolves.toBe('ok');
    const upper = {
      'Webhook-Id': h['webhook-id'] ?? '',
      'WEBHOOK-TIMESTAMP': h['webhook-timestamp'] ?? '',
      'Webhook-Signature': h['webhook-signature'] ?? '',
    };
    await expect(part.verifyWebhook({ headers: upper, rawBody, secret: SECRET })).resolves.toBe('ok');
  });

  it.each([
    ['exactly 300 s old', NOW_SECONDS - 300],
    ['exactly 300 s ahead', NOW_SECONDS + 300],
  ])('accepts a timestamp %s', async (_label, ts) => {
    const h = signed(rawBody, { 'webhook-timestamp': String(ts) });
    await expect(webhookPart().verifyWebhook({ headers: h, rawBody, secret: SECRET })).resolves.toBe('ok');
  });

  const good = (): Record<string, string> => signed(rawBody);
  const without = (name: string): Record<string, string> => {
    const { [name]: _drop, ...rest } = good();
    return rest;
  };
  const invalidUtf8 = Buffer.from([0x7b, 0xff, 0xfe, 0x7d]);
  it.each<[string, () => { headers: Record<string, string>; rawBody?: string; secret?: string | null }]>([
    ['no webhook-signature', () => ({ headers: without('webhook-signature') })],
    ['no webhook-id', () => ({ headers: without('webhook-id') })],
    ['no webhook-timestamp', () => ({ headers: without('webhook-timestamp') })],
    ['a non-numeric timestamp', () => ({ headers: signed(rawBody, { 'webhook-timestamp': 'soon' }) })],
    ['another key', () => ({ headers: good(), secret: 'whsec_b3RoZXIta2V5' })],
    ['an altered body', () => ({ headers: good(), rawBody: `${rawBody} ` })],
    ['an altered id', () => ({ headers: { ...good(), 'webhook-id': 'msg_2' } })],
    ['an altered timestamp', () => ({ headers: { ...good(), 'webhook-timestamp': String(NOW_SECONDS + 1) } })],
    [
      'the v2 prefix',
      () => ({
        headers: { ...good(), 'webhook-signature': (good()['webhook-signature'] ?? '').replace('v1,', 'v2,') },
      }),
    ],
    ['an empty entry', () => ({ headers: { ...good(), 'webhook-signature': '' } })],
    ['a short entry', () => ({ headers: { ...good(), 'webhook-signature': 'v1,AAAA' } })],
    ['301 s old', () => ({ headers: signed(rawBody, { 'webhook-timestamp': String(NOW_SECONDS - 301) }) })],
    ['301 s ahead', () => ({ headers: signed(rawBody, { 'webhook-timestamp': String(NOW_SECONDS + 301) }) })],
    ['a stored secret that is not whsec_ base64', () => ({ headers: good(), secret: 'hook-secret-1' })],
    ['no secret', () => ({ headers: good(), secret: null })],
    [
      'a correct X-Gitlab-Token alone',
      () => ({ headers: { 'x-gitlab-token': 'whsec_c2lnbmluZy1rZXktZm9yLXRlc3Rz', 'x-gitlab-event': 'Note Hook' } }),
    ],
    [
      'a signature over invalid UTF-8 bytes while rawBody is their decoded string',
      () => ({
        headers: {
          'webhook-id': 'msg_1',
          'webhook-timestamp': String(NOW_SECONDS),
          'webhook-signature': sign('msg_1', String(NOW_SECONDS), invalidUtf8),
        },
        rawBody: invalidUtf8.toString('utf8'),
      }),
    ],
  ])('refuses %s', async (_label, build) => {
    const { fetch: f, sent } = membersFetch(membersReply);
    const c = build();
    await expect(
      webhookPart(f).verifyWebhook({
        headers: c.headers,
        rawBody: c.rawBody ?? rawBody,
        secret: c.secret === undefined ? SECRET : c.secret,
      }),
    ).resolves.toBe('bad_signature');
    expect(sent).toHaveLength(0);
  });
});

describe('parseWebhook', () => {
  it('uses the signed webhook-id as the delivery id, whatever x-gitlab-event-uuid says', async () => {
    const parsed = await webhookPart().parseWebhook({
      headers: headers({ 'webhook-id': 'msg_77', 'x-gitlab-event-uuid': 'other' }),
      rawBody: raw('note.issue.json'),
    });
    expect(parsed?.event.deliveryId).toBe('msg_77');
  });

  it('an issue note parses to side board with ref #N', async () => {
    const rawBody = raw('note.issue.json');
    await expect(webhookPart().parseWebhook({ headers: headers(), rawBody })).resolves.toEqual({
      side: 'board',
      event: {
        deliveryId: 'msg_1',
        commentId: '1241',
        externalId: '5',
        path: 'acme/widgets',
        ticketRef: '#17',
        ticketKind: 'issue',
        body: '/agent run please fix the retry logic',
        author: 'john_smith',
        authorId: '1',
        authorIsDesk: false,
        authorTrusted: false,
        createdAt: '2026-11-12T09:00:00.000Z',
      },
    });
  });

  it('a merge request note parses to side code with ref !N', async () => {
    const rawBody = raw('note.merge_request.json');
    const parsed = await webhookPart().parseWebhook({ headers: headers(), rawBody });
    expect(parsed?.side).toBe('code');
    expect(parsed?.event).toMatchObject({
      commentId: '1244',
      path: 'acme/widgets',
      ticketRef: '!3',
      ticketKind: 'pr',
      createdAt: '2026-11-12T09:05:00.000Z',
    });
  });

  it('a non-member author has authorTrusted false: a delivery carries no access level, so none is trusted', async () => {
    const json: { user: { id: number } } = JSON.parse(raw('note.issue.json'));
    json.user.id = 99;
    const rawBody = JSON.stringify(json);
    const parsed = await webhookPart().parseWebhook({ headers: headers(), rawBody });
    expect(parsed?.event.authorTrusted).toBe(false);
  });

  it.each([
    ['the ghost user', { id: 9, username: 'ghost' }],
    ['a project access-token bot', { id: 10, username: 'project_5_bot_abc123' }],
    ['a group access-token bot', { id: 11, username: 'group_2_bot_abc123' }],
    ['a user GitLab flags as a bot', { id: 12, username: 'helper', bot: true }],
  ])('leaves authorId out for %s', async (_name, user) => {
    const json: { user: object } = JSON.parse(raw('note.issue.json'));
    json.user = user;
    const parsed = await webhookPart().parseWebhook({ headers: headers(), rawBody: JSON.stringify(json) });
    expect(parsed?.event.author).toBe(user.username);
    expect(parsed?.event).not.toHaveProperty('authorId');
  });

  it('falls back to the note id for the delivery id when GitLab sends none', async () => {
    const parsed = await webhookPart().parseWebhook({
      headers: headers({ 'webhook-id': '' }),
      rawBody: raw('note.issue.json'),
    });
    expect(parsed?.event.deliveryId).toBe('note-1241');
  });

  it('ignores other events, system notes, edits, other noteables and bodies that are not notes', async () => {
    const part = webhookPart();
    const base = raw('note.issue.json');
    const change = (edit: (j: { object_attributes: Record<string, unknown> }) => void): string => {
      const j: { object_attributes: Record<string, unknown> } = JSON.parse(base);
      edit(j);
      return JSON.stringify(j);
    };
    const cases: [Record<string, string>, string][] = [
      [headers({ 'x-gitlab-event': 'Push Hook' }), base],
      [headers(), change((j) => (j.object_attributes.system = true))],
      [headers(), change((j) => (j.object_attributes.action = 'update'))],
      [headers(), change((j) => (j.object_attributes.noteable_type = 'Commit'))],
      [headers(), 'nope'],
      [headers(), '{"object_kind":"note"}'],
    ];
    for (const [h, rawBody] of cases) {
      await expect(part.parseWebhook({ headers: h, rawBody })).resolves.toBeNull();
    }
  });

  it('keeps a note whose time has no zone as the time it names, in UTC', async () => {
    const j: { object_attributes: Record<string, unknown> } = JSON.parse(raw('note.issue.json'));
    j.object_attributes.created_at = '2026-11-12 09:00:00';
    const parsed = await webhookPart().parseWebhook({ headers: headers(), rawBody: JSON.stringify(j) });
    expect(parsed?.event.createdAt).toBe('2026-11-12T09:00:00.000Z');
  });
});

describe('parseWebhook with a connection and its credential (ADR 0105)', () => {
  const rawBody = raw('note.issue.json');

  it('takes externalId from the connection when one is given', async () => {
    const parsed = await webhookPart().parseWebhook({ headers: headers(), rawBody, connection: CONNECTION });
    expect(parsed?.event.externalId).toBe('conn-ext-9');
  });

  it('the connection account (by user id) is the desk, whatever its username; nobody is when no connection is given', async () => {
    const as = (externalId?: string) =>
      webhookPart().parseWebhook({
        headers: headers(),
        rawBody,
        ...(externalId === undefined ? {} : { connection: { connectionId: 'c1', externalId } }),
      });
    // The note's author is user id 1.
    expect((await as('1'))?.event.authorIsDesk).toBe(true);
    expect((await as('2'))?.event.authorIsDesk).toBe(false);
    expect((await as())?.event.authorIsDesk).toBe(false);
  });

  it('a project token connection recognises its own bot by the saved user id, never by username', async () => {
    const note = JSON.parse(rawBody) as { user: Record<string, unknown> };
    const as = (id: number, username: string, config: Record<string, unknown>) =>
      webhookPart().parseWebhook({
        headers: headers(),
        rawBody: JSON.stringify({ ...note, user: { ...note.user, id, username } }),
        connection: { connectionId: 'c1', externalId: 'project:42', config },
      });
    expect((await as(99, 'project_42_bot_x', { userId: '99' }))?.event.authorIsDesk).toBe(true);
    // A person who took a bot-like name is not the desk.
    expect((await as(5, 'project_42_bot_x', { userId: '99' }))?.event.authorIsDesk).toBe(false);
    // A connection saved before the id was kept fails closed.
    expect((await as(99, 'project_42_bot_x', {}))?.event.authorIsDesk).toBe(false);
  });

  it('keeps the project id as externalId when no connection is given', async () => {
    const parsed = await webhookPart().parseWebhook({ headers: headers(), rawBody });
    expect(parsed?.event.externalId).toBe('5');
  });

  it('trusts a member with the Developer role or above, asked at the numeric project id with the connection token', async () => {
    const { fetch: f, sent } = membersFetch(membersReply);
    const parsed = await webhookPart(f).parseWebhook({
      headers: headers(),
      rawBody,
      connection: CONNECTION,
      credential: CREDENTIAL,
    });
    expect(parsed?.event.authorTrusted).toBe(true);
    expect(sent).toHaveLength(1);
    expect(sent[0]?.url).toMatch(/^https:\/\/gitlab\.com\/api\/v4\/projects\/5\/members\/all\?/);
    expect(sent[0]?.authorization).toBe(`Bearer ${CREDENTIAL.token}`);
  });

  it('does not trust a member below the Developer role', async () => {
    const json: { user: { id: number } } = JSON.parse(rawBody);
    json.user.id = 2;
    const { fetch: f } = membersFetch(membersReply);
    const parsed = await webhookPart(f).parseWebhook({
      headers: headers(),
      rawBody: JSON.stringify(json),
      connection: CONNECTION,
      credential: CREDENTIAL,
    });
    expect(parsed?.event.authorTrusted).toBe(false);
  });

  it('does not trust an author who is not a member', async () => {
    const json: { user: { id: number } } = JSON.parse(rawBody);
    json.user.id = 99;
    const { fetch: f } = membersFetch(membersReply);
    const parsed = await webhookPart(f).parseWebhook({
      headers: headers(),
      rawBody: JSON.stringify(json),
      connection: CONNECTION,
      credential: CREDENTIAL,
    });
    expect(parsed?.event.authorTrusted).toBe(false);
  });

  it('does not trust anyone, and makes no request, when no credential is given', async () => {
    const { fetch: f, sent } = membersFetch(membersReply);
    const parsed = await webhookPart(f).parseWebhook({ headers: headers(), rawBody, connection: CONNECTION });
    expect(parsed?.event.authorTrusted).toBe(false);
    expect(sent).toHaveLength(0);
  });

  it('does not trust anyone when the credential has no token', async () => {
    const { fetch: f, sent } = membersFetch(membersReply);
    const parsed = await webhookPart(f).parseWebhook({
      headers: headers(),
      rawBody,
      connection: CONNECTION,
      credential: {},
    });
    expect(parsed?.event.authorTrusted).toBe(false);
    expect(sent).toHaveLength(0);
  });

  it.each([
    ['a 401', () => new Response('{}', { status: 401 })],
    ['a 500', () => new Response('{}', { status: 500 })],
    ['a body that is not a member list', () => new Response('{"a":1}', { status: 200 })],
    ['a network failure', () => Promise.reject(new Error('boom'))],
  ])('does not trust anyone and does not throw on %s', async (_label, reply) => {
    const { fetch: f } = membersFetch(reply);
    const parsed = await webhookPart(f).parseWebhook({
      headers: headers(),
      rawBody,
      connection: CONNECTION,
      credential: CREDENTIAL,
    });
    expect(parsed?.event.authorTrusted).toBe(false);
    expect(parsed?.event.externalId).toBe('conn-ext-9');
  });

  it('makes no request for a delivery that is not a note', async () => {
    const { fetch: f, sent } = membersFetch(membersReply);
    const parsed = await webhookPart(f).parseWebhook({
      headers: headers({ 'x-gitlab-event': 'Push Hook' }),
      rawBody,
      connection: CONNECTION,
      credential: CREDENTIAL,
    });
    expect(parsed).toBeNull();
    expect(sent).toHaveLength(0);
  });
});

describe('verifyWebhook with a callback URL and credential (ADR 0105)', () => {
  it('still checks the signature, and makes no request, when the new inputs are given', async () => {
    const { fetch: f, sent } = membersFetch(membersReply);
    const part = webhookPart(f);
    const rawBody = raw('note.issue.json');
    const extra = { callbackUrl: 'https://desk.test/hooks/c1', credential: CREDENTIAL };
    await expect(part.verifyWebhook({ headers: signed(rawBody), rawBody, secret: SECRET, ...extra })).resolves.toBe(
      'ok',
    );
    await expect(
      part.verifyWebhook({
        headers: signed(rawBody, { 'webhook-signature': 'v1,nope' }),
        rawBody,
        secret: SECRET,
        ...extra,
      }),
    ).resolves.toBe('bad_signature');
    expect(sent).toHaveLength(0);
  });
});
