import { createHmac, createVerify, generateKeyPairSync } from 'node:crypto';
import { readFileSync } from 'node:fs';
import type { CodePart, ConnectionContext, PluginDeps } from '@agentdesk/plugin-sdk';
import { recordedTransport, type RecordedExchange } from '@agentdesk/plugin-sdk/testkit';
import { describe, expect, it } from 'vitest';
import { githubProvider } from '../src/index';

const { privateKey } = generateKeyPairSync('rsa', { modulusLength: 2048 });
const PEM = privateKey.export({ type: 'pkcs8', format: 'pem' }).toString();
const NOW = new Date('2026-11-12T10:00:00Z');
const API = 'https://api.github.com';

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

function codeOf(fetchFn: typeof fetch, warnings: string[] = []): CodePart {
  const deps: PluginDeps = {
    config: {},
    fetch: fetchFn,
    now: () => NOW,
    publicOrigin: 'https://desk.test',
    log: { warn: (_fields, msg) => void warnings.push(msg) },
  };
  const code = githubProvider.create(deps).code;
  if (!code) throw new Error('github has no code part');
  return code;
}

const appConn: ConnectionContext = {
  connectionId: 'c1',
  externalId: '4242',
  config: { appId: '123' },
  credential: { privateKey: PEM },
};
const TOKEN = 'ghp_0123456789abcdefghijklmnopqrstuvwxyz';
const tokenConn: ConnectionContext = {
  connectionId: 'c2',
  externalId: '583231',
  config: {},
  credential: { token: TOKEN },
};

const mint: RecordedExchange = {
  method: 'POST',
  url: `${API}/app/installations/4242/access_tokens`,
  status: 201,
  body: fixture('installation.token.json'),
};
const INSTALL_AUTH = 'Bearer ghs_0123456789abcdefghijklmnopqrstuv';

describe('listRepos', () => {
  it('lists the repositories of an App installation with visibility, default branch and update time', async () => {
    const t = spied([
      mint,
      {
        method: 'GET',
        url: `${API}/installation/repositories?per_page=100`,
        status: 200,
        body: fixture('installation.repos.json'),
      },
    ]);
    const repos = await codeOf(t.fetch).listRepos(appConn);
    expect(repos).toEqual([
      { repoPath: 'acme/widgets', private: true, defaultBranch: 'main', updatedAt: '2026-11-10T09:00:00Z' },
      { repoPath: 'acme/gadgets', private: false, defaultBranch: 'develop', updatedAt: null },
    ]);
    expect(t.seen.find((s) => s.url.includes('/installation/repositories'))?.headers.authorization).toBe(INSTALL_AUTH);
  });

  it('lists the repositories a token can reach and follows a next link on the API origin', async () => {
    const page2 = `${API}/user/repos?page=2`;
    const t = spied([
      {
        method: 'GET',
        url: `${API}/user/repos?per_page=100`,
        status: 200,
        body: [{ full_name: 'me/one', private: false, default_branch: 'main', updated_at: '2026-01-01T00:00:00Z' }],
        headers: { link: `<${page2}>; rel="next"` },
      },
      {
        method: 'GET',
        url: page2,
        status: 200,
        body: [{ full_name: 'me/two', private: true, default_branch: 'trunk', updated_at: null }],
      },
    ]);
    const repos = await codeOf(t.fetch).listRepos(tokenConn);
    expect(repos.map((r) => r.repoPath)).toEqual(['me/one', 'me/two']);
    expect(t.seen[0]?.headers.authorization).toBe(`Bearer ${TOKEN}`);
  });
});

describe('mintWorkspaceToken', () => {
  it('mints an installation token limited to the repository with the run permissions', async () => {
    const t = spied([mint]);
    const minted = await codeOf(t.fetch).mintWorkspaceToken(appConn, { repoPath: 'acme/widgets' });
    expect(minted).toEqual({ token: 'ghs_0123456789abcdefghijklmnopqrstuv', expiresAt: '2026-11-12T11:00:00Z' });
    const call = t.seen.find((s) => s.url.endsWith('/access_tokens'));
    expect(JSON.parse(call?.body ?? '{}')).toEqual({
      repositories: ['widgets'],
      permissions: { contents: 'write', pull_requests: 'write', issues: 'write' },
    });
  });

  it("mintWorkspaceToken uses ctx's App, and a new key in ctx is used at the next mint", async () => {
    const next = generateKeyPairSync('rsa', { modulusLength: 2048 });
    const nextPem = next.privateKey.export({ type: 'pkcs8', format: 'pem' }).toString();
    const t = spied([mint, mint]);
    const code = codeOf(t.fetch);
    await code.mintWorkspaceToken(appConn, { repoPath: 'acme/widgets' });
    await code.mintWorkspaceToken(
      { ...appConn, config: { appId: '456' }, credential: { privateKey: nextPem } },
      { repoPath: 'acme/widgets' },
    );
    const mints = t.seen.filter((s) => s.url.endsWith('/access_tokens'));
    expect(mints).toHaveLength(2);
    const parts = (s: { headers: Record<string, string> } | undefined): string[] =>
      (s?.headers.authorization ?? '').replace('Bearer ', '').split('.');
    const issOf = (s: { headers: Record<string, string> } | undefined): unknown =>
      JSON.parse(Buffer.from(parts(s)[1] ?? '', 'base64url').toString('utf8')).iss;
    expect(issOf(mints[0])).toBe('123');
    expect(issOf(mints[1])).toBe('456');
    const [h = '', b = '', sig = ''] = parts(mints[1]);
    expect(createVerify('RSA-SHA256').update(`${h}.${b}`).verify(next.publicKey, Buffer.from(sig, 'base64url'))).toBe(
      true,
    );
  });

  it('an App connection with no stored key needs reauth, without a request', async () => {
    const t = spied([mint]);
    await expect(
      codeOf(t.fetch).mintWorkspaceToken({ ...appConn, credential: {} }, { repoPath: 'acme/widgets' }),
    ).rejects.toMatchObject({ code: 'reauth' });
    expect(t.seen).toEqual([]);
  });

  it('token connection mints the stored token', async () => {
    const t = spied([]);
    const minted = await codeOf(t.fetch).mintWorkspaceToken(tokenConn, { repoPath: 'acme/widgets' });
    expect(minted.token).toBe(TOKEN);
    expect(Date.parse(minted.expiresAt)).toBeGreaterThan(NOW.getTime());
    expect(t.seen).toEqual([]);
  });

  it('asks the owner to reconnect when the installation is gone', async () => {
    const t = spied([{ method: 'POST', url: `${API}/app/installations/4242/access_tokens`, status: 404 }]);
    await expect(codeOf(t.fetch).mintWorkspaceToken(appConn, { repoPath: 'acme/widgets' })).rejects.toMatchObject({
      code: 'reauth',
    });
  });

  it('rejects a repository path that is not owner/name before any request', async () => {
    const t = spied([mint]);
    await expect(codeOf(t.fetch).mintWorkspaceToken(appConn, { repoPath: 'acme/../x' })).rejects.toMatchObject({
      code: 'not_found',
    });
    expect(t.seen).toEqual([]);
  });
});

describe('repo and CLI facts', () => {
  const code = codeOf(spied([]).fetch);

  it('repoUrl is the https clone URL', async () => {
    await expect(code.repoUrl(appConn, { repoPath: 'acme/widgets' })).resolves.toBe(
      'https://github.com/acme/widgets.git',
    );
  });

  it('fileUrlBase is the blob URL of the ref with each segment encoded, or null without a ref', async () => {
    await expect(code.fileUrlBase(appConn, { repoPath: 'acme/widgets', ref: 'feat/a b' })).resolves.toBe(
      'https://github.com/acme/widgets/blob/feat/a%20b/',
    );
    await expect(code.fileUrlBase(appConn, { repoPath: 'acme/widgets', ref: '' })).resolves.toBeNull();
  });

  it('names the git user and the CLI token variable', () => {
    expect(code.gitCredentialUsername()).toBe('x-access-token');
    expect(code.cliTokenEnvName()).toBe('GH_TOKEN');
    expect(code.cliName()).toBe('gh');
  });

  it('ships no runner tools (gh stays baked in)', () => {
    expect(code.runnerTools).toEqual([]);
  });
});

describe('checkoutRef', () => {
  const code = codeOf(spied([]).fetch);

  it('checkoutRef accepts 12 and #12', () => {
    expect(code.checkoutRef({ kind: 'pr', ref: '12' })).toBe('refs/pull/12/head');
    expect(code.checkoutRef({ kind: 'pr', ref: '#12' })).toBe('refs/pull/12/head');
  });

  it('uses the default branch for an issue, main when none is known', () => {
    expect(code.checkoutRef({ kind: 'issue', ref: '#3', defaultBranch: 'develop' })).toBe('develop');
    expect(code.checkoutRef({ kind: 'issue', ref: '#3' })).toBe('main');
  });

  it('refuses a PR ref that is not a number and a default branch that could be read as an option', () => {
    expect(() => code.checkoutRef({ kind: 'pr', ref: '12; rm -rf /' })).toThrowError('not_found');
    expect(() => code.checkoutRef({ kind: 'issue', ref: '#3', defaultBranch: '--upload-pack=x' })).toThrowError(
      'not_found',
    );
  });
});

describe('commitIdentity', () => {
  const code = codeOf(spied([]).fetch);

  it('commitIdentity returns the noreply form and null for an invalid login', () => {
    expect(code.commitIdentity({ login: 'bob', externalId: '12' })).toEqual({
      name: 'bob',
      email: '12+bob@users.noreply.github.com',
    });
    expect(code.commitIdentity({ login: 'bob\nx', externalId: '12' })).toBeNull();
    expect(code.commitIdentity({ login: 'bob', externalId: '12x' })).toBeNull();
  });
});

describe('readRepoFile', () => {
  const file = `${API}/repos/acme/widgets/contents/.claude/settings.json?ref=main`;

  it('returns the decoded text of a file on the default branch', async () => {
    const t = spied([mint, { method: 'GET', url: file, status: 200, body: fixture('contents.settings-file.json') }]);
    await expect(
      codeOf(t.fetch).readRepoFile(
        appConn,
        { repoPath: 'acme/widgets', defaultBranch: 'main' },
        '.claude/settings.json',
      ),
    ).resolves.toBe('{"permissions":{}}\n');
  });

  it('returns null when the file is missing', async () => {
    const t = spied([mint, { method: 'GET', url: file, status: 404 }]);
    await expect(
      codeOf(t.fetch).readRepoFile(appConn, { repoPath: 'acme/widgets' }, '.claude/settings.json'),
    ).resolves.toBeNull();
  });

  it('a directory is repo_file_unreadable', async () => {
    const t = spied([mint, { method: 'GET', url: file, status: 200, body: fixture('contents.skills-dir.json') }]);
    await expect(
      codeOf(t.fetch).readRepoFile(appConn, { repoPath: 'acme/widgets' }, '.claude/settings.json'),
    ).rejects.toMatchObject({ reason: 'repo_file_unreadable' });
  });

  it('a file GitHub does not inline (encoding none) is repo_file_unreadable', async () => {
    const big = { type: 'file', sha: 'x', encoding: 'none', content: '' };
    const t = spied([mint, { method: 'GET', url: file, status: 200, body: big }]);
    await expect(
      codeOf(t.fetch).readRepoFile(appConn, { repoPath: 'acme/widgets' }, '.claude/settings.json'),
    ).rejects.toMatchObject({ reason: 'repo_file_unreadable' });
  });

  it('refuses a path with a traversal segment before any request', async () => {
    const t = spied([mint]);
    await expect(
      codeOf(t.fetch).readRepoFile(appConn, { repoPath: 'acme/widgets' }, '../secrets'),
    ).rejects.toMatchObject({ reason: 'repo_file_unreadable' });
    expect(t.seen).toEqual([]);
  });
});

describe('changeRequestStates', () => {
  const graphql: RecordedExchange = {
    method: 'POST',
    url: `${API}/graphql`,
    status: 200,
    body: fixture('graphql.pr-states.json'),
  };

  it('maps each #N ref to its state; refs that cannot be a PR number or that GitHub has no node for are unresolved', async () => {
    const t = spied([mint, graphql]);
    const result = await codeOf(t.fetch).changeRequestStates(appConn, {
      repoPath: 'acme/widgets',
      refs: ['#7', '#8', '#9', '#10', '#abc'],
    });
    expect(result.states).toEqual({ '#7': 'draft', '#8': 'merged', '#9': 'closed' });
    expect([...result.unresolved].sort()).toEqual(['#10', '#abc']);
    const sent = JSON.parse(t.seen.find((s) => s.url.endsWith('/graphql'))?.body ?? '{}') as {
      query: string;
      variables: Record<string, unknown>;
    };
    expect(sent.variables).toEqual({ owner: 'acme', repo: 'widgets', n0: 7, n1: 8, n2: 9, n3: 10 });
    expect(sent.query).not.toContain('abc');
  });

  it('a partial answer rules only on a lone NOT_FOUND; other missing refs are left out of both lists', async () => {
    const partial = {
      data: { repository: { p0: { number: 7, state: 'OPEN', isDraft: false, merged: false }, p1: null, p2: null } },
      errors: [
        { type: 'NOT_FOUND', path: ['repository', 'p1'] },
        { type: 'FORBIDDEN', path: ['repository', 'p2'] },
      ],
    };
    const warnings: string[] = [];
    const t = spied([mint, { method: 'POST', url: `${API}/graphql`, status: 200, body: partial }]);
    const result = await codeOf(t.fetch, warnings).changeRequestStates(appConn, {
      repoPath: 'acme/widgets',
      refs: ['#7', '#8', '#9'],
    });
    expect(result.states).toEqual({ '#7': 'open' });
    expect(result.unresolved).toEqual(['#8']);
    expect(warnings).toEqual(['pr states partial']);
  });

  it('an error that names no node leaves every missing ref undecided', async () => {
    const partial = {
      data: { repository: { p0: { number: 7, state: 'OPEN', isDraft: false, merged: false }, p1: null } },
      errors: [{ type: 'NOT_FOUND', path: ['repository', 'p1'] }, { message: 'boom' }],
    };
    const t = spied([mint, { method: 'POST', url: `${API}/graphql`, status: 200, body: partial }]);
    const result = await codeOf(t.fetch).changeRequestStates(appConn, { repoPath: 'acme/widgets', refs: ['#7', '#8'] });
    expect(result).toEqual({ states: { '#7': 'open' }, unresolved: [] });
  });

  it('sends nothing when no ref can be a PR number', async () => {
    const t = spied([mint]);
    const result = await codeOf(t.fetch).changeRequestStates(appConn, { repoPath: 'acme/widgets', refs: ['#x', ''] });
    expect(result).toEqual({ states: {}, unresolved: ['#x', ''] });
    expect(t.seen).toEqual([]);
  });

  it('rejects when GitHub cannot be asked', async () => {
    const t = spied([mint, { method: 'POST', url: `${API}/graphql`, status: 502 }]);
    await expect(
      codeOf(t.fetch).changeRequestStates(appConn, { repoPath: 'acme/widgets', refs: ['#7'] }),
    ).rejects.toMatchObject({ code: 'unavailable' });
  });
});

describe('change requests', () => {
  const pulls = `${API}/repos/acme/widgets/pulls?head=acme%3Aagent%2Ffix-1&state=open&per_page=1`;

  it('findChangeRequest returns #N and https URL for a pushed branch', async () => {
    const t = spied([
      mint,
      {
        method: 'GET',
        url: pulls,
        status: 200,
        body: [{ number: 7, html_url: 'https://github.com/acme/widgets/pull/7' }],
      },
    ]);
    await expect(
      codeOf(t.fetch).findChangeRequest(appConn, { repoPath: 'acme/widgets', branch: 'agent/fix-1' }),
    ).resolves.toEqual({ ref: '#7', url: 'https://github.com/acme/widgets/pull/7' });
  });

  it('findChangeRequest returns null when no PR', async () => {
    const t = spied([mint, { method: 'GET', url: pulls, status: 200, body: [] }]);
    await expect(
      codeOf(t.fetch).findChangeRequest(appConn, { repoPath: 'acme/widgets', branch: 'agent/fix-1' }),
    ).resolves.toBeNull();
  });

  it('findChangeRequest drops a URL that is not https', async () => {
    const t = spied([
      mint,
      {
        method: 'GET',
        url: pulls,
        status: 200,
        body: [{ number: 7, html_url: 'http://github.com/acme/widgets/pull/7' }],
      },
    ]);
    await expect(
      codeOf(t.fetch).findChangeRequest(appConn, { repoPath: 'acme/widgets', branch: 'agent/fix-1' }),
    ).resolves.toBeNull();
  });

  it('findChangeRequest asks nothing for a branch name that could be read as an option', async () => {
    const t = spied([mint]);
    await expect(
      codeOf(t.fetch).findChangeRequest(appConn, { repoPath: 'acme/widgets', branch: '--x' }),
    ).resolves.toBeNull();
    expect(t.seen).toEqual([]);
  });

  it('getChangeRequest reads the PR through the issue endpoint with its closing refs', async () => {
    const t = spied([
      mint,
      { method: 'GET', url: `${API}/repos/acme/widgets/issues/7`, status: 200, body: fixture('pull.closes.json') },
    ]);
    const ticket = await codeOf(t.fetch).getChangeRequest(appConn, { repoPath: 'acme/widgets', ref: '#7' });
    expect(ticket).toMatchObject({ ref: '#7', kind: 'pr', url: 'https://github.com/acme/widgets/pull/7' });
    expect(ticket.linkedRefs).toEqual(['#5', '#12']);
  });

  const pull = (head: { id: number } | null): RecordedExchange => ({
    method: 'GET',
    url: `${API}/repos/acme/widgets/pulls/7`,
    status: 200,
    body: { number: 7, head: { repo: head }, base: { repo: { id: 100 } } },
  });

  it('changeRequestSource is same_repo when the head and base repositories are one', async () => {
    const t = spied([mint, pull({ id: 100 })]);
    await expect(codeOf(t.fetch).changeRequestSource?.(appConn, { repoPath: 'acme/widgets', ref: '#7' })).resolves.toBe(
      'same_repo',
    );
  });

  it('changeRequestSource is fork when the head is in another repository', async () => {
    const t = spied([mint, pull({ id: 200 })]);
    await expect(codeOf(t.fetch).changeRequestSource?.(appConn, { repoPath: 'acme/widgets', ref: '#7' })).resolves.toBe(
      'fork',
    );
  });

  it('changeRequestSource is fork when the head repository was deleted', async () => {
    const t = spied([mint, pull(null)]);
    await expect(codeOf(t.fetch).changeRequestSource?.(appConn, { repoPath: 'acme/widgets', ref: '#7' })).resolves.toBe(
      'fork',
    );
  });

  it('changeRequestSource asks nothing for a ref that is no PR number', async () => {
    const t = spied([mint]);
    await expect(
      codeOf(t.fetch).changeRequestSource?.(appConn, { repoPath: 'acme/widgets', ref: 'main' }),
    ).rejects.toMatchObject({ code: 'not_found' });
    expect(t.seen).toEqual([]);
  });

  it('commentOnChangeRequest posts on the PR issue endpoint and returns the comment id', async () => {
    const t = spied([
      mint,
      { method: 'POST', url: `${API}/repos/acme/widgets/issues/7/comments`, status: 201, body: { id: 991 } },
    ]);
    await expect(
      codeOf(t.fetch).commentOnChangeRequest(appConn, { repoPath: 'acme/widgets', ref: '#7', text: 'done' }),
    ).resolves.toEqual({ commentId: '991' });
    expect(JSON.parse(t.seen.find((s) => s.url.endsWith('/comments'))?.body ?? '{}')).toEqual({ body: 'done' });
  });

  it('pollChangeRequestEvents reads the repository comment feed with #N refs', async () => {
    const t = spied([
      mint,
      {
        method: 'GET',
        url: /^https:\/\/api\.github\.com\/repos\/acme\/widgets\/issues\/comments\?/,
        status: 200,
        body: fixture('comments.list.json'),
      },
    ]);
    const result = await codeOf(t.fetch).pollChangeRequestEvents(appConn, {
      repoPath: 'acme/widgets',
      cursor: { since: '2026-11-12T10:00:00.000Z', etag: null },
    });
    expect(result.kind).toBe('events');
    if (result.kind === 'events') expect(result.events.map((e) => e.ticketRef)).toEqual(['#5', '#5']);
  });

  const linked = (id: number, number: number, path: 'issues' | 'pull'): unknown => ({
    id,
    issue_url: `${API}/repos/acme/widgets/issues/${number}`,
    html_url: `https://github.com/acme/widgets/${path}/${number}#issuecomment-${id}`,
    user: { login: 'bob', id: 12 },
    created_at: '2026-11-12T10:05:00Z',
    updated_at: '2026-11-12T10:05:00Z',
    author_association: 'MEMBER',
    body: '/fix',
  });

  it.each([
    [
      true,
      [
        ['#5', 'pr'],
        ['#6', 'issue'],
      ],
    ],
    [false, [['#5', 'pr']]],
  ])('pollChangeRequestEvents with issues %s names each kind', async (issues, expected) => {
    const t = spied([
      mint,
      {
        method: 'GET',
        url: /^https:\/\/api\.github\.com\/repos\/acme\/widgets\/issues\/comments\?/,
        status: 200,
        body: [linked(1, 5, 'pull'), linked(2, 6, 'issues')],
      },
    ]);
    const result = await codeOf(t.fetch).pollChangeRequestEvents(appConn, {
      repoPath: 'acme/widgets',
      cursor: { since: '2026-11-12T10:00:00.000Z', etag: null },
      issues,
    });
    if (result.kind !== 'events') throw new Error('expected events');
    expect(result.events.map((e) => [e.ticketRef, e.ticketKind])).toEqual(expected);
    expect(result.cursor.since).toBe('2026-11-12T10:05:00Z');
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

const text = (name: string): string => readFileSync(new URL(`./fixtures/${name}`, import.meta.url), 'utf8');

describe('comment id shapes', () => {
  const shapes = codeOf(() => Promise.reject(new Error('no network'))).commentIdShapes;

  it('the gh comment link and the api comment id equal the webhook and poll commentId', async () => {
    const hook = githubProvider.create({
      config: {},
      fetch: () => Promise.reject(new Error('no network')),
      now: () => NOW,
      publicOrigin: 'https://desk.test',
      log: { warn: () => undefined },
    }).webhook;
    const body = text('issue_comment.created.json');
    const sig = `sha256=${createHmac('sha256', 'whsec-test').update(body).digest('hex')}`;
    const parsed = await hook?.parseWebhook({
      headers: { 'x-github-event': 'issue_comment', 'x-github-delivery': 'd1', 'x-hub-signature-256': sig },
      rawBody: body,
    });
    const webhookId = parsed?.event.commentId;
    expect(webhookId).toBe('1234567890');

    const t = spied([
      mint,
      {
        method: 'GET',
        url: /^https:\/\/api\.github\.com\/repos\/acme\/widgets\/issues\/comments\?/,
        status: 200,
        body: fixture('comments.list.json'),
      },
    ]);
    const polled = await codeOf(t.fetch).pollChangeRequestEvents(appConn, {
      repoPath: 'acme/widgets',
      cursor: { since: '2026-11-12T10:00:00.000Z', etag: null },
    });
    if (polled.kind !== 'events') throw new Error('expected events');
    const pollId = polled.events[0]?.commentId;
    const polledComment = (fixture('comments.list.json') as { id: number }[]).find((c) => String(c.id) === pollId);

    expect(claimedIds(shapes, text('tool-result-gh-comment-stdout.txt'))).toEqual([webhookId]);
    expect(claimedIds(shapes, text('tool-result-gh-api-comment-no-html-url.json'))).toEqual([webhookId]);
    expect(claimedIds(shapes, JSON.stringify(polledComment))).toEqual([pollId]);
  });

  it('an api comment with html_url and id gives one id', () => {
    expect(claimedIds(shapes, text('tool-result-gh-api-comment.json'))).toEqual(['1234567890']);
  });

  it('issue JSON and node_id give no id', () => {
    expect(claimedIds(shapes, text('tool-result-gh-api-issue.json'))).toEqual([]);
    expect(claimedIds(shapes, '{"node_id":"IC_kwDOAbCdEs5Abcdef","issue_url":"x"}')).toEqual([]);
  });
});

describe('comment commands', () => {
  it('names the gh commands that post a comment, and the flags with which they post nothing', () => {
    const code = codeOf(() => Promise.reject(new Error('no network')));
    const notWith = ['--web', '-w', '--delete-last'];
    expect(code.commentCommands).toEqual([
      { words: ['gh', 'pr', 'comment'], notWith },
      { words: ['gh', 'issue', 'comment'], notWith },
    ]);
  });
});

describe('closing line', () => {
  const pull = `${API}/repos/acme/widgets/pulls/7`;
  const line = { prefix: 'Authorized by ', line: 'Authorized by `dana`', onlyIfMissing: false };
  const at = { repoPath: 'acme/widgets', ref: '#7' };

  it('closing line: reads, then writes once', async () => {
    const t = spied([
      mint,
      { method: 'GET', url: pull, status: 200, body: { body: 'Fixes it.' } },
      { method: 'PATCH', url: pull, status: 200, body: {} },
    ]);
    await codeOf(t.fetch).ensureChangeRequestLine?.(appConn, { ...at, ...line });
    const calls = t.seen.filter((s) => s.url === pull);
    expect(calls.map((c) => c.method)).toEqual(['GET', 'PATCH']);
    expect(JSON.parse(calls[1]?.body ?? '{}')).toEqual({ body: 'Fixes it.\n\nAuthorized by `dana`' });
    expect(t.unmatched()).toEqual([]);
  });

  it('closing line: a pull request with no description gets the line', async () => {
    const t = spied([
      mint,
      { method: 'GET', url: pull, status: 200, body: { body: null } },
      { method: 'PATCH', url: pull, status: 200, body: {} },
    ]);
    await codeOf(t.fetch).ensureChangeRequestLine?.(appConn, { ...at, ...line });
    expect(JSON.parse(t.seen.find((s) => s.method === 'PATCH')?.body ?? '{}')).toEqual({ body: line.line });
  });

  it('closing line: writes nothing when correct', async () => {
    const t = spied([mint, { method: 'GET', url: pull, status: 200, body: { body: `Fixes it.\r\n\r\n${line.line}` } }]);
    await codeOf(t.fetch).ensureChangeRequestLine?.(appConn, { ...at, ...line });
    expect(t.seen.filter((s) => s.url === pull).map((s) => s.method)).toEqual(['GET']);
  });

  it('closing line: asks nothing for a ref that is no pull request', async () => {
    const t = spied([]);
    await expect(
      codeOf(t.fetch).ensureChangeRequestLine?.(appConn, { ...at, ref: '!7', ...line }),
    ).rejects.toMatchObject({ code: 'not_found' });
    expect(t.seen).toEqual([]);
  });

  it('closing line: a link or a number names a pull request of this repository', () => {
    const refOf = (text: string) => codeOf(spied([]).fetch).changeRequestRefOf?.({ repoPath: 'acme/widgets', text });
    expect(refOf('https://github.com/acme/widgets/pull/7')).toBe('#7');
    expect(refOf('https://github.com/Acme/Widgets/pull/7')).toBe('#7');
    expect(refOf('7')).toBe('#7');
    expect(refOf('#7')).toBe('#7');
  });

  it('closing line: a link to another repository has no ref', () => {
    const refOf = (text: string) => codeOf(spied([]).fetch).changeRequestRefOf?.({ repoPath: 'acme/widgets', text });
    for (const text of [
      'https://github.com/acme/gadgets/pull/7',
      'https://github.com/other/widgets/pull/7',
      'https://evil.test/acme/widgets/pull/7',
      'https://github.com/acme/widgets/issues/7',
      'https://github.com/acme/widgets/pull/7/../../../gadgets/pull/1',
      'my-branch',
      '',
    ])
      expect(refOf(text), text).toBeNull();
  });
});

describe('changeRequestOrigin', () => {
  it('says who created a pull request and when', async () => {
    const code = codeOf(async () =>
      Response.json({
        html_url: 'https://github.com/acme/widgets/pull/7',
        created_at: '2026-11-12T09:00:00Z',
        user: { login: 'agent-desk[bot]' },
      }),
    );
    expect(await code.changeRequestOrigin?.(tokenConn, { repoPath: 'acme/widgets', ref: '#7' })).toEqual({
      url: 'https://github.com/acme/widgets/pull/7',
      createdAt: '2026-11-12T09:00:00Z',
      author: 'agent-desk[bot]',
    });
  });

  it('is null when there is no such pull request', async () => {
    const code = codeOf(async () => Response.json({ message: 'Not Found' }, { status: 404 }));
    expect(await code.changeRequestOrigin?.(tokenConn, { repoPath: 'acme/widgets', ref: '#7' })).toBeNull();
  });
});

describe('change request commands', () => {
  it('change request: names the commands that create or edit one, and finds what they touched', () => {
    const code = codeOf(() => Promise.reject(new Error('no network')));
    const commands = code.changeRequestCommands ?? [];
    expect(commands.map((c) => c.words.join(' '))).toEqual(['gh pr create', 'gh pr new', 'gh pr revert', 'gh pr edit']);
    expect(commands.map((c) => c.creates === true)).toEqual([true, true, true, false]);
    expect(
      new RegExp(commands[0]?.existing ?? '(?!)').test(
        'a pull request for branch "x" into branch "main" already exists:',
      ),
    ).toBe(true);
    for (const c of commands) expect(c.notWith).toEqual(expect.arrayContaining(['--web', '-w']));
    for (const c of commands) expect(c.otherRepo).toEqual(['--repo', '-R', 'GH_REPO']);
    const [create, , , edit] = commands;
    const found = new RegExp(create?.link ?? '(?!)').exec('Done\nhttps://github.com/acme/widgets/pull/7\n')?.[0];
    expect(found).toBe('https://github.com/acme/widgets/pull/7');
    expect(code.changeRequestRefOf?.({ repoPath: 'acme/widgets', text: found ?? '' })).toBe('#7');
    expect(create?.ref).toBeUndefined();
    const isRef = new RegExp(`^(?:${edit?.ref ?? '(?!)'})$`);
    for (const text of ['7', '#7', 'https://github.com/acme/widgets/pull/7']) expect(isRef.test(text), text).toBe(true);
    for (const text of ['my-branch', '--title', '$PR']) expect(isRef.test(text), text).toBe(false);
  });
});
