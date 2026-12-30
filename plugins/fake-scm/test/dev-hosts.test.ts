import { createServer, request as httpRequest, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { mkdtemp } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import {
  FAKE_GATEWAY_SECRET_VALUE,
  FAKE_WORKSPACE_TOKEN,
  FakeStore,
  fakeGatewayHostHandler,
  fakeHostHandler,
  fakeHostReadBacks,
} from '../src/dev';

let server: Server;
let base: string;
let store: FakeStore;
const now = () => new Date('2026-11-12T10:00:00Z');

async function listen(handler: Parameters<typeof createServer>[1]): Promise<void> {
  server = createServer(handler);
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
}

const auth = { authorization: `Bearer ${FAKE_WORKSPACE_TOKEN}` };
const post = (path: string, body: unknown, headers: Record<string, string> = auth) =>
  fetch(`${base}${path}`, {
    method: 'POST',
    headers: { ...headers, 'content-type': 'application/json' },
    body: JSON.stringify(body),
  });

beforeEach(async () => {
  store = new FakeStore(await mkdtemp(join(tmpdir(), 'fake-hosts-')), now);
  await listen(fakeHostHandler(store));
});
afterEach(() => new Promise<void>((resolve) => server.close(() => resolve())));

describe('the fake scm host', () => {
  it('refuses a request without the workspace token', async () => {
    expect((await fetch(`${base}/scm/echo`)).status).toBe(401);
    expect((await fetch(`${base}/scm/echo`, { headers: { authorization: 'Bearer other' } })).status).toBe(401);
  });

  it('echoes a placeholder credential with 200 and still refuses every other value', async () => {
    const placeholder = `agentdesk-placeholder-${'a'.repeat(32)}`;
    const res = await fetch(`${base}/scm/echo`, { headers: { authorization: `Bearer ${placeholder}` } });
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ credential: placeholder });
    expect((await fetch(`${base}/scm/echo`, { headers: { authorization: 'Bearer other' } })).status).toBe(401);
    expect((await fetch(`${base}/scm/dev/demo`, { headers: { authorization: `Bearer ${placeholder}` } })).status).toBe(
      401,
    );
  });

  it('echoes the credential, reads repo info and records pushed branches and change requests', async () => {
    expect(await (await fetch(`${base}/scm/echo`, { headers: auth })).json()).toEqual({
      credential: FAKE_WORKSPACE_TOKEN,
    });
    expect(await (await fetch(`${base}/scm/dev/demo`, { headers: auth })).json()).toEqual({
      repoPath: 'dev/demo',
      defaultBranch: 'main',
      private: false,
    });
    expect((await post('/scm/dev/demo/push', { branch: 'agent/x' })).status).toBe(201);
    expect(await fakeHostReadBacks(store).pushedBranches('dev/demo')).toEqual(['agent/x']);
    expect(await fakeHostReadBacks(store).pushedBranches('dev/other')).toEqual([]);
    const cr = await post('/scm/dev/demo/pulls', { sourceBranch: 'agent/x', targetBranch: 'main', title: 'T' });
    expect(cr.status).toBe(201);
    expect(await cr.json()).toEqual({
      id: '1',
      url: expect.stringMatching(/^https:\/\/127\.0\.0\.1:\d+\/fake\/dev\/demo\/pulls\/1$/),
    });
  });

  it('answers 400 for a bad body, 404 for a bad path or action', async () => {
    expect((await post('/scm/dev/demo/push', { branch: '' })).status).toBe(400);
    const raw = await fetch(`${base}/scm/dev/demo/push`, { method: 'POST', headers: auth, body: 'not json' });
    expect(raw.status).toBe(400);
    expect((await fetch(`${base}/scm/dev/..`, { headers: auth })).status).toBe(404);
    expect((await fetch(`${base}/scm/dev/demo/nothing`, { headers: auth })).status).toBe(404);
    expect((await fetch(`${base}/elsewhere`, { headers: auth })).status).toBe(404);
  });

  it('answers 413 for a body over the cap', async () => {
    const big = await post('/scm/dev/demo/push', { branch: 'a'.repeat(70_000) });
    expect(big.status).toBe(413);
  });
});

describe('the fake slow site', () => {
  const read = (path: string) =>
    new Promise<{ status: number; body: string }>((done, fail) => {
      const req = httpRequest(`${base}${path}`, { headers: { host: 'allowed.e2e.test' } }, (res) => {
        let body = '';
        res.on('data', (c: Buffer) => (body += c.toString()));
        res.on('end', () => done({ status: res.statusCode ?? 0, body }));
      });
      req.on('error', fail);
      req.end();
    });

  it('sends a piece at each interval for the asked time, then "done"', async () => {
    expect(await read('/slow-stream?ms=50&every=10')).toEqual({ status: 200, body: '.....done' });
  });

  it('refuses a time over five minutes or a missing interval', async () => {
    expect((await read('/slow-stream?ms=300001&every=10')).status).toBe(400);
    expect((await read('/slow-stream?ms=50')).status).toBe(400);
  });
});

describe('the fake model host', () => {
  const ask = (headers: Record<string, string>) =>
    new Promise<{ status: number; body: string }>((resolve, reject) => {
      const req = httpRequest(`${base}/v1/messages`, { method: 'POST', headers }, (res) => {
        let body = '';
        res.on('data', (c: Buffer) => (body += c.toString()));
        res.on('end', () => resolve({ status: res.statusCode ?? 0, body }));
      });
      req.on('error', reject);
      req.end('{}');
    });

  it('answers a model call that carries a real key, and refuses a placeholder or no key', async () => {
    const answered = await ask({ host: 'model.e2e.test', 'x-api-key': 'sk-ant-e2e-real' });
    expect(answered.status).toBe(200);
    expect(JSON.parse(answered.body)).toMatchObject({ content: [{ type: 'text', text: 'fake model answer' }] });
    expect((await ask({ host: 'model.e2e.test' })).status).toBe(401);
    const placeholder = `sk-ant-api03-agentdesk-placeholder-${'a'.repeat(32)}`;
    expect((await ask({ host: 'model.e2e.test', 'x-api-key': placeholder })).status).toBe(401);
    expect((await ask({ host: 'other.e2e.test', 'x-api-key': 'sk-ant-e2e-real' })).status).toBe(404);
  });
});

describe('the fake scm host comments (#703)', () => {
  it('comment reply: answers a created comment with 201 and its id, and lists it', async () => {
    const created = await post('/scm/dev/demo/comments', { ref: '#7', text: '/dev-review' });
    expect(created.status).toBe(201);
    const { id } = (await created.json()) as { id: string };
    expect(await fakeHostReadBacks(store).postedComments({ repoPath: 'dev/demo', ticketRef: '#7' })).toMatchObject([
      { id, body: '/dev-review' },
    ]);
    const listed = await fetch(`${base}/scm/dev/demo/comments`, { headers: auth });
    expect(listed.status).toBe(200);
    expect(await listed.json()).toMatchObject([{ id, body: '/dev-review' }]);
    const other = await fetch(`${base}/scm/dev/other/comments`, { headers: auth });
    expect(await other.json()).toEqual([]);
  });

  it('comment reply: refuses a post and a list without the workspace token, and a bad body', async () => {
    const body = { ref: '#7', text: 'x' };
    expect((await post('/scm/dev/demo/comments', body, {})).status).toBe(401);
    expect((await fetch(`${base}/scm/dev/demo/comments`)).status).toBe(401);
    expect((await post('/scm/dev/demo/comments', { text: 'x' })).status).toBe(400);
    expect(await store.listPosted()).toEqual([]);
  });
});

describe('the fake board host', () => {
  const seed = () => store.addTicket({ repoPath: 'dev/demo', number: 3, kind: 'issue', title: 'Card', labels: [] });

  it('refuses a missing or placeholder credential and echoes a real one', async () => {
    expect((await fetch(`${base}/board/echo`)).status).toBe(401);
    expect((await fetch(`${base}/board/echo?key=agentdesk-placeholder-abc`)).status).toBe(401);
    expect((await fetch(`${base}/board/echo?key=k&token=agentdesk-placeholder-abc`)).status).toBe(401);
    expect(await (await fetch(`${base}/board/echo?key=k&token=t`)).json()).toEqual({ key: 'k', token: 't' });
  });

  it('reads a card, reads and posts comments', async () => {
    await seed();
    const card = await fetch(`${base}/board/dev/demo/3?key=k`);
    expect(card.status).toBe(200);
    expect(await card.json()).toMatchObject({ title: 'Card', kind: 'issue', labels: [] });
    expect((await fetch(`${base}/board/dev/demo/9?key=k`)).status).toBe(404);
    expect((await fetch(`${base}/board/dev/demo/nan?key=k`)).status).toBe(404);
    const posted = await post('/board/dev/demo/3/comments?key=k', { text: 'hello' }, {});
    expect(posted.status).toBe(201);
    const list = await (await fetch(`${base}/board/dev/demo/3/comments?key=k`)).json();
    expect(list).toEqual([expect.objectContaining({ body: 'hello' })]);
    expect(await fakeHostReadBacks(store).postedComments({ repoPath: 'dev/demo', ticketRef: '#3' })).toHaveLength(1);
    expect((await fetch(`${base}/board/dev/demo/3/other?key=k`)).status).toBe(404);
  });

  it('takes a comment padded past what the run gateway holds of a body', async () => {
    await seed();
    const body = JSON.stringify({ text: 'padded' }).padEnd(33 * 1024 * 1024, ' ');
    const posted = await fetch(`${base}/board/dev/demo/3/comments?key=k`, { method: 'POST', body });
    expect(posted.status).toBe(201);
  });
});

describe('the fake gateway host', () => {
  it('answers 200 only with the gateway secret value', async () => {
    await new Promise<void>((resolve) => server.close(() => resolve()));
    await listen(fakeGatewayHostHandler());
    expect((await fetch(base)).status).toBe(401);
    const ok = await fetch(base, { headers: { authorization: `Bearer ${FAKE_GATEWAY_SECRET_VALUE}` } });
    expect(ok.status).toBe(200);
    expect(await ok.json()).toEqual({ ok: true });
  });
});
