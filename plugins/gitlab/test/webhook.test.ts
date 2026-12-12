import { readFileSync } from 'node:fs';
import type { PluginDeps, WebhookPart } from '@agentdesk/plugin-sdk';
import { describe, expect, it } from 'vitest';
import { gitlabProvider } from '../src/index';

const SECRET = 'hook-secret-1';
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

const headers = (over: Record<string, string> = {}): Record<string, string> => ({
  'x-gitlab-token': SECRET,
  'x-gitlab-event': 'Note Hook',
  'x-gitlab-event-uuid': 'uuid-1',
  ...over,
});

describe('verifyWebhook', () => {
  it('refuses a wrong token and a missing header', async () => {
    const part = webhookPart();
    const rawBody = raw('note.issue.json');
    await expect(part.verifyWebhook({ headers: headers(), rawBody, secret: SECRET })).resolves.toBe('ok');
    await expect(
      part.verifyWebhook({ headers: headers({ 'x-gitlab-token': 'nope' }), rawBody, secret: SECRET }),
    ).resolves.toBe('bad_signature');
    await expect(
      part.verifyWebhook({ headers: headers({ 'x-gitlab-token': `${SECRET}x` }), rawBody, secret: SECRET }),
    ).resolves.toBe('bad_signature');
    await expect(part.verifyWebhook({ headers: {}, rawBody, secret: SECRET })).resolves.toBe('bad_signature');
  });

  it('refuses when the connection has no secret, and reads the header whatever its case', async () => {
    const part = webhookPart();
    const rawBody = '{}';
    await expect(part.verifyWebhook({ headers: headers(), rawBody, secret: null })).resolves.toBe('bad_signature');
    await expect(part.verifyWebhook({ headers: { 'X-Gitlab-Token': SECRET }, rawBody, secret: SECRET })).resolves.toBe(
      'ok',
    );
  });

  it('refuses a body that is not a JSON object, since the token alone does not cover the body', async () => {
    const part = webhookPart();
    for (const rawBody of ['', 'nope', '[]', `${raw('note.issue.json')}x`]) {
      await expect(part.verifyWebhook({ headers: headers(), rawBody, secret: SECRET })).resolves.toBe('bad_signature');
    }
  });
});

describe('parseWebhook', () => {
  it('an issue note parses to side board with ref #N', async () => {
    const rawBody = raw('note.issue.json');
    await expect(webhookPart().parseWebhook({ headers: headers(), rawBody })).resolves.toEqual({
      side: 'board',
      event: {
        deliveryId: 'uuid-1',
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
      headers: headers({ 'x-gitlab-event-uuid': '' }),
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
  it('still checks the token, and makes no request, when the new inputs are given', async () => {
    const { fetch: f, sent } = membersFetch(membersReply);
    const part = webhookPart(f);
    const rawBody = raw('note.issue.json');
    const extra = { callbackUrl: 'https://desk.test/hooks/c1', credential: CREDENTIAL };
    await expect(part.verifyWebhook({ headers: headers(), rawBody, secret: SECRET, ...extra })).resolves.toBe('ok');
    await expect(
      part.verifyWebhook({ headers: headers({ 'x-gitlab-token': 'nope' }), rawBody, secret: SECRET, ...extra }),
    ).resolves.toBe('bad_signature');
    expect(sent).toHaveLength(0);
  });
});
