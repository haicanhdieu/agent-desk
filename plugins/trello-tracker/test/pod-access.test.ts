import { swapOnly } from '@agentdesk/plugin-sdk/testkit';
import { PodAccessSchema, type ConnectionContext, type PodAccessRun } from '@agentdesk/plugin-sdk';
import { describe, expect, it } from 'vitest';
import { createBoardPart } from '../src/board';
import { TrelloClient } from '../src/client';
import { TrelloConfigSchema } from '../src/config';

const ctx: ConnectionContext = {
  connectionId: 'c1',
  externalId: '5e1a2b3c4d5e6f7a8b9c0001',
  config: {},
  credential: { apiKey: 'k'.repeat(32), token: `ATTA${'a'.repeat(64)}` },
};
const run: PodAccessRun = { repoPath: null, ticketRef: '7', boardPath: '5f1a2b3c4d5e6f7a8b9c0d1e' };

function part() {
  const client = new TrelloClient(
    { fetch: async () => new Response('{}'), log: { warn() {}, info() {}, error() {}, debug() {} } } as never,
    TrelloConfigSchema.parse({}),
  );
  return createBoardPart(client);
}
const access = (c: ConnectionContext = ctx, r: PodAccessRun = run) => part().podAccess?.(c, { run: r }).then(swapOnly);

describe('trello podAccess (#602)', () => {
  it('parses with PodAccessSchema', async () => {
    expect(PodAccessSchema.safeParse(await access()).success).toBe(true);
  });

  it('declares the key and token as two credentials with the real values', async () => {
    const a = await access();
    expect(a?.credentials).toEqual([
      { id: 'key', value: ctx.credential.apiKey },
      { id: 'token', value: ctx.credential.token },
    ]);
  });

  it('attaches each credential as a query parameter on api.trello.com only', async () => {
    const a = await access();
    for (const id of ['key', 'token']) {
      const routes = a?.routes.filter((r) => r.credentialId === id) ?? [];
      expect(routes.length).toBeGreaterThan(0);
      for (const r of routes) {
        expect(r.hosts).toEqual(['api.trello.com']);
        expect(r.attach).toEqual({ kind: 'query', name: id });
      }
    }
  });

  it('reaches only the run card and board, with the listed methods', async () => {
    const a = await access();
    const key = (a?.routes ?? []).filter((r) => r.credentialId === 'key');
    const byMethod = (m: string) => key.filter((r) => r.methods.includes(m as never)).flatMap((r) => r.paths);
    expect(byMethod('GET')).toEqual(
      expect.arrayContaining([
        '/1/cards/{ticketRef}',
        '/1/cards/{ticketRef}/actions',
        '/1/boards/{boardPath}',
        '/1/boards/{boardPath}/cards/{ticketRef}',
      ]),
    );
    expect(byMethod('POST')).toEqual(['/1/cards/{ticketRef}/actions/comments']);
    for (const m of ['PUT', 'PATCH', 'DELETE', 'HEAD']) expect(byMethod(m)).toEqual([]);
    for (const p of key.flatMap((r) => r.paths)) expect(p).toMatch(/\{ticketRef\}|\{boardPath\}/);
  });

  it("reads below the run's own card, and writes nothing there", async () => {
    const a = await access();
    const below = (a?.routes ?? []).filter((r) => r.paths.includes('/1/cards/{ticketRef}/**'));
    expect(below.map((r) => [r.credentialId, r.methods])).toEqual([
      ['key', ['GET']],
      ['token', ['GET']],
    ]);
  });

  it('maps TRELLO_API_KEY and TRELLO_TOKEN to placeholders', async () => {
    const a = await access();
    expect(a?.env).toEqual([
      { name: 'TRELLO_API_KEY', credentialId: 'key' },
      { name: 'TRELLO_TOKEN', credentialId: 'token' },
    ]);
  });

  it('gives no access without a ticket, a board or a complete credential', async () => {
    expect(await access(ctx, { ...run, ticketRef: null })).toBeNull();
    expect(await access(ctx, { ...run, boardPath: null })).toBeNull();
    expect(await access({ ...ctx, credential: { apiKey: 'k'.repeat(32) } })).toBeNull();
  });
});
