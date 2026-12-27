import { readFileSync } from 'node:fs';
import { PluginError, type CodePart, type ConnectionContext, type PluginDeps } from '@agentdesk/plugin-sdk';
import { recordedTransport, type RecordedExchange } from '@agentdesk/plugin-sdk/testkit';
import { describe, expect, it } from 'vitest';
import { gitlabProvider } from '../src/index';

const API = 'https://gitlab.com/api/v4';
const json = (name: string): unknown =>
  JSON.parse(readFileSync(new URL(`./fixtures/${name}`, import.meta.url), 'utf8'));

const ctx: ConnectionContext = {
  connectionId: 'c1',
  externalId: '1',
  config: {},
  credential: { token: `glpat-${'a'.repeat(20)}` },
};

function setup(exchanges: RecordedExchange[] = []): { code: CodePart; calls: string[] } {
  const t = recordedTransport(exchanges);
  const calls: string[] = [];
  const deps: PluginDeps = {
    config: {},
    fetch: (input, init) => {
      calls.push(`${init?.method ?? 'GET'} ${String(input)}`);
      return t.fetch(input, init);
    },
    now: () => new Date('2026-11-12T10:00:00Z'),
    publicOrigin: 'https://desk.test',
    log: { warn: () => undefined },
  };
  const code = gitlabProvider.create(deps).code;
  if (!code) throw new Error('the GitLab provider has no code part');
  return { code, calls };
}

describe('GitLab code part', () => {
  it('listRepos maps projects to RepoInfo with default branch', async () => {
    const { code } = setup([{ method: 'GET', url: /\/api\/v4\/projects\?/, status: 200, body: json('projects.json') }]);
    expect(await code.listRepos(ctx)).toEqual([
      { repoPath: 'acme/widgets', private: true, defaultBranch: 'main', updatedAt: '2026-11-10T09:30:00.000Z' },
      { repoPath: 'acme/tools/cli', private: false, defaultBranch: 'trunk', updatedAt: '2026-11-01T08:00:00.000Z' },
      { repoPath: 'acme/empty', private: true, defaultBranch: 'main', updatedAt: null },
    ]);
  });

  const USER_URL = `${API}/user`;
  const userExchange = (username: string, bot: boolean): RecordedExchange => ({
    method: 'GET',
    url: USER_URL,
    status: 200,
    body: { id: 7, username, bot },
  });

  it('mintWorkspaceToken returns the stored token of a user or project token with the credential expiry', async () => {
    const withExpiry = { ...ctx, credential: { ...ctx.credential, expiresAt: '2026-11-12T12:00:00.000Z' } };
    const first = setup([userExchange('project_5_bot_abc', true)]);
    expect(await first.code.mintWorkspaceToken(withExpiry, { repoPath: 'acme/widgets' })).toEqual({
      token: ctx.credential.token,
      expiresAt: '2026-11-12T12:00:00.000Z',
    });
    const second = setup([userExchange('john_smith', false)]);
    expect((await second.code.mintWorkspaceToken(ctx, { repoPath: 'acme/widgets' })).expiresAt).toBe(
      '2026-11-12T11:00:00.000Z',
    );
    const third = setup();
    await expect(
      third.code.mintWorkspaceToken({ ...ctx, credential: {} }, { repoPath: 'acme/widgets' }),
    ).rejects.toMatchObject({ code: 'reauth' });
  });

  it('mintWorkspaceToken refuses a group access token, which would reach every repo of the group', async () => {
    const { code } = setup([userExchange('group_9_bot_abcdef', true)]);
    await expect(code.mintWorkspaceToken(ctx, { repoPath: 'acme/widgets' })).rejects.toMatchObject({
      code: 'unavailable',
    });
  });

  it('repoUrl and fileUrlBase point at the configured host', async () => {
    const { code } = setup();
    expect(await code.repoUrl(ctx, { repoPath: 'acme/tools/cli' })).toBe('https://gitlab.com/acme/tools/cli.git');
    expect(await code.fileUrlBase(ctx, { repoPath: 'acme/widgets', ref: 'feat/x' })).toBe(
      'https://gitlab.com/acme/widgets/-/blob/feat/x/',
    );
    expect(await code.fileUrlBase(ctx, { repoPath: 'acme/widgets', ref: '' })).toBeNull();
    await expect(code.repoUrl(ctx, { repoPath: '../x' })).rejects.toBeInstanceOf(PluginError);
  });

  it('names the git user and the CLI token variable', () => {
    const { code } = setup();
    expect(code.gitCredentialUsername()).toBe('oauth2');
    expect(code.cliTokenEnvName()).toBe('GITLAB_TOKEN');
    expect(code.cliName()).toBe('glab');
  });

  it('checkoutRef handles !5', () => {
    const { code } = setup();
    expect(code.checkoutRef({ kind: 'pr', ref: '!5' })).toBe('refs/merge-requests/5/head');
    expect(code.checkoutRef({ kind: 'issue', ref: '#9', defaultBranch: 'trunk' })).toBe('trunk');
    expect(code.checkoutRef({ kind: 'issue', ref: '#9' })).toBe('main');
    expect(() => code.checkoutRef({ kind: 'pr', ref: '#5' })).toThrow(PluginError);
    expect(() => code.checkoutRef({ kind: 'issue', ref: '#9', defaultBranch: '--upload-pack=x' })).toThrow(PluginError);
  });

  it('findChangeRequest returns !N and https URL', async () => {
    const mrs = json('merge_requests.json') as unknown[];
    const { code, calls } = setup([
      {
        method: 'GET',
        url: /projects\/acme%2Fwidgets\/merge_requests\?.*source_branch=agent-desk%2Frun-5/,
        status: 200,
        body: [mrs[0]],
      },
      { method: 'GET', url: /source_branch=gone/, status: 200, body: [] },
      {
        method: 'GET',
        url: /source_branch=plain/,
        status: 200,
        body: [{ iid: 9, web_url: 'http://gitlab.com/acme/widgets/-/merge_requests/9' }],
      },
    ]);
    expect(await code.findChangeRequest(ctx, { repoPath: 'acme/widgets', branch: 'agent-desk/run-5' })).toEqual({
      ref: '!5',
      url: 'https://gitlab.com/acme/widgets/-/merge_requests/5',
    });
    expect(await code.findChangeRequest(ctx, { repoPath: 'acme/widgets', branch: 'gone' })).toBeNull();
    expect(await code.findChangeRequest(ctx, { repoPath: 'acme/widgets', branch: 'plain' })).toBeNull();
    const before = calls.length;
    expect(await code.findChangeRequest(ctx, { repoPath: 'acme/widgets', branch: '--bad' })).toBeNull();
    expect(calls).toHaveLength(before);
  });

  it('changeRequestStates maps draft and merged', async () => {
    const mrs = json('merge_requests.json') as unknown[];
    const at = (iid: number): RegExp => new RegExp(`merge_requests/${iid}\\?`);
    const { code } = setup([
      { method: 'GET', url: at(5), status: 200, body: mrs[0] },
      { method: 'GET', url: at(6), status: 200, body: mrs[1] },
      { method: 'GET', url: at(7), status: 200, body: mrs[2] },
      { method: 'GET', url: at(8), status: 200, body: mrs[3] },
    ]);
    const res = await code.changeRequestStates(ctx, {
      repoPath: 'acme/widgets',
      refs: ['!5', '!6', '!7', '!8', '!404', '#3', 'junk'],
    });
    expect(res.states).toEqual({ '!5': 'open', '!6': 'draft', '!7': 'merged', '!8': 'closed' });
    expect(res.unresolved.sort()).toEqual(['!404', '#3', 'junk']);
  });

  it('getChangeRequest reads the merge request and the issues it closes', async () => {
    const mrs = json('merge_requests.json') as unknown[];
    const base = `${API}/projects/acme%2Fwidgets/merge_requests/5`;
    const { code } = setup([
      { method: 'GET', url: /merge_requests\/5\?/, status: 200, body: mrs[0] },
      { method: 'GET', url: `${base}/closes_issues`, status: 200, body: [{ iid: 3 }] },
    ]);
    expect(await code.getChangeRequest(ctx, { repoPath: 'acme/widgets', ref: '!5' })).toEqual({
      ref: '!5',
      kind: 'pr',
      title: 'Add the widget cache',
      url: 'https://gitlab.com/acme/widgets/-/merge_requests/5',
      labels: [{ name: 'backend', color: '' }],
      linkedRefs: ['#3'],
    });
  });

  it('changeRequestSource tells a merge request in the same project from one in a fork', async () => {
    const url = `${API}/projects/acme%2Fwidgets/merge_requests/5`;
    const same = setup([{ method: 'GET', url, status: 200, body: { source_project_id: 9, target_project_id: 9 } }]);
    expect(await same.code.changeRequestSource?.(ctx, { repoPath: 'acme/widgets', ref: '!5' })).toBe('same_repo');
    const fork = setup([{ method: 'GET', url, status: 200, body: { source_project_id: 12, target_project_id: 9 } }]);
    expect(await fork.code.changeRequestSource?.(ctx, { repoPath: 'acme/widgets', ref: '!5' })).toBe('fork');
  });

  it('changeRequestSource asks nothing for a ref that is no merge request', async () => {
    const { code, calls } = setup();
    await expect(code.changeRequestSource?.(ctx, { repoPath: 'acme/widgets', ref: '#3' })).rejects.toBeInstanceOf(
      PluginError,
    );
    expect(calls).toEqual([]);
  });

  it('commentOnChangeRequest posts a note on the merge request', async () => {
    const { code, calls } = setup([
      { method: 'POST', url: `${API}/projects/acme%2Fwidgets/merge_requests/5/notes`, status: 201, body: { id: 77 } },
    ]);
    expect(await code.commentOnChangeRequest(ctx, { repoPath: 'acme/widgets', ref: '!5', text: 'hi' })).toEqual({
      commentId: '77',
    });
    expect(calls).toContain(`POST ${API}/projects/acme%2Fwidgets/merge_requests/5/notes`);
  });

  it('readRepoFile returns null on 404', async () => {
    const { code } = setup([
      {
        method: 'GET',
        url: /repository\/files\/docs%2Fguide\.md\?.*ref=main/,
        status: 200,
        body: json('repository.files.json'),
      },
    ]);
    const t = { repoPath: 'acme/widgets', defaultBranch: 'main' };
    expect(await code.readRepoFile(ctx, t, 'docs/guide.md')).toContain('Read the diff.');
    expect(await code.readRepoFile(ctx, t, 'docs/missing.md')).toBeNull();
    await expect(code.readRepoFile(ctx, t, '../etc/passwd')).rejects.toMatchObject({ code: 'unavailable' });
  });

  it('commitIdentity refuses a username with spaces', () => {
    const { code } = setup();
    expect(code.commitIdentity({ login: 'ada', externalId: '42' })).toEqual({
      name: 'ada',
      email: '42-ada@users.noreply.gitlab.com',
    });
    expect(code.commitIdentity({ login: 'ada lovelace', externalId: '42' })).toBeNull();
    expect(code.commitIdentity({ login: 'ada', externalId: '4 2' })).toBeNull();
    expect(code.commitIdentity({ login: 'ada\nBcc: x', externalId: '42' })).toBeNull();
  });

  it('runnerTools lists glab with https URLs and 64-hex sha256 for amd64 and arm64', () => {
    const { code } = setup();
    expect(code.runnerTools).toHaveLength(1);
    const glab = code.runnerTools[0];
    expect(glab).toMatchObject({ name: 'glab', tokenEnv: 'GITLAB_TOKEN' });
    expect(glab?.version).toMatch(/^\d+\.\d+\.\d+$/);
    expect(glab?.artifacts.map((a) => a.arch).sort()).toEqual(['amd64', 'arm64']);
    for (const a of glab?.artifacts ?? []) {
      expect(new URL(a.url).protocol).toBe('https:');
      expect(a.url).toContain(`glab_${glab?.version}_linux_${a.arch}`);
      expect(a.sha256).toMatch(/^[0-9a-f]{64}$/);
    }
  });

  it('pollChangeRequestEvents leaves authorId out for a deleted account, the ghost user and bots', async () => {
    const note = (id: number, author: unknown): Record<string, unknown> => ({
      id,
      body: '@desk go',
      author,
      created_at: '2026-11-12T09:00:00Z',
      updated_at: '2026-11-12T09:00:00Z',
      system: false,
    });
    const { code } = setup([
      {
        method: 'GET',
        url: /projects\/acme%2Fwidgets\/merge_requests\?.*updated_after=/,
        status: 200,
        body: [{ iid: 5, updated_at: '2026-11-12T09:00:00Z' }],
      },
      {
        method: 'GET',
        url: /merge_requests\/5\/notes\?/,
        status: 200,
        body: [
          note(1, null),
          note(2, { id: 3, username: 'ghost' }),
          note(3, { id: 4, username: 'group_2_bot_x' }),
          note(4, { id: 5, username: 'helper', bot: true }),
          note(5, { id: 7, username: 'ada' }),
        ],
      },
      { method: 'GET', url: /members\/all\?/, status: 200, body: [{ id: 7, access_level: 30 }] },
    ]);
    const res = await code.pollChangeRequestEvents(ctx, {
      repoPath: 'acme/widgets',
      cursor: { since: '2026-11-12T00:00:00Z', etag: null },
    });
    if (res.kind !== 'events') throw new Error('expected events');
    const byId = new Map(res.events.map((e) => [e.commentId, e]));
    for (const id of ['1', '2', '3', '4']) {
      expect(byId.get(id)).toBeDefined();
      expect(byId.get(id)).not.toHaveProperty('authorId');
    }
    expect(byId.get('5')).toMatchObject({ authorId: '7', authorTrusted: true });
  });

  it('pollChangeRequestEvents marks a note as the desk only when its author is the connection user (by id)', async () => {
    const note = (id: number, author: unknown): Record<string, unknown> => ({
      id,
      body: '@desk go',
      author,
      created_at: '2026-11-12T09:00:00Z',
      updated_at: '2026-11-12T09:00:00Z',
      system: false,
    });
    const { code } = setup([
      {
        method: 'GET',
        url: /projects\/acme%2Fwidgets\/merge_requests\?.*updated_after=/,
        status: 200,
        body: [{ iid: 5, updated_at: '2026-11-12T09:00:00Z' }],
      },
      {
        method: 'GET',
        url: /merge_requests\/5\/notes\?/,
        status: 200,
        body: [note(1, { id: 7, username: 'agentdesk[bot]' }), note(2, { id: 1, username: 'desk' }), note(3, null)],
      },
      { method: 'GET', url: /members\/all\?/, status: 200, body: [{ id: 7, access_level: 30 }] },
    ]);
    const res = await code.pollChangeRequestEvents(ctx, {
      repoPath: 'acme/widgets',
      cursor: { since: '2026-11-12T00:00:00Z', etag: null },
    });
    if (res.kind !== 'events') throw new Error('expected events');
    expect(res.events.map((e) => [e.commentId, e.authorIsDesk])).toEqual([
      ['1', false],
      ['2', true],
      ['3', false],
    ]);
  });

  it('pollChangeRequestEvents recognises a project token bot from a notes list with no bot field', async () => {
    const note = (id: number, author: unknown): Record<string, unknown> => ({
      id,
      body: '@desk go',
      author,
      created_at: '2026-11-12T09:00:00Z',
      updated_at: '2026-11-12T09:00:00Z',
      system: false,
    });
    const { code } = setup([
      {
        method: 'GET',
        url: /projects\/acme%2Fwidgets\/merge_requests\?.*updated_after=/,
        status: 200,
        body: [{ iid: 5, updated_at: '2026-11-12T09:00:00Z' }],
      },
      {
        method: 'GET',
        url: /merge_requests\/5\/notes\?/,
        status: 200,
        body: [
          note(1, { id: 9, username: 'project_3_bot_abc123' }),
          note(2, { id: 7, username: 'ada' }),
          note(3, { id: 6, username: 'project_3_bot_abc123' }),
        ],
      },
      { method: 'GET', url: /members\/all\?/, status: 200, body: [{ id: 7, access_level: 30 }] },
    ]);
    const res = await code.pollChangeRequestEvents(
      { ...ctx, externalId: 'project:3', config: { userId: '9' } },
      { repoPath: 'acme/widgets', cursor: { since: '2026-11-12T00:00:00Z', etag: null } },
    );
    if (res.kind !== 'events') throw new Error('expected events');
    expect(res.events.map((e) => [e.commentId, e.authorIsDesk])).toEqual([
      ['1', true],
      ['2', false],
      ['3', false],
    ]);
  });

  it('pollChangeRequestEvents turns merge request notes into events', async () => {
    const { code } = setup([
      {
        method: 'GET',
        url: /projects\/acme%2Fwidgets\/merge_requests\?.*updated_after=/,
        status: 200,
        body: [{ iid: 5, updated_at: '2026-11-12T09:00:00Z' }],
      },
      {
        method: 'GET',
        url: /merge_requests\/5\/notes\?/,
        status: 200,
        body: [
          {
            id: 9,
            body: '@desk go',
            author: { id: 7, username: 'ada' },
            created_at: '2026-11-12T09:00:00Z',
            updated_at: '2026-11-12T09:00:00Z',
            system: false,
          },
        ],
      },
      { method: 'GET', url: /members\/all\?/, status: 200, body: [{ id: 7, access_level: 30 }] },
    ]);
    const res = await code.pollChangeRequestEvents(ctx, {
      repoPath: 'acme/widgets',
      cursor: { since: '2026-11-12T00:00:00Z', etag: null },
    });
    expect(res).toMatchObject({
      kind: 'events',
      cursor: { since: '2026-11-12T09:00:00Z' },
      events: [
        { commentId: '9', ticketRef: '!5', ticketKind: 'pr', author: 'ada', authorId: '7', authorTrusted: true },
      ],
    });
  });

  const oneNote = (id: number, at: string): unknown => [
    { id, body: '/fix', author: { id: 7, username: 'ada' }, created_at: at, updated_at: at, system: false },
  ];
  const get = (url: RegExp, body: unknown): RecordedExchange => ({ method: 'GET', url, status: 200, body });
  const withIssues = (): RecordedExchange[] => [
    get(/\/merge_requests\?/, []),
    get(/\/issues\?/, [{ iid: 3, updated_at: '2026-11-12T09:40:00Z' }]),
    get(/\/issues\/3\/notes\?/, oneNote(11, '2026-11-12T09:40:00Z')),
    get(/members\/all\?/, [{ id: 7, access_level: 30 }]),
  ];

  // The clock is at 10:00: a first read starts 30 minutes (the longest poll interval) before it, at the earliest.
  it.each([
    ['none saved', null, '2026-11-12T09%3A30%3A00.000Z'],
    ['one saved', '2026-11-12T07:00:00Z', '2026-11-12T07%3A00%3A00Z'],
    ['an etag that is no time', 'W/"abc"', '2026-11-12T09%3A30%3A00.000Z'],
  ])('pollChangeRequestEvents reads issues from their own position: %s', async (_name, etag, after) => {
    const { code, calls } = setup(withIssues());
    const res = await code.pollChangeRequestEvents(ctx, {
      repoPath: 'acme/widgets',
      cursor: { since: '2026-11-12T00:00:00Z', etag },
      issues: true,
    });
    expect(res).toMatchObject({
      kind: 'events',
      cursor: { since: '2026-11-12T00:00:00Z', etag: '2026-11-12T09:40:00Z' },
      events: [{ commentId: '11', ticketRef: '#3', ticketKind: 'issue', authorTrusted: true }],
    });
    expect(calls.find((c) => /\/issues\?/.test(c))).toContain(`updated_after=${after}`);
  });

  it.each([
    ['an old since', '2026-10-01T00:00:00Z', '2026-11-12T09%3A30%3A00.000Z', '2026-11-12T09:30:00.000Z'],
    ['a recent since', '2026-11-12T09:45:00Z', '2026-11-12T09%3A45%3A00Z', '2026-11-12T09:45:00Z'],
  ])(
    'pollChangeRequestEvents starts the issue position when issues are first asked for: %s',
    async (_name, since, after, position) => {
      const { code, calls } = setup([get(/\/merge_requests\?/, []), get(/\/issues\?/, [])]);
      const res = await code.pollChangeRequestEvents(ctx, {
        repoPath: 'acme/widgets',
        cursor: { since, etag: null },
        issues: true,
      });
      expect(calls.find((c) => /\/issues\?/.test(c))).toContain(`updated_after=${after}`);
      expect(res).toMatchObject({ cursor: { since, etag: position } });
    },
  );

  it.each([403, 404])(
    'pollChangeRequestEvents keeps the merge request events when the issue list answers %i',
    async (status) => {
      const { code } = setup([
        get(/\/merge_requests\?/, [{ iid: 5, updated_at: '2026-11-12T09:00:00Z' }]),
        get(/\/merge_requests\/5\/notes/, oneNote(21, '2026-11-12T09:00:00Z')),
        get(/members\/all\?/, [{ id: 7, access_level: 30 }]),
        { method: 'GET', url: /\/issues\?/, status, body: {} },
      ]);
      const res = await code.pollChangeRequestEvents(ctx, {
        repoPath: 'acme/widgets',
        cursor: { since: '2026-11-12T00:00:00Z', etag: null },
        issues: true,
      });
      expect(res).toMatchObject({
        kind: 'events',
        // The issues' position stays where this poll asked from, so nothing is skipped once they can be read.
        cursor: { since: '2026-11-12T09:00:00Z', etag: '2026-11-12T09:30:00.000Z' },
        events: [{ commentId: '21', ticketKind: 'pr' }],
      });
    },
  );

  it('pollChangeRequestEvents reads no issues and drops their position when not asked', async () => {
    const { code, calls } = setup([get(/\/merge_requests\?/, [])]);
    const res = await code.pollChangeRequestEvents(ctx, {
      repoPath: 'acme/widgets',
      cursor: { since: '2026-11-12T00:00:00Z', etag: '2026-11-12T07:00:00Z' },
    });
    expect(res).toEqual({ kind: 'events', events: [], cursor: { since: '2026-11-12T00:00:00Z', etag: null } });
    expect(calls.filter((c) => /\/issues/.test(c))).toEqual([]);
  });
});

/** The hook's rules, in small: a link shape captures from the text, a json shape takes `field` of an object that has `whenKey`. */
function claimedIds(shapes: CodePart['commentIdShapes'], resultText: string): string[] {
  const ids = new Set<string>();
  const walk = (v: unknown): void => {
    if (Array.isArray(v)) return v.forEach(walk);
    if (typeof v !== 'object' || v === null) return;
    const o = v as Record<string, unknown>;
    for (const s of shapes ?? []) {
      if (s.kind === 'json' && s.whenKey in o && (typeof o[s.field] === 'number' || typeof o[s.field] === 'string')) {
        ids.add(String(o[s.field]));
      }
    }
    Object.values(o).forEach(walk);
  };
  for (const s of shapes ?? []) {
    if (s.kind === 'link') for (const m of resultText.matchAll(new RegExp(s.pattern, 'g'))) if (m[1]) ids.add(m[1]);
  }
  try {
    walk(JSON.parse(resultText));
  } catch {
    // plain text: only link shapes apply
  }
  return [...ids];
}

const fixtureText = (name: string): string => readFileSync(new URL(`./fixtures/${name}`, import.meta.url), 'utf8');

describe('comment id shapes', () => {
  const { code } = setup();
  const shapes = code.commentIdShapes;

  it('the note id and the note link equal the webhook, issue poll and MR poll commentId', async () => {
    const deps: PluginDeps = {
      config: {},
      fetch: () => Promise.reject(new Error('no network')),
      now: () => new Date('2026-11-12T10:00:00Z'),
      publicOrigin: 'https://desk.test',
      log: { warn: () => undefined },
    };
    const body = fixtureText('note.issue.json');
    const parsed = await gitlabProvider.create(deps).webhook?.parseWebhook({
      headers: { 'webhook-id': 'msg_1', 'x-gitlab-event': 'Note Hook' },
      rawBody: body,
    });
    const webhookId = parsed?.event.commentId;
    expect(webhookId).toBe('1241');
    expect(claimedIds(shapes, fixtureText('tool-result-glab-note.json'))).toEqual([webhookId]);
    expect(claimedIds(shapes, fixtureText('tool-result-glab-note-link.txt'))).toEqual([webhookId]);

    // Issue poll: the note of issue.notes.json that the board turns into an event.
    const t = recordedTransport([
      { method: 'GET', url: /\/issues\?/, status: 200, body: [json('issue.json')] },
      { method: 'GET', url: /\/issues\/5\/notes\?/, status: 200, body: json('issue.notes.json') },
      { method: 'GET', url: /\/members\/all\?/, status: 200, body: json('project.members.json') },
    ]);
    const board = gitlabProvider.create({ ...deps, fetch: t.fetch }).board;
    const issuePoll = await board?.pollEvents(ctx, {
      boardPath: 'acme/widgets',
      cursor: { since: '2026-11-12T08:30:00.000Z', etag: null },
    });
    if (issuePoll?.kind !== 'events') throw new Error('expected events');
    const issueNote = (json('issue.notes.json') as { id: number }[]).find(
      (n) => String(n.id) === issuePoll.events[0]?.commentId,
    );
    expect(issueNote).toBeDefined();
    expect(claimedIds(shapes, JSON.stringify(issueNote))).toEqual([issuePoll.events[0]?.commentId]);

    // MR poll: the note as the API returns it, which carries its noteable type.
    const mrNote = {
      id: 9,
      body: '@desk go',
      author: { id: 7, username: 'ada' },
      created_at: '2026-11-12T09:00:00Z',
      updated_at: '2026-11-12T09:00:00Z',
      system: false,
      noteable_type: 'MergeRequest',
    };
    const mr = setup([
      {
        method: 'GET',
        url: /projects\/acme%2Fwidgets\/merge_requests\?.*updated_after=/,
        status: 200,
        body: [{ iid: 5, updated_at: '2026-11-12T09:00:00Z' }],
      },
      { method: 'GET', url: /merge_requests\/5\/notes\?/, status: 200, body: [mrNote] },
      { method: 'GET', url: /members\/all\?/, status: 200, body: [{ id: 7, access_level: 30 }] },
    ]);
    const mrPoll = await mr.code.pollChangeRequestEvents(
      { ...ctx, externalId: 'project:3', config: { userId: '9' } },
      { repoPath: 'acme/widgets', cursor: { since: '2026-11-12T00:00:00Z', etag: null } },
    );
    if (mrPoll.kind !== 'events') throw new Error('expected events');
    expect(claimedIds(shapes, JSON.stringify(mrNote))).toEqual([mrPoll.events[0]?.commentId]);
  });

  it('the discussion id gives no id', () => {
    const discussion = '{"id":"a1b2c3d4e5f60718293a4b5c6d7e8f9012345678","individual_note":true,"notes":[]}';
    expect(claimedIds(shapes, discussion)).toEqual([]);
  });
});

describe('comment commands', () => {
  it('names the glab commands that post a comment, their aliases, and what posts nothing', () => {
    const { code } = setup();
    const commands = code.commentCommands ?? [];
    expect(commands.map((c) => c.words.join(' '))).toEqual([
      'glab mr note',
      'glab issue note',
      'glab mr comment',
      'glab issue comment',
    ]);
    for (const c of commands) expect(c.notWith).toEqual(expect.arrayContaining(['-h', '--help']));
    const mr = commands.filter((c) => c.words[1] === 'mr');
    const quiet = ['delete', 'draft', 'list', 'reopen', 'resolve', 'update', '--resolve', '--unresolve'];
    for (const c of mr) expect(c.notWith).toEqual(expect.arrayContaining(quiet));
  });
});

describe('closing line', () => {
  const mr = `${API}/projects/acme%2Fwidgets/merge_requests/5`;
  const line = { prefix: 'Authorized by ', line: 'Authorized by `dana.b`', onlyIfMissing: false };
  const at = { repoPath: 'acme/widgets', ref: '!5' };

  it('closing line: reads, then writes once', async () => {
    const bodies: unknown[] = [];
    const t = recordedTransport([
      { method: 'GET', url: mr, status: 200, body: { description: 'Fixes it.' } },
      { method: 'PUT', url: mr, status: 200, body: {} },
    ]);
    const calls: string[] = [];
    const code = gitlabProvider.create({
      config: {},
      fetch: (input, init) => {
        calls.push(`${init?.method ?? 'GET'} ${String(input)}`);
        if (typeof init?.body === 'string') bodies.push(JSON.parse(init.body));
        return t.fetch(input, init);
      },
      now: () => new Date(),
      publicOrigin: 'https://desk.test',
      log: { warn: () => undefined },
    }).code;
    await code?.ensureChangeRequestLine?.(ctx, { ...at, ...line });
    expect(calls).toEqual([`GET ${mr}`, `PUT ${mr}`]);
    expect(bodies).toEqual([{ description: 'Fixes it.\n\nAuthorized by `dana.b`' }]);
    expect(t.unmatched()).toEqual([]);
  });

  it('closing line: writes nothing when correct', async () => {
    const { code, calls } = setup([{ method: 'GET', url: mr, status: 200, body: { description: line.line } }]);
    await code.ensureChangeRequestLine?.(ctx, { ...at, ...line });
    expect(calls).toEqual([`GET ${mr}`]);
  });

  it('closing line: asks nothing for a ref that is no merge request', async () => {
    const { code, calls } = setup();
    await expect(code.ensureChangeRequestLine?.(ctx, { ...at, ref: '#5', ...line })).rejects.toMatchObject({
      code: 'not_found',
    });
    expect(calls).toEqual([]);
  });

  it('closing line: a link or a number names a merge request of this repository', () => {
    const { code } = setup();
    const refOf = (text: string) => code.changeRequestRefOf?.({ repoPath: 'acme/tools/cli', text });
    expect(refOf('https://gitlab.com/acme/tools/cli/-/merge_requests/5')).toBe('!5');
    expect(refOf('5')).toBe('!5');
    expect(refOf('!5')).toBe('!5');
  });

  it('closing line: a link to another repository has no ref', () => {
    const { code } = setup();
    const refOf = (text: string) => code.changeRequestRefOf?.({ repoPath: 'acme/widgets', text });
    for (const text of [
      'https://gitlab.com/acme/gadgets/-/merge_requests/5',
      'https://gitlab.com/group/acme/widgets/-/merge_requests/5',
      'https://evil.test/acme/widgets/-/merge_requests/5',
      'https://gitlab.com/acme/widgets/-/issues/5',
      '#5',
      'my-branch',
    ])
      expect(refOf(text), text).toBeNull();
  });
});

describe('changeRequestOrigin', () => {
  it('says who created a merge request and when', async () => {
    const { code } = setup([
      {
        method: 'GET',
        url: /projects\/acme%2Fwidgets\/merge_requests\/5$/,
        status: 200,
        body: {
          web_url: 'https://gitlab.com/acme/widgets/-/merge_requests/5',
          created_at: '2026-11-12T09:00:00.000Z',
          author: { id: 987654, username: 'someone' },
        },
      },
    ]);
    expect(await code.changeRequestOrigin?.(ctx, { repoPath: 'acme/widgets', ref: '!5' })).toEqual({
      url: 'https://gitlab.com/acme/widgets/-/merge_requests/5',
      createdAt: '2026-11-12T09:00:00.000Z',
      author: 'someone',
      authorIsDesk: false,
    });
  });

  it('is null when there is no such merge request', async () => {
    const { code } = setup([
      {
        method: 'GET',
        url: /projects\/acme%2Fwidgets\/merge_requests\/5$/,
        status: 404,
        body: { message: '404 Not found' },
      },
    ]);
    expect(await code.changeRequestOrigin?.(ctx, { repoPath: 'acme/widgets', ref: '!5' })).toBeNull();
  });
});

describe('change request commands', () => {
  it('change request: names the commands that create or edit one, and finds what they touched', () => {
    const { code } = setup();
    const commands = code.changeRequestCommands ?? [];
    expect(commands.map((c) => c.words.join(' '))).toEqual(['glab mr create', 'glab mr new', 'glab mr update']);
    expect(commands.map((c) => c.creates === true)).toEqual([true, true, false]);
    for (const c of commands) expect(c.notWith).toEqual(expect.arrayContaining(['-h', '--help']));
    for (const c of commands) expect(c.otherRepo).toEqual(['--repo', '-R']);
    const [create, , edit] = commands;
    const found = new RegExp(create?.link ?? '(?!)').exec(
      `!5 Title\n https://gitlab.com/acme/widgets/-/merge_requests/5\n`,
    )?.[0];
    expect(found).toBe(`https://gitlab.com/acme/widgets/-/merge_requests/5`);
    expect(code.changeRequestRefOf?.({ repoPath: 'acme/widgets', text: found ?? '' })).toBe('!5');
    expect(create?.ref).toBeUndefined();
    const isRef = new RegExp(`^(?:${edit?.ref ?? '(?!)'})$`);
    for (const text of ['5', '!5', `https://gitlab.com/acme/widgets/-/merge_requests/5`])
      expect(isRef.test(text), text).toBe(true);
    for (const text of ['my-branch', '--title', '$PR']) expect(isRef.test(text), text).toBe(false);
  });
});
