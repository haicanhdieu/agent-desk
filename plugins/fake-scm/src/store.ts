import { createHash, randomUUID } from 'node:crypto';
import { appendFile, mkdir, readFile, readdir, readlink, rename, rm, stat, symlink, writeFile } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import { z } from 'zod';
import {
  PluginError,
  PrStateSchema,
  SKILL_STORE_FOLDER,
  WebhookSkipReasonSchema,
  type PluginErrorCode,
  type WebhookSkipReason,
} from '@agentdesk/plugin-sdk';

export const FAKE_REPOS = ['dev/demo', 'dev/demo-2', 'dev/demo-3'];
export const FAKE_BOT = 'agentdesk[bot]';
/** Key style tickets are shown as `FB-<n>`. */
export const FAKE_KEY_PREFIX = 'FB';

export const RefStyle = z.enum(['hash', 'key']);
export type RefStyle = z.infer<typeof RefStyle>;

const StoredTicket = z.object({
  repoPath: z.string(),
  number: z.number().int(),
  kind: z.enum(['issue', 'pr']),
  title: z.string(),
  labels: z.array(z.object({ name: z.string(), color: z.string() })),
  /** On a PR: the issues it closes. On an issue: the PRs linked to it. */
  linked: z.array(z.number().int()).optional(),
  /** Live state of a PR; unset = unknown. */
  prState: PrStateSchema.optional(),
  /** `hash` is shown as `#12`, `key` as `FB-12`. */
  refStyle: RefStyle.default('hash'),
});
export type StoredTicket = z.input<typeof StoredTicket>;
type ParsedTicket = z.output<typeof StoredTicket>;
const TicketsFile = z.object({ tickets: z.array(StoredTicket) });

export const MemberKind = z.enum(['user', 'bot', 'app', 'ghost']);
export type MemberKind = z.infer<typeof MemberKind>;
const Member = z.object({
  providerUserId: z.string().min(1),
  login: z.string(),
  displayName: z.string(),
  kind: MemberKind,
});
export type Member = z.infer<typeof Member>;
const MembersFile = z.object({ members: z.array(Member) });

/** The roster a fresh state dir starts with: two people and a bot. */
const DEFAULT_MEMBERS: Member[] = [
  { providerUserId: 'fake-user-1', login: 'e2e-1', displayName: 'E2E One', kind: 'user' },
  { providerUserId: 'fake-user-2', login: 'e2e-2', displayName: 'E2E Two', kind: 'user' },
  { providerUserId: 'fake-bot-1', login: FAKE_BOT, displayName: 'Agent Desk', kind: 'bot' },
];

export const DirectoryFailure = z.enum(['reauth', 'unavailable']);
export type DirectoryFailure = z.infer<typeof DirectoryFailure>;

const StoredComment = z.object({
  id: z.string(),
  repoPath: z.string(),
  ticketRef: z.string(),
  body: z.string(),
  author: z.string(),
  /** The author's provider user id; a comment without one has an event without `authorId`. */
  authorId: z.string().optional(),
  /** Only a `user` author carries an `authorId` into an event. */
  authorKind: MemberKind.default('user'),
  /** Whether the author may command the desk (the plugin's `authorTrusted`). */
  trusted: z.boolean().default(true),
  createdAt: z.string(),
});
export type StoredComment = z.output<typeof StoredComment>;
const PostedComment = z.object({
  id: z.string(),
  repoPath: z.string(),
  ticketRef: z.string(),
  body: z.string(),
  at: z.string(),
});
export type PostedComment = z.infer<typeof PostedComment>;

/** One workspace-token mint: which connection asked and which identity it carried (a test probe). */
const Mint = z.object({ connectionId: z.string(), identity: z.string() });
export type Mint = z.infer<typeof Mint>;
export type NewComment = Omit<z.input<typeof StoredComment>, 'id' | 'createdAt'>;

const StoredChangeRequest = z.object({
  id: z.string(),
  repoPath: z.string(),
  sourceBranch: z.string(),
  targetBranch: z.string(),
  title: z.string(),
  message: z.string(),
  /** Absent on a line written before the fake host recorded it. */
  createdAt: z.string().optional(),
  author: z.string().optional(),
});
export type StoredChangeRequest = z.infer<typeof StoredChangeRequest>;

const SKILL_NAME = /^[a-z0-9-]+$/;
// The folders an agent CLI loads skills from, as the GitHub plugin trusts them: a longer link chain is a loop.
const MAX_SYMLINK_HOPS = 5;
/** A skill folder is the shared store or any folder named `skills`; the host's own folder names are not repeated here. */
const isSkillFolder = (folder: string): boolean =>
  folder === SKILL_STORE_FOLDER || folder.split('/').at(-1) === 'skills';
const SEGMENT = /^[A-Za-z0-9._-]+$/;

/** A path segment or name that is not safe to put in a file path: the plugin's one error for it. */
function notFound(): PluginError {
  return new PluginError('not_found');
}

function safeSegments(path: string): string[] {
  const parts = path.split('/');
  if (parts.some((p) => !SEGMENT.test(p) || p === '.' || p === '..')) throw notFound();
  return parts;
}

export const sha1 = (s: string): string => createHash('sha1').update(s).digest('hex');

const REF = /^(?:#|FB-)?([1-9]\d{0,9})$/;

/** A ticket number from `12`, `#12` or `FB-12`; anything else is null. */
export function parseTicketNumber(ref: string): number | null {
  const m = REF.exec(ref);
  return m?.[1] ? Number(m[1]) : null;
}

export function formatTicketRef(t: { number: number; refStyle: RefStyle }): string {
  return t.refStyle === 'key' ? `${FAKE_KEY_PREFIX}-${t.number}` : `#${t.number}`;
}

/**
 * File-backed state shared by the api and worker processes. Logs are append-only (a single O_APPEND write per line);
 * whole-file documents are written to a unique temp file and renamed into place, so readers never see partial data.
 */
/** The last queued write per file in this process (see `addTicket`). */
const ticketWrites = new Map<string, Promise<void>>();

const StoredHook = z.object({ path: z.string(), url: z.string() });

export const StoredManagedHook = z.object({ id: z.string(), path: z.string(), url: z.string(), token: z.string() });
export type StoredManagedHook = z.infer<typeof StoredManagedHook>;
export const MANAGED_OPS = ['create', 'remove', 'list'] as const;
export type ManagedOp = (typeof MANAGED_OPS)[number];
/** What a scripted managed-webhook failure throws: a plugin error code, or `webhook_unreachable` (create only in Trello). */
export const ManagedFailure = z.enum([
  'reauth',
  'unavailable',
  'rate_limited',
  'not_found',
  'conflict',
  'webhook_unreachable',
]);
export type ManagedFailure = z.infer<typeof ManagedFailure>;

const FAILURE_CODES = ['reauth', 'unavailable', 'rate_limited', 'not_found', 'conflict', 'bad_signature'] as const;

export type FakeWebhookOutcome =
  | { kind: 'registered' }
  | { kind: 'failed'; code: PluginErrorCode }
  | { kind: 'skipped'; reason: WebhookSkipReason; scope: 'target' | 'connection' }
  | { kind: 'rate_limited'; seconds: number };

/** Parses `registered | failed:<code> | skipped:<reason>[:connection] | rate_limited:<seconds>`; anything else throws. */
export function parseWebhookOutcome(marker: string): FakeWebhookOutcome {
  const [kind, a, b, ...rest] = marker.split(':');
  if (rest.length === 0) {
    if (kind === 'registered' && a === undefined) return { kind: 'registered' };
    const code = FAILURE_CODES.find((c) => c === a);
    if (kind === 'failed' && b === undefined && code) return { kind: 'failed', code };
    const reason = WebhookSkipReasonSchema.safeParse(a);
    if (kind === 'skipped' && reason.success && (b === undefined || b === 'connection')) {
      return { kind: 'skipped', reason: reason.data, scope: b === 'connection' ? 'connection' : 'target' };
    }
    if (kind === 'rate_limited' && b === undefined && a !== undefined && /^[0-9]+$/.test(a) && Number(a) > 0) {
      return { kind: 'rate_limited', seconds: Number(a) };
    }
  }
  throw new Error('unknown webhook outcome');
}

export class FakeStore {
  constructor(
    readonly dir: string,
    private readonly now: () => Date = () => new Date(),
  ) {}

  private path(...p: string[]): string {
    return join(this.dir, ...p);
  }

  private async atomicWrite(file: string, data: string): Promise<void> {
    await mkdir(dirname(file), { recursive: true });
    const tmp = `${file}.${process.pid}.${randomUUID()}.tmp`;
    await writeFile(tmp, data, 'utf8');
    await rename(tmp, file);
  }

  private async readOrNull(file: string): Promise<string | null> {
    try {
      return await readFile(file, 'utf8');
    } catch (e) {
      if (e instanceof Error && 'code' in e && e.code === 'ENOENT') return null;
      throw e;
    }
  }

  private async appendLine(file: string, value: unknown): Promise<void> {
    await mkdir(dirname(file), { recursive: true });
    await appendFile(file, `${JSON.stringify(value)}\n`, 'utf8');
  }

  private async readLines<T>(file: string, schema: z.ZodType<T>): Promise<T[]> {
    const raw = await this.readOrNull(file);
    if (!raw) return [];
    const out: T[] = [];
    for (const line of raw.split('\n')) {
      if (!line.trim()) continue;
      let json: unknown;
      try {
        json = JSON.parse(line);
      } catch {
        continue; // torn trailing line from a concurrent writer; it is re-read on the next poll
      }
      const parsed = schema.safeParse(json);
      if (parsed.success) out.push(parsed.data);
    }
    return out;
  }

  // ---- tickets

  async listTickets(): Promise<ParsedTicket[]> {
    const raw = await this.readOrNull(this.path('tickets.json'));
    if (!raw) return [];
    return TicketsFile.parse(JSON.parse(raw)).tickets;
  }

  /**
   * Read-modify-write of the whole tickets.json: adds are queued per file in this process, so concurrent adds (the
   * parallel e2e tests) cannot overwrite each other. Writes from another process are not serialised here.
   */
  async addTicket(t: StoredTicket): Promise<void> {
    const file = this.path('tickets.json');
    const stored = StoredTicket.parse(t);
    const previous = ticketWrites.get(file) ?? Promise.resolve();
    const next = previous.then(async () => {
      const all = (await this.listTickets()).filter(
        (x) => !(x.repoPath === stored.repoPath && x.number === stored.number),
      );
      await this.atomicWrite(file, JSON.stringify({ tickets: [...all, stored] }, null, 2));
    });
    ticketWrites.set(
      file,
      next.catch(() => undefined),
    );
    return next;
  }

  async getTicket(repoPath: string, number: number): Promise<ParsedTicket | undefined> {
    return (await this.listTickets()).find((t) => t.repoPath === repoPath && t.number === number);
  }

  /** The ref a ticket is shown with: the stored ticket's style, else `#N`; a ref that is no number stays as given. */
  async canonicalRef(repoPath: string, ref: string): Promise<string> {
    const n = parseTicketNumber(ref);
    if (n === null) return ref;
    const t = await this.getTicket(repoPath, n);
    return t ? formatTicketRef(t) : `#${n}`;
  }

  // ---- comments

  async listComments(): Promise<StoredComment[]> {
    return this.readLines(this.path('comments.jsonl'), StoredComment);
  }

  /** Appends a comment; `createdAt` is strictly increasing so a `since` cursor never skips a same-millisecond comment. */
  async addComment(c: NewComment): Promise<StoredComment> {
    const existing = await this.listComments();
    const last = existing.reduce((m, x) => Math.max(m, Date.parse(x.createdAt)), 0);
    const at = Math.max(this.now().getTime(), last + 1);
    const comment: StoredComment = {
      trusted: true,
      ...c,
      authorKind: c.authorKind ?? 'user',
      id: randomUUID(),
      createdAt: new Date(at).toISOString(),
    };
    await this.appendLine(this.path('comments.jsonl'), comment);
    return comment;
  }

  /** Records a comment posted by the desk (posted.jsonl) and makes it visible on the board like any other comment. */
  async postBotComment(repoPath: string, ticketRef: string, body: string): Promise<string> {
    const c = await this.addComment({ repoPath, ticketRef, body, author: FAKE_BOT, trusted: true });
    await this.appendLine(this.path('posted.jsonl'), {
      id: c.id,
      repoPath,
      ticketRef,
      body,
      at: c.createdAt,
    });
    return c.id;
  }

  /** Comments the desk itself posted (posted.jsonl), oldest first. */
  async listPosted(): Promise<PostedComment[]> {
    return this.readLines(this.path('posted.jsonl'), PostedComment);
  }

  /** The mint log: every `mintWorkspaceToken` call, oldest first, so tests can assert which identity minted. */
  async mints(): Promise<Mint[]> {
    return this.readLines(this.path('mints.jsonl'), Mint);
  }

  async recordMint(mint: Mint): Promise<void> {
    await this.appendLine(this.path('mints.jsonl'), mint);
  }

  // ---- revoked connection credentials, one marker file per external id

  private revokedFile(externalId: string): string {
    return this.path('revoked', encodeURIComponent(externalId).replace(/\./g, '%2E'));
  }

  async setRevoked(externalId: string, revoked: boolean): Promise<void> {
    if (revoked) await this.atomicWrite(this.revokedFile(externalId), '1');
    else await rm(this.revokedFile(externalId), { force: true });
  }

  async isRevoked(externalId: string): Promise<boolean> {
    return (await this.readOrNull(this.revokedFile(externalId))) !== null;
  }

  // ---- accounts an App that sends nobody back is installed on, one file per App id

  private installsFile(appId: string): string {
    return this.path('app-installs', `${encodeURIComponent(appId).replace(/\./g, '%2E')}.jsonl`);
  }

  async recordAppInstall(appId: string, account: number): Promise<void> {
    await this.appendLine(this.installsFile(appId), account);
  }

  /** The account numbers the App is installed on, each once, in the order they were added. */
  async appInstalls(appId: string): Promise<number[]> {
    return [...new Set(await this.readLines(this.installsFile(appId), z.number().int().positive()))];
  }

  // ---- installs an App's member asked for and no owner approved yet, one file per App id

  private requestsFile(appId: string): string {
    return this.path('app-requests', `${encodeURIComponent(appId).replace(/\./g, '%2E')}.jsonl`);
  }

  async recordAppRequest(appId: string, account: number): Promise<void> {
    await this.appendLine(this.requestsFile(appId), account);
  }

  async appRequests(appId: string): Promise<number[]> {
    return this.readLines(this.requestsFile(appId), z.number().int().positive());
  }

  private hooksFile(externalId: string): string {
    return this.path('hooks', `${encodeURIComponent(externalId).replace(/\./g, '%2E')}.jsonl`);
  }

  private outcomeFile(externalId: string, path: string | null): string {
    const name = path === null ? 'all' : `path-${encodeURIComponent(path).replace(/\./g, '%2E')}`;
    return this.path('webhook-outcome', encodeURIComponent(externalId).replace(/\./g, '%2E'), name);
  }

  /** The hooks the fake provider holds for a connection, oldest first. */
  async hooks(externalId: string): Promise<{ path: string; url: string }[]> {
    const raw = await this.readOrNull(this.hooksFile(externalId));
    if (raw === null) return [];
    return raw
      .split('\n')
      .filter((l) => l !== '')
      .map((l) => StoredHook.parse(JSON.parse(l)));
  }

  /** Records a delivery hook; the same url on the same path is kept once. */
  async recordHook(i: { externalId: string; path: string; url: string }): Promise<'created' | 'exists'> {
    // Queued per hooks file in this process, so two concurrent saves cannot both append the same hook.
    const file = this.hooksFile(i.externalId);
    const previous = ticketWrites.get(file) ?? Promise.resolve();
    const next = previous.then(async (): Promise<'created' | 'exists'> => {
      const existing = await this.hooks(i.externalId);
      if (existing.some((h) => h.path === i.path && h.url === i.url)) return 'exists';
      await this.appendLine(file, { path: i.path, url: i.url });
      return 'created';
    });
    ticketWrites.set(
      file,
      next.then(
        () => undefined,
        () => undefined,
      ),
    );
    return next;
  }

  /** Scripts what the next registrations do: for one path, or (no `path`) for the whole connection. */
  async setWebhookOutcome(externalId: string, o: { path?: string; outcome: string }): Promise<void> {
    parseWebhookOutcome(o.outcome);
    await this.atomicWrite(this.outcomeFile(externalId, o.path ?? null), o.outcome);
  }

  /** The scripted outcome for a path: its own marker, else the connection's, else registered. */
  async webhookOutcome(externalId: string, path: string): Promise<FakeWebhookOutcome> {
    const marker =
      (await this.readOrNull(this.outcomeFile(externalId, path))) ??
      (await this.readOrNull(this.outcomeFile(externalId, null)));
    return marker === null ? { kind: 'registered' } : parseWebhookOutcome(marker);
  }

  private managedHooksFile(externalId: string): string {
    return this.path('managed-hooks', `${encodeURIComponent(externalId).replace(/\./g, '%2E')}.json`);
  }

  private managedFailureFile(externalId: string, op: ManagedOp): string {
    return this.path('managed-failure', encodeURIComponent(externalId).replace(/\./g, '%2E'), op);
  }

  /** The managed webhooks recorded for a connection, oldest first. `token` is the hash of the creating credential. */
  async managedHooks(externalId: string): Promise<StoredManagedHook[]> {
    const raw = await this.readOrNull(this.managedHooksFile(externalId));
    return raw === null ? [] : z.array(StoredManagedHook).parse(JSON.parse(raw));
  }

  /** Runs `change` over the connection's managed hooks, queued per file so two concurrent calls cannot lose a write. */
  private async changeManagedHooks<T>(
    externalId: string,
    change: (hooks: StoredManagedHook[]) => { hooks: StoredManagedHook[]; result: T },
  ): Promise<T> {
    const file = this.managedHooksFile(externalId);
    const previous = ticketWrites.get(file) ?? Promise.resolve();
    const next = previous.then(async () => {
      const { hooks, result } = change(await this.managedHooks(externalId));
      await this.atomicWrite(file, JSON.stringify(hooks));
      return result;
    });
    ticketWrites.set(
      file,
      next.then(
        () => undefined,
        () => undefined,
      ),
    );
    return next;
  }

  /** Records a managed hook for the token; the same url, path and token gives the same id and no second hook. */
  createManagedHook(i: { externalId: string; token: string; path: string; url: string }): Promise<{ id: string }> {
    const id = sha1(`${i.externalId}\n${i.token}\n${i.url}\n${i.path}`).slice(0, 24);
    return this.changeManagedHooks(i.externalId, (hooks) => {
      if (hooks.some((h) => h.id === id)) return { hooks, result: { id } };
      return { hooks: [...hooks, { id, path: i.path, url: i.url, token: i.token }], result: { id } };
    });
  }

  /** Removes the hook; with a `token` only that token's hook (a hook is invisible to another token). False when absent. */
  removeManagedHook(i: { externalId: string; id: string; token?: string }): Promise<boolean> {
    return this.changeManagedHooks(i.externalId, (hooks) => {
      const kept = hooks.filter((h) => !(h.id === i.id && (i.token === undefined || h.token === i.token)));
      return { hooks: kept, result: kept.length !== hooks.length };
    });
  }

  /** Scripts every later `op` on the connection's managed hooks to throw `failure`; null clears it. */
  async setManagedFailure(externalId: string, op: ManagedOp, failure: ManagedFailure | null): Promise<void> {
    const file = this.managedFailureFile(externalId, op);
    if (failure === null) {
      await rm(file, { force: true });
      return;
    }
    ManagedFailure.parse(failure);
    await this.atomicWrite(file, failure);
  }

  async managedFailure(externalId: string, op: ManagedOp): Promise<ManagedFailure | null> {
    const raw = await this.readOrNull(this.managedFailureFile(externalId, op));
    return raw === null ? null : ManagedFailure.parse(raw);
  }

  /** Board and code calls on a revoked connection fail like a provider that rejected the credential. */
  async assertActive(externalId: string): Promise<void> {
    if (await this.isRevoked(externalId)) throw new PluginError('reauth');
  }

  // ---- members (the directory's roster) and its forced-failure switch

  async listMembers(): Promise<Member[]> {
    const raw = await this.readOrNull(this.path('members.json'));
    return raw ? MembersFile.parse(JSON.parse(raw)).members : DEFAULT_MEMBERS;
  }

  async setMembers(members: Member[]): Promise<void> {
    await this.atomicWrite(
      this.path('members.json'),
      JSON.stringify({ members: MembersFile.parse({ members }).members }),
    );
  }

  /** Makes every directory call fail like a provider that refused the credential (`reauth`) or was down. */
  async setDirectoryFailure(failure: DirectoryFailure | null): Promise<void> {
    const file = this.path('directory-failure');
    if (failure) await this.atomicWrite(file, DirectoryFailure.parse(failure));
    else await rm(file, { force: true });
  }

  async directoryFailure(): Promise<DirectoryFailure | null> {
    const parsed = DirectoryFailure.safeParse((await this.readOrNull(this.path('directory-failure')))?.trim());
    return parsed.success ? parsed.data : null;
  }

  // ---- repo files (repo-files/<repo>/<path>), so tests and dev can seed e.g. .claude/settings.json

  private repoFile(repoPath: string, path: string): string {
    return this.path('repo-files', ...safeSegments(repoPath), ...safeSegments(path));
  }

  /** The file's text, or null when it does not exist. A directory is unreadable. */
  async readRepoFile(repoPath: string, path: string): Promise<string | null> {
    const file = this.repoFile(repoPath, path);
    try {
      return await this.readOrNull(file);
    } catch (e) {
      if (e instanceof Error && 'code' in e && e.code === 'EISDIR') {
        throw new PluginError('unavailable', { reason: 'repo_file_unreadable' });
      }
      throw e;
    }
  }

  async writeRepoFile(repoPath: string, path: string, body: string): Promise<void> {
    await this.atomicWrite(this.repoFile(repoPath, path), body);
  }

  // ---- skills (skills/<repo>/<folder>/<name>.md, where folder is e.g. .claude/skills)

  /** The real file of a skill and the real folder holding it (both once links are followed), or null. */
  private async skillFile(
    repoPath: string,
    folder: string,
    name: string,
  ): Promise<{ file: string; folder: string } | null> {
    if (!SKILL_NAME.test(name)) throw notFound();
    const realFolder = await this.resolveLinks(repoPath, folder);
    if (realFolder === null) return null;
    const rel = `${realFolder}/${name}.md`;
    const real = await this.resolveLinks(repoPath, rel);
    // A SKILL file that is a link is followed only to a skill file of the same name in a skill folder.
    const trusted =
      real === rel ||
      (real !== null && real.endsWith(`/${name}.md`) && isSkillFolder(real.slice(0, -`/${name}.md`.length)));
    if (real === null || !trusted) return null;
    return {
      file: this.path('skills', ...safeSegments(repoPath), ...safeSegments(real)),
      folder: real.split('/').slice(0, -1).join('/'),
    };
  }

  /**
   * Where `path` (relative to the repo) really is once its links are followed, as the GitHub plugin does: link
   * targets are relative to the folder holding the link, and an absolute target, one that climbs out of the repo, one
   * that resolves to the repo root, or a chain longer than MAX_SYMLINK_HOPS gives null. A link on any
   * segment but the last is broken too: the contents API does not look through a linked parent folder.
   */
  private async resolveLinks(repoPath: string, path: string): Promise<string | null> {
    const root = this.path('skills', ...safeSegments(repoPath));
    let pending = safeSegments(path);
    let done: string[] = [];
    let hops = 0;
    while (pending.length > 0) {
      const [seg, ...rest] = pending;
      if (seg === undefined) break;
      const here = [...done, seg];
      let target: string | null = null;
      try {
        target = await readlink(join(root, ...here));
      } catch (e) {
        const code = e instanceof Error && 'code' in e ? e.code : undefined;
        if (code !== 'EINVAL' && code !== 'ENOENT' && code !== 'ENOTDIR') throw e;
      }
      if (target === null) {
        done = here; // not a link (or not there yet)
        pending = rest;
        continue;
      }
      if (rest.length > 0) return null; // a linked parent folder: the contents API 404s on it
      if (++hops > MAX_SYMLINK_HOPS || target.startsWith('/')) return null;
      const next = [...done];
      for (const s of target.split('/')) {
        if (s === '' || s === '.') continue;
        if (s === '..') {
          if (next.pop() === undefined) return null;
        } else if (SEGMENT.test(s)) next.push(s);
        else return null;
      }
      done = [];
      pending = next;
    }
    return done.length === 0 ? null : done.join('/');
  }

  /** Makes `path` (relative to the repo) a symlink to `target`, written as the contents API reports it. */
  async linkSkillPath(repoPath: string, path: string, target: string): Promise<void> {
    const file = this.path('skills', ...safeSegments(repoPath), ...safeSegments(path));
    await mkdir(dirname(file), { recursive: true });
    await rm(file, { force: true });
    await symlink(target, file);
  }

  /** What is at `path`: nothing, a symlink to exactly `target`, or something else (a file, a folder, another link). */
  async linkState(repoPath: string, path: string, target: string): Promise<'linked' | 'missing' | 'conflict'> {
    const file = this.path('skills', ...safeSegments(repoPath), ...safeSegments(path));
    try {
      return (await readlink(file)) === target ? 'linked' : 'conflict';
    } catch (e) {
      const code = e instanceof Error && 'code' in e ? e.code : undefined;
      if (code === 'ENOENT' || code === 'ENOTDIR') return 'missing';
      if (code === 'EINVAL') return 'conflict'; // exists, and is not a link
      throw e;
    }
  }

  /** Removes the symlink at `path` only when it points to exactly `target`; anything else there is left alone. */
  async unlinkSkillPath(repoPath: string, path: string, target: string): Promise<boolean> {
    if ((await this.linkState(repoPath, path, target)) !== 'linked') return false;
    await rm(this.path('skills', ...safeSegments(repoPath), ...safeSegments(path)), { force: true });
    return true;
  }

  async readSkillFile(
    repoPath: string,
    folder: string,
    name: string,
  ): Promise<{ body: string; sha: string; mtime: string; folder: string } | null> {
    const found = await this.skillFile(repoPath, folder, name);
    if (found === null) return null;
    const body = await this.readOrNull(found.file);
    if (body === null) return null;
    return { body, sha: sha1(body), mtime: (await stat(found.file)).mtime.toISOString(), folder: found.folder };
  }

  async writeSkillFile(repoPath: string, folder: string, name: string, body: string): Promise<string> {
    // A link that leaves the repo, loops or reaches another file is not this skill: not found, as on GitHub.
    const found = await this.skillFile(repoPath, folder, name);
    if (found === null) throw new PluginError('not_found', { reason: 'skill_not_found' });
    await this.atomicWrite(found.file, body);
    return sha1(body);
  }

  async deleteSkillFile(repoPath: string, folder: string, name: string): Promise<boolean> {
    const found = await this.skillFile(repoPath, folder, name);
    if (found === null || (await this.readOrNull(found.file)) === null) return false;
    await rm(found.file, { force: true });
    return true;
  }

  // ---- protected default branch and change requests (a protected repo takes skill changes as change requests)

  private protectedFile(repoPath: string): string {
    return this.path('protected-branches', ...safeSegments(repoPath));
  }

  async setBranchProtected(repoPath: string, isProtected: boolean): Promise<void> {
    if (isProtected) await this.atomicWrite(this.protectedFile(repoPath), '1');
    else await rm(this.protectedFile(repoPath), { force: true });
  }

  async isBranchProtected(repoPath: string): Promise<boolean> {
    return (await this.readOrNull(this.protectedFile(repoPath))) !== null;
  }

  /**
   * Records a pending change request and returns its id. The live skill files are not touched. Creates are queued per
   * file in this process, so concurrent ones cannot take the same id (as in `addTicket`).
   */
  async addChangeRequest(cr: Omit<StoredChangeRequest, 'id' | 'createdAt'>): Promise<string> {
    const file = this.path('change-requests.jsonl');
    const previous = ticketWrites.get(file) ?? Promise.resolve();
    const next = previous.then(async () => {
      const id = String((await this.readLines(file, StoredChangeRequest)).length + 1);
      await this.appendLine(file, { ...cr, id, createdAt: this.now().toISOString() });
      return id;
    });
    ticketWrites.set(
      file,
      next.then(
        () => undefined,
        () => undefined,
      ),
    );
    return next;
  }

  async listChangeRequests(): Promise<StoredChangeRequest[]> {
    return this.readLines(this.path('change-requests.jsonl'), StoredChangeRequest);
  }

  /** Replaces the description of one change request. */
  async setChangeRequestMessage(id: string, message: string): Promise<void> {
    const all = await this.listChangeRequests();
    const lines = all.map((c) => `${JSON.stringify(c.id === id ? { ...c, message } : c)}\n`);
    await this.atomicWrite(this.path('change-requests.jsonl'), lines.join(''));
  }

  /** The change request opened for `branch` in a repo, if any. */
  async findChangeRequest(repoPath: string, branch: string): Promise<StoredChangeRequest | null> {
    const all = await this.listChangeRequests();
    return all.find((c) => c.repoPath === repoPath && c.sourceBranch === branch) ?? null;
  }

  async listSkillNames(repoPath: string, folder: string): Promise<string[]> {
    const real = await this.resolveLinks(repoPath, folder);
    if (real === null) return [];
    const dir = this.path('skills', ...safeSegments(repoPath), ...safeSegments(real));
    try {
      return (await readdir(dir))
        .filter((f) => f.endsWith('.md'))
        .map((f) => f.slice(0, -3))
        .sort();
    } catch (e) {
      if (e instanceof Error && 'code' in e && (e.code === 'ENOENT' || e.code === 'ENOTDIR')) return [];
      throw e;
    }
  }
}
