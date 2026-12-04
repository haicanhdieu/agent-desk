import { and, eq } from 'drizzle-orm';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { auditLog, withOrg } from '@agentdesk/db';
import type { AuditEntryDto, Page } from '@agentdesk/contracts';
import { createTestApp, type TestApp } from './helpers/app';
import { createOrg, inviteAndLogin } from './helpers/auth';
import { freshStateDir, installFake, makeProject, wideFakeRepos } from './helpers/fixtures';

// Issue 397: the audit writers record the old and new value of allowlisted fields for change-bearing actions.

let t: TestApp;
let orgId: string;
let p1: string;
let p2: string;
let owner: string;
let p1admin: string;
let p1member: string;
let agentId: string;

beforeAll(async () => {
  t = await createTestApp({
    env: { FAKE_STATE_DIR: freshStateDir(), AGENT_MODELS_SOURCE: 'builtin' },
    wrapAdapters: wideFakeRepos,
  });
  orgId = (await createOrg(t, 'Audit Changes', 'audit-changes')).id;
  owner = await inviteAndLogin(t, orgId, 'ac-owner', 'owner', { type: 'org' });
  const conn = await installFake(t, owner);
  p1 = (await makeProject(t, owner, conn)).projectId;
  p2 = (await makeProject(t, owner, conn)).projectId;
  p1admin = await inviteAndLogin(t, orgId, 'ac-p1admin', 'admin', { type: 'project', projectIds: [p1] });
  p1member = await inviteAndLogin(t, orgId, 'ac-p1member', 'member', { type: 'project', projectIds: [p1] });
  const agent = await send('GET', `/api/projects/${p1}/agent`, p1admin);
  agentId = agent.json<{ id: string }>().id;
}, 180_000);
afterAll(async () => {
  await t.close();
});

const send = (method: 'GET' | 'POST' | 'PUT' | 'PATCH' | 'DELETE', url: string, cookie: string, payload?: object) =>
  t.app.inject({ method, url, headers: { cookie }, ...(payload === undefined ? {} : { payload }) });

async function projectEntries(projectId: string, cookie: string): Promise<AuditEntryDto[]> {
  const res = await send('GET', `/api/projects/${projectId}/audit?pageSize=100`, cookie);
  expect(res.statusCode, res.body).toBe(200);
  return res.json<Page<AuditEntryDto>>().items;
}

describe('recorded old and new values', () => {
  it('PATCH projects.update records each changed field with its old and new value, in the project feed', async () => {
    const before = (await send('GET', `/api/projects/${p1}`, p1admin)).json<{ name: string }>().name;
    const res = await send('PATCH', `/api/projects/${p1}`, p1admin, { name: 'Renamed By Audit', timeoutSeconds: 4000 });
    expect(res.statusCode, res.body).toBeLessThan(300);
    const row = (await projectEntries(p1, p1admin)).find((e) => e.action === 'PATCH projects.update');
    expect(row?.changes).toEqual(
      expect.arrayContaining([
        { field: 'name', from: before, to: 'Renamed By Audit' },
        expect.objectContaining({ field: 'timeoutSeconds', to: '4000' }),
      ]),
    );
  });

  it('PATCH agents.update records the old and new name and never a credential', async () => {
    const res = await send('PATCH', `/api/agents/${agentId}`, p1admin, { name: 'Audited agent' });
    expect(res.statusCode, res.body).toBeLessThan(300);
    const row = (await projectEntries(p1, p1admin)).find((e) => e.action === 'PATCH agents.update');
    expect(row?.changes).toEqual([expect.objectContaining({ field: 'name', to: 'Audited agent' })]);
  });

  it('PATCH rules.update records the enabled flag but never the prompt text', async () => {
    const created = await send('POST', `/api/projects/${p1}/rules`, p1admin, {
      kind: 'prompt',
      command: 'audited-rule',
      labelFilter: [],
      target: 'issue',
      prompt: 'old prompt text',
      enabled: true,
    });
    expect(created.statusCode, created.body).toBeLessThan(300);
    const ruleId = created.json<{ id: string }>().id;
    const res = await send('PATCH', `/api/rules/${ruleId}`, p1admin, {
      enabled: false,
      prompt: 'new prompt text',
      agentId: null,
    });
    expect(res.statusCode, res.body).toBeLessThan(300);
    const row = (await projectEntries(p1, p1admin)).find((e) => e.action === 'PATCH rules.update');
    expect(row?.changes).toEqual([{ field: 'enabled', from: 'true', to: 'false' }]);
    expect(JSON.stringify(row)).not.toContain('prompt text');
    const stored = await withOrg(t.db, orgId, (tx) =>
      tx
        .select({ payload: auditLog.payload })
        .from(auditLog)
        .where(and(eq(auditLog.orgId, orgId), eq(auditLog.action, 'PATCH rules.update'))),
    );
    expect(JSON.stringify(stored)).not.toContain('old prompt text');
  });

  it('an update that sends no value change leaves the row without changes (nothing is guessed)', async () => {
    const res = await send('PATCH', `/api/projects/${p1}`, p1admin, { name: 'Renamed By Audit' });
    expect(res.statusCode, res.body).toBeLessThan(300);
    const rows = (await projectEntries(p1, p1admin)).filter((e) => e.action === 'PATCH projects.update');
    expect(rows[0]?.changes).toEqual([]);
  });

  it('project scope: an admin of P1 sees nothing of a P2 change', async () => {
    const res = await send('PATCH', `/api/projects/${p2}`, owner, { name: 'P2 renamed by audit' });
    expect(res.statusCode, res.body).toBeLessThan(300);
    expect(JSON.stringify(await projectEntries(p1, p1admin))).not.toContain('P2 renamed by audit');
    expect((await send('GET', `/api/projects/${p2}/audit`, p1admin)).statusCode).toBe(404);
  });

  it('a project member without audit access gets 403 on the feed', async () => {
    expect((await send('GET', `/api/projects/${p1}/audit`, p1member)).statusCode).toBe(403);
  });
});
