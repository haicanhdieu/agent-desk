import { generateKeyPairSync } from 'node:crypto';
import { readFileSync } from 'node:fs';
import type { CodePart, ConnectionContext, PluginDeps, RepoTarget } from '@agentdesk/plugin-sdk';
import { recordedTransport, type RecordedExchange } from '@agentdesk/plugin-sdk/testkit';
import { describe, expect, it } from 'vitest';
import { githubProvider } from '../src/index';

const { privateKey } = generateKeyPairSync('rsa', { modulusLength: 2048 });
const PEM = privateKey.export({ type: 'pkcs8', format: 'pem' }).toString();
const NOW = new Date('2026-11-12T10:00:00Z');
const API = 'https://api.github.com';
const REPO = `${API}/repos/acme/widgets`;
const CONTENTS = `${REPO}/contents`;
const GIT = `${REPO}/git`;

const fixture = (name: string): unknown =>
  JSON.parse(readFileSync(new URL(`./fixtures/${name}`, import.meta.url), 'utf8'));

interface Seen {
  method: string;
  url: string;
  body: string | null;
}

function spied(exchanges: RecordedExchange[]): { fetch: typeof fetch; seen: Seen[] } {
  const t = recordedTransport(exchanges);
  const seen: Seen[] = [];
  const spy: typeof fetch = (input, init) => {
    seen.push({
      method: (init?.method ?? 'GET').toUpperCase(),
      url: input instanceof Request ? input.url : String(input),
      body: typeof init?.body === 'string' ? init.body : null,
    });
    return t.fetch(input, init);
  };
  return { fetch: spy, seen };
}

function codeOf(fetchFn: typeof fetch): CodePart {
  const deps: PluginDeps = {
    config: {},
    fetch: fetchFn,
    now: () => NOW,
    publicOrigin: 'https://desk.test',
    log: { warn: () => undefined },
  };
  const code = githubProvider.create(deps).code;
  if (!code) throw new Error('github has no code part');
  return code;
}

const conn: ConnectionContext = {
  connectionId: 'c1',
  externalId: '4242',
  config: { appId: '123' },
  credential: { privateKey: PEM },
};
const target: RepoTarget = {
  repoPath: 'acme/widgets',
  skillFolders: ['.agent/skills', '.claude/skills'],
  linkFolders: ['.claude/skills', '.agents/skills'],
};
const mint: RecordedExchange = {
  method: 'POST',
  url: `${API}/app/installations/4242/access_tokens`,
  status: 201,
  body: fixture('installation.token.json'),
};
const ex = (method: string, url: string, status: number, body?: unknown): RecordedExchange => ({
  method,
  url,
  status,
  ...(body === undefined ? {} : { body }),
});
const bodyOf = (s: Seen | undefined): Record<string, unknown> => JSON.parse(s?.body ?? '{}') as Record<string, unknown>;

const branchUrl = `${REPO}/branches/main`;
const unprotected = ex('GET', branchUrl, 200, { protected: false, commit: { sha: 'base1' } });
const protectedBranch = ex('GET', branchUrl, 200, { protected: true, commit: { sha: 'base1' } });
/** The default branch's head, read before the checks of a tree commit and used as its parent. */
const mainHead = ex('GET', `${GIT}/ref/heads/main`, 200, { object: { sha: 'base1' } });
/** The Git Data API calls of one tree commit; `branch` is the ref it moves. */
const treeCommit = (branch = 'main', commit = 'c9'): RecordedExchange[] => [
  mainHead,
  ex('GET', `${GIT}/commits/base1`, 200, { tree: { sha: 'tree0' } }),
  ex('POST', `${GIT}/blobs`, 201, { sha: 'blob1' }),
  ex('POST', `${GIT}/trees`, 201, { sha: 'tree1' }),
  ex('POST', `${GIT}/commits`, 201, { sha: commit }),
  ex('PATCH', `${GIT}/refs/heads/${branch}`, 200, {}),
];
/** The branch every skill write goes to, and the calls that create it and open the pull request from it. */
const sourceOf = (action: string, name: string): string =>
  `agent-desk/skill-${action}-${name}-${NOW.getTime().toString(36)}`;
const newBranch = ex('POST', `${REPO}/git/refs`, 201, {});
const openPull = (n = 9): RecordedExchange =>
  ex('POST', `${REPO}/pulls`, 201, { number: n, html_url: `https://github.com/acme/widgets/pull/${n}` });
const link = (to: string): unknown => ({ type: 'symlink', target: to });
const CANON = '../../.agent/skills/new-skill';
const create = { name: 'new-skill', body: '# hi', message: 'Add new-skill' };
const skillFile = fixture('contents.skill-file.json');

describe('writeSkill with agent links', () => {
  it('creates the shared SKILL.md and a mode-120000 relative link per agent folder in one commit on a new branch, even when the default branch is not protected', async () => {
    const source = sourceOf('create', 'new-skill');
    const t = spied([mint, unprotected, newBranch, ...treeCommit(source), openPull()]);
    await expect(codeOf(t.fetch).writeSkill(conn, target, create)).resolves.toMatchObject({
      kind: 'change_request',
      sourceBranch: source,
      targetBranch: 'main',
    });
    const blobs = t.seen.filter((s) => s.url === `${GIT}/blobs`).map((s) => bodyOf(s).content);
    expect(blobs).toEqual(['# hi', CANON, CANON]);
    expect(bodyOf(t.seen.find((s) => s.url === `${GIT}/trees`))).toEqual({
      base_tree: 'tree0',
      tree: [
        { path: '.agent/skills/new-skill/SKILL.md', mode: '100644', type: 'blob', sha: 'blob1' },
        { path: '.claude/skills/new-skill', mode: '120000', type: 'blob', sha: 'blob1' },
        { path: '.agents/skills/new-skill', mode: '120000', type: 'blob', sha: 'blob1' },
      ],
    });
    expect(bodyOf(t.seen.find((s) => s.url === `${GIT}/commits` && s.method === 'POST'))).toMatchObject({
      parents: ['base1'],
      tree: 'tree1',
    });
    expect(bodyOf(t.seen.find((s) => s.method === 'PATCH'))).toEqual({ sha: 'c9', force: false });
    expect(t.seen.some((s) => s.method === 'PATCH' && s.url === `${GIT}/refs/heads/main`)).toBe(false);
    // The contents API, which cannot write a link, is not used for the create.
    expect(t.seen.some((s) => s.method === 'PUT')).toBe(false);
  });

  it('a protected default branch gets the same new branch and pull request', async () => {
    const source = `agent-desk/skill-create-new-skill-${NOW.getTime().toString(36)}`;
    const t = spied([
      mint,
      protectedBranch,
      ex('POST', `${REPO}/git/refs`, 201, {}),
      ...treeCommit(source),
      ex('POST', `${REPO}/pulls`, 201, { number: 9, html_url: 'https://github.com/acme/widgets/pull/9' }),
    ]);
    await expect(codeOf(t.fetch).writeSkill(conn, target, create)).resolves.toEqual({
      kind: 'change_request',
      sourceBranch: source,
      targetBranch: 'main',
      url: 'https://github.com/acme/widgets/pull/9',
      id: '9',
    });
    expect(t.seen.some((s) => s.method === 'PATCH' && s.url === `${GIT}/refs/heads/${source}`)).toBe(true);
  });

  it.each([
    ['a regular file', skillFile],
    ['a folder', []],
    ['a link to somewhere else', link('../../docs/other')],
  ])('stops with a conflict, writing nothing, when a link path holds %s', async (_, taken) => {
    const t = spied([
      mint,
      ex('GET', `${CONTENTS}/.claude/skills/new-skill`, 200, taken),
      unprotected,
      ...treeCommit(),
    ]);
    await expect(codeOf(t.fetch).writeSkill(conn, target, create)).rejects.toMatchObject({ code: 'conflict' });
    expect(t.seen.filter((s) => s.method !== 'GET' && !s.url.includes('access_tokens'))).toEqual([]);
  });

  it('stops with a conflict when the shared skill already exists', async () => {
    const t = spied([
      mint,
      mainHead,
      ex('GET', `${CONTENTS}/.agent/skills/new-skill/SKILL.md`, 200, skillFile),
      unprotected,
    ]);
    await expect(codeOf(t.fetch).writeSkill(conn, target, create)).rejects.toMatchObject({ code: 'conflict' });
  });

  it('a branch that moved under the commit is a conflict (the ref update is never forced)', async () => {
    const source = sourceOf('create', 'new-skill');
    const moved = treeCommit(source).map((e) =>
      e.method === 'PATCH' ? ex('PATCH', `${GIT}/refs/heads/${source}`, 422) : e,
    );
    const t = spied([mint, unprotected, newBranch, ...moved]);
    await expect(codeOf(t.fetch).writeSkill(conn, target, create)).rejects.toMatchObject({ code: 'conflict' });
  });

  it('reads the branch head before any check and builds the commit on it, so a path taken meanwhile is a conflict', async () => {
    const t = spied([mint, unprotected, newBranch, ...treeCommit(sourceOf('create', 'new-skill')), openPull()]);
    await codeOf(t.fetch).writeSkill(conn, target, create);
    const heads = t.seen.filter((s) => s.url === `${GIT}/ref/heads/main`);
    expect(heads).toHaveLength(1);
    const firstCheck = t.seen.findIndex((s) => s.url === `${CONTENTS}/.agent/skills/new-skill/SKILL.md`);
    expect(firstCheck).toBeGreaterThan(-1);
    expect(t.seen.indexOf(heads[0] as Seen)).toBeLessThan(firstCheck);
    expect(bodyOf(t.seen.find((s) => s.url === `${GIT}/commits` && s.method === 'POST')).parents).toEqual(['base1']);
  });

  it('with no agent folders to link it is a plain file write', async () => {
    const t = spied([
      mint,
      unprotected,
      newBranch,
      ex('PUT', `${CONTENTS}/.agent/skills/new-skill/SKILL.md`, 201, { commit: { sha: 'c1' } }),
      openPull(),
    ]);
    await expect(codeOf(t.fetch).writeSkill(conn, { ...target, linkFolders: [] }, create)).resolves.toMatchObject({
      kind: 'change_request',
      id: '9',
    });
  });

  it('an edit updates the shared SKILL.md only, with the sha it was read at', async () => {
    const t = spied([
      mint,
      ex('GET', `${CONTENTS}/.agent/skills/deploy/SKILL.md`, 200, skillFile),
      unprotected,
      newBranch,
      ex('PUT', `${CONTENTS}/.agent/skills/deploy/SKILL.md`, 200, { commit: { sha: 'c2' } }),
      openPull(),
    ]);
    await expect(
      codeOf(t.fetch).writeSkill(conn, target, { name: 'deploy', body: 'v2', message: 'Update', sha: 'abc123' }),
    ).resolves.toMatchObject({ kind: 'change_request', id: '9' });
    expect(t.seen.filter((s) => s.method === 'PUT')).toHaveLength(1);
  });
});

describe('deleteSkill with agent links', () => {
  const shared = ex('GET', `${CONTENTS}/.agent/skills/deploy/SKILL.md`, 200, skillFile);

  it('removes the shared skill and the links that resolve to it, and nothing else', async () => {
    const t = spied([
      mint,
      shared,
      ex('GET', `${CONTENTS}/.claude/skills/deploy`, 200, link('../../.agent/skills/deploy')),
      ex('GET', `${CONTENTS}/.agents/skills/deploy`, 200, skillFile), // a regular file: not ours
      ex('GET', `${CONTENTS}/.opencode/skills/deploy`, 200, link('../../.agent/skills/deploy')),
      unprotected,
      newBranch,
      ...treeCommit(sourceOf('delete', 'deploy')),
      openPull(),
    ]);
    const withOpencode = { ...target, linkFolders: [...(target.linkFolders ?? []), '.opencode/skills'] };
    await expect(
      codeOf(t.fetch).deleteSkill(conn, withOpencode, { name: 'deploy', message: 'rm' }),
    ).resolves.toMatchObject({
      kind: 'change_request',
      sourceBranch: sourceOf('delete', 'deploy'),
    });
    expect(bodyOf(t.seen.find((s) => s.url === `${GIT}/trees`)).tree).toEqual([
      { path: '.agent/skills/deploy/SKILL.md', mode: '100644', type: 'blob', sha: null },
      { path: '.claude/skills/deploy', mode: '100644', type: 'blob', sha: null },
      { path: '.opencode/skills/deploy', mode: '100644', type: 'blob', sha: null },
    ]);
  });

  it('a skill that predates the shared store is deleted as before, leaving its folder alone', async () => {
    const legacy = `${CONTENTS}/.claude/skills/deploy/SKILL.md`;
    const t = spied([
      mint,
      ex('GET', `${CONTENTS}/.agent/skills/deploy/SKILL.md`, 404),
      ex('GET', `${CONTENTS}/.agent/skills`, 404),
      ex('GET', legacy, 200, skillFile),
      unprotected,
      newBranch,
      ex('DELETE', legacy, 200, { commit: { sha: 'c3' } }),
      openPull(),
    ]);
    await expect(codeOf(t.fetch).deleteSkill(conn, target, { name: 'deploy', message: 'rm' })).resolves.toMatchObject({
      kind: 'change_request',
    });
    expect(t.seen.some((s) => /\/git\/(blobs|trees|commits)/.test(s.url))).toBe(false);
  });
});

describe('listSkillLinks', () => {
  const store = ex('GET', `${CONTENTS}/.agent/skills`, 200, [
    { name: 'deploy', type: 'dir' },
    { name: 'lint', type: 'dir' },
  ]);
  const files = [
    ex('GET', `${CONTENTS}/.agent/skills/deploy/SKILL.md`, 200, skillFile),
    ex('GET', `${CONTENTS}/.agent/skills/lint/SKILL.md`, 200, skillFile),
  ];

  it('reports linked, missing and conflicting links per agent folder', async () => {
    const t = spied([
      mint,
      store,
      ...files,
      ex('GET', `${CONTENTS}/.claude/skills/deploy`, 200, link('../../.agent/skills/deploy')),
      ex('GET', `${CONTENTS}/.claude/skills/lint`, 200, link('../../.agent/skills/other')),
      ex('GET', `${CONTENTS}/.agents/skills/deploy`, 404),
      ex('GET', `${CONTENTS}/.agents/skills/lint`, 200, []),
    ]);
    await expect(codeOf(t.fetch).listSkillLinks(conn, target)).resolves.toEqual([
      { folder: '.claude/skills', name: 'deploy', state: 'linked' },
      { folder: '.claude/skills', name: 'lint', state: 'conflict' },
      { folder: '.agents/skills', name: 'deploy', state: 'missing' },
      { folder: '.agents/skills', name: 'lint', state: 'conflict' },
    ]);
  });

  it('an absolute or escaping link target is a conflict, not a link', async () => {
    const t = spied([
      mint,
      store,
      ...files,
      ex('GET', `${CONTENTS}/.claude/skills/deploy`, 200, link('/etc/passwd')),
      ex('GET', `${CONTENTS}/.claude/skills/lint`, 200, link('../../../../outside')),
    ]);
    const states = await codeOf(t.fetch).listSkillLinks(conn, { ...target, linkFolders: ['.claude/skills'] });
    expect(states.map((s) => s.state)).toEqual(['conflict', 'conflict']);
  });

  it('no agent folders or no shared skills: nothing to report', async () => {
    const t = spied([mint, store, ...files]);
    await expect(codeOf(t.fetch).listSkillLinks(conn, { ...target, linkFolders: [] })).resolves.toEqual([]);
    const empty = spied([mint, ex('GET', `${CONTENTS}/.agent/skills`, 404)]);
    await expect(codeOf(empty.fetch).listSkillLinks(conn, target)).resolves.toEqual([]);
  });
});

describe('createSkillLinks', () => {
  const store = ex('GET', `${CONTENTS}/.agent/skills`, 200, [{ name: 'deploy', type: 'dir' }]);
  const file = ex('GET', `${CONTENTS}/.agent/skills/deploy/SKILL.md`, 200, skillFile);
  const input = {
    links: [
      { folder: '.claude/skills', name: 'deploy' },
      { folder: '.agents/skills', name: 'deploy' },
    ],
    message: 'Link skills',
  };

  it('creates only the missing links, leaves correct ones alone and reports a taken path', async () => {
    const t = spied([
      mint,
      store,
      file,
      ex('GET', `${CONTENTS}/.claude/skills/deploy`, 200, link('../../.agent/skills/deploy')),
      ex('GET', `${CONTENTS}/.agents/skills/deploy`, 404),
      unprotected,
      newBranch,
      ...treeCommit(sourceOf('link', 'deploy')),
      openPull(),
    ]);
    const r = await codeOf(t.fetch).createSkillLinks(conn, target, input);
    expect(r).toMatchObject({
      change: { kind: 'change_request', targetBranch: 'main' },
      created: [{ folder: '.agents/skills', name: 'deploy' }],
      conflicts: [],
    });
    expect(bodyOf(t.seen.find((s) => s.url === `${GIT}/trees`)).tree).toEqual([
      { path: '.agents/skills/deploy', mode: '120000', type: 'blob', sha: 'blob1' },
    ]);
  });

  it('reports a conflict and does not touch the path', async () => {
    const t = spied([
      mint,
      store,
      file,
      ex('GET', `${CONTENTS}/.claude/skills/deploy`, 200, skillFile),
      ex('GET', `${CONTENTS}/.agents/skills/deploy`, 404),
      unprotected,
      newBranch,
      ...treeCommit(sourceOf('link', 'deploy')),
      openPull(),
    ]);
    const r = await codeOf(t.fetch).createSkillLinks(conn, target, input);
    expect(r.conflicts).toEqual([{ folder: '.claude/skills', name: 'deploy' }]);
    expect(r.created).toEqual([{ folder: '.agents/skills', name: 'deploy' }]);
  });

  it('with nothing missing there is no commit at all', async () => {
    const t = spied([
      mint,
      mainHead,
      store,
      file,
      ex('GET', `${CONTENTS}/.claude/skills/deploy`, 200, link('../../.agent/skills/deploy')),
    ]);
    await expect(
      codeOf(t.fetch).createSkillLinks(conn, target, { ...input, links: input.links.slice(0, 1) }),
    ).resolves.toEqual({ change: null, created: [], conflicts: [] });
    expect(t.seen.filter((s) => s.method !== 'GET' && !s.url.includes('access_tokens'))).toEqual([]);
  });

  it('the links come as a pull request on a protected default branch too', async () => {
    const source = `agent-desk/skill-link-deploy-${NOW.getTime().toString(36)}`;
    const t = spied([
      mint,
      store,
      file,
      ex('GET', `${CONTENTS}/.claude/skills/deploy`, 404),
      protectedBranch,
      ex('POST', `${REPO}/git/refs`, 201, {}),
      ...treeCommit(source),
      ex('POST', `${REPO}/pulls`, 201, { number: 4, html_url: 'https://github.com/acme/widgets/pull/4' }),
    ]);
    const r = await codeOf(t.fetch).createSkillLinks(conn, target, { ...input, links: input.links.slice(0, 1) });
    expect(r.change).toMatchObject({ kind: 'change_request', sourceBranch: source, id: '4' });
  });

  it.each([
    ['a skill that is not in the shared store', { folder: '.claude/skills', name: 'nope' }],
    ['a folder that is not one of the project agents', { folder: '.opencode/skills', name: 'deploy' }],
    ['a folder that climbs out of the repo', { folder: '../..', name: 'deploy' }],
  ])('refuses %s', async (_, one) => {
    const t = spied([mint, mainHead, store, file]);
    await expect(codeOf(t.fetch).createSkillLinks(conn, target, { ...input, links: [one] })).rejects.toMatchObject({
      code: 'not_found',
    });
  });
});

describe('skills stored before the shared store', () => {
  it('stay listed and readable next to shared ones, and the shared one wins a name clash', async () => {
    const t = spied([
      mint,
      ex('GET', `${CONTENTS}/.agent/skills`, 200, [{ name: 'deploy', type: 'dir' }]),
      ex('GET', `${CONTENTS}/.agent/skills/deploy/SKILL.md`, 200, skillFile),
      ex('GET', `${CONTENTS}/.claude/skills`, 200, [
        { name: 'deploy', type: 'dir' },
        { name: 'old', type: 'dir' },
        { name: 'linked', type: 'symlink' },
      ]),
      ex('GET', `${CONTENTS}/.claude/skills/old/SKILL.md`, 200, skillFile),
    ]);
    const skills = await codeOf(t.fetch).listSkills(conn, target);
    expect(skills.map((s) => `${s.folder}:${s.name}`)).toEqual(['.agent/skills:deploy', '.claude/skills:old']);
  });
});

describe('a link folder that is itself a symlink (this repo: .claude/skills -> ../.agent/skills)', () => {
  const folderLink = (to: string): RecordedExchange => ex('GET', `${CONTENTS}/.claude/skills`, 200, link(to));
  const viaStore = folderLink('../.agent/skills');
  const foreign = folderLink('../elsewhere');
  const store = ex('GET', `${CONTENTS}/.agent/skills`, 200, [{ name: 'deploy', type: 'dir' }]);
  const file = ex('GET', `${CONTENTS}/.agent/skills/deploy/SKILL.md`, 200, skillFile);
  const noWrites = (t: { seen: Seen[] }): Seen[] =>
    t.seen.filter((s) => s.method !== 'GET' && !s.url.includes('access_tokens'));

  it('reads as linked when it resolves to the store, and as a conflict when it leads elsewhere', async () => {
    const one = { ...target, linkFolders: ['.claude/skills'] };
    const ok = spied([mint, store, file, viaStore]);
    await expect(codeOf(ok.fetch).listSkillLinks(conn, one)).resolves.toEqual([
      { folder: '.claude/skills', name: 'deploy', state: 'linked' },
    ]);
    const bad = spied([mint, store, file, foreign]);
    await expect(codeOf(bad.fetch).listSkillLinks(conn, one)).resolves.toEqual([
      { folder: '.claude/skills', name: 'deploy', state: 'conflict' },
    ]);
  });

  it('a new skill is linked in the other folders only: nothing is written through the folder link', async () => {
    const t = spied([
      mint,
      viaStore,
      unprotected,
      newBranch,
      ...treeCommit(sourceOf('create', 'new-skill')),
      openPull(),
    ]);
    await codeOf(t.fetch).writeSkill(conn, target, create);
    expect(bodyOf(t.seen.find((s) => s.url === `${GIT}/trees`)).tree).toEqual([
      { path: '.agent/skills/new-skill/SKILL.md', mode: '100644', type: 'blob', sha: 'blob1' },
      { path: '.agents/skills/new-skill', mode: '120000', type: 'blob', sha: 'blob1' },
    ]);
  });

  it('a folder link to somewhere else stops a create with a conflict, writing nothing', async () => {
    const t = spied([mint, foreign, unprotected, ...treeCommit()]);
    await expect(codeOf(t.fetch).writeSkill(conn, target, create)).rejects.toMatchObject({ code: 'conflict' });
    expect(noWrites(t)).toEqual([]);
  });

  it('repair reports a folder link to the store as linked and a foreign one as a conflict, writing nothing', async () => {
    const input = { links: [{ folder: '.claude/skills', name: 'deploy' }], message: 'm' };
    const ok = spied([mint, mainHead, store, file, viaStore]);
    await expect(codeOf(ok.fetch).createSkillLinks(conn, target, input)).resolves.toEqual({
      change: null,
      created: [],
      conflicts: [],
    });
    const bad = spied([mint, mainHead, store, file, foreign]);
    await expect(codeOf(bad.fetch).createSkillLinks(conn, target, input)).resolves.toEqual({
      change: null,
      created: [],
      conflicts: [{ folder: '.claude/skills', name: 'deploy' }],
    });
    expect(noWrites(ok)).toEqual([]);
    expect(noWrites(bad)).toEqual([]);
  });

  it('a delete leaves the folder link alone', async () => {
    const t = spied([
      mint,
      ex('GET', `${CONTENTS}/.agent/skills/deploy/SKILL.md`, 200, skillFile),
      viaStore,
      unprotected,
      newBranch,
      ...treeCommit(sourceOf('delete', 'deploy')),
      openPull(),
    ]);
    await codeOf(t.fetch).deleteSkill(conn, target, { name: 'deploy', message: 'rm' });
    expect(bodyOf(t.seen.find((s) => s.url === `${GIT}/trees`)).tree).toEqual([
      { path: '.agent/skills/deploy/SKILL.md', mode: '100644', type: 'blob', sha: null },
    ]);
  });

  it('several new links in one pull request are not titled like a skill name', async () => {
    const t = spied([
      mint,
      store,
      file,
      protectedBranch,
      ex('POST', `${REPO}/git/refs`, 201, {}),
      ...treeCommit(`agent-desk/skill-link-several_skills-${NOW.getTime().toString(36)}`),
      ex('POST', `${REPO}/pulls`, 201, { number: 5, html_url: 'https://github.com/acme/widgets/pull/5' }),
    ]);
    const links = [
      { folder: '.claude/skills', name: 'deploy' },
      { folder: '.agents/skills', name: 'deploy' },
    ];
    await codeOf(t.fetch).createSkillLinks(conn, target, { links, message: 'm' });
    const pull = bodyOf(t.seen.find((s) => s.url === `${REPO}/pulls`));
    expect(pull.title).toBe('Link skill: several_skills');
  });
});
