import { generateKeyPairSync } from 'node:crypto';
import type { ConnectionContext, DirectoryPart, PluginDeps } from '@agentdesk/plugin-sdk';
import { recordedTransport, type RecordedExchange } from '@agentdesk/plugin-sdk/testkit';
import { describe, expect, it } from 'vitest';
import { githubProvider } from '../src/index';

const API = 'https://api.github.com';
const PEM = generateKeyPairSync('rsa', { modulusLength: 2048 })
  .privateKey.export({ type: 'pkcs8', format: 'pem' })
  .toString();

interface Seen {
  method: string;
  url: string;
}

function directoryOf(exchanges: RecordedExchange[]): { part: DirectoryPart; seen: Seen[] } {
  const t = recordedTransport(exchanges);
  const seen: Seen[] = [];
  const spy: typeof fetch = (input, init) => {
    seen.push({
      method: (init?.method ?? 'GET').toUpperCase(),
      url: input instanceof Request ? input.url : String(input),
    });
    return t.fetch(input, init);
  };
  const deps: PluginDeps = {
    config: { GITHUB_APP_ID: '123', GITHUB_PRIVATE_KEY: PEM },
    fetch: spy,
    now: () => new Date('2026-11-12T10:00:00Z'),
    publicOrigin: 'https://desk.test',
    log: { warn: () => undefined },
  };
  const part = githubProvider.create(deps).directory;
  if (!part) throw new Error('github has no directory part');
  return { part, seen };
}

const token: ConnectionContext = {
  connectionId: 'c1',
  externalId: '583231',
  config: {},
  credential: { token: 'ghp_0123456789abcdefghijklmnopqrstuvwxyz' },
};
const app: ConnectionContext = { connectionId: 'c2', externalId: '4242', config: {}, credential: {} };

const octocat = { login: 'octocat', id: 583231, type: 'User', name: 'The Octocat' };
const alice = { login: 'alice', id: 11, type: 'User' };
const bob = { login: 'bob', id: 12, type: 'User' };
const robot = { login: 'dependabot[bot]', id: 13, type: 'Bot' };
const ghost = { login: 'ghost', id: 10137, type: 'User' };

const ex = (url: string | RegExp, body: unknown, status = 200, method = 'GET'): RecordedExchange => ({
  method,
  url,
  status,
  body,
});
const mint = ex(
  `${API}/app/installations/4242/access_tokens`,
  {
    token: 'ghs_x'.padEnd(40, 'x'),
    expires_at: '2026-11-12T11:00:00Z',
  },
  201,
  'POST',
);

describe('listUsers', () => {
  it('lists the token owner and the members of the organizations the token reaches, humans only', async () => {
    const { part } = directoryOf([
      ex(`${API}/user`, octocat),
      ex(`${API}/user/orgs?per_page=5`, [{ login: 'acme' }]),
      ex(`${API}/orgs/acme/members?per_page=100`, [alice, robot, ghost, octocat]),
      ex(`${API}/orgs/acme/outside_collaborators?per_page=100`, [bob]),
    ]);
    await expect(part.listUsers(token, { scope: '', limit: 10 })).resolves.toEqual([
      { providerUserId: '583231', login: 'octocat', displayName: 'The Octocat' },
      { providerUserId: '11', login: 'alice', displayName: 'alice' },
      { providerUserId: '12', login: 'bob', displayName: 'bob' },
    ]);
  });

  it('is bounded by the limit', async () => {
    const { part } = directoryOf([
      ex(`${API}/user`, octocat),
      ex(`${API}/user/orgs?per_page=5`, [{ login: 'acme' }]),
      ex(`${API}/orgs/acme/members?per_page=100`, [alice, bob]),
      ex(`${API}/orgs/acme/outside_collaborators?per_page=100`, []),
    ]);
    await expect(part.listUsers(token, { scope: '', limit: 2 })).resolves.toHaveLength(2);
  });

  it('lists the members of the organization an App installation belongs to', async () => {
    const { part } = directoryOf([
      mint,
      ex(`${API}/app/installations/4242`, { account: { login: 'acme', type: 'Organization' } }),
      ex(`${API}/orgs/acme/members?per_page=100`, [alice, robot]),
      ex(`${API}/orgs/acme/outside_collaborators?per_page=100`, { message: 'Must be an owner' }, 403),
    ]);
    await expect(part.listUsers(app, { scope: '', limit: 10 })).resolves.toEqual([
      { providerUserId: '11', login: 'alice', displayName: 'alice' },
    ]);
  });

  it('searches with the text URL-encoded in the request, and returns humans only', async () => {
    const { part, seen } = directoryOf([
      ex(/^https:\/\/api\.github\.com\/search\/users\?/, { items: [alice, robot, ghost] }),
    ]);
    const out = await part.listUsers(token, { scope: '', search: `o"brien 100%`, limit: 10 });
    expect(out).toEqual([{ providerUserId: '11', login: 'alice', displayName: 'alice' }]);
    const url = new URL(seen[0]?.url ?? '');
    expect(url.searchParams.get('q')).toBe('o"brien 100% in:login type:user');
    expect(seen[0]?.url).toContain('%22');
    expect(seen[0]?.url).toContain('%25');
  });

  it('asks the owner to reconnect when GitHub refuses the credential', async () => {
    const { part } = directoryOf([ex(`${API}/user`, {}, 401)]);
    await expect(part.listUsers(token, { scope: '', limit: 5 })).rejects.toMatchObject({ code: 'reauth' });
  });
});

describe('lookupUser', () => {
  it('finds a user by login', async () => {
    const { part } = directoryOf([ex(`${API}/users/octocat`, octocat)]);
    await expect(part.lookupUser(token, { ref: 'octocat' })).resolves.toEqual({
      providerUserId: '583231',
      login: 'octocat',
      displayName: 'The Octocat',
    });
  });

  it('finds a user by numeric id', async () => {
    const { part } = directoryOf([ex(`${API}/user/12`, bob)]);
    await expect(part.lookupUser(token, { ref: '12' })).resolves.toEqual({
      providerUserId: '12',
      login: 'bob',
      displayName: 'bob',
    });
  });

  it.each([
    ['ghost id', '10137', ghost],
    ['ghost login', 'ghost', ghost],
    ['bot', 'dependabot-bot', robot],
  ])('returns null for a %s', async (_name, ref, body) => {
    const { part } = directoryOf([ex(/^https:\/\/api\.github\.com\/(users|user)\//, body)]);
    await expect(part.lookupUser(token, { ref })).resolves.toBeNull();
  });

  it('returns null when GitHub does not know the user', async () => {
    const { part } = directoryOf([ex(`${API}/users/nobody`, { message: 'Not Found' }, 404)]);
    await expect(part.lookupUser(token, { ref: 'nobody' })).resolves.toBeNull();
  });

  it('never sends a reference that is not a login or an id', async () => {
    const { part, seen } = directoryOf([]);
    await expect(part.lookupUser(token, { ref: '../orgs/x' })).resolves.toBeNull();
    expect(seen).toEqual([]);
  });
});
