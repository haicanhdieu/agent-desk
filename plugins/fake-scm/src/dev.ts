import { appendFile, mkdir, readFile } from 'node:fs/promises';
import type { IncomingMessage, ServerResponse } from 'node:http';
import { join } from 'node:path';
import { z } from 'zod';
import { PluginError } from '@agentdesk/plugin-sdk';
import type {
  DirectoryFailure,
  FakeStore,
  ManagedFailure,
  ManagedOp,
  Member,
  NewComment,
  PostedComment,
  StoredComment,
  StoredManagedHook,
  StoredTicket,
} from './store';
import { accountNumber, APPROVAL_APP, FAKE_CONFIRM_CODE } from './connect';
import { FAKE_BOT, formatTicketRef, parseTicketNumber } from './store';

/** The state store the controls act on: the api builds one over the same folder and clock as the plugins. */
export { FakeStore, parseTicketNumber, parseWebhookOutcome } from './store';
export type {
  DirectoryFailure,
  ManagedFailure,
  ManagedOp,
  Member,
  NewComment,
  PostedComment,
  RefStyle,
  StoredComment,
  StoredManagedHook,
  StoredTicket,
} from './store';

/**
 * Dev-only controls over the fake state, for the API's `/dev/fake` routes and e2e helpers. Not part of the plugin
 * contract: the host never calls them.
 */
export function fakeDevControls(store: FakeStore) {
  return {
    /** The connection's credential is now rejected: board and code calls throw `reauth`. */
    revoke: (externalId: string): Promise<void> => store.setRevoked(externalId, true),
    restore: (externalId: string): Promise<void> => store.setRevoked(externalId, false),
    addTicket: (t: StoredTicket): Promise<void> => store.addTicket(t),
    addComment: (c: NewComment): Promise<StoredComment> => store.addComment(c),
    /**
     * Scripts what registering a webhook does for a connection (`path` omitted: all its paths):
     * `registered | failed:<code> | skipped:<reason>[:connection] | rate_limited:<seconds>`. A bad outcome throws.
     */
    setWebhookOutcome: (externalId: string, o: { path?: string; outcome: string }): Promise<void> =>
      store.setWebhookOutcome(externalId, o),
    /** The hooks registered for a connection, oldest first. */
    hooks: (externalId: string): Promise<{ path: string; url: string }[]> => store.hooks(externalId),
    /** Deletes a managed webhook at the provider, as if someone removed it there: it vanishes from lists and remove is not found. */
    deleteManagedHook: async (externalId: string, id: string): Promise<void> => {
      await store.removeManagedHook({ externalId, id });
    },
    /** Every later managed-webhook `create`, `remove` or `list` for the connection throws `failure`; null clears it. */
    failManagedWebhook: (externalId: string, op: ManagedOp, failure: ManagedFailure | null): Promise<void> =>
      store.setManagedFailure(externalId, op, failure),
    /** The managed webhooks of a connection, oldest first (the creating token is a hash). */
    managedHooks: (externalId: string): Promise<StoredManagedHook[]> => store.managedHooks(externalId),
    /** The provider's member list (people, bots, apps, ghosts) the directory reads. */
    setMembers: (members: Member[]): Promise<void> => store.setMembers(members),
    /** Every directory call now fails as a refused credential (`reauth`) or an outage (`unavailable`); null clears it. */
    failDirectory: (failure: DirectoryFailure | null): Promise<void> => store.setDirectoryFailure(failure),
    /** Comments the desk itself posted, oldest first. */
    posted: (): Promise<PostedComment[]> => store.listPosted(),
    ...fakeHostReadBacks(store),
    /**
     * Installs an App that sends nobody back on an account number (1 when none): `lookupConnect` finds it from now on.
     * An App that needs an owner's approval is only asked for: `approveApp` installs it.
     */
    async installApp(appId: string, account?: string): Promise<'installed' | 'requested'> {
      const n = accountNumber(account);
      if (APPROVAL_APP.test(appId)) {
        await store.recordAppRequest(appId, n);
        return 'requested';
      }
      await store.recordAppInstall(appId, n);
      return 'installed';
    },
    /** The owner approves the install a member asked for. */
    approveApp: (appId: string, account?: string): Promise<void> =>
      store.recordAppInstall(appId, accountNumber(account)),
    /**
     * Where the dev authorize page sends the browser back to: the `redirect_uri` the plugin put in the start URL,
     * carrying the `state` and the chosen `account` number (1 when none).
     */
    authorizeRedirect(query: Record<string, string | undefined>): string {
      const { state, redirect_uri: redirectUri } = query;
      if (!state || !redirectUri || !URL.canParse(redirectUri)) throw new PluginError('unavailable');
      const url = new URL(redirectUri);
      url.searchParams.set('state', state);
      url.searchParams.set('account', String(accountNumber(query.account)));
      if (query.confirm === '1') url.searchParams.set('code', FAKE_CONFIRM_CODE);
      return url.toString();
    },
  };
}

export type FakeDevControls = ReturnType<typeof fakeDevControls>;

/** The workspace token the fake SCM mints; the `/scm/` handlers accept only this value. */
export const FAKE_WORKSPACE_TOKEN = 'fake-workspace-token';
/** The one value the fake Gateway host accepts in `Authorization`. */
export const FAKE_GATEWAY_SECRET_VALUE = 'test-token-not-real-gateway';

const SCM_PREFIX = '/scm';
const BOARD_PREFIX = '/board';
const MAX_BODY_BYTES = 64 * 1024;
/** A card comment may come padded: e2e needs a body larger than the run gateway holds, 32 MiB (#774). */
const MAX_CARD_COMMENT_BYTES = 48 * 1024 * 1024;
const REPO_SEGMENT = /^[A-Za-z0-9._-]+$/;
/** What the broker puts in a pod where the real value belongs: a request still carrying it was never swapped. */
const PLACEHOLDER_MARK = 'agentdesk-placeholder-';

const PushBody = z.object({ branch: z.string().min(1).max(250) });
const ChangeRequestBody = z.object({
  sourceBranch: z.string().min(1).max(250),
  targetBranch: z.string().min(1).max(250),
  title: z.string().min(1).max(500),
  /** Another author than the desk's account: a change request someone else opened. */
  author: z.string().min(1).max(100).optional(),
  message: z.string().max(20_000).default(''),
});
const CommentBody = z.object({ text: z.string().min(1).max(20_000) });
const CodeCommentBody = CommentBody.extend({ ref: z.string().min(1).max(100) });

class HttpAnswer extends Error {
  constructor(
    readonly status: number,
    readonly payload: unknown = { error: 'error' },
  ) {
    super('http answer');
  }
}

function send(res: ServerResponse, status: number, payload: unknown): void {
  const text = JSON.stringify(payload);
  res.writeHead(status, { 'content-type': 'application/json', 'content-length': Buffer.byteLength(text) });
  res.end(text);
}

async function readJson<T>(req: IncomingMessage, schema: z.ZodType<T>, max = MAX_BODY_BYTES): Promise<T> {
  const chunks: Buffer[] = [];
  let size = 0;
  for await (const chunk of req) {
    const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(String(chunk));
    size += buf.length;
    if (size > max) throw new HttpAnswer(413);
    chunks.push(buf);
  }
  let json: unknown;
  try {
    json = JSON.parse(Buffer.concat(chunks).toString('utf8'));
  } catch {
    throw new HttpAnswer(400);
  }
  const parsed = schema.safeParse(json);
  if (!parsed.success) throw new HttpAnswer(400);
  return parsed.data;
}

const bearerOf = (header: string | string[] | undefined): string | null => {
  if (typeof header !== 'string') return null;
  return header.startsWith('Bearer ') ? header.slice('Bearer '.length) : header;
};

/** A repo or board path, `owner/name`, from two URL segments; anything else is not found. */
function pathOf(owner: string | undefined, name: string | undefined): string {
  if (!owner || !name || ![owner, name].every((s) => REPO_SEGMENT.test(s) && s !== '.' && s !== '..'))
    throw new HttpAnswer(404);
  return `${owner}/${name}`;
}

const commentView = ({ id, author, body, createdAt }: StoredComment) => ({ id, author, body, createdAt });

function pushFile(store: FakeStore): string {
  return join(store.dir, 'pushed-branches.jsonl');
}

async function readPushed(store: FakeStore, repoPath: string): Promise<string[]> {
  let raw: string;
  try {
    raw = await readFile(pushFile(store), 'utf8');
  } catch {
    return [];
  }
  const out: string[] = [];
  for (const line of raw.split('\n')) {
    if (!line.trim()) continue;
    try {
      const row = z.object({ repoPath: z.string(), branch: z.string() }).safeParse(JSON.parse(line));
      if (row.success && row.data.repoPath === repoPath) out.push(row.data.branch);
    } catch {
      // a torn trailing line
    }
  }
  return out;
}

async function scm(store: FakeStore, req: IncomingMessage, res: ServerResponse, url: URL): Promise<void> {
  const rest = url.pathname.slice(SCM_PREFIX.length).split('/').slice(1);
  // A public path no plugin declares: any credential on it is refused, so only a request sent without one gets 200.
  if (rest.length === 2 && rest[0] === 'public' && rest[1] === 'file' && req.method === 'GET') {
    if (req.headers.authorization !== undefined) throw new HttpAnswer(401);
    return send(res, 200, { public: true });
  }
  const credential = bearerOf(req.headers.authorization);
  // The echo alone also answers a placeholder (what the pod holds where a Gateway secret belongs), so a test can read
  // back what reached the host unswapped; every other value, and every other route, still needs the workspace token.
  const isEcho = rest.length === 1 && rest[0] === 'echo' && req.method === 'GET';
  if (isEcho && credential !== null && credential.includes(PLACEHOLDER_MARK)) return send(res, 200, { credential });
  if (credential !== FAKE_WORKSPACE_TOKEN) throw new HttpAnswer(401);
  if (isEcho) return send(res, 200, { credential });
  if (rest.length === 1 && rest[0] === 'graphql' && req.method === 'POST') {
    req.resume();
    return send(res, 200, { data: {} });
  }
  const repoPath = pathOf(rest[0], rest[1]);
  const action = rest.slice(2).join('/');
  if (action === '' && req.method === 'GET') {
    return send(res, 200, { repoPath, defaultBranch: 'main', private: false });
  }
  if (action === 'push' && req.method === 'POST') {
    const { branch } = await readJson(req, PushBody);
    await mkdir(store.dir, { recursive: true });
    await appendFile(pushFile(store), `${JSON.stringify({ repoPath, branch })}\n`, 'utf8');
    return send(res, 201, { repoPath, branch });
  }
  if (action === 'pulls' && req.method === 'POST') {
    const body = await readJson(req, ChangeRequestBody);
    const id = await store.addChangeRequest({ repoPath, author: FAKE_BOT, ...body });
    // The link a real code host's "created" reply carries: the broker reads it here.
    return send(res, 201, { id, url: `https://${req.headers.host}/fake/${repoPath}/pulls/${id}` });
  }
  if (action === 'comments' && req.method === 'GET') {
    const comments = (await store.listComments()).filter((c) => c.repoPath === repoPath);
    return send(res, 200, comments.map(commentView));
  }
  if (action === 'comments' && req.method === 'POST') {
    const { ref, text } = await readJson(req, CodeCommentBody);
    const id = await store.postBotComment(repoPath, await store.canonicalRef(repoPath, ref), text);
    return send(res, 201, { id });
  }
  throw new HttpAnswer(404);
}

async function board(store: FakeStore, req: IncomingMessage, res: ServerResponse, url: URL): Promise<void> {
  const key = url.searchParams.get('key');
  const token = url.searchParams.get('token');
  const given = [key, token].filter((v): v is string => v !== null);
  // A dev double: it checks only that the value is not a placeholder (the mark), not that it is the real key. A real
  // key is whatever the broker swapped in; a wrong real key is not told apart from a right one.
  const real = (v: string): boolean => v !== '' && !v.includes(PLACEHOLDER_MARK);
  if (given.length === 0 || !given.every(real)) throw new HttpAnswer(401);
  const rest = url.pathname.slice(BOARD_PREFIX.length).split('/').slice(1);
  if (rest.length === 1 && rest[0] === 'echo' && req.method === 'GET') {
    return send(res, 200, { ...(key === null ? {} : { key }), ...(token === null ? {} : { token }) });
  }
  const boardPath = pathOf(rest[0], rest[1]);
  const number = parseTicketNumber(rest[2] ?? '');
  if (number === null) throw new HttpAnswer(404);
  const action = rest.slice(3).join('/');
  const ticket = await store.getTicket(boardPath, number);
  if (action === '' && req.method === 'GET') {
    if (!ticket) throw new HttpAnswer(404);
    return send(res, 200, {
      ref: formatTicketRef(ticket),
      kind: ticket.kind,
      title: ticket.title,
      labels: ticket.labels,
    });
  }
  if (action === 'comments' && req.method === 'GET') {
    const comments = (await store.listComments()).filter(
      (c) => c.repoPath === boardPath && parseTicketNumber(c.ticketRef) === number,
    );
    return send(res, 200, comments.map(commentView));
  }
  if (action === 'comments' && req.method === 'POST') {
    const { text } = await readJson(req, CommentBody, MAX_CARD_COMMENT_BYTES);
    const commentId = await store.postBotComment(boardPath, await store.canonicalRef(boardPath, rest[2] ?? ''), text);
    return send(res, 201, { commentId });
  }
  throw new HttpAnswer(404);
}

/** Runs an async handler, mapping its answers and faults to a response (a fault is a 500 with no detail). */
function guarded(
  run: (req: IncomingMessage, res: ServerResponse, url: URL) => Promise<void>,
): (req: IncomingMessage, res: ServerResponse) => void {
  return (req, res) => {
    const url = new URL(req.url ?? '/', 'https://localhost');
    run(req, res, url).catch((e: unknown) => {
      if (res.headersSent) return void res.destroy();
      if (e instanceof HttpAnswer) return send(res, e.status, e.payload);
      if (e instanceof PluginError && e.code === 'not_found') return send(res, 404, { error: 'not found' });
      send(res, 500, { error: 'error' });
    });
  };
}

const MODEL_HOST = 'model.e2e.test';

/** The fake model API: one fixed answer, only to a key that is not a placeholder (the broker put the real one in). */
function model(req: IncomingMessage, res: ServerResponse): void {
  const key = req.headers['x-api-key'];
  if (typeof key !== 'string' || key === '' || key.includes(PLACEHOLDER_MARK)) throw new HttpAnswer(401);
  req.resume();
  send(res, 200, { type: 'message', role: 'assistant', content: [{ type: 'text', text: 'fake model answer' }] });
}

/** The names a fake pod's gateway sends here as other sites (only `FakeKubeGateway` maps them). */
const SlowStream = z.object({
  ms: z.coerce.number().int().positive().max(300_000),
  every: z.coerce.number().int().positive(),
});

/** An answer that arrives slowly: a `.` each `every` ms for `ms`, then `done`. */
function slowStream(res: ServerResponse, url: URL): Promise<void> {
  const query = SlowStream.safeParse(Object.fromEntries(url.searchParams));
  if (!query.success) return Promise.reject(new HttpAnswer(400));
  const { ms, every } = query.data;
  res.writeHead(200, { 'content-type': 'text/plain' });
  let left = Math.ceil(ms / every);
  const timer = setInterval(() => {
    res.write('.');
    if (--left > 0) return;
    clearInterval(timer);
    res.end('done');
  }, every);
  res.on('close', () => clearInterval(timer));
  return Promise.resolve();
}

const isOtherSite = (host: string): boolean => host.replace(/:\d+$/, '').endsWith('.e2e.test');

/**
 * The handler for `localhost:${FAKE_HOSTS_PORT}`. Under `/scm/`: repo info, push recording, change requests,
 * comments read and post and the code echo endpoint, all with the workspace token. Under `/board/`: card read, comments read, comment post and the
 * board echo endpoint, with the connection's key and token as query values. Echo endpoints answer with the credential
 * they received. A GET on any other path of a `*.e2e.test` name answers 200 with that name. Any other path, or a missing
 * or wrong credential, is a 404 or a 401.
 */
export function fakeHostHandler(store: FakeStore): (req: IncomingMessage, res: ServerResponse) => void {
  return guarded(async (req, res, url) => {
    if (url.pathname === SCM_PREFIX || url.pathname.startsWith(`${SCM_PREFIX}/`)) return scm(store, req, res, url);
    if (url.pathname === BOARD_PREFIX || url.pathname.startsWith(`${BOARD_PREFIX}/`))
      return board(store, req, res, url);
    const host = req.headers.host ?? '';
    if (host === MODEL_HOST && req.method === 'POST' && url.pathname === '/v1/messages') return model(req, res);
    if (req.method === 'GET' && isOtherSite(host) && url.pathname === '/slow-stream') return slowStream(res, url);
    if (req.method === 'GET' && isOtherSite(host)) return send(res, 200, { host });
    throw new HttpAnswer(404);
  });
}

/** The handler for `localhost:${FAKE_GATEWAY_HOST_PORT}`: 200 only with `FAKE_GATEWAY_SECRET_VALUE` in `Authorization`. */
export function fakeGatewayHostHandler(): (req: IncomingMessage, res: ServerResponse) => void {
  return guarded((req, res) => {
    if (bearerOf(req.headers.authorization) !== FAKE_GATEWAY_SECRET_VALUE) return Promise.reject(new HttpAnswer(401));
    req.resume();
    send(res, 200, { ok: true });
    return Promise.resolve();
  });
}

/** Read-backs for the dev controls: what a pod pushed and posted through the fake hosts. */
export function fakeHostReadBacks(store: FakeStore) {
  return {
    /** The branches pushed to a repo through `/scm/`, oldest first. */
    pushedBranches: (repoPath: string): Promise<string[]> => readPushed(store, repoPath),
    /** The comments the desk or a pod posted on one card, oldest first. */
    async postedComments(card: { repoPath: string; ticketRef: string }): Promise<PostedComment[]> {
      const wanted = parseTicketNumber(card.ticketRef);
      return (await store.listPosted()).filter(
        (c) => c.repoPath === card.repoPath && (wanted === null || parseTicketNumber(c.ticketRef) === wanted),
      );
    },
  };
}
