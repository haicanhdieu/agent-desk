import { createHash, randomUUID } from 'node:crypto';
import { appendFile, mkdir, readFile, readdir, readlink, rename, rm, stat, symlink, writeFile } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import { PrState, skillFolders } from '@agentdesk/contracts';
import { z } from 'zod';
import type { Clock } from '../../clock';
import { systemClock } from '../../clock';
import { RepoFileError, SkillNotFoundError } from '../types';

export const FAKE_REPOS = ['dev/demo', 'dev/demo-2', 'dev/demo-3'];
export const FAKE_BOT = 'agentdesk[bot]';

const StoredTicket = z.object({
  repoPath: z.string(),
  number: z.number().int(),
  kind: z.enum(['issue', 'pr']),
  title: z.string(),
  labels: z.array(z.object({ name: z.string(), color: z.string() })),
  /** On a PR: the issues it closes. On an issue: the PRs linked to it. */
  linked: z.array(z.number().int()).optional(),
  /** Live state of a PR; unset = unknown. */
  prState: z.enum(PrState.options).optional(),
});
export type StoredTicket = z.infer<typeof StoredTicket>;
const TicketsFile = z.object({ tickets: z.array(StoredTicket) });

const StoredComment = z.object({
  id: z.string(),
  repoPath: z.string(),
  ticketRef: z.string(),
  body: z.string(),
  author: z.string(),
  authorAssociation: z.string(),
  createdAt: z.string(),
});
export type StoredComment = z.infer<typeof StoredComment>;
const PostedComment = z.object({
  id: z.string(),
  repoPath: z.string(),
  ticketRef: z.string(),
  body: z.string(),
  at: z.string(),
});
export type PostedComment = z.infer<typeof PostedComment>;
export type NewComment = Omit<StoredComment, 'id' | 'createdAt'>;

const StoredChangeRequest = z.object({
  id: z.string(),
  repoPath: z.string(),
  sourceBranch: z.string(),
  targetBranch: z.string(),
  title: z.string(),
  message: z.string(),
});
export type StoredChangeRequest = z.infer<typeof StoredChangeRequest>;

const SKILL_NAME = /^[a-z0-9-]+$/;
// Same limit and trust folders as the GitHub adapter (MAX_SYMLINK_HOPS and KNOWN_SKILL_FOLDERS in
// adapters/github/codehost.ts): a longer link chain is a loop. Keep the two in step.
const MAX_SYMLINK_HOPS = 5;
const KNOWN_SKILL_FOLDERS: readonly string[] = [
  ...new Set([...skillFolders('claude'), ...skillFolders('codex'), ...skillFolders('opencode')]),
];
const SEGMENT = /^[A-Za-z0-9._-]+$/;
function safeSegments(path: string): string[] {
  const parts = path.split('/');
  if (parts.some((p) => !SEGMENT.test(p) || p === '.' || p === '..'))
    throw new Error(`invalid path segment in "${path}"`);
  return parts;
}

export const sha1 = (s: string): string => createHash('sha1').update(s).digest('hex');

/**
 * File-backed state shared by the api and worker processes. Logs are append-only (a single O_APPEND write per line);
 * whole-file documents are written to a unique temp file and renamed into place, so readers never see partial data.
 */
/** The last queued tickets.json write per file in this process (see `addTicket`). */
const ticketWrites = new Map<string, Promise<void>>();

export class FakeStore {
  constructor(
    readonly dir: string,
    private readonly clock: Clock = systemClock,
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

  async listTickets(): Promise<StoredTicket[]> {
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
    const previous = ticketWrites.get(file) ?? Promise.resolve();
    const next = previous.then(async () => {
      const all = (await this.listTickets()).filter((x) => !(x.repoPath === t.repoPath && x.number === t.number));
      await this.atomicWrite(file, JSON.stringify({ tickets: [...all, t] }, null, 2));
    });
    ticketWrites.set(
      file,
      next.catch(() => undefined),
    );
    return next;
  }

  async getTicket(repoPath: string, number: number): Promise<StoredTicket | undefined> {
    return (await this.listTickets()).find((t) => t.repoPath === repoPath && t.number === number);
  }

  // ---- comments

  async listComments(): Promise<StoredComment[]> {
    return this.readLines(this.path('comments.jsonl'), StoredComment);
  }

  /** Appends a comment; `createdAt` is strictly increasing so a `since` cursor never skips a same-millisecond comment. */
  async addComment(c: NewComment): Promise<StoredComment> {
    const existing = await this.listComments();
    const last = existing.reduce((m, x) => Math.max(m, Date.parse(x.createdAt)), 0);
    const at = Math.max(this.clock.now().getTime(), last + 1);
    const comment: StoredComment = { ...c, id: randomUUID(), createdAt: new Date(at).toISOString() };
    await this.appendLine(this.path('comments.jsonl'), comment);
    return comment;
  }

  /** Records a comment posted by the desk (posted.jsonl) and makes it visible on the board like any other comment. */
  async postBotComment(repoPath: string, ticketRef: string, body: string): Promise<string> {
    const c = await this.addComment({ repoPath, ticketRef, body, author: FAKE_BOT, authorAssociation: 'OWNER' });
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

  // ---- repo files (repo-files/<repo>/<path>), so tests and dev can seed e.g. .claude/settings.json

  private repoFile(repoPath: string, path: string): string {
    return this.path('repo-files', ...safeSegments(repoPath), ...safeSegments(path));
  }

  /** The file's text, or null when it does not exist. A directory is a `RepoFileError`. */
  async readRepoFile(repoPath: string, path: string): Promise<string | null> {
    const file = this.repoFile(repoPath, path);
    try {
      return await this.readOrNull(file);
    } catch (e) {
      if (e instanceof Error && 'code' in e && e.code === 'EISDIR') throw new RepoFileError('path is a directory');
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
    if (!SKILL_NAME.test(name)) throw new Error(`invalid skill name "${name}"`);
    const realFolder = await this.resolveLinks(repoPath, folder);
    if (realFolder === null) return null;
    const rel = `${realFolder}/${name}.md`;
    const real = await this.resolveLinks(repoPath, rel);
    // A SKILL file that is a link is followed only to a skill file of the same name in a skill folder.
    const trusted = real === rel || (real !== null && KNOWN_SKILL_FOLDERS.some((r) => real === `${r}/${name}.md`));
    if (real === null || !trusted) return null;
    return {
      file: this.path('skills', ...safeSegments(repoPath), ...safeSegments(real)),
      folder: real.split('/').slice(0, -1).join('/'),
    };
  }

  /**
   * Where `path` (relative to the repo) really is once every symlink on it is followed, as the GitHub adapter does:
   * link targets are relative to the folder holding the link, and an absolute target, one that climbs out of the
   * repo, or a chain longer than MAX_SYMLINK_HOPS gives null.
   */
  /**
   * Where `path` (relative to the repo) really is once its links are followed, as the GitHub adapter does: link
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
    if (found === null) throw new SkillNotFoundError(name);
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

  /** Records a pending change request and returns its id. The live skill files are not touched. */
  async addChangeRequest(cr: Omit<StoredChangeRequest, 'id'>): Promise<string> {
    const file = this.path('change-requests.jsonl');
    const id = String((await this.readLines(file, StoredChangeRequest)).length + 1);
    await this.appendLine(file, { ...cr, id });
    return id;
  }

  async listChangeRequests(): Promise<StoredChangeRequest[]> {
    return this.readLines(this.path('change-requests.jsonl'), StoredChangeRequest);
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
