import { readFileSync } from 'node:fs';
import { type CodePart, type ConnectionContext, type PluginDeps } from '@agentdesk/plugin-sdk';
import { recordedTransport, type RecordedExchange } from '@agentdesk/plugin-sdk/testkit';
import { describe, expect, it } from 'vitest';
import { gitlabProvider } from '../src/index';

const API = 'https://gitlab.com/api/v4/projects/acme%2Fwidgets';
const json = (name: string): unknown =>
  JSON.parse(readFileSync(new URL(`./fixtures/${name}`, import.meta.url), 'utf8'));

const ctx: ConnectionContext = {
  connectionId: 'c1',
  externalId: '1',
  config: {},
  credential: { token: `glpat-${'a'.repeat(20)}` },
};
const target = { repoPath: 'acme/widgets', defaultBranch: 'main', skillFolders: ['.claude/skills'] };
const FILE_URL = /repository\/files\/\.claude%2Fskills%2Freview%2FSKILL\.md\?.*ref=main/;
const BLOB = '79f7bbd25901e8334750839545a9bd021f0e4c83';

interface Sent {
  method: string;
  url: string;
  body: unknown;
}

function setup(exchanges: RecordedExchange[]): { code: CodePart; sent: Sent[] } {
  const t = recordedTransport(exchanges);
  const sent: Sent[] = [];
  const deps: PluginDeps = {
    config: {},
    fetch: (input, init) => {
      const body = typeof init?.body === 'string' ? (JSON.parse(init.body) as unknown) : undefined;
      sent.push({ method: init?.method ?? 'GET', url: String(input), body });
      return t.fetch(input, init);
    },
    now: () => new Date('2026-11-12T10:00:00Z'),
    publicOrigin: 'https://desk.test',
    log: { warn: () => undefined },
  };
  const code = gitlabProvider.create(deps).code;
  if (!code) throw new Error('the GitLab provider has no code part');
  return { code, sent };
}

const readExchanges: RecordedExchange[] = [
  { method: 'GET', url: /repository\/tree\?.*path=\.claude%2Fskills/, status: 200, body: json('repository.tree.json') },
  { method: 'GET', url: FILE_URL, status: 200, body: json('repository.files.json') },
];

describe('GitLab skills', () => {
  it('searches the folders the host passes, with no built-in default folder', async () => {
    const { code, sent } = setup([
      {
        method: 'GET',
        url: /repository\/tree\?.*path=\.x-agent%2Fskills/,
        status: 200,
        body: json('repository.tree.json'),
      },
      {
        method: 'GET',
        url: /repository\/files\/\.x-agent%2Fskills%2Freview%2FSKILL\.md\?.*ref=main/,
        status: 200,
        body: json('repository.files.json'),
      },
    ]);
    const skills = await code.listSkills(ctx, { ...target, skillFolders: ['.x-agent/skills'] });
    expect(skills.map((s) => `${s.folder}:${s.name}`)).toEqual(['.x-agent/skills:review']);
    expect(sent.some((s) => s.url.includes('.claude'))).toBe(false);
  });

  it('no folders passed by the host means nothing is searched', async () => {
    const { code, sent } = setup([]);
    expect(await code.listSkills(ctx, { repoPath: 'acme/widgets', defaultBranch: 'main' })).toEqual([]);
    expect(sent).toEqual([]);
  });

  it('lists the skill folders of the default folder', async () => {
    const { code } = setup(readExchanges);
    expect(await code.listSkills(ctx, target)).toEqual([
      { name: 'review', description: 'Review a change', folder: '.claude/skills' },
    ]);
  });

  it('reads a skill with its blob id as the sha', async () => {
    const { code } = setup(readExchanges);
    const skill = await code.readSkill(ctx, target, 'review');
    expect(skill).toMatchObject({ name: 'review', sha: BLOB, folder: '.claude/skills' });
    expect(skill.body).toContain('Read the diff.');
    await expect(code.readSkill(ctx, target, 'missing')).rejects.toMatchObject({ code: 'not_found' });
    await expect(code.readSkill(ctx, target, '../x')).rejects.toMatchObject({ code: 'not_found' });
  });

  it('a new skill never goes to the default branch: it goes to a new branch with a merge request', async () => {
    const { code, sent } = setup([
      { method: 'POST', url: `${API}/repository/commits`, status: 201, body: { id: 'abc123' } },
      {
        method: 'POST',
        url: `${API}/merge_requests`,
        status: 201,
        body: { iid: 12, web_url: 'https://gitlab.com/acme/widgets/-/merge_requests/12' },
      },
    ]);
    const res = await code.writeSkill(ctx, target, { name: 'ship', body: '# ship', message: 'Add ship' });
    expect(res).toMatchObject({ kind: 'change_request', targetBranch: 'main', id: '12' });
    const source = res.kind === 'change_request' ? res.sourceBranch : '';
    const commit = sent.find((s) => s.method === 'POST');
    expect(commit?.body).toEqual({
      branch: source,
      start_branch: 'main',
      commit_message: 'Add ship',
      actions: [
        {
          action: 'create',
          file_path: '.claude/skills/ship/SKILL.md',
          content: Buffer.from('# ship').toString('base64'),
          encoding: 'base64',
        },
      ],
    });
    expect(sent.some((s) => s.method === 'POST' && (s.body as { branch?: string }).branch === 'main')).toBe(false);
  });

  it('a skill write with a protected default branch opens a merge request the same way', async () => {
    const { code, sent } = setup([
      { method: 'POST', url: `${API}/repository/commits`, status: 201, body: { id: 'abc123' } },
      {
        method: 'POST',
        url: `${API}/merge_requests`,
        status: 201,
        body: { iid: 12, web_url: 'https://gitlab.com/acme/widgets/-/merge_requests/12' },
      },
    ]);
    const res = await code.writeSkill(ctx, target, { name: 'ship', body: '# ship', message: 'Add ship' });
    expect(res).toMatchObject({
      kind: 'change_request',
      targetBranch: 'main',
      url: 'https://gitlab.com/acme/widgets/-/merge_requests/12',
      id: '12',
    });
    const source = res.kind === 'change_request' ? res.sourceBranch : '';
    expect(source).toMatch(/^agent-desk\/skill-create-ship-[a-z0-9]+$/);
    const posts = sent.filter((s) => s.method === 'POST');
    expect(posts[0]?.body).toMatchObject({ branch: source, start_branch: 'main' });
    expect(posts[1]?.body).toMatchObject({
      source_branch: source,
      target_branch: 'main',
      title: 'Create skill: ship',
    });
  });

  it('updates through a merge request when the sha is current and refuses when it is stale', async () => {
    const { code, sent } = setup([
      ...readExchanges,
      { method: 'POST', url: `${API}/repository/commits`, status: 201, body: { id: 'def456' } },
      {
        method: 'POST',
        url: `${API}/merge_requests`,
        status: 201,
        body: { iid: 12, web_url: 'https://gitlab.com/acme/widgets/-/merge_requests/12' },
      },
    ]);
    await expect(
      code.writeSkill(ctx, target, { name: 'review', body: 'x', message: 'm', sha: 'stale' }),
    ).rejects.toMatchObject({ code: 'conflict' });
    await expect(code.writeSkill(ctx, target, { name: 'review', body: 'x', message: 'm' })).rejects.toMatchObject({
      code: 'conflict',
    });
    expect(sent.some((s) => s.method === 'POST')).toBe(false);
    const res = await code.writeSkill(ctx, target, { name: 'review', body: 'new', message: 'm', sha: BLOB });
    expect(res).toMatchObject({ kind: 'change_request', targetBranch: 'main' });
    expect(sent.find((s) => s.method === 'POST')?.body).toMatchObject({
      actions: [{ action: 'update', file_path: '.claude/skills/review/SKILL.md' }],
    });
  });

  it('deletes a skill with a delete action on a branch with a merge request', async () => {
    const { code, sent } = setup([
      ...readExchanges,
      { method: 'POST', url: `${API}/repository/commits`, status: 201, body: { id: 'del789' } },
      {
        method: 'POST',
        url: `${API}/merge_requests`,
        status: 201,
        body: { iid: 12, web_url: 'https://gitlab.com/acme/widgets/-/merge_requests/12' },
      },
    ]);
    const res = await code.deleteSkill(ctx, target, { name: 'review', message: 'Drop review' });
    expect(res).toMatchObject({ kind: 'change_request', targetBranch: 'main' });
    expect(sent.find((s) => s.method === 'POST')?.body).toMatchObject({
      commit_message: 'Drop review',
      actions: [{ action: 'delete', file_path: '.claude/skills/review/SKILL.md' }],
    });
  });

  it('maps a refused merge request to a permission failure', async () => {
    const { code } = setup([
      { method: 'POST', url: `${API}/repository/commits`, status: 403, body: { message: 'nope' } },
    ]);
    await expect(code.writeSkill(ctx, target, { name: 'ship', body: '# ship', message: 'm' })).rejects.toMatchObject({
      code: 'unavailable',
      reason: 'skill_cr_permission',
    });
  });
});
