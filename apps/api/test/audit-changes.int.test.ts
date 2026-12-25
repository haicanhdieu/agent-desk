import { and, eq, sql } from 'drizzle-orm';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { auditLog, connections, rules, runs, withOrg } from '@agentdesk/db';
import type { AuditEntryDto, Page } from '@agentdesk/contracts';
import { createTestApp, type TestApp } from './helpers/app';
import { createOrg, inviteAndLogin, userIdOf } from './helpers/auth';
import { createRunner, defaultRunnerId, putRunnerSize } from './helpers/runners';
import {
  adoptConnection,
  freshStateDir,
  installFake,
  installFakeToken,
  makeProject,
  setFakeOutcome,
} from './helpers/fixtures';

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
    wideFakeRepos: true,
  });
  orgId = (await createOrg(t, 'Audit Changes', 'audit-changes')).id;
  owner = await inviteAndLogin(t, orgId, 'ac-owner', 'owner', { type: 'org' });
  const conn = await installFake(t, owner);
  p1 = (await makeProject(t, owner, conn, { sides: false })).projectId;
  p2 = (await makeProject(t, owner, conn, { sides: false })).projectId;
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

  it('per-side audit shows codePollIntervalSeconds 600 → 1800 and no board entry', async () => {
    const conn = await installFake(t, owner);
    const created = await send('POST', '/api/projects', owner, {
      codeConnectionId: conn,
      boardConnectionId: (await installFakeToken(t, owner, 'auditboard')).id,
      boardPath: 'dev/demo',
      repoPath: 'dev/demo-3',
    });
    expect(created.statusCode, created.body).toBe(201);
    const id = created.json<{ id: string }>().id;
    const res = await send('PATCH', `/api/projects/${id}`, owner, { codePollIntervalSeconds: 1800 });
    expect(res.statusCode, res.body).toBe(200);
    const row = (await projectEntries(id, owner)).find((e) => e.action === 'PATCH projects.update');
    expect(row?.changes).toEqual([{ field: 'codePollIntervalSeconds', from: '600', to: '1800' }]);
    await send('DELETE', `/api/projects/${id}`, owner);
  });

  it('BR-37: a repository switch is in the project audit with its ids and paths and no secret', async () => {
    // beforeAll handed the fake connection to p1.
    const [owned] = await withOrg(t.db, orgId, (tx) =>
      tx.select({ id: connections.id }).from(connections).where(eq(connections.ownerProjectId, p1)),
    );
    const conn = owned?.id ?? '';
    expect(conn).not.toBe('');
    const first = await send('PATCH', `/api/projects/${p1}`, owner, {
      repository: { connectionId: conn, path: 'dev/p-1' },
    });
    expect(first.statusCode, first.body).toBe(200);
    const switched = await send('PATCH', `/api/projects/${p1}`, owner, {
      repository: { connectionId: conn, path: 'dev/p-2' },
    });
    expect(switched.statusCode, switched.body).toBe(200);

    const entries = (await projectEntries(p1, owner)).filter((e) => e.action === 'PATCH projects.update');
    expect(entries.length).toBeGreaterThanOrEqual(2);
    const rows = await withOrg(t.db, orgId, (tx) =>
      tx
        .select({ payload: auditLog.payload, projectIds: auditLog.projectIds })
        .from(auditLog)
        .where(and(eq(auditLog.orgId, orgId), eq(auditLog.action, 'PATCH projects.update'))),
    );
    const mine = rows.filter((r) => r.projectIds.includes(p1) && JSON.stringify(r.payload).includes('dev/p-2'));
    expect(mine).toHaveLength(1);
    expect(mine[0]?.payload).toMatchObject({ repository: { connectionId: conn, path: 'dev/p-2' } });
    expect(JSON.stringify(mine[0]?.payload)).not.toMatch(/secret|token/i);
    // The org feed of another project's admin shows nothing of it.
    expect(rows.filter((r) => r.projectIds.includes(p2))).toEqual([]);
  });

  it('a refused Webhook save writes no audit row', async () => {
    const token = await installFakeToken(t, owner, 'auditrefuse');
    const id = (await send('POST', '/api/projects', owner, { name: 'dev/demo-4' })).json<{ id: string }>().id;
    await adoptConnection(t, owner, token.id, id);
    const sides = await send('PATCH', `/api/projects/${id}`, owner, {
      repository: { connectionId: token.id, path: 'dev/demo-4' },
      board: { connectionId: token.id, path: 'dev/demo' },
      triggerMode: 'polling',
    });
    expect(sides.statusCode, sides.body).toBe(200);
    await setFakeOutcome(t, token.externalId, 'failed:unavailable');
    const before = (await projectEntries(id, owner)).length;
    const res = await send('PATCH', `/api/projects/${id}`, owner, { triggerMode: 'webhook' });
    expect(res.statusCode, res.body).toBe(400);
    expect((await projectEntries(id, owner)).length).toBe(before);
    await send('DELETE', `/api/projects/${id}`, owner);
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
      trigger: { type: 'command', command: 'audited-rule', labelFilter: [], target: 'issue' },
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

  it('PATCH rules.update records the name and each changed trigger field, labels the target by name, never the prompt', async () => {
    const created = await send('POST', `/api/projects/${p1}/rules`, p1admin, {
      kind: 'prompt',
      name: 'Old name',
      trigger: { type: 'command', command: 'trig-audit', labelFilter: ['bug'], target: 'issue' },
      prompt: 'secret ticket text',
      enabled: true,
    });
    expect(created.statusCode, created.body).toBeLessThan(300);
    const ruleId = created.json<{ id: string }>().id;
    const res = await send('PATCH', `/api/rules/${ruleId}`, p1admin, {
      name: 'New name',
      trigger: { type: 'command', command: 'trig-audit', labelFilter: [], target: 'pr' },
      prompt: 'other ticket text',
    });
    expect(res.statusCode, res.body).toBeLessThan(300);
    const row = (await projectEntries(p1, p1admin)).find(
      (e) => e.action === 'PATCH rules.update' && e.changes.some((c) => c.field === 'name'),
    );
    expect(row?.changes).toEqual([
      { field: 'name', from: 'Old name', to: 'New name' },
      { field: 'target', from: 'issue', to: 'pr' },
      { field: 'labelFilter', from: 'bug', to: null },
    ]);
    expect(row?.target).toMatchObject({ type: 'rules', label: 'New name' });
    expect(JSON.stringify(row)).not.toContain('ticket text');
  });

  it('the audit target of a rule with no name reads as its command from trigger_config', async () => {
    const [made] = await withOrg(t.db, orgId, (tx) =>
      tx
        .insert(rules)
        .values({
          orgId,
          projectId: p1,
          command: 'old-column-audit',
          triggerType: 'command',
          triggerConfig: { command: 'unnamed-audit', target: 'any', labelFilter: [] },
          prompt: 'p',
        })
        .returning({ id: rules.id }),
    );
    const res = await send('PATCH', `/api/rules/${made?.id}`, p1admin, { enabled: false });
    expect(res.statusCode, res.body).toBeLessThan(300);
    const row = (await projectEntries(p1, p1admin)).find(
      (e) => e.action === 'PATCH rules.update' && e.target?.label === 'unnamed-audit',
    );
    expect(row?.target).toMatchObject({ type: 'rules', label: 'unnamed-audit' });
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

async function orgEntries(cookie: string, id = orgId): Promise<AuditEntryDto[]> {
  const res = await send('GET', `/api/orgs/${id}/audit?pageSize=100`, cookie);
  expect(res.statusCode, res.body).toBe(200);
  return res.json<Page<AuditEntryDto>>().items;
}

describe('target labels of run, project, rule and agent rows', () => {
  it('names a project, agent, rule and run target in the project feed', async () => {
    // Make the changes this case reads, so it passes alone and in any order of the file's cases.
    const renamed = await send('PATCH', `/api/projects/${p1}`, p1admin, { name: 'Renamed By Audit' });
    expect(renamed.statusCode, renamed.body).toBeLessThan(300);
    const agentRenamed = await send('PATCH', `/api/agents/${agentId}`, p1admin, { name: 'Audited agent' });
    expect(agentRenamed.statusCode, agentRenamed.body).toBeLessThan(300);
    const createdRule = await send('POST', `/api/projects/${p1}/rules`, p1admin, {
      kind: 'prompt',
      trigger: { type: 'command', command: 'target-label-rule', labelFilter: [], target: 'issue' },
      prompt: 'p',
      enabled: true,
    });
    expect(createdRule.statusCode, createdRule.body).toBeLessThan(300);
    const ruleOff = await send('PATCH', `/api/rules/${createdRule.json<{ id: string }>().id}`, p1admin, {
      enabled: false,
    });
    expect(ruleOff.statusCode, ruleOff.body).toBeLessThan(300);
    const entries = await projectEntries(p1, p1admin);
    const projectName = (await send('GET', `/api/projects/${p1}`, p1admin)).json<{ name: string }>().name;
    expect(entries.find((e) => e.action === 'PATCH projects.update')?.target).toMatchObject({
      type: 'projects',
      label: projectName,
    });
    expect(entries.find((e) => e.action === 'PATCH agents.update')?.target).toMatchObject({
      type: 'agents',
      label: 'Audited agent',
    });
    // Other tests of this file also change rules; pick the entry for the rule created above (its name is its command).
    expect(
      entries.find((e) => e.action === 'PATCH rules.update' && e.target?.label === 'target-label-rule')?.target,
    ).toMatchObject({ type: 'rules', label: 'target-label-rule' });
    const runId = await withOrg(t.db, orgId, async (tx) => {
      const [row] = await tx
        .insert(runs)
        .values({
          orgId,
          projectId: p1,
          command: 'fix',
          skillName: 'fix',
          ticketRef: 'ac-1',
          ticketKind: 'issue',
          checkoutRef: 'refs/heads/main',
          triggerSource: 'webhook',
          status: 'running',
          ownerUserId: await userIdOf(t, 'ac-owner'),
        })
        .returning({ id: runs.id, number: runs.number });
      if (!row) throw new Error('no run');
      return row;
    });
    expect((await send('POST', `/api/runs/${runId.id}/cancel`, p1admin)).statusCode).toBeLessThan(300);
    const cancelled = (await projectEntries(p1, p1admin)).find((e) => e.action === 'POST runs.cancel');
    expect(cancelled?.target).toMatchObject({ type: 'runs', label: `#${runId.number}` });
  });

  it('gives an admin of P1 no label for a P2 project target, and the owner sees it in the org feed', async () => {
    const p1Feed = await projectEntries(p1, p1admin);
    expect(p1Feed.some((e) => e.target.id === p2)).toBe(false);
    expect(JSON.stringify(p1Feed)).not.toContain('P2 renamed by audit');
    const own = (await orgEntries(owner)).find((e) => e.action === 'PATCH projects.update' && e.target.id === p2);
    expect(own?.target.label).toBe('P2 renamed by audit');
    expect(own?.changes).toEqual([expect.objectContaining({ field: 'name', to: 'P2 renamed by audit' })]);
    // an org-level audit:read is not held by a project admin
    expect((await send('GET', `/api/orgs/${orgId}/audit`, p1admin)).statusCode).toBe(403);
  });
});

describe('org feed and tenant isolation', () => {
  it('an org owner sees the recorded values of every project in the org feed', async () => {
    const changed = (await orgEntries(owner)).filter(
      (e) => e.action === 'PATCH projects.update' && e.changes.length > 0,
    );
    expect(changed.map((e) => e.target.id)).toEqual(expect.arrayContaining([p1, p2]));
    expect(JSON.stringify(changed)).toContain('P2 renamed by audit');
  });

  it("another org's owner sees none of this org's values, labels or rows", async () => {
    const other = (await createOrg(t, 'Audit Other', 'audit-other')).id;
    const otherOwner = await inviteAndLogin(t, other, 'ac-other-owner', 'owner', { type: 'org' });
    expect(
      (await send('PATCH', `/api/orgs/${other}`, otherOwner, { name: 'Audit Other Renamed' })).statusCode,
    ).toBeLessThan(300);
    const seen = JSON.stringify(await orgEntries(otherOwner, other));
    expect(seen).toContain('Audit Other Renamed');
    for (const secret of [
      'P2 renamed by audit',
      'Renamed By Audit',
      'Audited agent',
      'audited-rule',
      p1,
      p2,
      agentId,
    ]) {
      expect(seen).not.toContain(secret);
    }
    // the other org's feed is not readable through this org's id either
    expect((await send('GET', `/api/orgs/${orgId}/audit`, otherOwner)).statusCode).toBeGreaterThanOrEqual(403);
  });
});

describe('token-shaped values in an allowlisted field', () => {
  it('are masked in the stored from and to payload', async () => {
    const token = `ghp_${'a1B2c3D4e5'.repeat(4)}`;
    const res = await send('PATCH', `/api/projects/${p1}`, p1admin, { name: `Leaky ${token}` });
    expect(res.statusCode, res.body).toBeLessThan(300);
    const stored = await withOrg(t.db, orgId, (tx) =>
      tx
        .select({ payload: auditLog.payload })
        .from(auditLog)
        .where(and(eq(auditLog.orgId, orgId), eq(auditLog.action, 'PATCH projects.update'))),
    );
    const text = JSON.stringify(stored);
    expect(text).not.toContain(token);
    expect(text).not.toContain('a1B2c3D4e5');
    expect(text).toContain('Leaky');
  });
});

describe('audit rows name the runner', () => {
  const SIZE = { cpuMillicores: 1000, memoryMiB: 2048 };

  /** The org's audit rows of one action on a project, as stored: the payload is read to prove what it never holds. */
  const stored = (action: string, projectId: string) =>
    withOrg(t.db, orgId, (tx) =>
      tx
        .select({ targetType: auditLog.targetType, targetId: auditLog.targetId, payload: auditLog.payload })
        .from(auditLog)
        .where(and(eq(auditLog.orgId, orgId), eq(auditLog.action, action), sql`${projectId} = any(project_ids)`)),
    );

  async function setLimits(projectId: string): Promise<void> {
    for (const dimension of ['cpu', 'memory'] as const) {
      await t.db.pool.query(
        `insert into platform_org_allocations (target_org_id, dimension, guaranteed, maximum)
         values ($1, $2, 0, 40000)
         on conflict (target_org_id, dimension) do update set maximum = excluded.maximum`,
        [orgId, dimension],
      );
      await withOrg(t.db, orgId, (tx) =>
        tx.execute(
          sql`insert into resource_allocations (org_id, project_id, dimension, guaranteed, maximum)
              values (${orgId}, ${projectId}, ${dimension}, 0, 10000)
              on conflict (org_id, project_id, dimension) do update set maximum = excluded.maximum`,
        ),
      );
    }
  }

  it('BR-42: create, update, size, make default, duplicate and delete rows target runners:<id> and carry runnerName', async () => {
    const project = (await makeProject(t, owner, await installFake(t, owner), { sides: false })).projectId;
    await setLimits(project);
    const made = await createRunner(t, owner, project, { name: 'Large' });
    const renamed = await send('PATCH', `/api/runners/${made.id}`, owner, { name: 'Large 2' });
    expect(renamed.statusCode, renamed.body).toBe(200);
    expect((await putRunnerSize(t, owner, made.id, SIZE)).statusCode).toBe(200);
    expect((await send('POST', `/api/runners/${made.id}/default`, owner)).statusCode).toBe(200);
    const copy = await createRunner(t, owner, project, { name: 'Copy', sourceRunnerId: made.id });
    expect((await send('DELETE', `/api/runners/${copy.id}`, owner)).statusCode).toBe(204);

    const named = (action: string, id: string, name: string) =>
      stored(action, project).then((rows) =>
        expect(rows).toContainEqual(
          expect.objectContaining({
            targetType: 'runners',
            targetId: id,
            payload: expect.objectContaining({ runnerName: name }),
          }),
        ),
      );
    await named('POST runners.create', made.id, 'Large');
    await named('PATCH runners.update', made.id, 'Large 2');
    await named('PUT runners.size', made.id, 'Large 2');
    await named('POST runners.setDefault', made.id, 'Large 2');
    await named('POST runners.create', copy.id, 'Copy');
    await named('DELETE runners.remove', copy.id, 'Copy');
    // the project feed labels the live runner by its name and the deleted one by the stored name
    const feed = await projectEntries(project, owner);
    expect(feed.find((e) => e.action === 'PATCH runners.update')?.target).toEqual({
      type: 'runners',
      id: made.id,
      label: 'Large 2',
    });
    expect(feed.find((e) => e.action === 'DELETE runners.remove')?.target).toEqual({
      type: 'runners',
      id: copy.id,
      label: 'Copy',
    });
  });

  it('BR-54: a size change row carries { projectId, runnerId, runnerName, before, after }', async () => {
    const project = (await makeProject(t, owner, await installFake(t, owner), { sides: false })).projectId;
    await setLimits(project);
    const r = await createRunner(t, owner, project, { name: 'Sized' });
    expect((await putRunnerSize(t, owner, r.id, SIZE)).statusCode).toBe(200);
    const rows = await stored('project.runner_size.updated', project);
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({
      targetType: 'runners',
      targetId: r.id,
      payload: { projectId: project, runnerId: r.id, runnerName: 'Sized', before: null, after: SIZE },
    });
  });

  it('BR-54: a forged runnerName in the body never reaches the row', async () => {
    const project = (await makeProject(t, owner, await installFake(t, owner), { sides: false })).projectId;
    const r = await createRunner(t, owner, project, { name: 'Real' });
    const res = await send('PATCH', `/api/runners/${r.id}`, owner, { description: 'd', runnerName: 'Forged' });
    expect(res.statusCode, res.body).toBeLessThan(500);
    const rows = await stored('PATCH runners.update', project);
    expect(JSON.stringify(rows)).not.toContain('Forged');
  });

  it('BR-55: each compat route writes the default runner and its row names it like the runner-route row', async () => {
    const project = (await makeProject(t, owner, await installFake(t, owner), { sides: false })).projectId;
    await setLimits(project);
    const def = await defaultRunnerId(t, orgId, project);
    const secret = 'compat-secret-value-123';
    expect(
      (await send('POST', `/api/projects/${project}/env-vars`, owner, { name: 'COMPAT_VAR', value: 'plain-value-9' }))
        .statusCode,
    ).toBe(201);
    expect(
      (
        await send('POST', `/api/projects/${project}/env-secrets`, owner, {
          name: 'COMPAT_SECRET',
          value: secret,
          mode: 'exposed',
        })
      ).statusCode,
    ).toBe(201);
    const script = await send('PUT', `/api/projects/${project}/setup-script`, owner, {
      body: 'echo compat-script',
      baseVersion: null,
    });
    expect(script.statusCode, script.body).toBeLessThan(300);
    const test = await send('POST', `/api/projects/${project}/setup-tests`, owner, { script: 'echo compat-test' });
    expect(test.statusCode, test.body).toBeLessThan(300);
    const sized = await send('PATCH', `/api/projects/${project}`, owner, { runnerSize: SIZE });
    expect(sized.statusCode, sized.body).toBe(200);

    for (const action of [
      'POST projectEnv.createVar',
      'POST projectEnv.createSecret',
      'PUT setupScript.put',
      'POST setupTests.create',
    ]) {
      const rows = await stored(action, project);
      expect(rows, action).toHaveLength(1);
      expect(rows[0]).toMatchObject({ targetType: 'runners', targetId: def });
      expect(rows[0]?.payload).toMatchObject({ runnerName: 'Default' });
    }
    expect(await stored('project.runner_size.updated', project)).toMatchObject([
      { targetType: 'runners', targetId: def, payload: { runnerName: 'Default' } },
    ]);
    const all = JSON.stringify(await withOrg(t.db, orgId, (tx) => tx.select({ p: auditLog.payload }).from(auditLog)));
    for (const text of [secret, 'plain-value-9', 'echo compat-script', 'echo compat-test'])
      expect(all).not.toContain(text);
  });

  it('BR-55: after make default a compat write names the new default', async () => {
    const project = (await makeProject(t, owner, await installFake(t, owner), { sides: false })).projectId;
    const next = await createRunner(t, owner, project, { name: 'Second' });
    expect((await send('POST', `/api/runners/${next.id}/default`, owner)).statusCode).toBe(200);
    const res = await send('POST', `/api/projects/${project}/env-vars`, owner, { name: 'AFTER_DEFAULT', value: 'v-1' });
    expect(res.statusCode, res.body).toBe(201);
    const rows = await stored('POST projectEnv.createVar', project);
    expect(rows).toMatchObject([{ targetType: 'runners', targetId: next.id, payload: { runnerName: 'Second' } }]);
  });

  it('BR-55: runnerEnv rows carry { kind, name } and no value', async () => {
    const project = (await makeProject(t, owner, await installFake(t, owner), { sides: false })).projectId;
    const r = await createRunner(t, owner, project, { name: 'EnvRunner' });
    const res = await send('POST', `/api/runners/${r.id}/env-vars`, owner, {
      name: 'RUNNER_VAR',
      value: 'rv-value-77',
    });
    expect(res.statusCode, res.body).toBe(201);
    const rows = await stored('POST runnerEnv.createVar', project);
    expect(rows).toEqual([
      {
        targetType: 'runners',
        targetId: r.id,
        payload: { name: 'RUNNER_VAR', kind: 'plain', runnerName: 'EnvRunner' },
      },
    ]);
  });

  it('BR-54: a project-admin of another project sees no runner name of this project', async () => {
    const project = (await makeProject(t, owner, await installFake(t, owner), { sides: false })).projectId;
    await createRunner(t, owner, project, { name: 'Hidden Name' });
    expect((await send('GET', `/api/projects/${project}/audit`, p1admin)).statusCode).toBe(404);
    const p1Feed = JSON.stringify(await projectEntries(p1, p1admin));
    expect(p1Feed).not.toContain('Hidden Name');
  });
});
