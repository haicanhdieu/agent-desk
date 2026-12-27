import {
  PluginError,
  type CodePart,
  type PluginDeps,
  type PrState,
  type RepoTarget,
  type SkillChangeResult,
  type SkillLink,
  type Ticket,
  SKILL_STORE_FOLDER,
  skillLinkTarget,
  withClosingLine,
} from '@agentdesk/plugin-sdk';
import { newComments, toEvents } from './board';
import { linkedRefsOf } from './board';
import { DEFAULT_FAKE_HOSTS_PORT, fakeCodePodAccess } from './pod-access';
import { FAKE_REPOS, FAKE_BOT, FakeStore, formatTicketRef, parseTicketNumber, sha1 } from './store';

const TOKEN_TTL_MS = 60 * 60 * 1000;
/** Test-only: a fake pull request with this label reports its head as a fork (the e2e of the fork refusal). */
export const FAKE_FORK_LABEL = 'fake-fork';
const FAKE_LOGIN = /^[A-Za-z0-9][A-Za-z0-9-]{0,38}$/;

type CodeDeps = Pick<PluginDeps, 'now' | 'publicOrigin'>;

/** The folders the host passes; none passed, none searched. */
function skillFoldersOf(t: RepoTarget): readonly string[] {
  return t.skillFolders ?? [];
}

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

/** A link the fake host gives a change request. */
const CHANGE_REQUEST_LINK = 'https://localhost:\\d+/fake/[\\w./-]+/pulls/\\d+';

export function createCodePart(store: FakeStore, deps: CodeDeps, opts: { hostsPort?: number } = {}): CodePart {
  const conflict = (): PluginError => new PluginError('conflict');

  /** An https link, as a real code host returns; the fake hosts serve https on the hosts port. */
  const changeRequestUrl = (repoPath: string, id: string): string =>
    `https://localhost:${opts.hostsPort ?? DEFAULT_FAKE_HOSTS_PORT}/fake/${repoPath}/pulls/${id}`;

  /** The skill in the first folder that has it. */
  async function find(t: RepoTarget, name: string) {
    for (const folder of skillFoldersOf(t)) {
      const file = await store.readSkillFile(t.repoPath, folder, name);
      if (file) return { folder, file };
    }
    return null;
  }

  async function changeRequest(
    t: RepoTarget,
    action: 'create' | 'update' | 'delete' | 'link',
    name: string,
    message: string,
  ): Promise<SkillChangeResult> {
    const targetBranch = t.defaultBranch ?? 'main';
    const sourceBranch = `agent-desk/skill-${action}-${name}-${deps.now().getTime().toString(36)}`;
    const id = await store.addChangeRequest({
      repoPath: t.repoPath,
      sourceBranch,
      targetBranch,
      title: `${action[0]?.toUpperCase()}${action.slice(1)} skill: ${name}`,
      message,
      author: FAKE_BOT,
    });
    return {
      kind: 'change_request',
      sourceBranch,
      targetBranch,
      url: `${deps.publicOrigin}/fake/${t.repoPath}/pulls/${id}`,
      id,
    };
  }

  /** The fake keeps one `<name>.md` per skill, so its link is a link to that file. */
  const linkPath = (folder: string, name: string): string => `${folder}/${name}.md`;
  const linkTargetOf = (folder: string, name: string): string => `${skillLinkTarget(folder, name)}.md`;

  async function linkStates(t: RepoTarget, names: string[]): Promise<SkillLink[]> {
    const out: SkillLink[] = [];
    for (const folder of t.linkFolders ?? []) {
      for (const name of names) {
        out.push({
          folder,
          name,
          state: await store.linkState(t.repoPath, linkPath(folder, name), linkTargetOf(folder, name)),
        });
      }
    }
    return out;
  }

  return {
    commentIdShapes: [{ kind: 'link', pattern: '#fake-comment-([\\w-]+)' }],
    commentCommands: [{ words: ['fake-scm', 'comment'] }],
    changeRequestCommands: ['create', 'edit'].map((verb) => ({
      words: ['fake-scm', 'pr', verb],
      notWith: ['--web'],
      link: CHANGE_REQUEST_LINK,
      ...(verb === 'edit'
        ? { ref: `#?\\d+|${CHANGE_REQUEST_LINK}` }
        : { creates: true, existing: 'a change request for this branch already exists' }),
      otherRepo: ['--repo'],
    })),
    async listRepos(ctx) {
      await store.assertActive(ctx.externalId);
      return FAKE_REPOS.map((repoPath) => ({ repoPath, private: false, defaultBranch: 'main', updatedAt: null }));
    },

    async mintWorkspaceToken(ctx) {
      await store.assertActive(ctx.externalId);
      const identity = ctx.credential.identity;
      await store.recordMint({
        connectionId: ctx.connectionId,
        identity: typeof identity === 'string' ? identity : '',
      });
      return { token: 'fake-workspace-token', expiresAt: new Date(deps.now().getTime() + TOKEN_TTL_MS).toISOString() };
    },

    async repoUrl(ctx, { repoPath }) {
      await store.assertActive(ctx.externalId);
      return `https://fake.invalid/${repoPath}.git`;
    },

    async fileUrlBase(ctx, { repoPath, ref }) {
      await store.assertActive(ctx.externalId);
      const refPath = ref.split('/').map(encodeURIComponent).join('/');
      if (refPath === '') return null;
      return `https://fake.invalid/${repoPath}/-/blob/${refPath}/`;
    },

    async podAccess(_ctx, { run, workspaceToken }) {
      return fakeCodePodAccess({ run, workspaceToken, hostsPort: opts.hostsPort ?? DEFAULT_FAKE_HOSTS_PORT });
    },

    gitCredentialUsername: () => 'x-access-token',
    cliTokenEnvName: () => 'GH_TOKEN',
    cliName: () => 'gh',

    checkoutRef({ kind, ref, defaultBranch }) {
      if (kind !== 'pr') return defaultBranch ?? 'main';
      const n = parseTicketNumber(ref);
      if (n === null) throw new PluginError('not_found');
      return `refs/pull/${n}/head`;
    },

    commitIdentity(user) {
      if (!FAKE_LOGIN.test(user.login)) return null;
      return { name: user.login, email: `${user.login}@users.noreply.fake.invalid` };
    },

    async listSkills(ctx, t) {
      await store.assertActive(ctx.externalId);
      const seen = new Set<string>();
      const out: { name: string; description: string; folder: string }[] = [];
      for (const folder of skillFoldersOf(t)) {
        for (const name of await store.listSkillNames(t.repoPath, folder)) {
          if (seen.has(name)) continue; // the folder searched first wins
          const f = await store.readSkillFile(t.repoPath, folder, name);
          if (!f) continue;
          seen.add(name);
          out.push({ name, description: skillDescription(f.body), folder: f.folder });
        }
      }
      return out;
    },

    async readSkill(ctx, t, name) {
      await store.assertActive(ctx.externalId);
      const found = await find(t, name);
      if (!found) throw new PluginError('not_found', { reason: 'skill_not_found' });
      return { name, body: found.file.body, sha: found.file.sha, folder: found.file.folder };
    },

    async writeSkill(ctx, t, { name, body, message, sha }) {
      await store.assertActive(ctx.externalId);
      // GitHub semantics: updating needs the current sha; creating must not carry one.
      const given = sha === '' ? undefined : sha; // empty sha is treated as absent, like GitHub
      // A new skill goes to the first folder (the shared store); an edit goes to the folder the skill is in.
      const target = skillFoldersOf(t)[0] ?? '';
      const folder = given === undefined ? target : ((await find(t, name))?.folder ?? target);
      const existing = await store.readSkillFile(t.repoPath, folder, name);
      if (existing ? given !== existing.sha : given !== undefined) throw conflict();
      // A new shared skill and its links are one change: a taken link path stops it before anything is written.
      const creating = !existing && folder === SKILL_STORE_FOLDER;
      const links = creating ? await linkStates(t, [name]) : [];
      if (links.some((l) => l.state === 'conflict')) throw conflict();
      if (await store.isBranchProtected(t.repoPath)) {
        return changeRequest(t, existing ? 'update' : 'create', name, message);
      }
      const commitSha = await store.writeSkillFile(t.repoPath, folder, name, body);
      for (const l of links) {
        await store.linkSkillPath(t.repoPath, linkPath(l.folder, name), linkTargetOf(l.folder, name));
      }
      return { kind: 'commit', commitSha, targetBranch: t.defaultBranch ?? 'main' };
    },

    async deleteSkill(ctx, t, { name, message }) {
      await store.assertActive(ctx.externalId);
      const found = await find(t, name);
      if (!found) throw new PluginError('not_found', { reason: 'skill_not_found' });
      if (await store.isBranchProtected(t.repoPath)) return changeRequest(t, 'delete', name, message);
      if (!(await store.deleteSkillFile(t.repoPath, found.folder, name))) {
        throw new PluginError('not_found', { reason: 'skill_not_found' });
      }
      if (found.folder === SKILL_STORE_FOLDER) {
        // Only the links this feature makes (to exactly this skill) go; anything else at those paths stays.
        for (const folder of t.linkFolders ?? []) {
          await store.unlinkSkillPath(t.repoPath, linkPath(folder, name), linkTargetOf(folder, name));
        }
      }
      return {
        kind: 'commit',
        commitSha: sha1(`delete:${name}:${message}`),
        targetBranch: t.defaultBranch ?? 'main',
      };
    },

    async listSkillLinks(ctx, t) {
      await store.assertActive(ctx.externalId);
      return linkStates(t, await store.listSkillNames(t.repoPath, SKILL_STORE_FOLDER));
    },

    async createSkillLinks(ctx, t, { links, message }) {
      await store.assertActive(ctx.externalId);
      const known = new Set(await store.listSkillNames(t.repoPath, SKILL_STORE_FOLDER));
      const allowed = new Set(t.linkFolders ?? []);
      const created: { folder: string; name: string }[] = [];
      const conflicts: { folder: string; name: string }[] = [];
      for (const { folder, name } of links) {
        // Only links to skills in the shared store, in the project's agent folders.
        if (!known.has(name) || !allowed.has(folder)) throw new PluginError('not_found', { reason: 'skill_not_found' });
        const state = await store.linkState(t.repoPath, linkPath(folder, name), linkTargetOf(folder, name));
        if (state === 'conflict') conflicts.push({ folder, name });
        else if (state === 'missing') created.push({ folder, name });
      }
      if (created.length === 0) return { change: null, created, conflicts };
      if (await store.isBranchProtected(t.repoPath)) {
        return { change: await changeRequest(t, 'link', created[0]?.name ?? '', message), created, conflicts };
      }
      for (const { folder, name } of created) {
        await store.linkSkillPath(t.repoPath, linkPath(folder, name), linkTargetOf(folder, name));
      }
      return {
        change: { kind: 'commit', commitSha: sha1(`link:${message}`), targetBranch: t.defaultBranch ?? 'main' },
        created,
        conflicts,
      };
    },

    async readRepoFile(ctx, t, path) {
      await store.assertActive(ctx.externalId);
      return store.readRepoFile(t.repoPath, path);
    },

    async changeRequestStates(ctx, { repoPath, refs }) {
      await store.assertActive(ctx.externalId);
      const tickets = await store.listTickets();
      const states: Record<string, PrState> = {};
      const unresolved: string[] = [];
      for (const ref of refs) {
        const n = parseTicketNumber(ref);
        const t = n === null ? undefined : tickets.find((x) => x.repoPath === repoPath && x.number === n);
        if (t?.kind === 'pr' && t.prState) states[ref] = t.prState;
        else unresolved.push(ref);
      }
      return { states, unresolved };
    },

    async findChangeRequest(ctx, { repoPath, branch }) {
      await store.assertActive(ctx.externalId);
      const cr = await store.findChangeRequest(repoPath, branch);
      if (!cr) return null;
      return { ref: `#${cr.id}`, url: changeRequestUrl(repoPath, cr.id) };
    },

    async getChangeRequest(ctx, { repoPath, ref }): Promise<Ticket> {
      await store.assertActive(ctx.externalId);
      const n = parseTicketNumber(ref);
      if (n === null) throw new PluginError('not_found');
      const t = await store.getTicket(repoPath, n);
      if (t?.kind === 'pr') {
        return {
          ref: formatTicketRef(t),
          kind: 'pr',
          title: t.title,
          url: changeRequestUrl(t.repoPath, String(t.number)),
          labels: t.labels,
          linkedRefs: await linkedRefsOf(store, t),
        };
      }
      const cr = (await store.listChangeRequests()).find((c) => c.repoPath === repoPath && c.id === String(n));
      if (!cr) throw new PluginError('not_found');
      return {
        ref: `#${cr.id}`,
        kind: 'pr',
        title: cr.title,
        url: changeRequestUrl(repoPath, cr.id),
        labels: [],
        linkedRefs: [],
      };
    },

    async changeRequestSource(ctx, { repoPath, ref }) {
      // The fake host has no forks, except a pull request that carries the test-only label `${FAKE_FORK_LABEL}` (a
      // seam for the e2e of the fork refusal); every other change request is in the repository it targets.
      await store.assertActive(ctx.externalId);
      const n = parseTicketNumber(ref);
      if (n === null) throw new PluginError('not_found');
      const t = await store.getTicket(repoPath, n);
      if (t?.kind === 'pr') return t.labels.some((l) => l.name === FAKE_FORK_LABEL) ? 'fork' : 'same_repo';
      const cr = (await store.listChangeRequests()).find((c) => c.repoPath === repoPath && c.id === String(n));
      if (!cr) throw new PluginError('not_found');
      return 'same_repo';
    },

    async ensureChangeRequestLine(ctx, { repoPath, ref, prefix, line, onlyIfMissing }) {
      await store.assertActive(ctx.externalId);
      const n = parseTicketNumber(ref);
      const cr = (await store.listChangeRequests()).find((c) => c.repoPath === repoPath && c.id === String(n));
      if (!cr) throw new PluginError('not_found');
      const message = withClosingLine(cr.message, prefix, line, onlyIfMissing);
      if (message !== null) await store.setChangeRequestMessage(cr.id, message);
    },

    async changeRequestOrigin(ctx, { repoPath, ref }) {
      await store.assertActive(ctx.externalId);
      const n = parseTicketNumber(ref);
      const cr = (await store.listChangeRequests()).find((c) => c.repoPath === repoPath && c.id === String(n));
      if (!cr?.createdAt) return null;
      return {
        url: changeRequestUrl(repoPath, cr.id),
        createdAt: cr.createdAt,
        author: cr.author ?? '',
        authorIsDesk: cr.author === FAKE_BOT,
      };
    },

    changeRequestRefOf({ repoPath, text }) {
      const link = changeRequestUrl(repoPath, '');
      const n = parseTicketNumber(text.startsWith(link) ? text.slice(link.length) : text);
      return n === null ? null : `#${n}`;
    },

    async commentOnChangeRequest(ctx, { repoPath, ref, text }) {
      await store.assertActive(ctx.externalId);
      return { commentId: await store.postBotComment(repoPath, await store.canonicalRef(repoPath, ref), text) };
    },

    async pollChangeRequestEvents(ctx, { repoPath, cursor, issues }) {
      await store.assertActive(ctx.externalId);
      const all = await newComments(store, repoPath, cursor.since, issues ? 'any' : true);
      const since = all.reduce((m, c) => (c.createdAt > m ? c.createdAt : m), cursor.since);
      return { kind: 'events', events: await toEvents(store, ctx, all), cursor: { since, etag: null } };
    },

    runnerTools: [],
  };
}
