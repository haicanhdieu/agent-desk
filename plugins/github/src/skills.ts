import { z } from 'zod';
import {
  PluginError,
  type CodePart,
  type ConnectionContext,
  type PluginDeps,
  type RepoTarget,
  type SkillChangeResult,
  type SkillLink,
  SKILL_STORE_FOLDER,
  isSkillLinkTarget,
  skillLinkTarget,
} from '@agentdesk/plugin-sdk';
import { splitRepoPath, type ApiResult, type GithubClient } from './client';

export type SkillStore = Pick<
  CodePart,
  'listSkills' | 'readSkill' | 'writeSkill' | 'deleteSkill' | 'listSkillLinks' | 'createSkillLinks'
>;

const SKILL_NAME = /^[a-z0-9-]+$/;
/** The folder searched when the host names none (the Claude agent's). */
const DEFAULT_SKILL_FOLDERS: readonly string[] = ['.claude/skills'];
/**
 * Every skill folder an agent kind loads. A SKILL.md link may only lead into one of these or the project's own. The
 * list repeats the contracts' agent table because a plugin may not import contracts.
 */
const KNOWN_SKILL_FOLDERS: readonly string[] = [
  SKILL_STORE_FOLDER,
  '.claude/skills',
  '.agents/skills',
  '.opencode/skills',
];
/** The folders agents load skills from: where the symlinks to the shared store live (the known folders but the store). */
const LINK_FOLDERS: readonly string[] = KNOWN_SKILL_FOLDERS.filter((f) => f !== SKILL_STORE_FOLDER);
/** What a link folder that is a symlink leads to: the shared store, somewhere else, or (null) it is a real folder. */
type FolderLink = 'store' | 'other' | null;
/** How a folder symlink reads for every skill: a link to the store is linked, any other is a taken path. */
const FOLDER_LINK_STATE = { store: 'linked', other: 'conflict' } as const;
/** The change request label for several links at once: safe in a branch name, and never a valid skill name. */
const MANY_LINKS = 'several_skills';
/** Links followed when reading a skill folder or SKILL.md; a longer chain is treated as a loop. */
const MAX_SYMLINK_HOPS = 5;
/** How many skills a list reads at once: enough to hide GitHub latency, few enough to stay clear of its rate limits. */
const LIST_SKILLS_CONCURRENCY = 8;
const SAFE_REF = /^[A-Za-z0-9._/+@-]+$/;
const ALREADY_EXISTS = /already exists/i;

export const REPO_FILE_SEGMENT = /^[A-Za-z0-9._-]+$/;

const DirEntries = z.array(z.object({ name: z.string(), type: z.string() }));
const SymlinkResponse = z.object({ type: z.literal('symlink'), target: z.string() });
export const FileResponse = z.object({ sha: z.string(), content: z.string(), encoding: z.string() });
const WriteResponse = z.object({ commit: z.object({ sha: z.string() }) });
const BranchResponse = z.object({ protected: z.boolean(), commit: z.object({ sha: z.string() }) });
const PullResponse = z.object({ number: z.number(), html_url: z.string() });
const ErrorBody = z.object({ message: z.string() });
// The Git Data API, which is how a commit gets a symlink (the contents API writes regular files only).
const RefResponse = z.object({ object: z.object({ sha: z.string() }) });
const GitCommitResponse = z.object({ tree: z.object({ sha: z.string() }) });
const ShaResponse = z.object({ sha: z.string() });

type SkillAction = 'create' | 'update' | 'delete' | 'link';
const VERB: Record<SkillAction, string> = { create: 'Create', update: 'Update', delete: 'Delete', link: 'Link' };

/** One path of a tree commit: a file or symlink to write, or a path to remove. */
type TreeChange = { path: string; content: string; mode: '100644' | '120000' } | { path: string; remove: true };

/** False for branch names that could be read as options or contain shell or ref-special characters. */
export function isSafeRef(ref: string): boolean {
  return !(
    !SAFE_REF.test(ref) ||
    ref.startsWith('-') ||
    ref.startsWith('/') ||
    ref.endsWith('/') ||
    ref.includes('//') ||
    ref.includes('..') ||
    ref.includes('@{') ||
    ref === '@' ||
    ref.endsWith('.lock')
  );
}

export function safeRef(ref: string): string {
  if (!isSafeRef(ref)) throw new PluginError('not_found');
  return ref;
}

/** A repo path as URL path segments, each encoded. */
export function pathSegments(path: string): string {
  return path.split('/').map(encodeURIComponent).join('/');
}

export function decodeFile(file: z.infer<typeof FileResponse>): string {
  return Buffer.from(file.content.replace(/\n/g, ''), 'base64').toString('utf8');
}

function assertSkillName(name: string): void {
  if (!SKILL_NAME.test(name)) throw new PluginError('not_found');
}

function skillPath(folder: string, name: string): string {
  assertSkillName(name);
  return `${folder}/${name}/SKILL.md`;
}

/** The `description:` line of a SKILL.md front matter, without quotes; '' when there is none. */
function skillDescription(body: string): string {
  const m = /^---\r?\n([\s\S]*?)\r?\n---/.exec(body);
  if (!m?.[1]) return '';
  const line = m[1].split(/\r?\n/).find((l) => l.startsWith('description:'));
  if (!line) return '';
  return line
    .slice('description:'.length)
    .trim()
    .replace(/^(["'])(.*)\1$/, '$2');
}

/**
 * Where a symlink at `linkPath` points, as a repo path. The target is relative to the folder holding the link. An
 * absolute target, one that climbs out of the repo, or one with a segment we would not request ourselves gives null.
 */
function symlinkTarget(linkPath: string, target: string): string | null {
  if (target.startsWith('/')) return null;
  const parts = linkPath.split('/').slice(0, -1);
  for (const seg of target.split('/')) {
    if (seg === '' || seg === '.') continue;
    if (seg === '..') {
      if (parts.pop() === undefined) return null;
    } else if (REPO_FILE_SEGMENT.test(seg)) {
      parts.push(seg);
    } else {
      return null;
    }
  }
  return parts.length > 0 ? parts.join('/') : null;
}

/** Maps `items` with at most `limit` calls in flight; results keep the order of `items`. The first error rejects. */
async function mapBounded<T, R>(items: readonly T[], limit: number, fn: (item: T) => Promise<R>): Promise<R[]> {
  const results = new Array<R>(items.length);
  const queue = items.entries(); // one shared iterator: each worker takes the next [index, item] pair
  let failed = false; // once one read rejects, the others stop taking new items instead of draining the list
  const worker = async (): Promise<void> => {
    while (!failed) {
      const step = queue.next();
      if (step.done) return;
      const [i, item] = step.value;
      try {
        results[i] = await fn(item);
      } catch (e) {
        failed = true;
        throw e;
      }
    }
  };
  await Promise.all(Array.from({ length: Math.max(1, Math.min(limit, items.length)) }, worker));
  return results;
}

const isPermission = (e: unknown): boolean =>
  e instanceof PluginError && (e.upstreamStatus === 401 || e.upstreamStatus === 403);

/** A failed change-request step: the stage names what failed, a refused credential is a permission problem. */
function changeRequestFailure(
  e: unknown,
  stage: 'skill_cr_branch' | 'skill_cr_commit' | 'skill_cr_change_request',
): PluginError {
  const upstreamStatus = e instanceof PluginError ? e.upstreamStatus : undefined;
  return new PluginError('unavailable', { reason: isPermission(e) ? 'skill_cr_permission' : stage, upstreamStatus });
}

interface FoundSkill {
  name: string;
  body: string;
  sha: string;
  folder: string;
  path: string;
  description: string;
}

export function createSkillStore(deps: PluginDeps, client: GithubClient): SkillStore {
  const foldersOf = (t: RepoTarget): readonly string[] => t.skillFolders ?? DEFAULT_SKILL_FOLDERS;
  const notFound = (): PluginError => new PluginError('not_found', { reason: 'skill_not_found' });
  const contentsUrl = (t: RepoTarget, path: string): string => {
    const { owner, repo } = splitRepoPath(t.repoPath);
    return `/repos/${owner}/${repo}/contents/${pathSegments(path)}`;
  };

  /**
   * A path in the contents API, following a symlink at the path itself (the API does not follow it and answers with one
   * object naming the target). Returns where the content really is, or null when it is missing, the link leaves the
   * repo, or the chain is too long.
   */
  async function fetchContents(
    ctx: ConnectionContext,
    t: RepoTarget,
    path: string,
  ): Promise<{ path: string; data: unknown } | null> {
    const auth = client.authFor(ctx);
    let at = path;
    for (let hop = 0; hop <= MAX_SYMLINK_HOPS; hop++) {
      let data: unknown;
      try {
        data = (await client.request(auth, 'GET', contentsUrl(t, at))).data;
      } catch (e) {
        if (e instanceof PluginError && e.code === 'not_found') return null;
        throw e;
      }
      const link = SymlinkResponse.safeParse(data);
      if (!link.success) return { path: at, data };
      const next = symlinkTarget(at, link.data.target);
      if (next === null) return null;
      at = next;
    }
    return null;
  }

  /** The real folder of a skill folder that is (or sits behind) a symlink, and the names of its skill sub-directories. */
  async function skillDirNames(
    ctx: ConnectionContext,
    t: RepoTarget,
    folder: string,
  ): Promise<{ folder: string; names: string[] }> {
    const found = await fetchContents(ctx, t, folder);
    // A missing folder, or one that is a file, has no skills.
    if (!found || !Array.isArray(found.data)) return { folder, names: [] };
    return {
      folder: found.path,
      names: client
        .parse(DirEntries, found.data)
        .filter((x) => x.type === 'dir' && SKILL_NAME.test(x.name))
        .map((x) => x.name),
    };
  }

  /**
   * The SKILL.md of a skill in one folder. Read, list and edit all decide "is it in this folder" here: a missing file
   * is null, and a symlink, either the SKILL.md or the folder holding it, is followed. `path` is where the file
   * really is, so a later edit or delete hits the file and not the link.
   */
  async function locate(
    ctx: ConnectionContext,
    t: RepoTarget,
    folder: string,
    name: string,
    folderIsReal = false,
  ): Promise<{ path: string; file: z.infer<typeof FileResponse> } | null> {
    const wanted = skillPath(folder, name);
    let found = await fetchContents(ctx, t, wanted);
    // The SKILL.md a configured skill folder resolves to, when that folder is itself a link (or is already its real
    // folder): the folder-level link is trusted, whatever the real folder is named.
    let viaFolder = folderIsReal ? wanted : null;
    if (!found && !folderIsReal) {
      // The contents API does not look through a symlinked folder, so find the real folder and ask there.
      const real = await fetchContents(ctx, t, folder);
      if (real && real.path !== folder && Array.isArray(real.data)) {
        viaFolder = skillPath(real.path, name);
        found = await fetchContents(ctx, t, viaFolder);
      }
    }
    const parsed = found ? FileResponse.safeParse(found.data) : null;
    // A link to a whole skill folder is trusted (above). A link to a single SKILL.md may only lead to this skill's
    // SKILL.md inside a skill folder (the project's own, or a known one). Any other file it reaches (a workflow,
    // CODEOWNERS, a SKILL.md of another skill or outside the skill folders) must not be read, edited or deleted as if it
    // were this skill.
    const roots = [...foldersOf(t), ...KNOWN_SKILL_FOLDERS];
    const at = found?.path;
    const inSkillFolder = at !== undefined && (at === viaFolder || roots.some((r) => at === skillPath(r, name)));
    if (!found || !parsed?.success || !inSkillFolder) return null;
    return { path: found.path, file: parsed.data };
  }

  async function readIn(
    ctx: ConnectionContext,
    t: RepoTarget,
    folder: string,
    name: string,
    folderIsReal = false,
  ): Promise<FoundSkill | null> {
    const hit = await locate(ctx, t, folder, name, folderIsReal);
    if (!hit) return null;
    if (hit.file.encoding !== 'base64') throw new PluginError('unavailable');
    const body = decodeFile(hit.file);
    return {
      name,
      body,
      sha: hit.file.sha,
      path: hit.path,
      folder: hit.path.slice(0, hit.path.length - `/${name}/SKILL.md`.length),
      description: skillDescription(body),
    };
  }

  async function readFirst(ctx: ConnectionContext, t: RepoTarget, name: string): Promise<FoundSkill> {
    assertSkillName(name);
    for (const folder of foldersOf(t)) {
      const found = await readIn(ctx, t, folder, name);
      if (found) return found;
    }
    throw notFound();
  }

  /** The SKILL.md path of the skill (in the folder searched first when several have it), or null when none does. */
  async function pathOf(ctx: ConnectionContext, t: RepoTarget, name: string): Promise<string | null> {
    for (const folder of foldersOf(t)) {
      const hit = await locate(ctx, t, folder, name);
      if (hit) return hit.path;
    }
    return null;
  }

  /** The folder to create a skill in: the real folder when `folder` is a symlink, as a write through a link would fail. */
  async function realFolder(ctx: ConnectionContext, t: RepoTarget, folder: string): Promise<string> {
    const found = await fetchContents(ctx, t, folder);
    return found && Array.isArray(found.data) ? found.path : folder;
  }

  /** Best effort: a leftover branch must not hide the error that made us give up. */
  async function dropBranch(ctx: ConnectionContext, t: RepoTarget, branch: string): Promise<void> {
    const { owner, repo } = splitRepoPath(t.repoPath);
    try {
      await client.request(
        client.authFor(ctx),
        'DELETE',
        `/repos/${owner}/${repo}/git/refs/heads/${pathSegments(branch)}`,
      );
    } catch {
      // ignore
    }
  }

  /**
   * Commits straight to the default branch, or, when that branch is protected, to a new branch that gets a PR. The
   * choice comes only from the branch's own `protected` flag; a failed write is never retried as a PR.
   */
  async function submit(
    ctx: ConnectionContext,
    t: RepoTarget,
    action: SkillAction,
    name: string,
    path: string,
    message: string,
    write: (branch?: string) => Promise<string>,
  ): Promise<SkillChangeResult> {
    const { owner, repo } = splitRepoPath(t.repoPath);
    const auth = client.authFor(ctx);
    const targetBranch = safeRef(t.defaultBranch ?? 'main');
    const commit = async (branch?: string): Promise<string> => {
      try {
        return await write(branch);
      } catch (e) {
        if (e instanceof PluginError && (e.upstreamStatus === 409 || e.upstreamStatus === 422)) {
          throw new PluginError('conflict', { upstreamStatus: e.upstreamStatus });
        }
        throw e;
      }
    };

    const meta = client.parse(
      BranchResponse,
      (await client.request(auth, 'GET', `/repos/${owner}/${repo}/branches/${pathSegments(targetBranch)}`)).data,
    );
    if (!meta.protected) return { kind: 'commit', commitSha: await commit(), targetBranch };

    // The suffix keeps concurrent submissions apart; creating a ref never overwrites an existing one.
    const sourceBranch = `agent-desk/skill-${action}-${name}-${deps.now().getTime().toString(36)}`;
    let created: ApiResult;
    try {
      created = await client.request(auth, 'POST', `/repos/${owner}/${repo}/git/refs`, {
        body: { ref: `refs/heads/${sourceBranch}`, sha: meta.commit.sha },
        accept: [422],
      });
    } catch (e) {
      throw changeRequestFailure(e, 'skill_cr_branch');
    }
    if (created.status === 422) {
      // Only GitHub's "reference already exists" is a name clash. The text is read here and never travels on.
      const text = ErrorBody.safeParse(created.data);
      if (text.success && ALREADY_EXISTS.test(text.data.message)) {
        throw new PluginError('conflict', { reason: 'skill_branch_exists', upstreamStatus: 422 });
      }
      throw new PluginError('unavailable', { reason: 'skill_cr_branch', upstreamStatus: 422 });
    }

    let stage: 'skill_cr_commit' | 'skill_cr_change_request' = 'skill_cr_commit';
    try {
      await commit(sourceBranch);
      stage = 'skill_cr_change_request';
      const verb = VERB[action];
      const pr = client.parse(
        PullResponse,
        (
          await client.request(auth, 'POST', `/repos/${owner}/${repo}/pulls`, {
            body: {
              title: `${verb} skill: ${name}`,
              head: sourceBranch,
              base: targetBranch,
              body: `${verb} skill \`${name}\` (\`${path}\`).\n\n${message}`,
            },
          })
        ).data,
      );
      return { kind: 'change_request', sourceBranch, targetBranch, url: pr.html_url, id: String(pr.number) };
    } catch (e) {
      await dropBranch(ctx, t, sourceBranch);
      if (e instanceof PluginError && e.code === 'conflict') throw e;
      throw changeRequestFailure(e, stage);
    }
  }

  /** A contents-API write (one regular file) as the commit sha `submit` wants. */
  const contentsWrite = async (
    ctx: ConnectionContext,
    method: 'PUT' | 'DELETE',
    path: string,
    body: object,
    t: RepoTarget,
  ) =>
    client.parse(
      WriteResponse,
      (await client.request(client.authFor(ctx), method, contentsUrl(t, path), { body })).data,
    ).commit.sha;

  /**
   * What is at `path` itself, without following a symlink: nothing, a symlink (and where it points), or something else
   * (a file or a folder). The contents API answers a symlink with one object naming its target.
   */
  async function entryAt(
    ctx: ConnectionContext,
    t: RepoTarget,
    path: string,
  ): Promise<{ kind: 'missing' } | { kind: 'symlink'; target: string } | { kind: 'other' }> {
    let data: unknown;
    try {
      data = (await client.request(client.authFor(ctx), 'GET', contentsUrl(t, path))).data;
    } catch (e) {
      if (e instanceof PluginError && e.code === 'not_found') return { kind: 'missing' };
      throw e;
    }
    const link = SymlinkResponse.safeParse(data);
    return link.success ? { kind: 'symlink', target: link.data.target } : { kind: 'other' };
  }

  /** The state of the link `<folder>/<name>`: only a relative link that resolves to the shared skill counts as linked. */
  async function linkState(
    ctx: ConnectionContext,
    t: RepoTarget,
    folder: string,
    name: string,
  ): Promise<SkillLink['state']> {
    const at = `${folder}/${name}`;
    const entry = await entryAt(ctx, t, at);
    if (entry.kind === 'missing') return 'missing';
    if (entry.kind === 'symlink' && symlinkTarget(at, entry.target) === `${SKILL_STORE_FOLDER}/${name}`)
      return 'linked';
    return 'conflict';
  }

  /**
   * Whether the link folder is itself a symlink (this repo has `.claude/skills` -> `../.agent/skills`): to the shared
   * store, to somewhere else, or not a symlink at all. Nothing may ever be written through it.
   */
  async function folderLink(ctx: ConnectionContext, t: RepoTarget, folder: string): Promise<FolderLink> {
    const entry = await entryAt(ctx, t, folder);
    if (entry.kind !== 'symlink') return null;
    return symlinkTarget(folder, entry.target) === SKILL_STORE_FOLDER ? 'store' : 'other';
  }

  /** `linkState`, except that a folder which is itself a link has every skill: linked when it leads to the store. */
  async function stateIn(
    ctx: ConnectionContext,
    t: RepoTarget,
    folder: string,
    name: string,
    link: FolderLink,
  ): Promise<SkillLink['state']> {
    return link === null ? linkState(ctx, t, folder, name) : FOLDER_LINK_STATE[link];
  }

  /** The skills in the shared store (a folder holding a SKILL.md), by name. */
  async function sharedSkillNames(ctx: ConnectionContext, t: RepoTarget): Promise<string[]> {
    const found = await skillDirNames(ctx, t, SKILL_STORE_FOLDER);
    const skills = await mapBounded(found.names, LIST_SKILLS_CONCURRENCY, (name) =>
      readIn(ctx, t, found.folder, name, true),
    );
    return found.names.filter((_, i) => skills[i] !== null);
  }

  /**
   * The head of the default branch. Read it before the checks that decide a write and hand it to `commitTree` as the
   * parent: a branch that moved after the checks then fails the fast-forward (a conflict) and no path is overwritten.
   */
  async function headOf(ctx: ConnectionContext, t: RepoTarget): Promise<string> {
    const { owner, repo } = splitRepoPath(t.repoPath);
    const branch = safeRef(t.defaultBranch ?? 'main');
    const res = await client.request(
      client.authFor(ctx),
      'GET',
      `/repos/${owner}/${repo}/git/ref/heads/${pathSegments(branch)}`,
    );
    return client.parse(RefResponse, res.data).object.sha;
  }

  /**
   * One commit of several paths, symlinks included, through the Git Data API: blobs, a tree on top of the parent's
   * tree, a commit, and a fast-forward of the branch to it (never forced, so a branch that is no longer at `head`, or
   * any concurrent change, is a conflict).
   */
  async function commitTree(
    ctx: ConnectionContext,
    t: RepoTarget,
    branch: string,
    message: string,
    changes: readonly TreeChange[],
    head: string,
  ): Promise<string> {
    const { owner, repo } = splitRepoPath(t.repoPath);
    const auth = client.authFor(ctx);
    const base = `/repos/${owner}/${repo}/git`;
    const baseTree = client.parse(
      GitCommitResponse,
      (await client.request(auth, 'GET', `${base}/commits/${head}`)).data,
    ).tree.sha;
    // A link is `<folder>/<name>` and points at exactly `.agent/skills/<name>`: nothing else is ever linked. Defence in
    // depth: the folder table builds every change, so writeSkill cannot reach this throw; the predicate is tested in plugin-sdk.
    for (const change of changes) {
      if (!('remove' in change) && change.mode === '120000' && !isSkillLinkTarget(change.path, change.content)) {
        throw new PluginError('not_found');
      }
    }
    const tree: { path: string; mode: string; type: 'blob'; sha: string | null }[] = [];
    for (const change of changes) {
      if ('remove' in change) {
        tree.push({ path: change.path, mode: '100644', type: 'blob', sha: null });
        continue;
      }
      const blob = await client.request(auth, 'POST', `${base}/blobs`, {
        body: { content: change.content, encoding: 'utf-8' },
      });
      tree.push({ path: change.path, mode: change.mode, type: 'blob', sha: client.parse(ShaResponse, blob.data).sha });
    }
    const newTree = client.parse(
      ShaResponse,
      (await client.request(auth, 'POST', `${base}/trees`, { body: { base_tree: baseTree, tree } })).data,
    ).sha;
    const commit = client.parse(
      ShaResponse,
      (await client.request(auth, 'POST', `${base}/commits`, { body: { message, tree: newTree, parents: [head] } }))
        .data,
    ).sha;
    await client.request(auth, 'PATCH', `${base}/refs/heads/${pathSegments(branch)}`, {
      body: { sha: commit, force: false },
    });
    return commit;
  }

  return {
    async listSkills(ctx, t) {
      const seen = new Set<string>();
      const out: { name: string; description: string; folder: string }[] = [];
      for (const folder of foldersOf(t)) {
        const found = await skillDirNames(ctx, t, folder);
        const names = found.names.filter((name) => !seen.has(name)); // the folder searched first wins
        // Each skill costs a GitHub call, so read them concurrently (bounded). The full list is resolved on purpose:
        // callers sort by name before slicing a page.
        const skills = await mapBounded(names, LIST_SKILLS_CONCURRENCY, (name) =>
          readIn(ctx, t, found.folder, name, true),
        );
        names.forEach((name, i) => {
          const skill = skills[i];
          if (!skill) return; // a directory without SKILL.md is not a skill
          out.push({ name, description: skill.description, folder: found.folder });
          seen.add(name);
        });
      }
      return out;
    },

    async readSkill(ctx, t, name) {
      const { body, sha, folder } = await readFirst(ctx, t, name);
      return { name, body, sha, folder };
    },

    async writeSkill(ctx, t, { name, body, message, sha }) {
      assertSkillName(name);
      // A new skill goes to the first folder (the shared store). An edit goes to the folder the skill is in.
      const existing = sha ? await pathOf(ctx, t, name) : null;
      const path = existing ?? skillPath(await realFolder(ctx, t, foldersOf(t)[0] ?? ''), name);
      const linkFolders = t.linkFolders ?? [];
      if (!sha && path === skillPath(SKILL_STORE_FOLDER, name) && linkFolders.length > 0) {
        // A new shared skill and its links are one commit, so a skill is never created without its links. A taken path
        // (the skill, or a link spot holding anything but the link) stops it before anything is written. The head is
        // read first, so a path taken after the checks makes the commit a conflict instead of being overwritten.
        const head = await headOf(ctx, t);
        if ((await entryAt(ctx, t, path)).kind !== 'missing') throw new PluginError('conflict');
        // A folder that is a link to the store already reaches the skill; one that leads elsewhere is taken. Nothing
        // is written through either.
        const todo: string[] = [];
        for (const folder of linkFolders) {
          const link = await folderLink(ctx, t, folder);
          if (link === 'store') continue;
          if (link === 'other' || (await linkState(ctx, t, folder, name)) !== 'missing') {
            throw new PluginError('conflict');
          }
          todo.push(folder);
        }
        const changes: TreeChange[] = [
          { path, content: body, mode: '100644' },
          ...todo.map((folder): TreeChange => ({
            path: `${folder}/${name}`,
            content: skillLinkTarget(folder, name),
            mode: '120000',
          })),
        ];
        return submit(ctx, t, 'create', name, path, message, (branch) =>
          commitTree(ctx, t, branch ?? safeRef(t.defaultBranch ?? 'main'), message, changes, head),
        );
      }
      return submit(ctx, t, sha ? 'update' : 'create', name, path, message, (branch) =>
        contentsWrite(
          ctx,
          'PUT',
          path,
          {
            message,
            content: Buffer.from(body, 'utf8').toString('base64'),
            ...(sha ? { sha } : {}),
            ...(branch ? { branch } : {}),
          },
          t,
        ),
      );
    },

    async deleteSkill(ctx, t, { name, message }) {
      const current = await readFirst(ctx, t, name);
      if (current.folder === SKILL_STORE_FOLDER) {
        // The shared skill and the links to it go in one commit. Only a link that resolves to this skill is removed:
        // a file, a folder or a link elsewhere at those paths is not ours.
        const head = await headOf(ctx, t);
        const changes: TreeChange[] = [{ path: current.path, remove: true }];
        for (const folder of LINK_FOLDERS) {
          // A folder that is itself a link is left alone: removing through it would change the store's own folder.
          if ((await folderLink(ctx, t, folder)) === null && (await linkState(ctx, t, folder, name)) === 'linked') {
            changes.push({ path: `${folder}/${name}`, remove: true });
          }
        }
        return submit(ctx, t, 'delete', name, current.path, message, (branch) =>
          commitTree(ctx, t, branch ?? safeRef(t.defaultBranch ?? 'main'), message, changes, head),
        );
      }
      return submit(ctx, t, 'delete', name, current.path, message, (branch) =>
        contentsWrite(ctx, 'DELETE', current.path, { message, sha: current.sha, ...(branch ? { branch } : {}) }, t),
      );
    },

    async listSkillLinks(ctx, t) {
      const folders = t.linkFolders ?? [];
      const names = folders.length > 0 ? await sharedSkillNames(ctx, t) : [];
      const kinds = new Map<string, FolderLink>();
      for (const folder of folders) kinds.set(folder, names.length > 0 ? await folderLink(ctx, t, folder) : null);
      const pairs = folders.flatMap((folder) => names.map((name) => ({ folder, name })));
      const states = await mapBounded(pairs, LIST_SKILLS_CONCURRENCY, (p) =>
        stateIn(ctx, t, p.folder, p.name, kinds.get(p.folder) ?? null),
      );
      return pairs.map((p, i): SkillLink => ({ ...p, state: states[i] ?? 'conflict' }));
    },

    async createSkillLinks(ctx, t, { links, message }) {
      const allowed = new Set(t.linkFolders ?? []);
      const head = await headOf(ctx, t);
      const names = new Set(await sharedSkillNames(ctx, t));
      const created: { folder: string; name: string }[] = [];
      const conflicts: { folder: string; name: string }[] = [];
      const kinds = new Map<string, FolderLink>();
      for (const { folder, name } of links) {
        // Only links to skills in the shared store, inside the project's agent folders.
        if (!allowed.has(folder) || !names.has(name)) throw notFound();
        if (!kinds.has(folder)) kinds.set(folder, await folderLink(ctx, t, folder));
        const state = await stateIn(ctx, t, folder, name, kinds.get(folder) ?? null);
        if (state === 'conflict') conflicts.push({ folder, name });
        else if (state === 'missing') created.push({ folder, name });
      }
      if (created.length === 0) return { change: null, created, conflicts };
      const changes = created.map(({ folder, name }): TreeChange => ({
        path: `${folder}/${name}`,
        content: skillLinkTarget(folder, name),
        mode: '120000',
      }));
      const label = created.length === 1 ? (created[0]?.name ?? MANY_LINKS) : MANY_LINKS;
      const change = await submit(ctx, t, 'link', label, `${SKILL_STORE_FOLDER}/${label}`, message, (branch) =>
        commitTree(ctx, t, branch ?? safeRef(t.defaultBranch ?? 'main'), message, changes, head),
      );
      return { change, created, conflicts };
    },
  };
}
