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

const fixture = (name: string): unknown =>
  JSON.parse(readFileSync(new URL(`./fixtures/${name}`, import.meta.url), 'utf8'));

interface Seen {
  method: string;
  url: string;
  headers: Record<string, string>;
  body: string | null;
}

function spied(exchanges: RecordedExchange[]): { fetch: typeof fetch; seen: Seen[]; unmatched(): string[] } {
  const t = recordedTransport(exchanges);
  const seen: Seen[] = [];
  const spy: typeof fetch = (input, init) => {
    seen.push({
      method: (init?.method ?? 'GET').toUpperCase(),
      url: input instanceof Request ? input.url : String(input),
      headers: Object.fromEntries(new Headers(init?.headers).entries()),
      body: typeof init?.body === 'string' ? init.body : null,
    });
    return t.fetch(input, init);
  };
  return { fetch: spy, seen, unmatched: t.unmatched };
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
const target: RepoTarget = { repoPath: 'acme/widgets', skillFolders: ['.claude/skills'] };
const mint: RecordedExchange = {
  method: 'POST',
  url: `${API}/app/installations/4242/access_tokens`,
  status: 201,
  body: fixture('installation.token.json'),
};

const dir = `${REPO}/contents/.claude/skills`;
const skillFile = `${dir}/deploy/SKILL.md`;
const branchUrl = `${REPO}/branches/main`;
const refsUrl = `${REPO}/git/refs`;
const pullsUrl = `${REPO}/pulls`;
const SOURCE_BRANCH = `agent-desk/skill-create-new-skill-${NOW.getTime().toString(36)}`;
const newSkillFile = `${dir}/new-skill/SKILL.md`;

const ex = (method: string, url: string, status: number, body?: unknown): RecordedExchange => ({
  method,
  url,
  status,
  ...(body === undefined ? {} : { body }),
});
const bodyOf = (s: Seen | undefined): Record<string, unknown> => JSON.parse(s?.body ?? '{}') as Record<string, unknown>;
const unprotected = ex('GET', branchUrl, 200, { protected: false, commit: { sha: 'base1' } });
const protectedBranch = ex('GET', branchUrl, 200, { protected: true, commit: { sha: 'base1' } });
const create = { name: 'new-skill', body: '# hi', message: 'Add new-skill' };

describe('listSkills', () => {
  it('lists the skill folders of the default folder with their descriptions, skipping files and bad names', async () => {
    const t = spied([
      mint,
      ex('GET', dir, 200, fixture('contents.skills-dir.json')),
      ex('GET', skillFile, 200, fixture('contents.skill-file.json')),
    ]);
    await expect(codeOf(t.fetch).listSkills(conn, target)).resolves.toEqual([
      { name: 'deploy', description: 'Ship it', folder: '.claude/skills' },
    ]);
  });

  it('the folder searched first wins and a directory without SKILL.md is not a skill', async () => {
    const other = `${REPO}/contents/.agents/skills`;
    const t = spied([
      mint,
      ex('GET', dir, 200, fixture('contents.skills-dir.json')),
      ex('GET', skillFile, 200, fixture('contents.skill-file.json')),
      ex('GET', other, 200, [
        { name: 'deploy', type: 'dir' },
        { name: 'lint', type: 'dir' },
        { name: 'empty', type: 'dir' },
      ]),
      ex('GET', `${other}/lint/SKILL.md`, 200, fixture('contents.skill-file.json')),
    ]);
    const skills = await codeOf(t.fetch).listSkills(conn, {
      ...target,
      skillFolders: ['.claude/skills', '.agents/skills'],
    });
    expect(skills.map((s) => `${s.folder}:${s.name}`)).toEqual(['.claude/skills:deploy', '.agents/skills:lint']);
  });

  it('searches the folders the host passes, with no built-in default folder', async () => {
    const custom = `${REPO}/contents/.x-agent/skills`;
    const t = spied([
      mint,
      ex('GET', custom, 200, [{ name: 'deploy', type: 'dir' }]),
      ex('GET', `${custom}/deploy/SKILL.md`, 200, fixture('contents.skill-file.json')),
    ]);
    const skills = await codeOf(t.fetch).listSkills(conn, {
      repoPath: 'acme/widgets',
      skillFolders: ['.x-agent/skills'],
    });
    expect(skills.map((s) => `${s.folder}:${s.name}`)).toEqual(['.x-agent/skills:deploy']);
    expect(t.seen.some((s) => s.url.includes('.claude'))).toBe(false);
  });

  it('no folders passed by the host means nothing is searched', async () => {
    const t = spied([]);
    await expect(codeOf(t.fetch).listSkills(conn, { repoPath: 'acme/widgets' })).resolves.toEqual([]);
    expect(t.seen).toEqual([]);
  });

  it('a missing folder has no skills', async () => {
    const t = spied([mint, ex('GET', dir, 404)]);
    await expect(codeOf(t.fetch).listSkills(conn, target)).resolves.toEqual([]);
  });
});

describe('readSkill', () => {
  it('returns the decoded body, the file sha and the folder', async () => {
    const t = spied([mint, ex('GET', skillFile, 200, fixture('contents.skill-file.json'))]);
    await expect(codeOf(t.fetch).readSkill(conn, target, 'deploy')).resolves.toEqual({
      name: 'deploy',
      body: '---\nname: deploy\ndescription: Ship it\n---\nRun the deploy.\n',
      sha: 'abc123',
      folder: '.claude/skills',
    });
  });

  it('a missing skill is not_found with the skill_not_found reason', async () => {
    const t = spied([mint, ex('GET', skillFile, 404), ex('GET', dir, 404)]);
    await expect(codeOf(t.fetch).readSkill(conn, target, 'deploy')).rejects.toMatchObject({
      code: 'not_found',
      reason: 'skill_not_found',
    });
  });

  it('follows a skill folder that is a symlink and reports the real folder', async () => {
    const t = spied([
      mint,
      ex('GET', skillFile, 404),
      ex('GET', dir, 200, { type: 'symlink', target: '../shared/skills' }),
      ex('GET', `${REPO}/contents/shared/skills`, 200, fixture('contents.skills-dir.json')),
      ex('GET', `${REPO}/contents/shared/skills/deploy/SKILL.md`, 200, fixture('contents.skill-file.json')),
    ]);
    await expect(codeOf(t.fetch).readSkill(conn, target, 'deploy')).resolves.toMatchObject({
      name: 'deploy',
      folder: 'shared/skills',
    });
  });

  it('does not read a SKILL.md link that leads to a file outside the skill folders', async () => {
    const t = spied([
      mint,
      ex('GET', skillFile, 200, { type: 'symlink', target: '../../../.github/CODEOWNERS' }),
      ex('GET', `${REPO}/contents/.github/CODEOWNERS`, 200, fixture('contents.skill-file.json')),
    ]);
    await expect(codeOf(t.fetch).readSkill(conn, target, 'deploy')).rejects.toMatchObject({
      reason: 'skill_not_found',
    });
  });

  it('refuses a skill name that is not a plain folder name before any request', async () => {
    const t = spied([mint]);
    await expect(codeOf(t.fetch).readSkill(conn, target, '../x')).rejects.toMatchObject({ code: 'not_found' });
    expect(t.seen).toEqual([]);
  });
});

describe('writeSkill', () => {
  it('opens a change request for a new skill even when the default branch is not protected', async () => {
    const t = spied([
      mint,
      ex('GET', dir, 200, []),
      unprotected,
      ex('POST', refsUrl, 201, {}),
      ex('PUT', newSkillFile, 201, { commit: { sha: 'c1' } }),
      ex('POST', pullsUrl, 201, { number: 9, html_url: 'https://github.com/acme/widgets/pull/9' }),
    ]);
    await expect(codeOf(t.fetch).writeSkill(conn, target, create)).resolves.toMatchObject({
      kind: 'change_request',
      sourceBranch: SOURCE_BRANCH,
      targetBranch: 'main',
      id: '9',
    });
    const put = t.seen.find((s) => s.method === 'PUT');
    expect(bodyOf(put)).toEqual({
      message: 'Add new-skill',
      content: Buffer.from('# hi').toString('base64'),
      branch: SOURCE_BRANCH,
    });
    expect(put?.headers.authorization).toBe('Bearer ghs_0123456789abcdefghijklmnopqrstuv');
  });

  it('updates an existing skill in the folder it is in, with the sha it was read at', async () => {
    const t = spied([
      mint,
      ex('GET', skillFile, 200, fixture('contents.skill-file.json')),
      unprotected,
      ex('POST', refsUrl, 201, {}),
      ex('PUT', skillFile, 200, { commit: { sha: 'c2' } }),
      ex('POST', pullsUrl, 201, { number: 11, html_url: 'https://github.com/acme/widgets/pull/11' }),
    ]);
    await expect(
      codeOf(t.fetch).writeSkill(conn, target, { name: 'deploy', body: 'v2', message: 'Update', sha: 'abc123' }),
    ).resolves.toMatchObject({ kind: 'change_request', id: '11' });
    expect(bodyOf(t.seen.find((s) => s.method === 'PUT'))).toMatchObject({ sha: 'abc123', message: 'Update' });
    expect(bodyOf(t.seen.find((s) => s.method === 'PUT')).branch).toEqual(
      expect.stringMatching(/^agent-desk\/skill-update-/),
    );
  });

  it('opens a change request from a new branch when the default branch is protected', async () => {
    const t = spied([
      mint,
      ex('GET', dir, 200, []),
      protectedBranch,
      ex('POST', refsUrl, 201, {}),
      ex('PUT', newSkillFile, 201, { commit: { sha: 'c1' } }),
      ex('POST', pullsUrl, 201, { number: 9, html_url: 'https://github.com/acme/widgets/pull/9' }),
    ]);
    await expect(codeOf(t.fetch).writeSkill(conn, target, create)).resolves.toEqual({
      kind: 'change_request',
      sourceBranch: SOURCE_BRANCH,
      targetBranch: 'main',
      url: 'https://github.com/acme/widgets/pull/9',
      id: '9',
    });
    expect(bodyOf(t.seen.find((s) => s.url === refsUrl))).toEqual({ ref: `refs/heads/${SOURCE_BRANCH}`, sha: 'base1' });
    expect(bodyOf(t.seen.find((s) => s.method === 'PUT')).branch).toBe(SOURCE_BRANCH);
    expect(bodyOf(t.seen.find((s) => s.url === pullsUrl))).toMatchObject({
      title: 'Create skill: new-skill',
      head: SOURCE_BRANCH,
      base: 'main',
    });
  });

  it.each([409, 422])('a stale or clashing write (%i) is a conflict', async (status) => {
    const t = spied([
      mint,
      ex('GET', dir, 200, []),
      unprotected,
      ex('POST', refsUrl, 201, {}),
      ex('PUT', newSkillFile, status),
      ex('DELETE', `${REPO}/git/refs/heads/${SOURCE_BRANCH}`, 204),
    ]);
    await expect(codeOf(t.fetch).writeSkill(conn, target, create)).rejects.toMatchObject({ code: 'conflict' });
  });

  it('a branch name that already exists is a conflict with the skill_branch_exists reason', async () => {
    const t = spied([
      mint,
      ex('GET', dir, 200, []),
      protectedBranch,
      ex('POST', refsUrl, 422, { message: 'Reference already exists' }),
    ]);
    await expect(codeOf(t.fetch).writeSkill(conn, target, create)).rejects.toMatchObject({
      code: 'conflict',
      reason: 'skill_branch_exists',
    });
  });

  it.each([
    [403, 'skill_cr_permission'],
    [422, 'skill_cr_branch'],
    [500, 'skill_cr_branch'],
  ])('a branch that cannot be created (%i) is %s', async (status, reason) => {
    const t = spied([mint, ex('GET', dir, 200, []), protectedBranch, ex('POST', refsUrl, status, { message: 'nope' })]);
    await expect(codeOf(t.fetch).writeSkill(conn, target, create)).rejects.toMatchObject({ reason });
  });

  it('a failed commit on the new branch is skill_cr_commit and the branch is dropped', async () => {
    const t = spied([
      mint,
      ex('GET', dir, 200, []),
      protectedBranch,
      ex('POST', refsUrl, 201, {}),
      ex('PUT', newSkillFile, 500),
      ex('DELETE', `${refsUrl}/heads/${SOURCE_BRANCH}`, 200),
    ]);
    await expect(codeOf(t.fetch).writeSkill(conn, target, create)).rejects.toMatchObject({ reason: 'skill_cr_commit' });
    expect(t.seen.some((s) => s.method === 'DELETE' && s.url === `${refsUrl}/heads/${SOURCE_BRANCH}`)).toBe(true);
  });

  it('a stale sha on the new branch stays a conflict and the branch is dropped', async () => {
    const t = spied([
      mint,
      ex('GET', dir, 200, []),
      protectedBranch,
      ex('POST', refsUrl, 201, {}),
      ex('PUT', newSkillFile, 409),
      ex('DELETE', `${refsUrl}/heads/${SOURCE_BRANCH}`, 200),
    ]);
    await expect(codeOf(t.fetch).writeSkill(conn, target, create)).rejects.toMatchObject({ code: 'conflict' });
    expect(t.seen.some((s) => s.method === 'DELETE')).toBe(true);
  });

  it('a change request that cannot be opened is skill_cr_change_request, or skill_cr_permission on a 403', async () => {
    const base = [
      mint,
      ex('GET', dir, 200, []),
      protectedBranch,
      ex('POST', refsUrl, 201, {}),
      ex('PUT', newSkillFile, 201, { commit: { sha: 'c1' } }),
      ex('DELETE', `${refsUrl}/heads/${SOURCE_BRANCH}`, 200),
    ];
    await expect(
      codeOf(spied([...base, ex('POST', pullsUrl, 500)]).fetch).writeSkill(conn, target, create),
    ).rejects.toMatchObject({ reason: 'skill_cr_change_request' });
    await expect(
      codeOf(spied([...base, ex('POST', pullsUrl, 403)]).fetch).writeSkill(conn, target, create),
    ).rejects.toMatchObject({ reason: 'skill_cr_permission' });
  });

  it('refuses a skill name that is not a plain folder name before any write', async () => {
    const t = spied([mint]);
    await expect(codeOf(t.fetch).writeSkill(conn, target, { ...create, name: 'Bad Name' })).rejects.toMatchObject({
      code: 'not_found',
    });
    expect(t.seen.filter((s) => s.method !== 'POST')).toEqual([]);
  });
});

describe('deleteSkill', () => {
  it('deletes the SKILL.md at the sha it has now on a new branch, even when the default branch is not protected', async () => {
    const source = `agent-desk/skill-delete-deploy-${NOW.getTime().toString(36)}`;
    const t = spied([
      mint,
      ex('GET', skillFile, 200, fixture('contents.skill-file.json')),
      unprotected,
      ex('POST', refsUrl, 201, {}),
      ex('DELETE', skillFile, 200, { commit: { sha: 'c3' } }),
      ex('POST', pullsUrl, 201, { number: 10, html_url: 'https://github.com/acme/widgets/pull/10' }),
    ]);
    await expect(
      codeOf(t.fetch).deleteSkill(conn, target, { name: 'deploy', message: 'Remove' }),
    ).resolves.toMatchObject({ kind: 'change_request', sourceBranch: source, targetBranch: 'main' });
    expect(bodyOf(t.seen.find((s) => s.method === 'DELETE'))).toEqual({
      message: 'Remove',
      sha: 'abc123',
      branch: source,
    });
  });

  it('opens a change request when the default branch is protected', async () => {
    const source = `agent-desk/skill-delete-deploy-${NOW.getTime().toString(36)}`;
    const t = spied([
      mint,
      ex('GET', skillFile, 200, fixture('contents.skill-file.json')),
      protectedBranch,
      ex('POST', refsUrl, 201, {}),
      ex('DELETE', skillFile, 200, { commit: { sha: 'c3' } }),
      ex('POST', pullsUrl, 201, { number: 10, html_url: 'https://github.com/acme/widgets/pull/10' }),
    ]);
    await expect(
      codeOf(t.fetch).deleteSkill(conn, target, { name: 'deploy', message: 'Remove' }),
    ).resolves.toMatchObject({
      kind: 'change_request',
      sourceBranch: source,
      id: '10',
    });
    expect(bodyOf(t.seen.find((s) => s.method === 'DELETE')).branch).toBe(source);
  });

  it('a skill that is not there is not_found with the skill_not_found reason', async () => {
    const t = spied([mint, ex('GET', skillFile, 404), ex('GET', dir, 404)]);
    await expect(
      codeOf(t.fetch).deleteSkill(conn, target, { name: 'deploy', message: 'Remove' }),
    ).rejects.toMatchObject({
      code: 'not_found',
      reason: 'skill_not_found',
    });
  });
});
