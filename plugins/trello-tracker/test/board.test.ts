import { readFileSync } from 'node:fs';
import { PluginError, type BoardPart, type ConnectionContext, type PluginDeps } from '@agentdesk/plugin-sdk';
import { recordedTransport, type RecordedExchange } from '@agentdesk/plugin-sdk/testkit';
import { describe, expect, it } from 'vitest';
import { trelloProvider } from '../src/index';

const API = 'https://api.trello.com/1';
const BOARD = '5f1a2b3c4d5e6f7a8b9c0d1e';
const NOW = new Date('2026-11-12T10:00:00Z');

const fixture = (name: string): unknown =>
  JSON.parse(readFileSync(new URL(`./fixtures/${name}`, import.meta.url), 'utf8'));

const ctx: ConnectionContext = {
  connectionId: 'c1',
  externalId: '5e1a2b3c4d5e6f7a8b9c0001',
  config: {},
  credential: { apiKey: 'k'.repeat(32), token: `ATTA${'a'.repeat(64)}` },
};

interface Sent {
  method: string;
  url: string;
  headers: Record<string, string>;
  body: unknown;
}

function boardOf(exchanges: RecordedExchange[], warned: string[] = []): { part: BoardPart; sent: Sent[] } {
  const t = recordedTransport(exchanges);
  const sent: Sent[] = [];
  const deps: PluginDeps = {
    config: {},
    fetch: (input, init) => {
      sent.push({
        method: init?.method ?? 'GET',
        url: String(input),
        headers: (init?.headers ?? {}) as Record<string, string>,
        body: typeof init?.body === 'string' ? JSON.parse(init.body) : undefined,
      });
      return t.fetch(input, init);
    },
    now: () => NOW,
    publicOrigin: 'https://desk.test',
    log: { warn: (_fields, msg) => void warned.push(msg) },
  };
  const board = trelloProvider.create(deps).board;
  if (!board) throw new Error('trello has no board part');
  return { part: board, sent };
}

const get = (url: string | RegExp, body: unknown, status = 200): RecordedExchange => ({
  method: 'GET',
  url,
  status,
  body,
});

describe('listBoards', () => {
  it('lists open boards by id with their name', async () => {
    const { part, sent } = boardOf([get(/\/members\/me\/boards\?/, fixture('members.me.boards.json'))]);
    await expect(part.listBoards(ctx)).resolves.toEqual([
      { path: '5f1a2b3c4d5e6f7a8b9c0d1e', name: 'Widgets', openTickets: null },
      { path: '5f1a2b3c4d5e6f7a8b9c0d1f', name: 'Tools', openTickets: null },
    ]);
    expect(sent[0]?.url).toContain('filter=open');
  });

  it('sends the credential in a header, never in the URL', async () => {
    const { part, sent } = boardOf([get(/\/members\/me\/boards\?/, [])]);
    await part.listBoards(ctx);
    expect(sent[0]?.url).not.toContain('ATTA');
    expect(sent[0]?.headers.authorization).toBe(
      `OAuth oauth_consumer_key="${'k'.repeat(32)}", oauth_token="ATTA${'a'.repeat(64)}"`,
    );
  });
});

describe('pollEvents', () => {
  it('reads board actions since the cursor, oldest first, and moves the cursor', async () => {
    const { part, sent } = boardOf([get(new RegExp(`/boards/${BOARD}/actions\\?`), fixture('board.actions.json'))]);
    const result = await part.pollEvents(ctx, {
      boardPath: BOARD,
      cursor: { since: '2026-11-12T09:00:00.000Z', etag: null },
    });
    expect(sent[0]?.url).toContain('filter=commentCard');
    expect(sent[0]?.url).toContain('since=2026-11-12T09%3A00%3A00.000Z');
    expect(result).toEqual({
      kind: 'events',
      cursor: { since: '2026-11-12T09:45:00.000Z', etag: null },
      events: [
        {
          deliveryId: 'poll-6021c0ffee0123456789abcd',
          commentId: '6021c0ffee0123456789abcd',
          externalId: ctx.externalId,
          path: BOARD,
          ticketRef: '12',
          ticketKind: 'issue',
          body: 'first comment',
          author: 'asmith',
          authorId: '5e1a2b3c4d5e6f7a8b9c0002',
          authorIsDesk: false,
          authorTrusted: true,
          createdAt: '2026-11-12T09:30:00.000Z',
        },
        expect.objectContaining({ commentId: '6021c0ffee0123456789abce', ticketRef: '13', author: 'jdoe' }),
      ],
    });
  });

  it('marks only the connection member (by member id) as the desk', async () => {
    const { part } = boardOf([get(new RegExp(`/boards/${BOARD}/actions\\?`), fixture('board.actions.json'))]);
    const result = await part.pollEvents(ctx, {
      boardPath: BOARD,
      cursor: { since: '2026-11-12T09:00:00.000Z', etag: null },
    });
    const events = result.kind === 'events' ? result.events : [];
    // ctx.externalId is jdoe's member id; asmith is someone else.
    expect(events.map((e) => [e.author, e.authorIsDesk])).toEqual([
      ['asmith', false],
      ['jdoe', true],
    ]);
  });

  it('a comment by a member Trello no longer knows has no authorId', async () => {
    const actions = [
      {
        id: '6021c0ffee0123456789abcf',
        idMemberCreator: '5e1a2b3c4d5e6f7a8b9c0009',
        type: 'commentCard',
        date: '2026-11-12T09:30:00.000Z',
        data: { text: 'hi', card: { id: '5f1a2b3c4d5e6f7a8b9c0d77', name: 'n', idShort: 12, shortLink: 'x1y2z3Q9' } },
        memberCreator: null,
      },
    ];
    const { part } = boardOf([get(/\/actions\?/, actions)]);
    const result = await part.pollEvents(ctx, {
      boardPath: BOARD,
      cursor: { since: '2026-11-12T09:00:00.000Z', etag: null },
    });
    const event = result.kind === 'events' ? result.events[0] : undefined;
    expect(event?.author).toBe('unknown');
    expect(event).not.toHaveProperty('authorId');
  });

  it('logs when the poll returned a full page, because older comments past the limit are not read', async () => {
    const warned: string[] = [];
    const full = Array.from({ length: 1000 }, (_, i) => ({
      id: `6021c0ffee0123456789${String(i).padStart(4, '0')}`,
      type: 'commentCard',
      date: new Date(Date.parse('2026-11-12T09:00:01Z') + i * 1000).toISOString(),
      data: { text: 'c', card: { id: '5f1a2b3c4d5e6f7a8b9c0d77', name: 'n', idShort: 12, shortLink: 'x1y2z3Q9' } },
    }));
    const { part } = boardOf([get(/\/actions\?/, full)], warned);
    await part.pollEvents(ctx, { boardPath: BOARD, cursor: { since: '2026-11-12T09:00:00.000Z', etag: null } });
    expect(warned).toEqual(['poll hit the action limit; older comments may be missed']);
  });

  it('does not log for a page below the limit', async () => {
    const warned: string[] = [];
    const { part } = boardOf([get(/\/actions\?/, fixture('board.actions.json'))], warned);
    await part.pollEvents(ctx, { boardPath: BOARD, cursor: { since: '2026-11-12T09:00:00.000Z', etag: null } });
    expect(warned).toEqual([]);
  });

  it('keeps the cursor when nothing is new', async () => {
    const { part } = boardOf([get(/\/actions\?/, [])]);
    const cursor = { since: '2026-11-12T09:00:00.000Z', etag: null };
    await expect(part.pollEvents(ctx, { boardPath: BOARD, cursor })).resolves.toEqual({
      kind: 'events',
      events: [],
      cursor,
    });
  });

  it('401 becomes reauth', async () => {
    const { part } = boardOf([get(/\/actions\?/, 'invalid token', 401)]);
    await expect(
      part.pollEvents(ctx, { boardPath: BOARD, cursor: { since: '1970-01-01T00:00:00.000Z', etag: null } }),
    ).rejects.toMatchObject({ name: 'PluginError', code: 'reauth', message: 'reauth' });
  });

  it('a board the credential can no longer see becomes reauth', async () => {
    const { part } = boardOf([get(/\/actions\?/, 'not found', 404)]);
    await expect(
      part.pollEvents(ctx, { boardPath: BOARD, cursor: { since: '1970-01-01T00:00:00.000Z', etag: null } }),
    ).rejects.toMatchObject({ code: 'reauth' });
  });

  it('429 becomes rate_limited with a retry time', async () => {
    const { part } = boardOf([get(/\/actions\?/, 'slow down', 429)]);
    await expect(
      part.pollEvents(ctx, { boardPath: BOARD, cursor: { since: '1970-01-01T00:00:00.000Z', etag: null } }),
    ).rejects.toMatchObject({ code: 'rate_limited', retryAfter: '2026-11-12T10:01:00.000Z' });
  });

  it('refuses a board path that is not an id', async () => {
    const { part, sent } = boardOf([]);
    await expect(
      part.pollEvents(ctx, { boardPath: '../x', cursor: { since: '1970-01-01T00:00:00.000Z', etag: null } }),
    ).rejects.toBeInstanceOf(PluginError);
    expect(sent).toEqual([]);
  });

  it('a body of the wrong shape is unavailable', async () => {
    const { part } = boardOf([get(/\/actions\?/, { not: 'a list' })]);
    await expect(
      part.pollEvents(ctx, { boardPath: BOARD, cursor: { since: '1970-01-01T00:00:00.000Z', etag: null } }),
    ).rejects.toMatchObject({ code: 'unavailable' });
  });
});

describe('getTicket', () => {
  it('reads a card by its short id', async () => {
    const { part, sent } = boardOf([get(new RegExp(`${API}/boards/${BOARD}/cards/12\\?`), fixture('card.json'))]);
    await expect(part.getTicket(ctx, { boardPath: BOARD, ref: '12' })).resolves.toEqual({
      ref: '12',
      kind: 'issue',
      title: 'Fix login',
      url: 'https://trello.com/c/x1y2z3Q9',
      labels: [
        { name: 'bug', color: 'red' },
        { name: 'green', color: 'green' },
      ],
      linkedRefs: [],
    });
    expect(sent).toHaveLength(1);
  });

  it('refuses a ref that is not a short id', async () => {
    const { part, sent } = boardOf([]);
    await expect(part.getTicket(ctx, { boardPath: BOARD, ref: '12/../../x' })).rejects.toMatchObject({
      code: 'not_found',
    });
    expect(sent).toEqual([]);
  });
});

describe('comment', () => {
  it('posts the text as a card comment and returns its id', async () => {
    const { part, sent } = boardOf([
      get(new RegExp(`${API}/boards/${BOARD}/cards/12\\?`), fixture('card.json')),
      {
        method: 'POST',
        url: `${API}/cards/5f1a2b3c4d5e6f7a8b9c0d77/actions/comments`,
        status: 200,
        body: { id: 'act-9' },
      },
    ]);
    await expect(part.comment(ctx, { boardPath: BOARD, ref: '12', text: 'on it **now**' })).resolves.toEqual({
      commentId: 'act-9',
    });
    const post = sent.find((s) => s.method === 'POST');
    expect(post?.url).not.toContain('now');
    expect(post?.body).toEqual({ text: 'on it **now**' });
  });
});

describe('podEnv', () => {
  it('stays for the broker-off path next to podAccess (deprecated, D13)', () => {
    const { part } = boardOf([]);
    expect(part.podEnv?.(ctx)).toEqual({ TRELLO_API_KEY: ctx.credential.apiKey, TRELLO_TOKEN: ctx.credential.token });
    expect(part.podAccess).toBeTypeOf('function');
  });

  it('is empty when the credential is incomplete', () => {
    const { part } = boardOf([]);
    expect(part.podEnv?.({ ...ctx, credential: { apiKey: 'k'.repeat(32) } })).toEqual({});
  });
});
