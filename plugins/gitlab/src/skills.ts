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
  skillLinkTarget,
} from '@agentdesk/plugin-sdk';
import { projectSegment, type GitlabClient } from './client';
import { commitAndPush, execGit, type GitChange, type GitRunner } from './git';

export type SkillStore = Pick<
  CodePart,
  'listSkills' | 'readSkill' | 'writeSkill' | 'deleteSkill' | 'listSkillLinks' | 'createSkillLinks'
>;

const SKILL_NAME = /^[a-z0-9-]+$/;
/** The folders agents load skills from, where links to the shared store live. */
const LINK_FOLDERS: readonly string[] = ['.claude/skills', '.agents/skills', '.opencode/skills'];
/** What a link folder that is a symlink leads to: the shared store, somewhere else, or (null) it is a real folder. */
type FolderLink = 'store' | 'other' | null;
/** How a folder symlink reads for every skill: a link to the store is linked, any other is a taken path. */
const FOLDER_LINK_STATE = { store: 'linked', other: 'conflict' } as const;
/** The change request label for several links at once: safe in a branch name, and never a valid skill name. */
const MANY_LINKS = 'several_skills';
/** The git mode of a symlink in a tree. */
const SYMLINK_MODE = '120000';
/** The folder searched when the host names none (the Claude agent's). */
const DEFAULT_SKILL_FOLDERS: readonly string[] = ['.claude/skills'];
/** How many skills a list reads at once: enough to hide latency, few enough to stay clear of rate limits. */
const LIST_SKILLS_CONCURRENCY = 8;
const SAFE_REF = /^[A-Za-z0-9._/+@-]+$/;

export const REPO_FILE_SEGMENT = /^[A-Za-z0-9._-]+$/;

const TreeEntries = z.array(z.object({ name: z.string(), type: z.string(), mode: z.string().optional() }));
export const FileResponse = z.object({ blob_id: z.string(), content: z.string(), encoding: z.string() });
const CommitResponse = z.object({ id: z.string().min(1) });
const BranchResponse = z.object({ protected: z.boolean() });
const MergeRequestResponse = z.object({ iid: z.number().int(), web_url: z.string() });

type SkillAction = 'create' | 'update' | 'delete' | 'link';
const VERB: Record<SkillAction, string> = { create: 'Create', update: 'Update', delete: 'Delete', link: 'Link' };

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

/** A branch or tag name that is safe to put in a URL or a git argument: nothing that reads as an option or a revision. */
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

/** The `description:` of a SKILL.md front matter, or an empty string. */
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

const isPermission = (e: unknown): boolean =>
  e instanceof PluginError && (e.upstreamStatus === 401 || e.upstreamStatus === 403);

/** A failure while opening the merge request: the provider's text never travels, only the stage that failed. */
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

interface FileAction {
  action: SkillAction;
  file_path: string;
  content?: string;
  encoding?: 'base64';
}

/** The repository files API as a skill store: each skill is `<folder>/<name>/SKILL.md`, its sha the file's blob id. */
export function createSkillStore(deps: PluginDeps, client: GitlabClient, git: GitRunner = execGit): SkillStore {
  const foldersOf = (t: RepoTarget): readonly string[] => t.skillFolders ?? DEFAULT_SKILL_FOLDERS;
  const notFound = (): PluginError => new PluginError('not_found', { reason: 'skill_not_found' });
  const filesUrl = (t: RepoTarget, path: string): string =>
    `/projects/${projectSegment(t.repoPath)}/repository/files/${encodeURIComponent(path)}`;

  /** The file at a path on the default branch, or null when there is none. */
  async function fetchFile(
    ctx: ConnectionContext,
    t: RepoTarget,
    path: string,
  ): Promise<z.infer<typeof FileResponse> | null> {
    try {
      const res = await client.request(client.tokenFor(ctx), 'GET', filesUrl(t, path), {
        query: { ref: safeRef(t.defaultBranch ?? 'main') },
      });
      return client.parse(FileResponse, res.data);
    } catch (e) {
      if (e instanceof PluginError && e.code === 'not_found') return null;
      throw e;
    }
  }

  async function readIn(
    ctx: ConnectionContext,
    t: RepoTarget,
    folder: string,
    name: string,
  ): Promise<FoundSkill | null> {
    const path = skillPath(folder, name);
    const file = await fetchFile(ctx, t, path);
    if (!file) return null;
    if (file.encoding !== 'base64') throw new PluginError('unavailable');
    const body = decodeFile(file);
    return { name, body, sha: file.blob_id, path, folder, description: skillDescription(body) };
  }

  async function readFirst(ctx: ConnectionContext, t: RepoTarget, name: string): Promise<FoundSkill> {
    assertSkillName(name);
    for (const folder of foldersOf(t)) {
      const found = await readIn(ctx, t, folder, name);
      if (found) return found;
    }
    throw notFound();
  }

  /** The names of the sub-directories of a skill folder that could hold a skill. */
  async function skillDirNames(ctx: ConnectionContext, t: RepoTarget, folder: string): Promise<string[]> {
    let entries: z.infer<typeof TreeEntries>;
    try {
      entries = await client.getPages(
        client.tokenFor(ctx),
        `/projects/${projectSegment(t.repoPath)}/repository/tree`,
        { path: folder, ref: safeRef(t.defaultBranch ?? 'main'), per_page: 100 },
        TreeEntries,
      );
    } catch (e) {
      // A missing folder has no skills.
      if (e instanceof PluginError && e.code === 'not_found') return [];
      throw e;
    }
    return entries.filter((x) => x.type === 'tree' && SKILL_NAME.test(x.name)).map((x) => x.name);
  }

  /**
   * Commits one file action straight to the default branch, or, when that branch is protected, to a new branch that
   * gets a merge request. The choice comes only from the branch's own `protected` flag; a failed write is never
   * retried as a merge request.
   */
  async function submit(
    ctx: ConnectionContext,
    t: RepoTarget,
    action: SkillAction,
    name: string,
    message: string,
    path: string,
    write: (branch: string, startBranch?: string) => Promise<string>,
  ): Promise<SkillChangeResult> {
    const token = client.tokenFor(ctx);
    const project = projectSegment(t.repoPath);
    const targetBranch = safeRef(t.defaultBranch ?? 'main');
    const commit = async (branch: string, startBranch?: string): Promise<string> => {
      try {
        return await write(branch, startBranch);
      } catch (e) {
        if (e instanceof PluginError && (e.upstreamStatus === 400 || e.upstreamStatus === 409)) {
          throw new PluginError('conflict', { upstreamStatus: e.upstreamStatus });
        }
        throw e;
      }
    };

    const meta = client.parse(
      BranchResponse,
      (
        await client.request(
          token,
          'GET',
          `/projects/${project}/repository/branches/${encodeURIComponent(targetBranch)}`,
        )
      ).data,
    );
    if (!meta.protected) return { kind: 'commit', commitSha: await commit(targetBranch), targetBranch };

    // The suffix keeps concurrent submissions apart; GitLab refuses to create a branch that exists.
    const sourceBranch = `agent-desk/skill-${action}-${name}-${deps.now().getTime().toString(36)}`;
    let stage: 'skill_cr_commit' | 'skill_cr_change_request' = 'skill_cr_commit';
    try {
      await commit(sourceBranch, targetBranch);
      stage = 'skill_cr_change_request';
      const verb = VERB[action];
      const mr = client.parse(
        MergeRequestResponse,
        (
          await client.request(token, 'POST', `/projects/${project}/merge_requests`, {
            body: {
              title: `${verb} skill: ${name}`,
              source_branch: sourceBranch,
              target_branch: targetBranch,
              description: `${verb} skill \`${name}\` (\`${path}\`).\n\n${message}`,
            },
          })
        ).data,
      );
      return { kind: 'change_request', sourceBranch, targetBranch, url: mr.web_url, id: String(mr.iid) };
    } catch (e) {
      if (e instanceof PluginError && e.code === 'conflict') throw e;
      throw changeRequestFailure(e, stage);
    }
  }

  /** A commit of one file action through the commits API: the writer `submit` takes. */
  const apiWrite =
    (ctx: ConnectionContext, t: RepoTarget, message: string, file: FileAction) =>
    async (branch: string, startBranch?: string): Promise<string> => {
      const res = await client.request(
        client.tokenFor(ctx),
        'POST',
        `/projects/${projectSegment(t.repoPath)}/repository/commits`,
        {
          body: {
            branch,
            ...(startBranch === undefined ? {} : { start_branch: startBranch }),
            commit_message: message,
            actions: [file],
          },
        },
      );
      return client.parse(CommitResponse, res.data).id;
    };

  /**
   * A commit of several paths, symlinks included, made with git: the commits API cannot create a symlink. A clone of the
   * target branch gets the changes and is pushed to `branch` (never forced); the token stays in git's environment.
   */
  const gitWrite =
    (ctx: ConnectionContext, t: RepoTarget, message: string, changes: readonly GitChange[]) =>
    (branch: string, startBranch?: string): Promise<string> =>
      commitAndPush(git, {
        url: `${client.config.baseUrl}/${t.repoPath}.git`,
        username: 'oauth2',
        token: client.tokenFor(ctx),
        base: startBranch ?? branch,
        branch,
        message,
        changes,
      });

  /**
   * The state of the link `<folder>/<name>` given the folder's tree entries: only a relative link that resolves to the
   * shared skill counts as linked. A symlink is a blob of mode 120000 whose content is the target.
   */
  async function linkStateIn(
    ctx: ConnectionContext,
    t: RepoTarget,
    folder: string,
    name: string,
    entries: z.infer<typeof TreeEntries>,
  ): Promise<SkillLink['state']> {
    const entry = entries.find((e) => e.name === name);
    if (!entry) return 'missing';
    if (entry.mode !== SYMLINK_MODE) return 'conflict';
    const at = `${folder}/${name}`;
    const file = await fetchFile(ctx, t, at);
    if (!file || file.encoding !== 'base64') return 'conflict';
    return symlinkTarget(at, decodeFile(file).trim()) === `${SKILL_STORE_FOLDER}/${name}` ? 'linked' : 'conflict';
  }

  /** The entries of a folder on the default branch; a missing folder has none. */
  async function folderEntries(
    ctx: ConnectionContext,
    t: RepoTarget,
    folder: string,
  ): Promise<z.infer<typeof TreeEntries>> {
    try {
      return await client.getPages(
        client.tokenFor(ctx),
        `/projects/${projectSegment(t.repoPath)}/repository/tree`,
        { path: folder, ref: safeRef(t.defaultBranch ?? 'main'), per_page: 100 },
        TreeEntries,
      );
    } catch (e) {
      if (e instanceof PluginError && e.code === 'not_found') return [];
      throw e;
    }
  }

  /**
   * Whether the link folder is itself a symlink (this repo has `.claude/skills` -> `../.agent/skills`): to the shared
   * store, to somewhere else, or not a symlink at all. A symlink has no tree of its own, so it is found as an entry of
   * its parent folder. Nothing may ever be written through it.
   */
  async function folderLinkKind(ctx: ConnectionContext, t: RepoTarget, folder: string): Promise<FolderLink> {
    const at = folder.lastIndexOf('/');
    const parent = at < 0 ? '' : folder.slice(0, at);
    const entry = (await folderEntries(ctx, t, parent)).find((e) => e.name === folder.slice(at + 1));
    if (entry?.mode !== SYMLINK_MODE) return null;
    const file = await fetchFile(ctx, t, folder);
    if (!file || file.encoding !== 'base64') return 'other';
    return symlinkTarget(folder, decodeFile(file).trim()) === SKILL_STORE_FOLDER ? 'store' : 'other';
  }

  /** A link folder's entries and, when it lists nothing, whether that is because it is a symlink. */
  async function folderInfo(
    ctx: ConnectionContext,
    t: RepoTarget,
    folder: string,
  ): Promise<{ link: FolderLink; entries: z.infer<typeof TreeEntries> }> {
    const entries = await folderEntries(ctx, t, folder);
    return { entries, link: entries.length > 0 ? null : await folderLinkKind(ctx, t, folder) };
  }

  /** The state of each link of each given `(folder, name)`. A folder that is a link to the store has every skill. */
  async function linkStates(
    ctx: ConnectionContext,
    t: RepoTarget,
    folders: readonly string[],
    names: readonly string[],
  ): Promise<SkillLink[]> {
    const out: SkillLink[] = [];
    for (const folder of folders) {
      const { entries, link } = await folderInfo(ctx, t, folder);
      for (const name of names) {
        const state = link === null ? await linkStateIn(ctx, t, folder, name, entries) : FOLDER_LINK_STATE[link];
        out.push({ folder, name, state });
      }
    }
    return out;
  }

  /** The skills in the shared store (a folder holding a SKILL.md), by name. */
  async function sharedSkillNames(ctx: ConnectionContext, t: RepoTarget): Promise<string[]> {
    const names = await skillDirNames(ctx, t, SKILL_STORE_FOLDER);
    const out: string[] = [];
    for (let i = 0; i < names.length; i += LIST_SKILLS_CONCURRENCY) {
      const batch = names.slice(i, i + LIST_SKILLS_CONCURRENCY);
      const skills = await Promise.all(batch.map((name) => readIn(ctx, t, SKILL_STORE_FOLDER, name)));
      batch.forEach((name, j) => {
        if (skills[j]) out.push(name);
      });
    }
    return out;
  }

  const linkChange = (folder: string, name: string): GitChange => ({
    path: `${folder}/${name}`,
    symlink: true,
    target: skillLinkTarget(folder, name),
  });

  return {
    async listSkills(ctx, t) {
      const seen = new Set<string>();
      const out: { name: string; description: string; folder: string }[] = [];
      for (const folder of foldersOf(t)) {
        const names = (await skillDirNames(ctx, t, folder)).filter((name) => !seen.has(name)); // the first folder wins
        // Each skill costs one call, so read them in bounded batches. The full list is resolved on purpose: callers
        // sort by name before slicing a page.
        for (let i = 0; i < names.length; i += LIST_SKILLS_CONCURRENCY) {
          const batch = names.slice(i, i + LIST_SKILLS_CONCURRENCY);
          const skills = await Promise.all(batch.map((name) => readIn(ctx, t, folder, name)));
          batch.forEach((name, j) => {
            const skill = skills[j];
            if (!skill) return; // a directory without SKILL.md is not a skill
            out.push({ name, description: skill.description, folder });
            seen.add(name);
          });
        }
      }
      return out;
    },

    async readSkill(ctx, t, name) {
      const { body, sha, folder } = await readFirst(ctx, t, name);
      return { name, body, sha, folder };
    },

    async writeSkill(ctx, t, { name, body, message, sha }) {
      assertSkillName(name);
      const content = Buffer.from(body, 'utf8').toString('base64');
      if (sha) {
        // An edit goes to the folder the skill is in, and only when nobody changed it since the caller read it.
        const current = await readFirst(ctx, t, name);
        if (current.sha !== sha) throw new PluginError('conflict');
        const file: FileAction = { action: 'update', file_path: current.path, content, encoding: 'base64' };
        return submit(ctx, t, 'update', name, message, current.path, apiWrite(ctx, t, message, file));
      }
      // A new skill goes to the first folder (the shared store), and never over one that exists.
      const path = skillPath(foldersOf(t)[0] ?? '', name);
      if (await fetchFile(ctx, t, path)) throw new PluginError('conflict');
      const linkFolders = t.linkFolders ?? [];
      if (path === skillPath(SKILL_STORE_FOLDER, name) && linkFolders.length > 0) {
        // A new shared skill and its links are one commit, so a skill is never created without its links. A taken link
        // path (anything there at all) stops it before anything is written. A folder that is a link to the store
        // already reaches the skill; one that leads elsewhere is taken. Nothing is written through either.
        const todo: string[] = [];
        for (const folder of linkFolders) {
          const { entries, link } = await folderInfo(ctx, t, folder);
          if (link === 'other') throw new PluginError('conflict');
          if (link === 'store') continue;
          if ((await linkStateIn(ctx, t, folder, name, entries)) !== 'missing') throw new PluginError('conflict');
          todo.push(folder);
        }
        const changes: GitChange[] = [{ path, content: body, create: true }, ...todo.map((f) => linkChange(f, name))];
        return submit(ctx, t, 'create', name, message, path, gitWrite(ctx, t, message, changes));
      }
      const file: FileAction = { action: 'create', file_path: path, content, encoding: 'base64' };
      return submit(ctx, t, 'create', name, message, path, apiWrite(ctx, t, message, file));
    },

    async deleteSkill(ctx, t, { name, message }) {
      const current = await readFirst(ctx, t, name);
      if (current.folder === SKILL_STORE_FOLDER) {
        // The shared skill and the links to it go in one commit. Only a link that resolves to this skill is removed:
        // a file, a folder or a link elsewhere at those paths is not ours.
        const changes: GitChange[] = [{ path: current.path, remove: true }];
        for (const folder of LINK_FOLDERS) {
          const { entries, link } = await folderInfo(ctx, t, folder);
          // A folder that is itself a link is left alone: removing through it would change the store's own folder.
          if (link === null && (await linkStateIn(ctx, t, folder, name, entries)) === 'linked') {
            changes.push({ path: `${folder}/${name}`, remove: true });
          }
        }
        return submit(ctx, t, 'delete', name, message, current.path, gitWrite(ctx, t, message, changes));
      }
      const file: FileAction = { action: 'delete', file_path: current.path };
      return submit(ctx, t, 'delete', name, message, current.path, apiWrite(ctx, t, message, file));
    },

    async listSkillLinks(ctx, t) {
      const folders = t.linkFolders ?? [];
      if (folders.length === 0) return [];
      return linkStates(ctx, t, folders, await sharedSkillNames(ctx, t));
    },

    async createSkillLinks(ctx, t, { links, message }) {
      const allowed = new Set(t.linkFolders ?? []);
      const names = new Set(await sharedSkillNames(ctx, t));
      for (const { folder, name } of links) {
        // Only links to skills in the shared store, inside the project's agent folders.
        if (!allowed.has(folder) || !names.has(name)) throw notFound();
      }
      const created: { folder: string; name: string }[] = [];
      const conflicts: { folder: string; name: string }[] = [];
      const infos = new Map<string, Awaited<ReturnType<typeof folderInfo>>>();
      for (const folder of new Set(links.map((l) => l.folder))) infos.set(folder, await folderInfo(ctx, t, folder));
      for (const { folder, name } of links) {
        const info = infos.get(folder);
        const state =
          info === undefined || info.link === null
            ? await linkStateIn(ctx, t, folder, name, info?.entries ?? [])
            : FOLDER_LINK_STATE[info.link];
        if (state === 'conflict') conflicts.push({ folder, name });
        else if (state === 'missing') created.push({ folder, name });
      }
      if (created.length === 0) return { change: null, created, conflicts };
      const label = created.length === 1 ? (created[0]?.name ?? MANY_LINKS) : MANY_LINKS;
      const changes = created.map((l) => linkChange(l.folder, l.name));
      const change = await submit(
        ctx,
        t,
        'link',
        label,
        message,
        `${SKILL_STORE_FOLDER}/${label}`,
        gitWrite(ctx, t, message, changes),
      );
      return { change, created, conflicts };
    },
  };
}
