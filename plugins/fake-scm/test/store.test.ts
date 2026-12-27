import { lstat, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { beforeEach, describe, expect, it } from 'vitest';
import { PluginError } from '@agentdesk/plugin-sdk';
import { FakeStore, formatTicketRef, parseTicketNumber } from '../src/store';

let t = Date.parse('2026-11-12T10:00:00Z');
const now = () => new Date((t += 1000));
let dir: string;
const repo = 'dev/demo';

beforeEach(async () => {
  dir = await mkdtemp(join(tmpdir(), 'fake-store-'));
});

describe('tickets and comments', () => {
  it('concurrent addTicket calls on one store keep every ticket (parallel e2e tests add tickets at once)', async () => {
    const store = new FakeStore(dir, now);
    const numbers = Array.from({ length: 20 }, (_, i) => i + 1);
    await Promise.all(
      numbers.map((n) => store.addTicket({ repoPath: repo, number: n, kind: 'issue', title: `T${n}`, labels: [] })),
    );
    const stored = (await store.listTickets()).map((x) => x.number).sort((a, b) => a - b);
    expect(stored).toEqual(numbers);
  });

  it('a tickets.json without linked or refStyle still parses, as hash style', async () => {
    await writeFile(
      join(dir, 'tickets.json'),
      JSON.stringify({ tickets: [{ repoPath: repo, number: 2, kind: 'pr', title: 'T', labels: [] }] }),
      'utf8',
    );
    const [ticket] = await new FakeStore(dir, now).listTickets();
    expect(ticket?.refStyle).toBe('hash');
  });

  it('a comment stored without a trusted flag is trusted; an untrusted one keeps false', async () => {
    const store = new FakeStore(dir, now);
    await store.addComment({ repoPath: repo, ticketRef: '#1', body: 'a', author: 'me' });
    await store.addComment({ repoPath: repo, ticketRef: '#1', body: 'b', author: 'eve', trusted: false });
    expect((await store.listComments()).map((c) => c.trusted)).toEqual([true, false]);
  });

  it('comment times strictly increase, so a since cursor never skips a same-millisecond comment', async () => {
    const store = new FakeStore(dir, () => new Date('2026-11-12T10:00:00Z'));
    const a = await store.addComment({ repoPath: repo, ticketRef: '#1', body: 'a', author: 'me' });
    const b = await store.addComment({ repoPath: repo, ticketRef: '#1', body: 'b', author: 'me' });
    expect(Date.parse(b.createdAt)).toBeGreaterThan(Date.parse(a.createdAt));
  });

  it('addComment stores a user author kind when none is given', async () => {
    const store = new FakeStore(dir, now);
    const c = await store.addComment({ repoPath: repo, ticketRef: '#1', body: 'a', author: 'me' });
    expect(c.authorKind).toBe('user');
    expect((await store.listComments())[0]?.authorKind).toBe('user');
  });

  it('postBotComment appends to posted.jsonl and returns the comment id', async () => {
    const store = new FakeStore(dir, now);
    const id = await store.postBotComment(repo, '#1', 'started');
    const lines = (await readFile(join(dir, 'posted.jsonl'), 'utf8')).trim().split('\n');
    expect(lines).toHaveLength(1);
    expect(JSON.parse(lines[0] ?? '{}')).toMatchObject({ id, ticketRef: '#1', body: 'started' });
    expect((await store.listPosted()).map((p) => p.id)).toEqual([id]);
  });
});

describe('refs', () => {
  it('accepts 12 and #12 as the same ticket number, and key style FB-12', () => {
    expect(parseTicketNumber('12')).toBe(12);
    expect(parseTicketNumber('#12')).toBe(12);
    expect(parseTicketNumber('FB-12')).toBe(12);
    expect(parseTicketNumber('x12')).toBeNull();
    expect(parseTicketNumber('0')).toBeNull();
  });

  it('shows hash style as #N and key style as FB-N', () => {
    expect(formatTicketRef({ number: 12, refStyle: 'hash' })).toBe('#12');
    expect(formatTicketRef({ number: 12, refStyle: 'key' })).toBe('FB-12');
  });

  it('canonicalRef maps 12 and #12 to the stored ticket ref and leaves unknown refs normalised', async () => {
    const store = new FakeStore(dir, now);
    await store.addTicket({ repoPath: repo, number: 12, kind: 'issue', title: 'T', labels: [], refStyle: 'key' });
    expect(await store.canonicalRef(repo, '12')).toBe('FB-12');
    expect(await store.canonicalRef(repo, '#12')).toBe('FB-12');
    expect(await store.canonicalRef(repo, '7')).toBe('#7');
    expect(await store.canonicalRef(repo, 'weird')).toBe('weird');
  });
});

describe('revoked connections', () => {
  it('flags are kept per external id and can be cleared', async () => {
    const store = new FakeStore(dir, now);
    expect(await store.isRevoked('fake-org-a')).toBe(false);
    await store.setRevoked('fake-org-a', true);
    expect(await store.isRevoked('fake-org-a')).toBe(true);
    expect(await store.isRevoked('fake-org-b')).toBe(false);
    expect(await new FakeStore(dir, now).isRevoked('fake-org-a')).toBe(true);
    await store.setRevoked('fake-org-a', false);
    expect(await store.isRevoked('fake-org-a')).toBe(false);
  });

  it('an external id with path characters cannot reach another file', async () => {
    const store = new FakeStore(dir, now);
    await store.setRevoked('../x', true);
    expect(await store.isRevoked('../x')).toBe(true);
    expect(await store.isRevoked('x')).toBe(false);
  });
});

describe('webhook hooks and scripted outcomes', () => {
  it('recordHook twice for one url and path keeps one hook', async () => {
    const store = new FakeStore(dir, now);
    const hook = { externalId: 'fake-1', path: 'dev/demo', url: 'https://desk.test/w/1' };
    expect(await store.recordHook(hook)).toBe('created');
    expect(await store.recordHook(hook)).toBe('exists');
    expect(await store.hooks('fake-1')).toEqual([{ path: 'dev/demo', url: 'https://desk.test/w/1' }]);
    expect(await store.hooks('fake-2')).toEqual([]);
  });

  it('concurrent recordHook calls for one url and path keep one hook', async () => {
    const store = new FakeStore(dir, now);
    const hook = { externalId: 'fake-1', path: 'dev/demo', url: 'https://desk.test/w/1' };
    const results = await Promise.all([store.recordHook(hook), store.recordHook(hook), store.recordHook(hook)]);
    expect(results.filter((r) => r === 'created')).toHaveLength(1);
    expect(await store.hooks('fake-1')).toEqual([{ path: 'dev/demo', url: 'https://desk.test/w/1' }]);
  });

  it('the same url on another path is another hook', async () => {
    const store = new FakeStore(dir, now);
    await store.recordHook({ externalId: 'fake-1', path: 'dev/demo', url: 'https://desk.test/w/1' });
    await store.recordHook({ externalId: 'fake-1', path: 'dev/demo-2', url: 'https://desk.test/w/1' });
    expect(await store.hooks('fake-1')).toHaveLength(2);
  });

  it.each([
    ['registered', { kind: 'registered' }],
    ['failed:unavailable', { kind: 'failed', code: 'unavailable' }],
    ['failed:reauth', { kind: 'failed', code: 'reauth' }],
    ['skipped:no_permission', { kind: 'skipped', reason: 'no_permission', scope: 'target' }],
    ['skipped:secret_missing:connection', { kind: 'skipped', reason: 'secret_missing', scope: 'connection' }],
    ['rate_limited:60', { kind: 'rate_limited', seconds: 60 }],
  ])('outcome marker %s is parsed', async (marker, expected) => {
    const store = new FakeStore(dir, now);
    await store.setWebhookOutcome('fake-1', { outcome: marker });
    expect(await store.webhookOutcome('fake-1', 'dev/demo')).toEqual(expected);
  });

  it('the default outcome is registered', async () => {
    expect(await new FakeStore(dir, now).webhookOutcome('fake-1', 'dev/demo')).toEqual({ kind: 'registered' });
  });

  it.each([
    '',
    'nope',
    'failed:teapot',
    'skipped:bogus',
    'skipped:no_permission:account',
    'rate_limited:x',
    'rate_limited:0',
  ])('a bad outcome %j throws and is not stored', async (bad) => {
    const store = new FakeStore(dir, now);
    await expect(store.setWebhookOutcome('fake-1', { outcome: bad })).rejects.toThrow();
    expect(await store.webhookOutcome('fake-1', 'dev/demo')).toEqual({ kind: 'registered' });
  });

  it('a path marker wins over the connection marker', async () => {
    const store = new FakeStore(dir, now);
    await store.setWebhookOutcome('fake-1', { outcome: 'failed:unavailable' });
    await store.setWebhookOutcome('fake-1', { path: 'dev/demo', outcome: 'registered' });
    expect(await store.webhookOutcome('fake-1', 'dev/demo')).toEqual({ kind: 'registered' });
    expect(await store.webhookOutcome('fake-1', 'dev/demo-2')).toEqual({ kind: 'failed', code: 'unavailable' });
    expect(await store.webhookOutcome('fake-2', 'dev/demo-2')).toEqual({ kind: 'registered' });
  });
});

describe('change requests', () => {
  it('finds the change request opened for a branch, and null for another branch or repo', async () => {
    const store = new FakeStore(dir, now);
    const id = await store.addChangeRequest({
      repoPath: repo,
      sourceBranch: 'agent-desk/x',
      targetBranch: 'main',
      title: 'T',
      message: 'm',
    });
    expect((await store.findChangeRequest(repo, 'agent-desk/x'))?.id).toBe(id);
    expect(await store.findChangeRequest(repo, 'other')).toBeNull();
    expect(await store.findChangeRequest('dev/demo-2', 'agent-desk/x')).toBeNull();
  });

  it('concurrent creates get distinct ids, so two change requests never share a link', async () => {
    const store = new FakeStore(dir, now);
    const create = (sourceBranch: string) =>
      store.addChangeRequest({ repoPath: repo, sourceBranch, targetBranch: 'main', title: 'T', message: 'm' });
    const ids = await Promise.all(['a', 'b', 'c'].map(create));
    expect(new Set(ids).size).toBe(3);
    expect((await store.listChangeRequests()).map((c) => c.id).sort()).toEqual([...ids].sort());
  });
});

describe('repo files and paths', () => {
  it('reads a seeded repo file, returns null for a missing one, and a second store on the dir sees it', async () => {
    const store = new FakeStore(dir, now);
    expect(await store.readRepoFile(repo, '.claude/settings.json')).toBeNull();
    await store.writeRepoFile(repo, '.claude/settings.json', '{"a":1}');
    expect(await new FakeStore(dir, now).readRepoFile(repo, '.claude/settings.json')).toBe('{"a":1}');
  });

  it('a directory path is a PluginError unavailable with reason repo_file_unreadable', async () => {
    const store = new FakeStore(dir, now);
    await store.writeRepoFile(repo, '.claude/settings.json', '{}');
    await expect(store.readRepoFile(repo, '.claude')).rejects.toMatchObject({
      code: 'unavailable',
      reason: 'repo_file_unreadable',
    });
  });

  it('rejects traversal in repo, file, folder and skill names', async () => {
    const store = new FakeStore(dir, now);
    await expect(store.writeRepoFile(repo, '../x', 'x')).rejects.toBeInstanceOf(PluginError);
    await expect(store.readRepoFile('../evil', 'x')).rejects.toBeInstanceOf(PluginError);
    await expect(store.writeSkillFile('../evil', '.claude/skills', 'fix', 'x')).rejects.toBeInstanceOf(PluginError);
    await expect(store.writeSkillFile('dev/../../evil', '.claude/skills', 'fix', 'x')).rejects.toBeInstanceOf(
      PluginError,
    );
    await expect(store.readSkillFile(repo, '../skills', 'fix')).rejects.toBeInstanceOf(PluginError);
    await expect(store.writeSkillFile(repo, '.claude/skills', '../evil', 'x')).rejects.toBeInstanceOf(PluginError);
  });
});

describe('skill symlinks', () => {
  const real = '.agents/skills';

  it('a symlinked folder lists, reads, edits and deletes the real skills, with no parallel folder', async () => {
    const store = new FakeStore(dir, now);
    await store.writeSkillFile(repo, real, 'fix', 'v1');
    await store.linkSkillPath(repo, '.claude/skills', '../.agents/skills');
    expect(await store.listSkillNames(repo, '.claude/skills')).toEqual(['fix']);
    await store.writeSkillFile(repo, '.claude/skills', 'fix', 'v2');
    expect((await store.readSkillFile(repo, real, 'fix'))?.body).toBe('v2');
    expect(await store.deleteSkillFile(repo, '.claude/skills', 'fix')).toBe(true);
    expect(await store.listSkillNames(repo, real)).toEqual([]);
  });

  it('a symlinked SKILL file edits and deletes the real file, not the link', async () => {
    const store = new FakeStore(dir, now);
    await store.writeSkillFile(repo, real, 'fix', 'v1');
    await store.linkSkillPath(repo, '.claude/skills/fix.md', '../../.agents/skills/fix.md');
    expect((await store.readSkillFile(repo, '.claude/skills', 'fix'))?.body).toBe('v1');
    await store.writeSkillFile(repo, '.claude/skills', 'fix', 'v2');
    expect((await store.readSkillFile(repo, real, 'fix'))?.body).toBe('v2');
    expect(await store.deleteSkillFile(repo, '.claude/skills', 'fix')).toBe(true);
    expect(await store.readSkillFile(repo, real, 'fix')).toBeNull();
  });

  it('a chain longer than five links is treated as broken and empty', async () => {
    const store = new FakeStore(dir, now);
    await store.writeSkillFile(repo, 'real', 'fix', 'v1');
    await store.linkSkillPath(repo, 'l0', 'real');
    for (let i = 1; i <= 5; i++) await store.linkSkillPath(repo, `l${i}`, `l${i - 1}`);
    expect(await store.listSkillNames(repo, 'l4')).toEqual(['fix']);
    expect(await store.listSkillNames(repo, 'l5')).toEqual([]);
    expect(await store.readSkillFile(repo, 'l5', 'fix')).toBeNull();
  });

  it('a link that points outside the repo is not followed for reads or writes', async () => {
    const store = new FakeStore(dir, now);
    await store.writeSkillFile('dev/demo-2', '.claude/skills', 'secret', 'other repo');
    await store.linkSkillPath(repo, 'up', '../../demo-2/.claude/skills');
    await store.linkSkillPath(repo, 'abs', '/etc');
    expect(await store.listSkillNames(repo, 'up')).toEqual([]);
    expect(await store.readSkillFile(repo, 'up', 'secret')).toBeNull();
    expect(await store.listSkillNames(repo, 'abs')).toEqual([]);
    await expect(store.writeSkillFile(repo, 'up', 'secret', 'x')).rejects.toMatchObject({ code: 'not_found' });
    expect((await store.readSkillFile('dev/demo-2', '.claude/skills', 'secret'))?.body).toBe('other repo');
  });

  it('a symlinked file whose target is not a skill file of the same name is not followed', async () => {
    const store = new FakeStore(dir, now);
    await store.writeSkillFile(repo, 'docs', 'readme', 'not a skill');
    await store.linkSkillPath(repo, '.claude/skills/fix.md', '../../docs/readme.md');
    expect(await store.readSkillFile(repo, '.claude/skills', 'fix')).toBeNull();
  });

  it('a link to a skill file of another name inside a known folder is not followed', async () => {
    const store = new FakeStore(dir, now);
    await store.writeSkillFile(repo, real, 'other', 'not fix');
    await store.linkSkillPath(repo, '.claude/skills/fix.md', '../../.agents/skills/other.md');
    expect(await store.readSkillFile(repo, '.claude/skills', 'fix')).toBeNull();
    await expect(store.writeSkillFile(repo, '.claude/skills', 'fix', 'x')).rejects.toMatchObject({
      code: 'not_found',
    });
  });

  it('a link to the repo root is broken: nothing listed or read', async () => {
    const store = new FakeStore(dir, now);
    await store.writeSkillFile(repo, real, 'fix', 'v1');
    await store.linkSkillPath(repo, '.claude/skills', '..');
    expect(await store.listSkillNames(repo, '.claude/skills')).toEqual([]);
    expect(await store.readSkillFile(repo, '.claude/skills', 'fix')).toBeNull();
  });

  it('a linked parent folder is not looked through, as on the contents API', async () => {
    const store = new FakeStore(dir, now);
    await store.writeSkillFile(repo, real, 'fix', 'v1');
    await store.linkSkillPath(repo, '.claude', '.agents');
    expect(await store.listSkillNames(repo, '.claude/skills')).toEqual([]);
    expect(await store.readSkillFile(repo, '.claude/skills', 'fix')).toBeNull();
  });

  it('writing through a dangling file link keeps the link and writes the file it names', async () => {
    const store = new FakeStore(dir, now);
    await store.linkSkillPath(repo, '.claude/skills/fix.md', '../../.agents/skills/fix.md');
    await store.writeSkillFile(repo, '.claude/skills', 'fix', 'v1');
    expect((await store.readSkillFile(repo, real, 'fix'))?.body).toBe('v1');
    expect((await lstat(join(dir, 'skills', repo, '.claude/skills/fix.md'))).isSymbolicLink()).toBe(true);
    await rm(join(dir, 'skills', repo, '.claude/skills/fix.md'));
  });
});
