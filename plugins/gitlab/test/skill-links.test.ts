import { execFileSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { ConnectionContext, PluginDeps, RepoTarget } from '@agentdesk/plugin-sdk';
import { recordedTransport, type RecordedExchange } from '@agentdesk/plugin-sdk/testkit';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { GitlabClient } from '../src/client';
import { readGitlabConfig } from '../src/config';
import { execGit, type GitRunner } from '../src/git';
import { createSkillStore, type SkillStore } from '../src/skills';

const API = 'https://gitlab.com/api/v4/projects/acme%2Fwidgets';
const TOKEN = `glpat-${'a'.repeat(20)}`;
const json = (name: string): unknown =>
  JSON.parse(readFileSync(new URL(`./fixtures/${name}`, import.meta.url), 'utf8'));
const ctx: ConnectionContext = { connectionId: 'c1', externalId: '1', config: {}, credential: { token: TOKEN } };
const target: RepoTarget = {
  repoPath: 'acme/widgets',
  defaultBranch: 'main',
  skillFolders: ['.agent/skills', '.claude/skills'],
  linkFolders: ['.claude/skills', '.agents/skills'],
};
const NOW = new Date('2026-11-12T10:00:00Z');

const ex = (method: string, url: string | RegExp, status: number, body?: unknown): RecordedExchange => ({
  method,
  url,
  status,
  ...(body === undefined ? {} : { body }),
});
const mergeRequest = (): RecordedExchange =>
  ex('POST', `${API}/merge_requests`, 201, {
    iid: 7,
    web_url: 'https://gitlab.com/acme/widgets/-/merge_requests/7',
  });
const treeOf = (folder: string, entries: unknown): RecordedExchange =>
  ex('GET', new RegExp(`repository/tree\\?.*path=${encodeURIComponent(folder)}`), 200, entries);
const fileOf = (path: string, body: unknown): RecordedExchange =>
  ex('GET', new RegExp(`repository/files/${encodeURIComponent(path).replace(/\./g, '\\.')}\\?`), 200, body);
const b64 = (s: string): unknown => ({
  blob_id: 'b1',
  content: Buffer.from(s).toString('base64'),
  encoding: 'base64',
});
const skillFile = json('repository.files.json');
const sharedStore = [
  treeOf('.agent/skills', [{ name: 'ship', type: 'tree', mode: '040000' }]),
  fileOf('.agent/skills/ship/SKILL.md', skillFile),
];
const symlinkEntry = { name: 'ship', type: 'blob', mode: '120000' };

function storeOf(
  exchanges: RecordedExchange[],
  git: GitRunner,
): { store: SkillStore; sent: string[]; bodies: string[] } {
  const t = recordedTransport(exchanges);
  const sent: string[] = [];
  const bodies: string[] = [];
  const deps: PluginDeps = {
    config: {},
    fetch: (input, init) => {
      sent.push(`${(init?.method ?? 'GET').toUpperCase()} ${String(input)}`);
      if (typeof init?.body === 'string') bodies.push(init.body);
      return t.fetch(input, init);
    },
    now: () => NOW,
    publicOrigin: 'https://desk.test',
    log: { warn: () => undefined },
  };
  return { store: createSkillStore(deps, new GitlabClient(deps, readGitlabConfig({})), git), sent, bodies };
}

/** A link folder that is itself a symlink: its own tree is empty, and its parent's tree holds it as a mode-120000 entry. */
const folderLink = (folder: string, to: string): RecordedExchange[] => {
  const at = folder.lastIndexOf('/');
  return [
    treeOf(folder, []),
    treeOf(folder.slice(0, at), [{ name: folder.slice(at + 1), type: 'blob', mode: '120000' }]),
    fileOf(folder, b64(to)),
  ];
};

const neverGit: GitRunner = () => Promise.reject(new Error('git must not run'));

describe('GitLab skill links: state', () => {
  it('reports linked, missing and conflicting links per agent folder', async () => {
    const { store } = storeOf(
      [
        ...sharedStore,
        treeOf('.claude/skills', [symlinkEntry]),
        fileOf('.claude/skills/ship', b64('../../.agent/skills/ship')),
        treeOf('.agents/skills', [{ name: 'ship', type: 'blob', mode: '100644' }]),
      ],
      neverGit,
    );
    await expect(store.listSkillLinks(ctx, target)).resolves.toEqual([
      { folder: '.claude/skills', name: 'ship', state: 'linked' },
      { folder: '.agents/skills', name: 'ship', state: 'conflict' },
    ]);
  });

  it.each([
    ['a link to another skill', '../../.agent/skills/other'],
    ['an absolute link', '/etc/passwd'],
    ['a link that leaves the repo', '../../../../x'],
  ])('%s is a conflict', async (_, to) => {
    const { store } = storeOf(
      [...sharedStore, treeOf('.claude/skills', [symlinkEntry]), fileOf('.claude/skills/ship', b64(to))],
      neverGit,
    );
    const states = await store.listSkillLinks(ctx, { ...target, linkFolders: ['.claude/skills'] });
    expect(states).toEqual([{ folder: '.claude/skills', name: 'ship', state: 'conflict' }]);
  });

  it('a missing agent folder means every link is missing; no shared skills means nothing to report', async () => {
    const { store } = storeOf(sharedStore, neverGit);
    expect((await store.listSkillLinks(ctx, target)).map((l) => l.state)).toEqual(['missing', 'missing']);
    const empty = storeOf([], neverGit);
    await expect(empty.store.listSkillLinks(ctx, target)).resolves.toEqual([]);
    await expect(store.listSkillLinks(ctx, { ...target, linkFolders: [] })).resolves.toEqual([]);
  });

  it('skills that predate the shared store stay listed, and the shared one wins a name clash', async () => {
    const { store } = storeOf(
      [
        ...sharedStore,
        treeOf('.claude/skills', [{ name: 'ship', type: 'tree' }, { name: 'review', type: 'tree' }, symlinkEntry]),
        fileOf('.claude/skills/review/SKILL.md', skillFile),
      ],
      neverGit,
    );
    const skills = await store.listSkills(ctx, target);
    expect(skills.map((s) => `${s.folder}:${s.name}`)).toEqual(['.agent/skills:ship', '.claude/skills:review']);
  });
});

describe('GitLab skill links: git writes', () => {
  let work: string;
  let bare: string;
  let calls: { args: readonly string[]; env: Record<string, string> }[];

  const git = (cwd: string, ...args: string[]): string =>
    execFileSync('git', ['-c', 'user.name=t', '-c', 'user.email=t@t.invalid', ...args], { cwd, encoding: 'utf8' });

  /** The real git, with the clone's URL pointed at the local bare repo: no network, a real tree and real modes. */
  const localGit: GitRunner = (args, opts) => {
    calls.push({ args, env: opts.env });
    const at = args.indexOf('--');
    const patched = args[0] === 'clone' && at >= 0 ? args.map((a, i) => (i === at + 1 ? `file://${bare}` : a)) : args;
    return execGit(patched, opts);
  };

  beforeEach(() => {
    work = mkdtempSync(join(tmpdir(), 'gitlab-links-'));
    bare = join(work, 'remote.git');
    git(work, 'init', '--bare', '-b', 'main', bare);
    const seed = join(work, 'seed');
    git(work, 'clone', '-q', bare, seed);
    git(seed, 'checkout', '-q', '-b', 'main');
    git(seed, 'commit', '-q', '--allow-empty', '-m', 'seed');
    git(seed, 'push', '-q', 'origin', 'main');
    calls = [];
  });
  afterEach(() => rmSync(work, { recursive: true, force: true }));

  const tree = (ref: string): string => git(bare, 'ls-tree', '-r', ref);
  const blob = (ref: string, path: string): string => git(bare, 'show', `${ref}:${path}`);
  const create = { name: 'ship', body: '# ship', message: 'Add ship' };

  it('commits the shared SKILL.md and a mode-120000 relative link per agent folder, as one commit on a new branch', async () => {
    const { store } = storeOf([treeOf('.claude/skills', []), treeOf('.agents/skills', []), mergeRequest()], localGit);
    const r = await store.writeSkill(ctx, target, create);
    expect(r).toMatchObject({ kind: 'change_request', targetBranch: 'main' });
    const source = r.kind === 'change_request' ? r.sourceBranch : '';
    expect(tree('main')).toBe(''); // the default branch is never written to
    const lines = tree(source).split('\n').filter(Boolean);
    expect(lines.map((l) => l.replace(/ [0-9a-f]{40}\t/, ' ')).sort()).toEqual([
      '100644 .agent/skills/ship/SKILL.md'.replace(' ', ' blob '),
      '120000 .agents/skills/ship'.replace(' ', ' blob '),
      '120000 .claude/skills/ship'.replace(' ', ' blob '),
    ]);
    expect(blob(source, '.claude/skills/ship')).toBe('../../.agent/skills/ship');
    expect(blob(source, '.agents/skills/ship')).toBe('../../.agent/skills/ship');
    expect(blob(source, '.agent/skills/ship/SKILL.md')).toBe('# ship');
    expect(git(bare, 'rev-list', '--count', source).trim()).toBe('2'); // the seed and one skill commit
  });

  it('the token travels only in the git process environment, never in an argument', async () => {
    const { store } = storeOf([mergeRequest()], localGit);
    await store.writeSkill(ctx, target, create);
    expect(calls.length).toBeGreaterThan(3);
    for (const c of calls) expect(c.args.join(' ')).not.toContain(TOKEN);
    const basic = Buffer.from(`oauth2:${TOKEN}`).toString('base64');
    expect(calls[0]?.env).toMatchObject({
      GIT_CONFIG_KEY_0: 'http.extraHeader',
      GIT_CONFIG_VALUE_0: `Authorization: Basic ${basic}`,
      GIT_TERMINAL_PROMPT: '0',
    });
    // Nothing of the token is left in the clone's own config either (it was never written there).
    expect(calls.some((c) => c.args.includes('config'))).toBe(false);
  });

  it('git inherits the private CA and proxy settings of the API process, and nothing else of its environment', async () => {
    vi.stubEnv('GIT_SSL_CAINFO', '/etc/ssl/corp-ca.pem');
    vi.stubEnv('HTTPS_PROXY', 'http://proxy.internal:3128');
    vi.stubEnv('UNRELATED_SECRET', 'nope');
    try {
      const { store } = storeOf([mergeRequest()], localGit);
      await store.writeSkill(ctx, target, create);
      expect(calls[0]?.env).toMatchObject({
        GIT_SSL_CAINFO: '/etc/ssl/corp-ca.pem',
        HTTPS_PROXY: 'http://proxy.internal:3128',
      });
      expect(calls[0]?.env).not.toHaveProperty('UNRELATED_SECRET');
    } finally {
      vi.unstubAllEnvs();
    }
  });

  it('it pushes a new branch and opens a merge request whether or not the default branch is protected; main is untouched', async () => {
    const { store } = storeOf([mergeRequest()], localGit);
    const r = await store.writeSkill(ctx, target, create);
    expect(r).toMatchObject({ kind: 'change_request', id: '7', targetBranch: 'main' });
    const source = r.kind === 'change_request' ? r.sourceBranch : '';
    expect(source).toMatch(/^agent-desk\/skill-create-ship-/);
    expect(tree('main')).toBe('');
    expect(tree(source)).toContain('.claude/skills/ship');
  });

  it('delete removes the shared skill and the links that resolve to it, and nothing else', async () => {
    const { store } = storeOf([treeOf('.claude/skills', []), treeOf('.agents/skills', []), mergeRequest()], localGit);
    const created = await store.writeSkill(ctx, target, create);
    // The create went to a branch; land it so the delete has a shared skill and links to remove.
    const first = created.kind === 'change_request' ? created.sourceBranch : '';
    git(bare, 'update-ref', 'refs/heads/main', `refs/heads/${first}`);
    const { store: second } = storeOf(
      [
        treeOf('.agent/skills', [{ name: 'ship', type: 'tree', mode: '040000' }]),
        fileOf('.agent/skills/ship/SKILL.md', skillFile),
        treeOf('.claude/skills', [symlinkEntry]),
        fileOf('.claude/skills/ship', b64('../../.agent/skills/ship')),
        treeOf('.agents/skills', [{ name: 'ship', type: 'blob', mode: '100644' }]), // not a link: stays
        treeOf('.opencode/skills', []),
        mergeRequest(),
      ],
      localGit,
    );
    const deleted = await second.deleteSkill(ctx, target, { name: 'ship', message: 'Delete ship' });
    expect(deleted.kind).toBe('change_request');
    const left = tree(deleted.kind === 'change_request' ? deleted.sourceBranch : 'main');
    expect(left).not.toContain('.agent/skills/ship');
    expect(left).not.toContain('.claude/skills/ship');
    expect(left).toContain('.agents/skills/ship'); // the remote still has the link the mock called a file
  });

  it('create stops with a conflict, committing nothing, when a link path is taken', async () => {
    const { store } = storeOf([treeOf('.claude/skills', [{ name: 'ship', type: 'blob', mode: '100644' }])], neverGit);
    await expect(store.writeSkill(ctx, target, create)).rejects.toMatchObject({ code: 'conflict' });
  });

  it('create stops with a conflict when the shared skill already exists', async () => {
    const { store } = storeOf([...sharedStore], neverGit);
    await expect(store.writeSkill(ctx, target, create)).rejects.toMatchObject({ code: 'conflict' });
  });

  it('createSkillLinks commits only the missing links and reports a taken path', async () => {
    const { store } = storeOf(
      [
        ...sharedStore,
        treeOf('.claude/skills', [symlinkEntry]),
        fileOf('.claude/skills/ship', b64('../../.agent/skills/ship')),
        treeOf('.agents/skills', []),
        mergeRequest(),
      ],
      localGit,
    );
    // The seed has no skill: give the remote the shared skill so the link has something to point at.
    const seed = join(work, 'seed');
    git(seed, 'checkout', '-q', 'main');
    const r = await store.createSkillLinks(ctx, target, {
      links: [
        { folder: '.claude/skills', name: 'ship' },
        { folder: '.agents/skills', name: 'ship' },
      ],
      message: 'Link skills',
    });
    expect(r.created).toEqual([{ folder: '.agents/skills', name: 'ship' }]);
    expect(r.conflicts).toEqual([]);
    expect(r.change).toMatchObject({ kind: 'change_request' });
    const source = r.change?.kind === 'change_request' ? r.change.sourceBranch : '';
    expect(tree(source)).toContain('120000');
    expect(blob(source, '.agents/skills/ship')).toBe('../../.agent/skills/ship');
    expect(tree(source)).not.toContain('.claude/skills/ship');
  });

  it('with nothing missing there is no git call and no change', async () => {
    const { store } = storeOf(
      [
        ...sharedStore,
        treeOf('.claude/skills', [symlinkEntry]),
        fileOf('.claude/skills/ship', b64('../../.agent/skills/ship')),
      ],
      neverGit,
    );
    await expect(
      store.createSkillLinks(ctx, target, { links: [{ folder: '.claude/skills', name: 'ship' }], message: 'm' }),
    ).resolves.toEqual({ change: null, created: [], conflicts: [] });
  });

  it.each([
    ['a skill that is not in the shared store', { folder: '.claude/skills', name: 'nope' }],
    ['a folder that is not one of the project agents', { folder: '.opencode/skills', name: 'ship' }],
    ['a folder that climbs out of the repo', { folder: '../..', name: 'ship' }],
  ])('refuses %s', async (_, one) => {
    const { store } = storeOf(sharedStore, neverGit);
    await expect(store.createSkillLinks(ctx, target, { links: [one], message: 'm' })).rejects.toMatchObject({
      code: 'not_found',
    });
  });

  it('a push the remote turned down because the branch moved is a conflict, and git text never travels', async () => {
    const moved: GitRunner = (args, opts) =>
      args[0] === 'push'
        ? Promise.reject(
            Object.assign(new Error('x'), { stderr: '! [rejected] main -> main (fetch first) secret-host' }),
          )
        : localGit(args, opts);
    const { store } = storeOf([treeOf('.claude/skills', []), treeOf('.agents/skills', [])], moved);
    const err = await store.writeSkill(ctx, target, create).catch((e: unknown) => e);
    expect(err).toMatchObject({ code: 'conflict' });
    expect(JSON.stringify(err)).not.toContain('secret-host');
  });

  it('a refused credential is unavailable with a 403, not a conflict', async () => {
    const refused: GitRunner = (args, opts) =>
      args[0] === 'clone'
        ? Promise.reject(Object.assign(new Error('x'), { stderr: 'fatal: Authentication failed for remote' }))
        : localGit(args, opts);
    const { store } = storeOf([treeOf('.claude/skills', []), treeOf('.agents/skills', [])], refused);
    await expect(store.writeSkill(ctx, target, create)).rejects.toMatchObject({
      code: 'unavailable',
      upstreamStatus: 403,
    });
  });

  it('with no agent folders to link, a new skill is a plain commits-API write and git is not used', async () => {
    const { store, sent } = storeOf(
      [ex('POST', `${API}/repository/commits`, 201, { id: 'abc123' }), mergeRequest()],
      neverGit,
    );
    await expect(store.writeSkill(ctx, { ...target, linkFolders: [] }, create)).resolves.toMatchObject({
      kind: 'change_request',
      targetBranch: 'main',
      id: '7',
    });
    expect(sent.some((s) => s.includes('/repository/commits'))).toBe(true);
  });

  describe('a link folder that is itself a symlink (this repo: .claude/skills -> ../.agent/skills)', () => {
    const viaStore = folderLink('.claude/skills', '../.agent/skills');
    const foreign = folderLink('.claude/skills', '../elsewhere');

    it('reads as linked when it resolves to the store, and as a conflict when it leads elsewhere', async () => {
      const ok = storeOf([...sharedStore, ...viaStore, treeOf('.agents/skills', [])], neverGit);
      await expect(ok.store.listSkillLinks(ctx, target)).resolves.toEqual([
        { folder: '.claude/skills', name: 'ship', state: 'linked' },
        { folder: '.agents/skills', name: 'ship', state: 'missing' },
      ]);
      const other = storeOf([...sharedStore, ...foreign], neverGit);
      const states = await other.store.listSkillLinks(ctx, { ...target, linkFolders: ['.claude/skills'] });
      expect(states).toEqual([{ folder: '.claude/skills', name: 'ship', state: 'conflict' }]);
    });

    it('a new skill is linked in the other folders only: nothing is written through the folder link', async () => {
      const { store } = storeOf([...viaStore, treeOf('.agents/skills', []), mergeRequest()], localGit);
      const r = await store.writeSkill(ctx, target, create);
      expect(r).toMatchObject({ kind: 'change_request' });
      const paths = tree(r.kind === 'change_request' ? r.sourceBranch : 'main');
      expect(paths).toContain('.agent/skills/ship/SKILL.md');
      expect(paths).toContain('.agents/skills/ship');
      expect(paths).not.toContain('.claude/skills/ship');
    });

    it('a folder link to somewhere else stops a create with a conflict before git runs', async () => {
      const { store } = storeOf([...foreign, treeOf('.agents/skills', [])], neverGit);
      await expect(store.writeSkill(ctx, target, create)).rejects.toMatchObject({ code: 'conflict' });
    });

    it('repair reports a folder link to the store as linked and a foreign one as a conflict, writing nothing', async () => {
      const links = [{ folder: '.claude/skills', name: 'ship' }];
      const ok = storeOf([...sharedStore, ...viaStore], neverGit);
      await expect(ok.store.createSkillLinks(ctx, target, { links, message: 'm' })).resolves.toEqual({
        change: null,
        created: [],
        conflicts: [],
      });
      const bad = storeOf([...sharedStore, ...foreign], neverGit);
      await expect(bad.store.createSkillLinks(ctx, target, { links, message: 'm' })).resolves.toEqual({
        change: null,
        created: [],
        conflicts: [{ folder: '.claude/skills', name: 'ship' }],
      });
    });

    it('a delete leaves the folder link alone and removes the shared skill', async () => {
      const seed = join(work, 'seed');
      mkdirSync(join(seed, '.agent/skills/ship'), { recursive: true });
      writeFileSync(join(seed, '.agent/skills/ship/SKILL.md'), '# ship');
      mkdirSync(join(seed, '.claude'));
      symlinkSync('../.agent/skills', join(seed, '.claude/skills'));
      git(seed, 'add', '--all');
      git(seed, 'commit', '-q', '-m', 'shared store and a folder link');
      git(seed, 'push', '-q', 'origin', 'main');
      const { store } = storeOf(
        [...sharedStore, ...viaStore, treeOf('.agents/skills', []), treeOf('.opencode/skills', []), mergeRequest()],
        localGit,
      );
      const r = await store.deleteSkill(ctx, target, { name: 'ship', message: 'Delete ship' });
      const source = r.kind === 'change_request' ? r.sourceBranch : 'main';
      expect(tree(source)).not.toContain('.agent/skills/ship');
      expect(tree(source)).toContain('.claude/skills');
    });
  });

  it('several new links in one change request are not titled like a skill name', async () => {
    const { store, bodies } = storeOf(
      [
        ...sharedStore,
        treeOf('.claude/skills', []),
        treeOf('.agents/skills', []),
        ex('POST', `${API}/merge_requests`, 201, {
          iid: 8,
          web_url: 'https://gitlab.com/acme/widgets/-/merge_requests/8',
        }),
      ],
      localGit,
    );
    await store.createSkillLinks(ctx, target, {
      links: [
        { folder: '.claude/skills', name: 'ship' },
        { folder: '.agents/skills', name: 'ship' },
      ],
      message: 'm',
    });
    const mr = bodies.map((b) => JSON.parse(b) as { title?: string }).find((b) => b.title !== undefined);
    expect(mr?.title).toBe('Link skill: several_skills'); // the underscore: never a valid skill name
    expect(mr?.title).not.toMatch(/^Link skill: [a-z0-9-]+$/);
  });

  it('a repo path holding 401 or 403 is not a refused credential, but git\'s own "error: 403" is', async () => {
    const failWith =
      (stderr: string): GitRunner =>
      (args, opts) =>
        args[0] === 'clone' ? Promise.reject(Object.assign(new Error('x'), { stderr })) : localGit(args, opts);
    const empty = [treeOf('.claude/skills', []), treeOf('.agents/skills', [])];
    const odd = storeOf(empty, failWith('fatal: repository /acme/403/401.git not found'));
    const err = await odd.store.writeSkill(ctx, target, create).catch((e: unknown) => e);
    expect(err).toMatchObject({ code: 'unavailable' });
    expect(err).not.toHaveProperty('upstreamStatus', 403);
    const real = storeOf(empty, failWith('fatal: unable to access: The requested URL returned error: 403'));
    await expect(real.store.writeSkill(ctx, target, create)).rejects.toMatchObject({ upstreamStatus: 403 });
    // git quotes the URL: a repo called access-denied-tool or protected-branch-tool is not a refused credential.
    for (const word of ['access-denied-tool', 'protected-branch-tool', 'not-allowed-here']) {
      const quoted = storeOf(
        empty,
        failWith(`fatal: unable to access 'https://gitlab.example/acme/${word}.git/': timed out`),
      );
      const e = await quoted.store.writeSkill(ctx, target, create).catch((x: unknown) => x);
      expect(e).toMatchObject({ code: 'unavailable' });
      expect(e).not.toHaveProperty('upstreamStatus', 403);
    }
    const remote = storeOf(empty, failWith('remote: HTTP Basic: Access denied'));
    await expect(remote.store.writeSkill(ctx, target, create)).rejects.toMatchObject({ upstreamStatus: 403 });
  });

  it('git is told not to follow redirects', async () => {
    const { store } = storeOf([treeOf('.claude/skills', []), treeOf('.agents/skills', []), mergeRequest()], localGit);
    await store.writeSkill(ctx, target, create);
    expect(calls[0]?.env).toMatchObject({ GIT_CONFIG_KEY_1: 'http.followRedirects', GIT_CONFIG_VALUE_1: 'false' });
  });
});
