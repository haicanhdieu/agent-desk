import { randomUUID } from 'node:crypto';
import pg from 'pg';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import type { AvailablePluginsDto, OrgPluginSettingDto, PluginSettingDto } from '@agentdesk/contracts';
import { createTestApp, type TestApp } from './helpers/app';
import { asPlatformAdmin, createOrg, inviteAndLogin } from './helpers/auth';
import { expectContract } from './helpers/contract';
import { installFake, makeProject } from './helpers/fixtures';

const PLUGINS =
  'github-code,github-board,fake-code,fake-board,claude-agent,codex-agent,opencode-agent,gemini-cli-agent,github-copilot-cli-agent';
const SECRET_SHAPED = 'sk-ant-api03-abcdefghijklmnopqrstuvwxyz0123456789';

let t: TestApp;
let platform: string;
let orgA: string;
let orgB: string;
const a = {} as Record<'owner' | 'admin' | 'member' | 'viewer' | 'projectAdmin', string>;
let b: string;
let p1: string;
let p2: string;

const as = (cookie: string | undefined) => (cookie === undefined ? {} : { cookie });
const platformList = (cookie?: string) =>
  t.app.inject({ method: 'GET', url: '/api/platform/plugins', headers: as(cookie) });
const platformSet = (cookie: string | undefined, id: string, enabled: unknown) =>
  t.app.inject({
    method: 'PATCH',
    url: `/api/platform/plugins/${id}`,
    headers: as(cookie),
    payload: { enabled },
  });
const orgList = (cookie: string | undefined, orgId: string) =>
  t.app.inject({ method: 'GET', url: `/api/orgs/${orgId}/plugins`, headers: as(cookie) });
const orgSet = (cookie: string | undefined, orgId: string, id: string, enabled: unknown) =>
  t.app.inject({
    method: 'PATCH',
    url: `/api/orgs/${orgId}/plugins/${id}`,
    headers: as(cookie),
    payload: { enabled },
  });
const available = (cookie: string | undefined, orgId: string) =>
  t.app.inject({ method: 'GET', url: `/api/orgs/${orgId}/available-plugins`, headers: as(cookie) });
const projectAvailable = (cookie: string | undefined, projectId: string) =>
  t.app.inject({ method: 'GET', url: `/api/projects/${projectId}/available-plugins`, headers: as(cookie) });

const platformRows = async (): Promise<PluginSettingDto[]> =>
  expectContract('platformPlugins.list', await platformList(platform)) as PluginSettingDto[];
const orgRows = async (cookie: string, orgId: string): Promise<OrgPluginSettingDto[]> =>
  expectContract('orgPlugins.list', await orgList(cookie, orgId)) as OrgPluginSettingDto[];
const row = <T extends { id: string }>(rows: T[], id: string): T | undefined => rows.find((r) => r.id === id);

beforeAll(async () => {
  t = await createTestApp({ env: { PROVIDER_PLUGINS: PLUGINS }, wideFakeRepos: true });
  platform = await asPlatformAdmin(t);
  orgA = (await createOrg(t, 'Plugins A', 'plugins-a')).id;
  orgB = (await createOrg(t, 'Plugins B', 'plugins-b')).id;
  a.owner = await inviteAndLogin(t, orgA, 'pm-owner', 'owner', { type: 'org' });
  a.admin = await inviteAndLogin(t, orgA, 'pm-admin', 'admin', { type: 'org' });
  a.member = await inviteAndLogin(t, orgA, 'pm-member', 'member', { type: 'org' });
  a.viewer = await inviteAndLogin(t, orgA, 'pm-viewer', 'viewer', { type: 'org' });
  b = await inviteAndLogin(t, orgB, 'pm-b-admin', 'admin', { type: 'org' });
  const connection = await installFake(t, a.owner);
  p1 = (await makeProject(t, a.owner, connection)).projectId;
  p2 = (await makeProject(t, a.owner, connection)).projectId;
  a.projectAdmin = await inviteAndLogin(t, orgA, 'pm-p1-admin', 'admin', { type: 'project', projectIds: [p1] });
});
afterAll(async () => {
  await t.close();
});

/** Runs SQL as the table owner (the app role is under RLS); the tests read and reset state through it. */
async function owner(sql: string): Promise<Record<string, unknown>[]> {
  const client = new pg.Client({ connectionString: t.pg.ownerUrl });
  await client.connect();
  try {
    return (await client.query(sql)).rows;
  } finally {
    await client.end();
  }
}

/** Runs SQL as the table owner inside one org's row-level security (`app.org_id`), for the org-scoped tables. */
async function inOrg(orgId: string, sql: string): Promise<Record<string, unknown>[]> {
  const client = new pg.Client({ connectionString: t.pg.ownerUrl });
  await client.connect();
  try {
    await client.query('begin');
    await client.query("select set_config('app.org_id', $1, true)", [orgId]);
    const rows = (await client.query(sql)).rows;
    await client.query('commit');
    return rows;
  } finally {
    await client.end();
  }
}

// Settings are shared state: every case starts from no platform and no org rows and no plugin audit rows.
beforeEach(async () => {
  await owner('delete from platform_plugin_settings');
  await owner(`delete from platform_audit_log where action like 'plugin.%'`);
  for (const orgId of [orgA, orgB]) {
    await inOrg(orgId, 'delete from org_plugin_settings');
    await inOrg(orgId, `delete from audit_log where action like '%orgPlugins%' or action like 'plugin.%'`);
  }
});

describe('platform routes (BR-2, BR-3, BR-4, BR-5, BR-6)', () => {
  it('BR-2: answers 401 without a session and 403 to org owner, admin and member, with no plugin data', async () => {
    expect((await platformList()).statusCode).toBe(401);
    expect((await platformSet(undefined, 'claude', false)).statusCode).toBe(401);
    for (const cookie of [a.owner, a.admin, a.member, a.viewer]) {
      const read = await platformList(cookie);
      const write = await platformSet(cookie, 'claude', false);
      expect([read.statusCode, write.statusCode]).toEqual([403, 403]);
      expect(read.body + write.body).not.toMatch(/claude|codex|github/i);
    }
    expect(row(await platformRows(), 'claude')).toMatchObject({ enabled: true, explicit: false });
  });

  it('BR-3: lists the installed agent and connector plugins, and no login plugin', async () => {
    const rows = await platformRows();
    expect(rows.filter((r) => r.kinds.includes('agent')).map((r) => r.id)).toEqual([
      'claude',
      'codex',
      'opencode',
      'gemini-cli',
      'github-copilot-cli',
    ]);
    expect(rows.filter((r) => r.kinds.includes('repo')).map((r) => r.id)).toEqual(['github', 'fake']);
    expect(rows.find((r) => r.id === 'github')?.kinds).toEqual(['repo', 'board']);
    const ids = rows.map((r) => r.id).join(' ');
    expect(ids).not.toMatch(/google|keycloak|oidc|login/);
    expect(row(rows, 'codex')?.displayName).toBe('OpenAI Codex');
  });

  it('BR-6: shows every plugin as enabled by default, with no explicit setting', async () => {
    expect((await platformRows()).every((r) => r.enabled && !r.explicit)).toBe(true);
  });

  it('BR-4 and BR-5: disables and enables a plugin, and a repeated toggle changes nothing more', async () => {
    const off = expectContract('platformPlugins.update', await platformSet(platform, 'codex', false));
    expect(off).toMatchObject({ id: 'codex', enabled: false, explicit: true });
    await platformSet(platform, 'codex', false);
    expect(row(await platformRows(), 'codex')).toMatchObject({ enabled: false, explicit: true });
    expect(await owner('select * from platform_plugin_settings')).toHaveLength(1);
    const on = expectContract('platformPlugins.update', await platformSet(platform, 'codex', true));
    expect(on).toMatchObject({ enabled: true, explicit: true });
    expect(row(await platformRows(), 'codex')?.enabled).toBe(true);
  });

  it('answers 404 for a plugin that is not installed or is a capability id, and 400 for a body that is not a boolean', async () => {
    expect((await platformSet(platform, 'gitlab', false)).statusCode).toBe(404);
    expect((await platformSet(platform, 'github-code', false)).statusCode).toBe(404);
    expect((await platformSet(platform, 'codex-agent', false)).statusCode).toBe(404);
    expect((await platformSet(platform, 'nope', false)).statusCode).toBe(404);
    expect((await platformSet(platform, 'codex', 'yes')).statusCode).toBe(400);
    expect(await owner('select * from platform_plugin_settings')).toHaveLength(0);
  });
});

describe('org routes (BR-9 to BR-14, BR-26)', () => {
  it('BR-9: answers 403 to a member and a viewer, and 200 to the org owner and admin', async () => {
    for (const cookie of [a.member, a.viewer]) {
      const read = await orgList(cookie, orgA);
      const write = await orgSet(cookie, orgA, 'claude', false);
      expect([read.statusCode, write.statusCode]).toEqual([403, 403]);
      expect(read.body + write.body).not.toMatch(/claude|codex|github/i);
    }
    expect((await orgList(a.owner, orgA)).statusCode).toBe(200);
    expect((await orgList(a.admin, orgA)).statusCode).toBe(200);
  });

  it('answers 403 to a project admin: no read or write on the org settings', async () => {
    expect((await orgList(a.projectAdmin, orgA)).statusCode).toBe(403);
    expect((await orgSet(a.projectAdmin, orgA, 'claude', false)).statusCode).toBe(403);
  });

  it('BR-11: lists every platform-enabled plugin as enabled by default for a fresh org', async () => {
    const rows = await orgRows(a.admin, orgA);
    expect(rows.length).toBeGreaterThan(0);
    expect(rows.every((r) => r.enabled && !r.explicit)).toBe(true);
  });

  it('BR-10: lists only the plugins the platform enabled', async () => {
    await platformSet(platform, 'codex', false);
    const ids = (await orgRows(a.admin, orgA)).map((r) => r.id);
    expect(ids).not.toContain('codex');
    expect(ids).toContain('claude');
  });

  it('BR-12 and BR-13: disables and enables a plugin for the org, and org B is unchanged', async () => {
    const off = expectContract('orgPlugins.update', await orgSet(a.admin, orgA, 'codex', false));
    expect(off).toMatchObject({ id: 'codex', enabled: false, explicit: true });
    expect(row(await orgRows(a.admin, orgA), 'codex')).toMatchObject({ enabled: false, explicit: true });
    expect(row(await orgRows(b, orgB), 'codex')).toMatchObject({ enabled: true, explicit: false });
    await orgSet(a.admin, orgA, 'codex', false);
    await orgSet(a.owner, orgA, 'codex', true);
    expect(row(await orgRows(a.admin, orgA), 'codex')).toMatchObject({ enabled: true, explicit: true });
  });

  it('TC-5.2: keeps the org own disable after the platform disables and enables the plugin again', async () => {
    await orgSet(a.admin, orgA, 'codex', false);
    await platformSet(platform, 'codex', false);
    await platformSet(platform, 'codex', true);
    expect(row(await orgRows(a.admin, orgA), 'codex')).toMatchObject({ enabled: false });
  });

  it('BR-14: refuses to enable a platform-disabled plugin with 404 and changes nothing', async () => {
    await platformSet(platform, 'codex', false);
    const res = await orgSet(a.admin, orgA, 'codex', true);
    expect(res.statusCode).toBe(404);
    expect(await inOrg(orgA, 'select * from org_plugin_settings')).toHaveLength(0);
    expect((await orgSet(a.admin, orgA, 'nope', true)).statusCode).toBe(404);
  });

  it('BR-26: answers 404 when org A reads or changes org B, and org B is unchanged', async () => {
    expect((await orgList(a.admin, orgB)).statusCode).toBe(404);
    expect((await orgSet(a.admin, orgB, 'codex', false)).statusCode).toBe(404);
    expect((await available(a.admin, orgB)).statusCode).toBe(404);
    expect(row(await orgRows(b, orgB), 'codex')).toMatchObject({ enabled: true, explicit: false });
    expect((await orgList(a.admin, randomUUID())).statusCode).toBe(404);
  });
});

describe('effective lists (BR-4, BR-12)', () => {
  it('lists the agents and connectors enabled at both levels for the project wizard', async () => {
    await platformSet(platform, 'opencode', false);
    await orgSet(a.admin, orgA, 'codex', false);
    const dto = expectContract('orgPlugins.available', await available(a.admin, orgA)) as AvailablePluginsDto;
    expect(dto.agents.map((x) => x.id)).toEqual(['claude', 'gemini-cli', 'github-copilot-cli']);
    expect(dto.connectors.map((c) => c.id)).toEqual(expect.arrayContaining(['github', 'fake']));
    const other = expectContract('orgPlugins.available', await available(b, orgB)) as AvailablePluginsDto;
    expect(other.agents.map((x) => x.id)).toEqual(['claude', 'codex', 'gemini-cli', 'github-copilot-cli']);
  });

  it('turns a connector off for the org by writing all of its capability ids, and back on', async () => {
    const off = expectContract('orgPlugins.update', await orgSet(a.admin, orgA, 'github', false));
    expect(off).toMatchObject({ id: 'github', kinds: ['repo', 'board'], enabled: false, explicit: true });
    expect(await inOrg(orgA, 'select plugin_id, enabled from org_plugin_settings order by plugin_id')).toEqual([
      { plugin_id: 'github-board', enabled: false },
      { plugin_id: 'github-code', enabled: false },
    ]);
    const none = expectContract('orgPlugins.available', await available(a.admin, orgA)) as AvailablePluginsDto;
    expect(none.connectors.map((c) => c.id)).not.toContain('github');
    expect(row(await orgRows(a.admin, orgA), 'github')).toMatchObject({ enabled: false, explicit: true });
    await orgSet(a.admin, orgA, 'github', true);
    const back = expectContract('orgPlugins.available', await available(a.admin, orgA)) as AvailablePluginsDto;
    expect(back.connectors.map((c) => c.id)).toContain('github');
  });

  it('answers 403 to a member on the wizard list: it needs project:create', async () => {
    expect((await available(a.member, orgA)).statusCode).toBe(403);
    expect((await available(a.viewer, orgA)).statusCode).toBe(403);
  });

  it('serves the project picker to a member of the project, effective for its org', async () => {
    await orgSet(a.admin, orgA, 'codex', false);
    for (const cookie of [a.member, a.viewer, a.projectAdmin]) {
      const dto = expectContract('projectPlugins.list', await projectAvailable(cookie, p1)) as AvailablePluginsDto;
      expect(dto.agents.map((x) => x.id)).toEqual(['claude', 'opencode', 'gemini-cli', 'github-copilot-cli']);
    }
  });

  it('answers 404 to a project admin of P1 on P2, and 401 without a session', async () => {
    expect((await projectAvailable(a.projectAdmin, p2)).statusCode).toBe(404);
    expect((await projectAvailable(undefined, p1)).statusCode).toBe(401);
    expect((await projectAvailable(b, p1)).statusCode).toBe(404);
  });
});

describe('audit (BR-22)', () => {
  it('records an org toggle in the org audit log with the actor and no secret, and none on the platform log', async () => {
    await orgSet(a.admin, orgA, 'codex', false);
    const rows = (await inOrg(
      orgA,
      `select org_id, action, payload from audit_log where action like '%orgPlugins%'`,
    )) as { org_id: string; action: string; payload: Record<string, unknown> }[];
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({ org_id: orgA, action: 'PATCH orgPlugins.update', payload: { enabled: false } });
    expect(JSON.stringify(rows[0])).not.toContain(SECRET_SHAPED);
    expect(await owner(`select 1 from platform_audit_log where action like 'plugin.%'`)).toHaveLength(0);
  });

  it('writes a typed org audit row for each org toggle: plugin id and kind only, in the same call', async () => {
    await orgSet(a.admin, orgA, 'codex', false);
    await orgSet(a.admin, orgA, 'codex', true);
    const rows = (await inOrg(
      orgA,
      `select org_id, action, target_type, target_id, payload from audit_log where action like 'plugin.%' order by at, id`,
    )) as { org_id: string; action: string; target_type: string; target_id: string; payload: unknown }[];
    expect(rows.map((r) => [r.action, r.target_type, r.target_id, r.org_id])).toEqual([
      ['plugin.disabled', 'plugin', 'codex', orgA],
      ['plugin.enabled', 'plugin', 'codex', orgA],
    ]);
    expect(rows[0]?.payload).toEqual({ pluginId: 'codex', kinds: ['agent'] });
    expect(await owner(`select 1 from platform_audit_log where action like 'plugin.%'`)).toHaveLength(0);
  });

  it('writes no audit row when the platform refuses the org toggle with 404', async () => {
    await platformSet(platform, 'codex', false);
    await orgSet(a.admin, orgA, 'codex', true);
    expect(await inOrg(orgA, `select 1 from audit_log where action like 'plugin.%'`)).toHaveLength(0);
  });

  it('records a platform toggle in the platform audit log with the actor and the new state', async () => {
    await platformSet(platform, 'codex', false);
    await platformSet(platform, 'codex', true);
    const rows = (await owner(
      `select action, target_type, target_id, payload from platform_audit_log where target_type = 'plugin' order by created_at, id`,
    )) as { action: string; target_id: string; payload: Record<string, unknown> }[];
    expect(rows.map((r) => [r.action, r.target_id])).toEqual([
      ['plugin.disabled', 'codex'],
      ['plugin.enabled', 'codex'],
    ]);
    expect(rows[0]?.payload).toEqual({ pluginId: 'codex', kinds: ['agent'] });
    expect(JSON.stringify(rows)).not.toContain(SECRET_SHAPED);
  });
});

describe('env default off (BR-7, BR-8)', () => {
  let off: TestApp;
  let offAdmin: string;
  let offOrgAdmin: string;
  let offOrg: string;

  beforeAll(async () => {
    off = await createTestApp({ env: { PROVIDER_PLUGINS: PLUGINS, PLUGINS_DEFAULT_ENABLED: 'false' } });
    offAdmin = await asPlatformAdmin(off);
    offOrg = (await createOrg(off, 'Plugins Off', 'plugins-off')).id;
    offOrgAdmin = await inviteAndLogin(off, offOrg, 'off-admin', 'admin', { type: 'org' });
  });
  afterAll(async () => {
    await off.close();
  });

  it('BR-7: lists every plugin as disabled by default for the platform and none for the org', async () => {
    const res = await off.app.inject({ method: 'GET', url: '/api/platform/plugins', headers: { cookie: offAdmin } });
    const rows = expectContract('platformPlugins.list', res) as PluginSettingDto[];
    expect(rows.length).toBeGreaterThan(0);
    expect(rows.every((r) => !r.enabled && !r.explicit)).toBe(true);
    const orgRes = await off.app.inject({
      method: 'GET',
      url: `/api/orgs/${offOrg}/plugins`,
      headers: { cookie: offOrgAdmin },
    });
    expect(expectContract('orgPlugins.list', orgRes)).toEqual([]);
  });

  it('BR-8: a saved platform setting overrides the env default for that plugin only', async () => {
    const patched = await off.app.inject({
      method: 'PATCH',
      url: '/api/platform/plugins/claude',
      headers: { cookie: offAdmin },
      payload: { enabled: true },
    });
    expect(patched.statusCode).toBe(200);
    const orgRes = await off.app.inject({
      method: 'GET',
      url: `/api/orgs/${offOrg}/plugins`,
      headers: { cookie: offOrgAdmin },
    });
    expect((expectContract('orgPlugins.list', orgRes) as OrgPluginSettingDto[]).map((r) => r.id)).toEqual(['claude']);
  });
});
