import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import pg from 'pg';
import { ScheduleAlreadyRunning } from '@temporalio/client';
import { agents, connections, projects, rules as rulesTable, runners, runs, withOrg } from '@agentdesk/db';
import { createHash } from 'node:crypto';
import { eq, sql } from 'drizzle-orm';
import { renderPromptTemplate } from '@agentdesk/core';
import {
  DEFAULT_SCHEDULE_PROMPT_TEMPLATE,
  DEFAULT_TICKET_PROMPT_TEMPLATE,
  PROMPT_PREVIEW_VALUES,
  type Page,
  type RuleDto,
} from '@agentdesk/contracts';
import { createTestApp, type TestApp } from './helpers/app';
import { createOrg, inviteAndLogin, userIdOf } from './helpers/auth';
import { expectContract } from './helpers/contract';
import { freshStateDir, installFake, makeProject } from './helpers/fixtures';
import { createRunner } from './helpers/runners';

let t: TestApp;
let alice: string;
let bob: string;
let projectId: string;
let orgId: string;
let bobOrgId: string;

beforeAll(async () => {
  t = await createTestApp({ env: { FAKE_STATE_DIR: freshStateDir() }, wideFakeRepos: true });
  orgId = (await createOrg(t, 'Alice', 'alice')).id;
  bobOrgId = (await createOrg(t, 'Bob', 'bob')).id;
  alice = await inviteAndLogin(t, orgId, 'alice', 'owner', { type: 'org' });
  bob = await inviteAndLogin(t, bobOrgId, 'bob', 'owner', { type: 'org' });
  projectId = (await makeProject(t, alice, await installFake(t, alice))).projectId;
  await t.app.inject({
    method: 'PUT',
    url: `/api/projects/${projectId}/skills/fix`,
    headers: { cookie: alice },
    payload: { body: 'x', message: 'm' },
  });
});
afterAll(async () => {
  await t.close();
});

const valid = {
  kind: 'skill',
  trigger: { type: 'command', command: 'fix', labelFilter: ['bug'], target: 'issue' },
  skillName: 'fix',
  enabled: true,
};
const promptRule = {
  kind: 'prompt',
  trigger: { type: 'command', command: 'prompt-rule', labelFilter: [], target: 'issue' },
  enabled: true,
  prompt: 'p',
};
/** The command of a command spawner, null for another trigger. */
const commandOf = (r: RuleDto): string | null => (r.trigger.type === 'command' ? r.trigger.command : null);
const create = (payload: object, id = projectId, cookie = alice) =>
  t.app.inject({ method: 'POST', url: `/api/projects/${id}/rules`, headers: { cookie }, payload });
const patch = (id: string, payload: object, cookie = alice) =>
  t.app.inject({ method: 'PATCH', url: `/api/rules/${id}`, headers: { cookie }, payload });
const list = (id = projectId, cookie = alice, query = '') =>
  t.app.inject({ method: 'GET', url: `/api/projects/${id}/rules${query}`, headers: { cookie } });
/** Every rule of the project: page 1 at the largest page size. */
const allRules = async (id = projectId): Promise<RuleDto[]> =>
  (expectContract('rules.list', await list(id, alice, '?pageSize=100')) as Page<RuleDto>).items;
const errorsOf = (r: { json: () => unknown }) => (r.json() as { errors: { pointer: string; detail: string }[] }).errors;

describe('rules', () => {
  let rule: RuleDto;

  it('creates a rule that follows the project default (agentId null) with zero stats', async () => {
    const res = await create(valid);
    expect(res.statusCode).toBe(201);
    rule = expectContract('rules.create', res) as RuleDto;
    expect(rule).toMatchObject({
      ...valid,
      projectId,
      model: null,
      agentId: null,
      stats: { runs30d: 0, lastRunAt: null, nextRunAt: null },
    });
  });

  it('duplicate command is 409 with pointer /trigger/command', async () => {
    const res = await create({ ...valid, trigger: { ...valid.trigger, labelFilter: [] } });
    expect(res.statusCode).toBe(409);
    expect(errorsOf(res)).toEqual([{ pointer: '/trigger/command', detail: 'Command already used' }]);
  });

  it('unknown skill is 422 with pointer /skillName (create and patch)', async () => {
    const res = await create({ ...valid, trigger: { ...valid.trigger, command: 'other' }, skillName: 'nope' });
    expect(res.statusCode).toBe(422);
    expect(errorsOf(res).map((e) => e.pointer)).toEqual(['/skillName']);
    const p = await patch(rule.id, { skillName: 'nope' });
    expect(p.statusCode).toBe(422);
    expect(errorsOf(p).map((e) => e.pointer)).toEqual(['/skillName']);
  });

  it('invalid command is 400 with pointer /trigger/command', async () => {
    const res = await create({ ...valid, trigger: { ...valid.trigger, command: 'Bad Cmd' } });
    expect(res.statusCode).toBe(400);
    expect(errorsOf(res).map((e) => e.pointer)).toContain('/trigger/command');
  });

  it('patch updates fields; duplicate on patch is 409', async () => {
    const res = await patch(rule.id, { enabled: false, trigger: { ...valid.trigger, labelFilter: [] } });
    expect(expectContract('rules.update', res)).toMatchObject({
      enabled: false,
      trigger: { type: 'command', command: 'fix', labelFilter: [], target: 'issue' },
    });
    expect(expectContract('rules.update', await patch(rule.id, {}))).toMatchObject({ enabled: false });
    const second = expectContract(
      'rules.create',
      await create({ ...valid, trigger: { ...valid.trigger, command: 'second' } }),
    ) as RuleDto;
    const dup = await patch(second.id, { trigger: { ...valid.trigger, command: 'fix' } });
    expect(dup.statusCode).toBe(409);
    expect(errorsOf(dup)).toEqual([{ pointer: '/trigger/command', detail: 'Command already used' }]);
  });

  it('stats count runs in the last 30 days and report the latest queuedAt', async () => {
    const day = 24 * 3600 * 1000;
    const recent = new Date(Date.now() - 2 * day);
    const old = new Date(Date.now() - 40 * day);
    const base = {
      orgId,
      projectId,
      ruleId: rule.id,
      command: 'fix',
      skillName: 'fix',
      ticketRef: 'dev/x#1',
      ticketKind: 'issue',
      checkoutRef: 'main',
      triggerSource: 'webhook',
    };
    await withOrg(t.db, orgId, async (tx) => {
      await tx.insert(runs).values([
        { ...base, queuedAt: recent, triggerCommentId: 'c1' },
        { ...base, queuedAt: old, triggerCommentId: 'c2' },
      ]);
    });
    const rows = await allRules();
    const r = rows.find((x) => x.id === rule.id);
    expect(r?.stats.runs30d).toBe(1);
    expect(r?.stats.lastRunAt).toBe(recent.toISOString());
    expect(rows.find((x) => commandOf(x) === 'second')?.stats).toEqual({
      runs30d: 0,
      lastRunAt: null,
      nextRunAt: null,
    });
  });

  it('cross-org access is 404', async () => {
    expect((await patch(rule.id, { enabled: true }, bob)).statusCode).toBe(404);
    expect(
      (await t.app.inject({ method: 'DELETE', url: `/api/rules/${rule.id}`, headers: { cookie: bob } })).statusCode,
    ).toBe(404);
    expect((await list(projectId, bob)).statusCode).toBe(404);
    expect((await create(valid, projectId, bob)).statusCode).toBe(404);
  });

  it('delete is 204, then 404; runs keep their history', async () => {
    const del = await t.app.inject({ method: 'DELETE', url: `/api/rules/${rule.id}`, headers: { cookie: alice } });
    expect(del.statusCode).toBe(204);
    expect(
      (await t.app.inject({ method: 'DELETE', url: `/api/rules/${rule.id}`, headers: { cookie: alice } })).statusCode,
    ).toBe(404);
    expect((await allRules()).map(commandOf)).toEqual(['second']);
    const kept = await withOrg(t.db, orgId, (tx) => tx.select().from(runs));
    expect(kept).toHaveLength(2);
  });
});

describe('command spawners read and write trigger_config', () => {
  let pid = '';
  const rowOf = (id: string) =>
    withOrg(t.db, orgId, async (tx) => (await tx.select().from(rulesTable).where(eq(rulesTable.id, id)))[0]);
  const cmdRule = (command: string, over: object = {}) => ({
    ...promptRule,
    trigger: { type: 'command', command, labelFilter: ['docs'], target: 'pr' },
    ...over,
  });

  beforeAll(async () => {
    pid = (await makeProject(t, alice, await installFake(t, alice))).projectId;
  });

  it('create writes trigger_type, trigger_config, the name and the old columns', async () => {
    const made = expectContract(
      'rules.create',
      await create(cmdRule('wiki', { name: '  Docs wiki ' }), pid),
    ) as RuleDto;
    expect(made).toMatchObject({ name: 'Docs wiki', trigger: { type: 'command', command: 'wiki', target: 'pr' } });
    expect(await rowOf(made.id)).toMatchObject({
      name: 'Docs wiki',
      triggerType: 'command',
      triggerConfig: { command: 'wiki', target: 'pr', labelFilter: ['docs'] },
      command: 'wiki',
      target: 'pr',
      labelFilter: ['docs'],
    });
    const unnamed = expectContract('rules.create', await create(cmdRule('plain'), pid)) as RuleDto;
    expect(unnamed.name).toBe('plain');
    expect(await rowOf(unnamed.id)).toMatchObject({ name: 'plain' });
  });

  it('update rewrites trigger_config, the old columns and the name', async () => {
    const made = expectContract('rules.create', await create(cmdRule('before'), pid)) as RuleDto;
    const res = await patch(made.id, {
      name: 'After',
      trigger: { type: 'command', command: 'after', labelFilter: [], target: 'issue' },
    });
    expect(expectContract('rules.update', res)).toMatchObject({
      name: 'After',
      trigger: { type: 'command', command: 'after', labelFilter: [], target: 'issue' },
    });
    expect(await rowOf(made.id)).toMatchObject({
      name: 'After',
      triggerConfig: { command: 'after', target: 'issue', labelFilter: [] },
      command: 'after',
      target: 'issue',
      labelFilter: [],
    });
  });

  it('a duplicate command is 409 on /trigger/command and a duplicate name 409 on /name, ignoring case', async () => {
    expectContract('rules.create', await create(cmdRule('dup-a', { name: 'Same' }), pid));
    const sameCommand = await create(cmdRule('dup-a', { name: 'Other' }), pid);
    expect(sameCommand.statusCode).toBe(409);
    expect(errorsOf(sameCommand)).toEqual([{ pointer: '/trigger/command', detail: 'Command already used' }]);
    const sameName = await create(cmdRule('dup-b', { name: 'sAME' }), pid);
    expect(sameName.statusCode).toBe(409);
    expect(errorsOf(sameName)).toEqual([{ pointer: '/name', detail: 'Name already used' }]);
  });

  it('a row with no name reads as its command, and one with no trigger_config is left out of the list', async () => {
    await withOrg(t.db, orgId, async (tx) => {
      await tx.insert(rulesTable).values([
        {
          orgId,
          projectId: pid,
          command: 'nameless',
          triggerType: 'command',
          triggerConfig: { command: 'nameless', target: 'any', labelFilter: [] },
          prompt: 'p',
        },
        { orgId, projectId: pid, command: 'unfilled', prompt: 'p' },
      ]);
    });
    const page = expectContract('rules.list', await list(pid, alice, '?pageSize=100')) as Page<RuleDto>;
    expect(page.items.find((r) => commandOf(r) === 'nameless')?.name).toBe('nameless');
    expect(page.items.some((r) => commandOf(r) === 'unfilled')).toBe(false);
    expect(page.total).toBe(page.items.length);
  });
});

describe('rule agent and model', () => {
  const agentOf = async (id: string): Promise<string> =>
    (
      (await t.app.inject({ method: 'GET', url: `/api/projects/${id}/agent`, headers: { cookie: alice } })).json() as {
        id: string;
      }
    ).id;
  const ruleCount = async (id: string): Promise<number> => (await allRules(id)).length;

  it('create stores model and returns it; absent model is null', async () => {
    const withModel = expectContract(
      'rules.create',
      await create({ ...valid, trigger: { ...valid.trigger, command: 'm-set' }, model: 'haiku' }),
    );
    expect(withModel).toMatchObject({ model: 'haiku' });
    const without = expectContract(
      'rules.create',
      await create({ ...valid, trigger: { ...valid.trigger, command: 'm-none' } }),
    );
    expect(without).toMatchObject({ model: null });
  });

  it('create with agentId of another project is 422 on /agentId and creates nothing', async () => {
    const other = (await makeProject(t, alice, await installFake(t, alice))).projectId;
    const foreign = await agentOf(other);
    const before = await ruleCount(projectId);
    const res = await create({ ...valid, trigger: { ...valid.trigger, command: 'foreign' }, agentId: foreign });
    expect(res.statusCode).toBe(422);
    expect(errorsOf(res)).toEqual([{ pointer: '/agentId', detail: 'Agent not found in this project' }]);
    expect(await ruleCount(projectId)).toBe(before);
  });

  it('create with the project own agentId succeeds', async () => {
    const own = await agentOf(projectId);
    const res = await create({ ...valid, trigger: { ...valid.trigger, command: 'own-agent' }, agentId: own });
    expect(expectContract('rules.create', res)).toMatchObject({ agentId: own });
  });

  it('update sets model, null resets it, and agentId of another project is 422 on /agentId', async () => {
    const made = expectContract(
      'rules.create',
      await create({ ...valid, trigger: { ...valid.trigger, command: 'm-upd' } }),
    ) as RuleDto;
    expect(expectContract('rules.update', await patch(made.id, { model: 'opus' }))).toMatchObject({ model: 'opus' });
    expect(expectContract('rules.update', await patch(made.id, { enabled: false }))).toMatchObject({ model: 'opus' });
    expect(expectContract('rules.update', await patch(made.id, { model: null }))).toMatchObject({ model: null });
    const other = (await makeProject(t, alice, await installFake(t, alice))).projectId;
    const res = await patch(made.id, { agentId: await agentOf(other), model: 'haiku' });
    expect(res.statusCode).toBe(422);
    expect(errorsOf(res)).toEqual([{ pointer: '/agentId', detail: 'Agent not found in this project' }]);
    const after = (await allRules()).find((r) => r.id === made.id);
    expect(after).toMatchObject({ agentId: null, model: null });
  });

  it('update moves a rule to another agent of the same project, together with its model', async () => {
    const pid = (await makeProject(t, alice, await installFake(t, alice))).projectId;
    const [second] = await withOrg(t.db, orgId, (tx) =>
      tx
        .insert(agents)
        .values({ orgId, projectId: pid, name: 'second', provider: 'claude', model: 'sonnet' })
        .returning({ id: agents.id }),
    );
    if (!second) throw new Error('no agent');
    const made = expectContract(
      'rules.create',
      await create(
        {
          kind: 'prompt',
          trigger: { type: 'command', command: 'mover', labelFilter: [], target: 'issue' },
          enabled: true,
          prompt: 'p',
        },
        pid,
      ),
    ) as RuleDto;
    expect(made.agentId).toBeNull();
    const res = await patch(made.id, { agentId: second.id, model: 'haiku' });
    expect(expectContract('rules.update', res)).toMatchObject({ agentId: second.id, model: 'haiku' });
  });

  it('a project that is not visible is 404 on create even when agentId is sent', async () => {
    const res = await create(
      { ...valid, trigger: { ...valid.trigger, command: 'hidden' }, agentId: await agentOf(projectId) },
      projectId,
      bob,
    );
    expect(res.statusCode).toBe(404);
  });

  it('a prompt rule posted to a project the org cannot see is 404 with an agentId, and nothing is written', async () => {
    const before = await ruleCount(projectId);
    const res = await create(
      {
        kind: 'prompt',
        trigger: { type: 'command', command: 'hidden-prompt', labelFilter: [], target: 'issue' },
        enabled: true,
        prompt: 'p',
        agentId: await agentOf(projectId),
      },
      projectId,
      bob,
    );
    expect(res.statusCode).toBe(404);
    expect(await ruleCount(projectId)).toBe(before);
  });

  it('an agentId from another org is 422 on /agentId for create and update, and nothing is written', async () => {
    const bobProject = (await makeProject(t, bob, await installFake(t, bob))).projectId;
    const foreign = (
      (
        await t.app.inject({ method: 'GET', url: `/api/projects/${bobProject}/agent`, headers: { cookie: bob } })
      ).json() as {
        id: string;
      }
    ).id;
    const before = await ruleCount(projectId);
    const res = await create({
      ...valid,
      trigger: { ...valid.trigger, command: 'x-org' },
      agentId: foreign,
      model: 'haiku',
    });
    expect(res.statusCode).toBe(422);
    expect(errorsOf(res)).toEqual([{ pointer: '/agentId', detail: 'Agent not found in this project' }]);
    expect(await ruleCount(projectId)).toBe(before);
    const made = expectContract(
      'rules.create',
      await create({ ...valid, trigger: { ...valid.trigger, command: 'x-org-upd' } }),
    ) as RuleDto;
    const upd = await patch(made.id, { agentId: foreign, model: 'haiku' });
    expect(upd.statusCode).toBe(422);
    expect(errorsOf(upd)).toEqual([{ pointer: '/agentId', detail: 'Agent not found in this project' }]);
    const after = (await allRules()).find((r) => r.id === made.id);
    expect(after).toMatchObject({ agentId: null, model: null });
  });

  it('BR-33: create and update with an agent of the project persist it and a reload shows it', async () => {
    const pid = (await makeProject(t, alice, await installFake(t, alice))).projectId;
    const [a, b] = await withOrg(t.db, orgId, (tx) =>
      tx
        .insert(agents)
        .values([
          { orgId, projectId: pid, name: 'rule-a', provider: 'claude', model: 'sonnet' },
          { orgId, projectId: pid, name: 'rule-b', provider: 'claude', model: 'sonnet' },
        ])
        .returning({ id: agents.id }),
    );
    if (!a || !b) throw new Error('no agents');
    const made = expectContract(
      'rules.create',
      await create({ ...promptRule, trigger: { ...promptRule.trigger, command: 'br33' }, agentId: a.id }, pid),
    ) as RuleDto;
    expect(made.agentId).toBe(a.id);
    expect((await allRules(pid)).find((r) => r.id === made.id)?.agentId).toBe(a.id);
    expect(expectContract('rules.update', await patch(made.id, { agentId: b.id }))).toMatchObject({ agentId: b.id });
    expect((await allRules(pid)).find((r) => r.id === made.id)?.agentId).toBe(b.id);
  });

  it('update to null makes the rule follow the default again', async () => {
    const own = await agentOf(projectId);
    const made = expectContract(
      'rules.create',
      await create({ ...valid, trigger: { ...valid.trigger, command: 'to-null' }, agentId: own }),
    ) as RuleDto;
    expect(made.agentId).toBe(own);
    const res = await patch(made.id, { agentId: null });
    expect(expectContract('rules.update', res)).toMatchObject({ agentId: null });
    expect((await allRules()).find((r) => r.id === made.id)?.agentId).toBeNull();
  });

  it('BR-41, BR-68: a rule naming an OpenCode agent with no credential is accepted, with no warning field', async () => {
    const pid = (await makeProject(t, alice, await installFake(t, alice))).projectId;
    const [oc] = await withOrg(t.db, orgId, (tx) =>
      tx
        .insert(agents)
        .values({ orgId, projectId: pid, name: 'oc', provider: 'opencode', model: 'x/y' })
        .returning({ id: agents.id }),
    );
    if (!oc) throw new Error('no agent');
    const res = await create(
      { ...promptRule, trigger: { ...promptRule.trigger, command: 'oc-rule' }, agentId: oc.id },
      pid,
    );
    expect(res.statusCode).toBe(201);
    const dto = expectContract('rules.create', res) as RuleDto;
    expect(dto.agentId).toBe(oc.id);
    expect(Object.keys(dto)).not.toContain('warning');
    expect(Object.keys(dto)).not.toContain('warnings');
  });

  it('a project-scoped admin on P1 cannot point a P1 rule at a P2 agent (422) and gets 404 on P2', async () => {
    const p1 = (await makeProject(t, alice, await installFake(t, alice))).projectId;
    const p2 = (await makeProject(t, alice, await installFake(t, alice))).projectId;
    const p2Agent = await agentOf(p2);
    const admin = await inviteAndLogin(t, orgId, 'rules-agent-admin-p1', 'admin', {
      type: 'project',
      projectIds: [p1],
    });
    const bad = await create(
      { ...promptRule, trigger: { ...promptRule.trigger, command: 'p2-agent' }, agentId: p2Agent },
      p1,
      admin,
    );
    expect(bad.statusCode).toBe(422);
    expect(errorsOf(bad)).toEqual([{ pointer: '/agentId', detail: 'Agent not found in this project' }]);
    expect(
      (
        await create(
          { ...promptRule, trigger: { ...promptRule.trigger, command: 'p2-out' }, agentId: p2Agent },
          p2,
          admin,
        )
      ).statusCode,
    ).toBe(404);
    const made = expectContract(
      'rules.create',
      await create({ ...promptRule, trigger: { ...promptRule.trigger, command: 'p1-ok' } }, p1, admin),
    ) as RuleDto;
    const member = await inviteAndLogin(t, orgId, 'rules-agent-member', 'member', { type: 'org' });
    expect((await patch(made.id, { agentId: null }, member)).statusCode).toBe(403);
  });

  it('create with an invalid model is 400 on /model', async () => {
    const res = await create({ ...valid, trigger: { ...valid.trigger, command: 'm-bad' }, model: 'my model' });
    expect(res.statusCode).toBe(400);
    expect(errorsOf(res).map((e) => e.pointer)).toContain('/model');
  });
});

describe('rules of both kinds', () => {
  const promptRule = {
    kind: 'prompt',
    trigger: { type: 'command', command: 'triage', labelFilter: [], target: 'issue' },
    enabled: true,
  };

  it('creates a prompt rule without checking skills, keeping line breaks', async () => {
    const res = await create({ ...promptRule, prompt: 'Triage.\nLabel it.' });
    expect(res.statusCode).toBe(201);
    expect(expectContract('rules.create', res)).toMatchObject({
      kind: 'prompt',
      prompt: 'Triage.\nLabel it.',
      skillName: null,
    });
  });

  it('a 4001-character prompt is 400 with pointer /prompt', async () => {
    const res = await create({
      ...promptRule,
      trigger: { ...promptRule.trigger, command: 'long' },
      prompt: 'x'.repeat(4001),
    });
    expect(res.statusCode).toBe(400);
    expect(errorsOf(res).map((e) => e.pointer)).toContain('/prompt');
  });

  it('switches a rule from skill to prompt and back', async () => {
    const made = expectContract(
      'rules.create',
      await create({ ...valid, trigger: { ...valid.trigger, command: 'switcher' } }),
    ) as RuleDto;
    const toPrompt = expectContract('rules.update', await patch(made.id, { kind: 'prompt', prompt: 'p' }));
    expect(toPrompt).toMatchObject({ kind: 'prompt', prompt: 'p', skillName: null });
    const toSkill = expectContract('rules.update', await patch(made.id, { kind: 'skill', skillName: 'fix' }));
    expect(toSkill).toMatchObject({ kind: 'skill', prompt: null, skillName: 'fix' });
    const unknown = await patch(made.id, { kind: 'skill', skillName: 'nope' });
    expect(unknown.statusCode).toBe(422);
    expect(errorsOf(unknown).map((e) => e.pointer)).toEqual(['/skillName']);
  });

  it('a field of the other kind without kind is 422, never 500', async () => {
    const skillRule = expectContract(
      'rules.create',
      await create({ ...valid, trigger: { ...valid.trigger, command: 'sk-only' } }),
    ) as RuleDto;
    const a = await patch(skillRule.id, { prompt: 'p' });
    expect(a.statusCode).toBe(422);
    expect(errorsOf(a).map((e) => e.pointer)).toEqual(['/prompt']);
    const pr = expectContract(
      'rules.create',
      await create({ ...promptRule, trigger: { ...promptRule.trigger, command: 'pr-only' }, prompt: 'p' }),
    ) as RuleDto;
    const b = await patch(pr.id, { skillName: 'fix' });
    expect(b.statusCode).toBe(422);
    expect(errorsOf(b).map((e) => e.pointer)).toEqual(['/skillName']);
  });

  it("edits a prompt rule's text", async () => {
    const pr = expectContract(
      'rules.create',
      await create({ ...promptRule, trigger: { ...promptRule.trigger, command: 'editme' }, prompt: 'old' }),
    ) as RuleDto;
    const res = await patch(pr.id, { prompt: 'new' });
    expect(res.statusCode).toBe(200);
    expect(expectContract('rules.update', res)).toMatchObject({ kind: 'prompt', prompt: 'new' });
  });
});

describe('rule prompt audit', () => {
  it('audit_log payload carries sha256 and bytes, never the prompt text', async () => {
    const promptText = 'use SECRET_PROMPT_DO_NOT_LOG';
    const made = expectContract(
      'rules.create',
      await create({
        kind: 'prompt',
        trigger: { type: 'command', command: 'audited', labelFilter: [], target: 'issue' },
        enabled: true,
        prompt: promptText,
      }),
    ) as RuleDto;
    const edited = 'edited SECRET_PROMPT_DO_NOT_LOG';
    expect((await patch(made.id, { prompt: edited })).statusCode).toBe(200);
    const rows = await withOrg(t.db, orgId, (tx) =>
      tx.execute(
        sql`select action, payload from audit_log where action in ('POST rules.create', 'PATCH rules.update')`,
      ),
    );
    expect(JSON.stringify(rows.rows)).not.toContain('SECRET_PROMPT_DO_NOT_LOG');
    const payloads = (rows.rows as { action: string; payload: Record<string, unknown> }[]).filter(
      (r) => r.action === 'PATCH rules.update',
    );
    expect(
      payloads.some((r) => r.payload['sha256'] === createHash('sha256').update(edited, 'utf8').digest('hex')),
    ).toBe(true);
  });
});

describe('prompt preview', () => {
  const preview = (id = projectId, cookie = alice, query = '') =>
    t.app.inject({ method: 'GET', url: `/api/projects/${id}/rules/prompt-preview${query}`, headers: { cookie } });
  const SCHEDULE = '?triggerType=schedule';
  const linesOf = (res: Awaited<ReturnType<typeof preview>>): string[] => {
    expect(res.statusCode, res.body).toBe(200);
    return (expectContract('rules.promptPreview', res) as { systemLines: string[] }).systemLines;
  };
  const save = (purpose: string, template: string) =>
    asOwner('insert into platform_prompt_templates (purpose, template, updated_by) values ($1, $2, $3)', [
      purpose,
      template,
      'seed-admin',
    ]);
  const saveBoth = async (): Promise<void> => {
    await save('ticket-execution', 'Ticket marker B {{ticket_url}} {{repository}} {{user_args}}');
    await save('schedule-execution', 'Scheduled marker A for {{repository}}.\nSecond line.');
  };
  const asOwner = async (sqlText: string, params: string[] = []): Promise<void> => {
    const owner = new pg.Client({ connectionString: t.pg.ownerUrl });
    await owner.connect();
    try {
      await owner.query(sqlText, params);
    } finally {
      await owner.end();
    }
  };
  const repoOfProject = async (): Promise<string> => {
    const [row] = await withOrg(t.db, orgId, (tx) =>
      tx.select({ repoPath: projects.repoPath }).from(projects).where(eq(projects.id, projectId)),
    );
    return row?.repoPath ?? '';
  };
  const values = (repository: string) => ({ ...PROMPT_PREVIEW_VALUES, repository });

  beforeEach(async () => {
    await asOwner('delete from platform_prompt_templates');
  });
  afterAll(async () => {
    await asOwner('delete from platform_prompt_templates');
  });

  it('with no saved template the lines are the rendered default', async () => {
    const res = await preview();
    expect(res.statusCode).toBe(200);
    const dto = expectContract('rules.promptPreview', res) as { systemLines: string[] };
    const repository = await repoOfProject();
    expect(dto.systemLines).toEqual(
      renderPromptTemplate(DEFAULT_TICKET_PROMPT_TEMPLATE, values(repository)).split('\n'),
    );
    expect(dto.systemLines).toHaveLength(2);
    expect(dto.systemLines.join('\n')).toContain(repository);
  });

  it('a project with no repository previews the sample repository', async () => {
    const created = await t.app.inject({
      method: 'POST',
      url: '/api/projects',
      headers: { cookie: alice },
      payload: { name: 'no-repository-preview' },
    });
    expect(created.statusCode, created.body).toBe(201);
    const id = (created.json() as { id: string }).id;
    const [row] = await withOrg(t.db, orgId, (tx) =>
      tx.select({ repoPath: projects.repoPath }).from(projects).where(eq(projects.id, id)),
    );
    expect(row?.repoPath).toBe('');
    const res = await preview(id);
    expect(res.statusCode, res.body).toBe(200);
    const dto = expectContract('rules.promptPreview', res) as { systemLines: string[] };
    expect(dto.systemLines).toEqual(
      renderPromptTemplate(DEFAULT_TICKET_PROMPT_TEMPLATE, PROMPT_PREVIEW_VALUES).split('\n'),
    );
    expect(dto.systemLines[0]).toContain(`in ${PROMPT_PREVIEW_VALUES.repository}.`);
  });

  it('with a saved template the lines are the rendered saved text', async () => {
    await asOwner('insert into platform_prompt_templates (purpose, template, updated_by) values ($1, $2, $3)', [
      'ticket-execution',
      'Open {{ticket_url}}\nRepo: {{repository}}\nAsk: {{user_args}}',
      'seed-admin',
    ]);
    const res = await preview();
    expect(res.statusCode).toBe(200);
    const dto = expectContract('rules.promptPreview', res) as { systemLines: string[] };
    expect(dto.systemLines).toEqual([
      `Open ${PROMPT_PREVIEW_VALUES.ticketUrl}`,
      `Repo: ${await repoOfProject()}`,
      `Ask: ${PROMPT_PREVIEW_VALUES.userArgs}`,
    ]);
  });

  it('an org admin gets 200 and a plain member stays 403 (rule:read is admin level)', async () => {
    const admin = await inviteAndLogin(t, orgId, 'carol', 'admin', { type: 'org' });
    expect((await preview(projectId, admin)).statusCode).toBe(200);
    const member = await inviteAndLogin(t, orgId, 'dave', 'member', { type: 'org' });
    expect((await preview(projectId, member)).statusCode).toBe(403);
  });

  it('is 401 signed out and 404 for another org project, and never shows the other org repo', async () => {
    expect((await preview(projectId, '')).statusCode).toBe(401);
    const cross = await preview(projectId, bob);
    expect(cross.statusCode).toBe(404);
    expect(cross.body).not.toContain(await repoOfProject());
  });

  it('schedule: with nothing saved the lines are the built-in default with the repository', async () => {
    const repository = await repoOfProject();
    expect(linesOf(await preview(projectId, alice, SCHEDULE))).toEqual([
      `Repository: ${repository}. This run was started by a schedule and has no ticket. Work in the checked-out repository.`,
    ]);
    expect(linesOf(await preview(projectId, alice, SCHEDULE))).toEqual(
      renderPromptTemplate(DEFAULT_SCHEDULE_PROMPT_TEMPLATE, values(repository)).split('\n'),
    );
  });

  it('schedule: a saved prompt is shown, and the ticket prompt is not', async () => {
    await saveBoth();
    expect(linesOf(await preview(projectId, alice, SCHEDULE))).toEqual([
      `Scheduled marker A for ${await repoOfProject()}.`,
      'Second line.',
    ]);
  });

  it('no triggerType gives the ticket prompt', async () => {
    await saveBoth();
    const expected = [
      `Ticket marker B ${PROMPT_PREVIEW_VALUES.ticketUrl} ${await repoOfProject()} ${PROMPT_PREVIEW_VALUES.userArgs}`,
    ];
    expect(linesOf(await preview())).toEqual(expected);
    expect(linesOf(await preview(projectId, alice, '?triggerType=command'))).toEqual(expected);
  });

  it('schedule: a project with no repository previews the sample repository', async () => {
    const created = await t.app.inject({
      method: 'POST',
      url: '/api/projects',
      headers: { cookie: alice },
      payload: { name: 'no-repository-schedule-preview' },
    });
    expect(created.statusCode, created.body).toBe(201);
    const id = (created.json() as { id: string }).id;
    expect(linesOf(await preview(id, alice, SCHEDULE))).toEqual(
      renderPromptTemplate(DEFAULT_SCHEDULE_PROMPT_TEMPLATE, PROMPT_PREVIEW_VALUES).split('\n'),
    );
  });

  it('an unknown triggerType is 400', async () => {
    expect((await preview(projectId, alice, '?triggerType=webhook')).statusCode).toBe(400);
    expect((await preview(projectId, alice, '?triggerType=')).statusCode).toBe(400);
  });

  it('schedule: access', async () => {
    await saveBoth();
    const admin = await inviteAndLogin(t, orgId, 'preview-sched-admin', 'admin', { type: 'org' });
    expect((await preview(projectId, admin, SCHEDULE)).statusCode).toBe(200);
    const member = await inviteAndLogin(t, orgId, 'preview-sched-member', 'member', { type: 'org' });
    expect((await preview(projectId, member, SCHEDULE)).statusCode).toBe(403);
    expect((await preview(projectId, '', SCHEDULE)).statusCode).toBe(401);

    const bobProject = await makeProject(t, bob, await installFake(t, bob));
    const cross = await preview(bobProject.projectId, alice, SCHEDULE);
    expect(cross.statusCode).toBe(404);
    expect(cross.body).not.toContain(bobProject.repoPath);
    expect(cross.body).not.toContain(await repoOfProject());
    const reverse = await preview(projectId, bob, SCHEDULE);
    expect(reverse.statusCode).toBe(404);
    expect(reverse.body).not.toContain(await repoOfProject());
    expect(reverse.body).not.toContain(bobProject.repoPath);

    const p2 = await makeProject(t, alice, await installFake(t, alice));
    const p1Admin = await inviteAndLogin(t, orgId, 'preview-sched-p1', 'admin', {
      type: 'project',
      projectIds: [projectId],
    });
    expect((await preview(projectId, p1Admin, SCHEDULE)).statusCode).toBe(200);
    const outOfScope = await preview(p2.projectId, p1Admin, SCHEDULE);
    expect(outOfScope.statusCode).toBe(404);
    expect(outOfScope.body).not.toContain(p2.repoPath);
  });
});

describe('paged rules', () => {
  const seed = async (pid: string, cookie: string, org: string, count: number, tieFrom: number) => {
    const agent = (
      (await t.app.inject({ method: 'GET', url: `/api/projects/${pid}/agent`, headers: { cookie } })).json() as {
        id: string;
      }
    ).id;
    const start = Date.parse('2026-01-01T00:00:00Z');
    await withOrg(t.db, org, (tx) =>
      tx.insert(rulesTable).values(
        Array.from({ length: count }, (_, i) => ({
          orgId: org,
          projectId: pid,
          name: `r${String(i + 1).padStart(2, '0')}`,
          triggerType: 'command',
          triggerConfig: {
            command: `r${String(i + 1).padStart(2, '0')}`,
            target: 'issue' as const,
            labelFilter: [],
          },
          command: `r${String(i + 1).padStart(2, '0')}`,
          labelFilter: [],
          target: 'issue',
          agentId: agent,
          prompt: 'p',
          // Rules from `tieFrom` on share one timestamp, so only the id breaks the tie.
          createdAt: new Date(start + Math.min(i, tieFrom) * 1000),
          enabled: true,
        })),
      ),
    );
  };
  let pid: string;

  beforeAll(async () => {
    pid = (await makeProject(t, alice, await installFake(t, alice))).projectId;
    await seed(pid, alice, orgId, 24, 20);
    // Another org's rules must not count towards alice's total.
    const bobProject = (await makeProject(t, bob, await installFake(t, bob))).projectId;
    await seed(bobProject, bob, bobOrgId, 5, 5);
  });

  const page = async (query: string) => expectContract('rules.list', await list(pid, alice, query)) as Page<RuleDto>;

  it('page 1 holds 20 rules, oldest created first, with the real total', async () => {
    const p = await page('');
    expect(p).toMatchObject({ page: 1, pageSize: 20, total: 24 });
    expect(p.items).toHaveLength(20);
    expect(p.items.slice(0, 3).map(commandOf)).toEqual(['r01', 'r02', 'r03']);
  });

  it('rules created in the same instant come in id order, and the pages cover every rule once', async () => {
    const first = await page('?pageSize=10');
    const second = await page('?pageSize=10&page=2');
    const third = await page('?pageSize=10&page=3');
    const all = [...first.items, ...second.items, ...third.items];
    expect(all).toHaveLength(24);
    expect(new Set(all.map((r) => r.id)).size).toBe(24);
    const tied = all.slice(20);
    expect(tied.map((r) => r.id)).toEqual([...tied.map((r) => r.id)].sort());
  });

  it('page 2 holds the last 4', async () => {
    const p = await page('?page=2');
    expect(p).toMatchObject({ page: 2, total: 24 });
    expect(p.items).toHaveLength(4);
  });

  it('a page past the last is 200 with no items and the real total', async () => {
    expect(await page('?page=9')).toMatchObject({ items: [], page: 9, total: 24 });
  });

  it('out-of-range page or pageSize is 400', async () => {
    for (const q of ['?page=0', '?page=2147483648', '?pageSize=0', '?pageSize=101', '?page=x'])
      expect((await list(pid, alice, q)).statusCode).toBe(400);
  });

  it('another org rules are not counted, and a foreign project is 404', async () => {
    expect((await page('')).total).toBe(24);
    expect((await list(pid, bob)).statusCode).toBe(404);
  });
});

describe('rules: permission (BR-33, BR-29)', () => {
  const putSkill = (id: string, cookie: string) =>
    t.app.inject({
      method: 'PUT',
      url: `/api/projects/${id}/skills/fix`,
      headers: { cookie },
      payload: { body: 'x', message: 'm' },
    });
  const remove = (id: string, cookie: string) =>
    t.app.inject({ method: 'DELETE', url: `/api/rules/${id}`, headers: { cookie } });

  /** A project of its own with the skill `fix` and one rule, so each test starts from a known list. */
  async function projectWithRule(): Promise<{ pid: string; rule: RuleDto }> {
    const pid = (await makeProject(t, alice, await installFake(t, alice))).projectId;
    expect((await putSkill(pid, alice)).statusCode).toBe(200);
    const rule = expectContract(
      'rules.create',
      await create({ ...valid, trigger: { ...valid.trigger, command: 'seed' } }, pid),
    ) as RuleDto;
    return { pid, rule };
  }

  it('TC-33.3: a member cannot create a rule; the rule list is unchanged', async () => {
    const { pid, rule } = await projectWithRule();
    const member = await inviteAndLogin(t, orgId, 'rules-member-create', 'member', { type: 'org' });
    const before = await allRules(pid);
    const res = await create({ ...valid, trigger: { ...valid.trigger, command: 'member-made' } }, pid, member);
    expect(res.statusCode).toBe(403);
    expect(await allRules(pid)).toEqual(before);
    expect(before.map((r) => r.id)).toEqual([rule.id]);
  });

  it('TC-33.4: a member cannot update a rule; it is unchanged on reread', async () => {
    const { pid, rule } = await projectWithRule();
    const member = await inviteAndLogin(t, orgId, 'rules-member-update', 'member', { type: 'org' });
    const res = await patch(rule.id, { enabled: false, trigger: { ...valid.trigger, labelFilter: ['x'] } }, member);
    expect(res.statusCode).toBe(403);
    expect((await allRules(pid)).find((r) => r.id === rule.id)).toEqual(rule);
  });

  it('TC-33.5: a member cannot remove a rule; it is still in the list', async () => {
    const { pid, rule } = await projectWithRule();
    const member = await inviteAndLogin(t, orgId, 'rules-member-remove', 'member', { type: 'org' });
    const res = await remove(rule.id, member);
    expect(res.statusCode).toBe(403);
    expect((await allRules(pid)).map((r) => r.id)).toEqual([rule.id]);
  });

  it('TC-33.9: a member cannot list the rules (issue 216), an admin can', async () => {
    const { pid, rule } = await projectWithRule();
    const member = await inviteAndLogin(t, orgId, 'rules-member-list', 'member', { type: 'org' });
    expect((await list(pid, member)).statusCode).toBe(403);
    const res = await list(pid, alice);
    expect(res.statusCode).toBe(200);
    expect((expectContract('rules.list', res) as Page<RuleDto>).items.map((r) => r.id)).toEqual([rule.id]);
  });

  it('TC-29.2: an admin on P1 only can create a rule on P1 and gets 404 on a project out of scope', async () => {
    const { pid } = await projectWithRule();
    const other = (await makeProject(t, alice, await installFake(t, alice))).projectId;
    const admin = await inviteAndLogin(t, orgId, 'rules-admin-p1', 'admin', { type: 'project', projectIds: [pid] });
    const res = await create({ ...valid, trigger: { ...valid.trigger, command: 'admin-made' } }, pid, admin);
    expect(res.statusCode).toBe(201);
    expect(expectContract('rules.create', res)).toMatchObject({
      trigger: { type: 'command', command: 'admin-made' },
      projectId: pid,
    });
    expect(
      (await create({ ...valid, trigger: { ...valid.trigger, command: 'admin-made' } }, other, admin)).statusCode,
    ).toBe(404);
  });
});

describe('rule effort', () => {
  const newProject = async (): Promise<string> => (await makeProject(t, alice, await installFake(t, alice))).projectId;
  const addAgent = async (pid: string, name: string, provider: string, model: string): Promise<string> => {
    const [a] = await withOrg(t.db, orgId, (tx) =>
      tx.insert(agents).values({ orgId, projectId: pid, name, provider, model }).returning({ id: agents.id }),
    );
    if (!a) throw new Error('no agent');
    return a.id;
  };

  it('create with a supported effort stores and returns it; absent effort is null', async () => {
    const pid = await newProject();
    const res = await create(
      { ...promptRule, trigger: { ...promptRule.trigger, command: 'eff-ok' }, effort: 'high' },
      pid,
    );
    expect(res.statusCode).toBe(201);
    expect(expectContract('rules.create', res)).toMatchObject({ effort: 'high' });
    expect((await allRules(pid)).find((r) => commandOf(r) === 'eff-ok')?.effort).toBe('high');
    expect(
      expectContract(
        'rules.create',
        await create({ ...promptRule, trigger: { ...promptRule.trigger, command: 'eff-none' } }, pid),
      ),
    ).toMatchObject({
      effort: null,
    });
  });

  it('an unsupported effort on an OpenCode agent is 422 on /effort and creates nothing', async () => {
    const pid = await newProject();
    const oc = await addAgent(pid, 'oc-eff', 'opencode', 'x/y');
    const res = await create(
      { ...promptRule, trigger: { ...promptRule.trigger, command: 'oc-eff' }, agentId: oc, effort: 'high' },
      pid,
    );
    expect(res.statusCode).toBe(422);
    const errs = errorsOf(res);
    expect(errs.map((e) => e.pointer)).toEqual(['/effort']);
    expect(errs[0]?.detail).toContain('opencode');
    expect(await allRules(pid)).toHaveLength(0);
  });

  it('an effort only some kinds accept names the kind and its allowed levels', async () => {
    const pid = await newProject();
    const res = await create(
      {
        ...promptRule,
        trigger: { ...promptRule.trigger, command: 'codex-max' },
        agentId: await addAgent(pid, 'cx', 'codex', 'gpt-5'),
        effort: 'max',
      },
      pid,
    );
    expect(res.statusCode).toBe(422);
    const detail = errorsOf(res)[0]?.detail ?? '';
    expect(detail).toContain('codex');
    expect(detail).toContain('low, medium, high, xhigh');
  });

  it('a rule with no agent is checked against the default agent kind', async () => {
    const pid = await newProject();
    await withOrg(t.db, orgId, (tx) =>
      tx.update(agents).set({ provider: 'opencode' }).where(eq(agents.projectId, pid)),
    );
    const res = await create(
      { ...promptRule, trigger: { ...promptRule.trigger, command: 'default-oc' }, effort: 'low' },
      pid,
    );
    expect(res.statusCode).toBe(422);
    expect(errorsOf(res).map((e) => e.pointer)).toEqual(['/effort']);
  });

  it('changing only the agent to a kind lacking the saved effort is 422 and keeps the rule', async () => {
    const pid = await newProject();
    const made = expectContract(
      'rules.create',
      await create({ ...promptRule, trigger: { ...promptRule.trigger, command: 'mv' }, effort: 'max' }, pid),
    ) as RuleDto;
    const oc = await addAgent(pid, 'oc-mv', 'opencode', 'x/y');
    const res = await patch(made.id, { agentId: oc });
    expect(res.statusCode).toBe(422);
    expect(errorsOf(res).map((e) => e.pointer)).toEqual(['/effort']);
    expect((await allRules(pid)).find((r) => r.id === made.id)).toMatchObject({ agentId: null, effort: 'max' });
    const ok = await patch(made.id, { agentId: oc, effort: null });
    expect(expectContract('rules.update', ok)).toMatchObject({ agentId: oc, effort: null });
  });

  it('update sets effort, keeps it when untouched, and null clears it', async () => {
    const pid = await newProject();
    const made = expectContract(
      'rules.create',
      await create({ ...promptRule, trigger: { ...promptRule.trigger, command: 'upd' } }, pid),
    ) as RuleDto;
    expect(expectContract('rules.update', await patch(made.id, { effort: 'medium' }))).toMatchObject({
      effort: 'medium',
    });
    expect(expectContract('rules.update', await patch(made.id, { enabled: false }))).toMatchObject({
      effort: 'medium',
    });
    expect(expectContract('rules.update', await patch(made.id, { effort: null }))).toMatchObject({ effort: null });
    const bad = await patch(made.id, { effort: 'ultra' });
    expect(bad.statusCode).toBe(422);
    expect(errorsOf(bad).map((e) => e.pointer)).toEqual(['/effort']);
  });

  it('a legacy rule inserted without the effort column returns effort null', async () => {
    const pid = await newProject();
    const made = expectContract(
      'rules.create',
      await create({ ...promptRule, trigger: { ...promptRule.trigger, command: 'legacy' } }, pid),
    ) as RuleDto;
    const [row] = await withOrg(t.db, orgId, (tx) => tx.select().from(rulesTable).where(eq(rulesTable.id, made.id)));
    if (!row) throw new Error('no rule');
    const { id: _id, effort: _effort, ...rest } = row;
    const [legacy] = await withOrg(t.db, orgId, (tx) =>
      tx
        .insert(rulesTable)
        .values({
          ...rest,
          name: 'legacy-2',
          command: 'legacy-2',
          triggerConfig: { command: 'legacy-2', target: 'issue', labelFilter: [] },
        })
        .returning({ id: rulesTable.id }),
    );
    expect((await allRules(pid)).find((r) => r.id === legacy?.id)?.effort).toBeNull();
  });

  it('effort is checked inside the tenant: cross-org 404, member 403, other-project admin 404', async () => {
    const pid = await newProject();
    const other = await newProject();
    expect(
      (
        await create(
          { ...promptRule, trigger: { ...promptRule.trigger, command: 'x-org-eff' }, effort: 'low' },
          pid,
          bob,
        )
      ).statusCode,
    ).toBe(404);
    const made = expectContract(
      'rules.create',
      await create({ ...promptRule, trigger: { ...promptRule.trigger, command: 'scoped' }, effort: 'low' }, pid),
    ) as RuleDto;
    expect((await patch(made.id, { effort: 'high' }, bob)).statusCode).toBe(404);
    const member = await inviteAndLogin(t, orgId, 'rules-eff-member', 'member', { type: 'org' });
    expect((await patch(made.id, { effort: 'high' }, member)).statusCode).toBe(403);
    expect((await allRules(pid)).find((r) => r.id === made.id)?.effort).toBe('low');
    const admin = await inviteAndLogin(t, orgId, 'rules-eff-admin', 'admin', { type: 'project', projectIds: [other] });
    expect((await patch(made.id, { effort: 'high' }, admin)).statusCode).toBe(404);
    expect(
      (await create({ ...promptRule, trigger: { ...promptRule.trigger, command: 'p-out' }, effort: 'low' }, pid, admin))
        .statusCode,
    ).toBe(404);
  });
});

describe('spawners: schedule kind, owner, paused, next run and Run now', () => {
  const newProject = async (): Promise<string> => (await makeProject(t, alice, await installFake(t, alice))).projectId;
  const sched = (name: string, over: object = {}) => ({
    kind: 'prompt',
    name,
    trigger: { type: 'schedule', cron: '0 9 * * 1', timeZone: 'Asia/Saigon' },
    prompt: 'Update the docs',
    enabled: true,
    ...over,
  });
  const cmd = (command: string, over: object = {}) => ({
    ...promptRule,
    trigger: { type: 'command', command, labelFilter: [], target: 'issue' },
    ...over,
  });
  const rowOf = (id: string) =>
    withOrg(t.db, orgId, async (tx) => (await tx.select().from(rulesTable).where(eq(rulesTable.id, id)))[0]);
  const make = async (pid: string, payload: object, cookie = alice): Promise<RuleDto> =>
    expectContract('rules.create', await create(payload, pid, cookie)) as RuleDto;
  const runNow = (id: string, cookie?: string) =>
    t.app.inject({
      method: 'POST',
      url: `/api/rules/${id}/runs`,
      ...(cookie === undefined ? {} : { headers: { cookie } }),
    });
  const runsOf = (ruleId: string) =>
    withOrg(t.db, orgId, (tx) => tx.select().from(runs).where(eq(runs.ruleId, ruleId)));
  const revokeConnection = (pid: string) =>
    withOrg(t.db, orgId, async (tx) => {
      const [p] = await tx.select({ c: projects.codeConnectionId }).from(projects).where(eq(projects.id, pid));
      if (!p?.c) throw new Error('no code connection');
      await tx.update(connections).set({ status: 'revoked' }).where(eq(connections.id, p.c));
    });
  const restoreConnection = (pid: string) =>
    withOrg(t.db, orgId, async (tx) => {
      const [p] = await tx.select({ c: projects.codeConnectionId }).from(projects).where(eq(projects.id, pid));
      if (!p?.c) throw new Error('no code connection');
      await tx.update(connections).set({ status: 'active' }).where(eq(connections.id, p.c));
    });

  beforeEach(() => {
    t.temporal.reset();
  });

  it('BR-3: a command spawner reads as a command trigger named after its command, and triggerType filters', async () => {
    const pid = await newProject();
    const c = await make(pid, cmd('list-me'));
    const s = await make(pid, sched('Weekly docs'));
    expect(c).toMatchObject({ name: 'list-me', trigger: { type: 'command', command: 'list-me' } });
    const only = async (q: string) =>
      (expectContract('rules.list', await list(pid, alice, q)) as Page<RuleDto>).items.map((r) => r.id);
    expect(await only('?triggerType=schedule')).toEqual([s.id]);
    expect(await only('?triggerType=command')).toEqual([c.id]);
    expect((await only('')).sort()).toEqual([c.id, s.id].sort());
  });

  it.each([
    ['a malformed cron', { cron: '0 9 * *', timeZone: 'Asia/Saigon' }, '/trigger/cron'],
    ['a gap of 14 minutes', { cron: '*/14 * * * *', timeZone: 'Asia/Saigon' }, '/trigger/cron'],
    ['shell characters', { cron: '0 9 * * 1; ls', timeZone: 'Asia/Saigon' }, '/trigger/cron'],
    ['a bad zone', { cron: '0 9 * * 1', timeZone: 'Mars/Base' }, '/trigger/timeZone'],
  ])('BR-11, BR-13: %s is 400 on %s', async (_what, trigger, pointer) => {
    const res = await create(sched('Bad schedule', { trigger: { type: 'schedule', ...trigger } }), await newProject());
    expect(res.statusCode).toBe(400);
    expect(errorsOf(res).map((e) => e.pointer)).toEqual([pointer]);
  });

  it('a schedule spawner stores trigger_type schedule, trigger_config and a null old command', async () => {
    const pid = await newProject();
    const made = await make(pid, sched('Stored schedule'));
    expect(made).toMatchObject({
      name: 'Stored schedule',
      trigger: { type: 'schedule', cron: '0 9 * * 1', timeZone: 'Asia/Saigon' },
      paused: null,
    });
    expect(await rowOf(made.id)).toMatchObject({
      triggerType: 'schedule',
      triggerConfig: { cron: '0 9 * * 1', timeZone: 'Asia/Saigon' },
      command: null,
    });
  });

  it('BR-6, BR-8: an empty command spawner name becomes the command; a duplicate name in any case is 409 on /name', async () => {
    const pid = await newProject();
    expect((await make(pid, cmd('plain-cmd', { name: '' }))).name).toBe('plain-cmd');
    await make(pid, sched('Nightly docs'));
    const dup = await create(sched('nightly DOCS'), pid);
    expect(dup.statusCode).toBe(409);
    expect(errorsOf(dup)).toEqual([{ pointer: '/name', detail: 'Name already used' }]);
    const dupCmd = await create(cmd('another', { name: 'NIGHTLY docs' }), pid);
    expect(dupCmd.statusCode).toBe(409);
    expect(errorsOf(dupCmd)).toEqual([{ pointer: '/name', detail: 'Name already used' }]);
  });

  it('BR-15: switching the trigger type keeps the id and leaves only the chosen type in trigger_config', async () => {
    const pid = await newProject();
    const made = await make(pid, sched('Switcher'));
    const toCommand = await patch(made.id, {
      trigger: { type: 'command', command: 'switched', labelFilter: ['a'], target: 'pr' },
    });
    expect(expectContract('rules.update', toCommand)).toMatchObject({
      id: made.id,
      trigger: { type: 'command', command: 'switched', labelFilter: ['a'], target: 'pr' },
    });
    expect(await rowOf(made.id)).toMatchObject({
      triggerType: 'command',
      triggerConfig: { command: 'switched', target: 'pr', labelFilter: ['a'] },
      command: 'switched',
    });
    const back = await patch(made.id, { trigger: { type: 'schedule', cron: '30 8 * * *', timeZone: 'UTC' } });
    expect(expectContract('rules.update', back)).toMatchObject({
      id: made.id,
      trigger: { type: 'schedule', cron: '30 8 * * *', timeZone: 'UTC' },
    });
    expect(await rowOf(made.id)).toMatchObject({
      triggerType: 'schedule',
      triggerConfig: { cron: '30 8 * * *', timeZone: 'UTC' },
      command: null,
    });
  });

  it('next run: set for an On schedule spawner, null when Off or for a command spawner', async () => {
    const pid = await newProject();
    const on = await make(pid, sched('Next on'));
    const off = await make(pid, sched('Next off', { enabled: false }));
    const c = await make(pid, cmd('next-cmd'));
    expect(on.stats.nextRunAt).not.toBeNull();
    expect(new Date(on.stats.nextRunAt ?? '').getTime()).toBeGreaterThan(Date.now());
    const rows = await allRules(pid);
    expect(rows.find((r) => r.id === on.id)?.stats.nextRunAt).toBe(on.stats.nextRunAt);
    expect(rows.find((r) => r.id === off.id)?.stats.nextRunAt).toBeNull();
    expect(rows.find((r) => r.id === c.id)?.stats.nextRunAt).toBeNull();
  });

  it('BR-28, BR-29: paused is derived per reason and clears when the cause is fixed', async () => {
    const pid = await newProject();
    const made = await make(pid, sched('Pausable'));
    const c = await make(pid, cmd('pausable-cmd'));
    const pausedOf = async (id: string) => (await allRules(pid)).find((r) => r.id === id)?.paused;
    expect(await pausedOf(made.id)).toBeNull();

    await revokeConnection(pid);
    expect(await pausedOf(made.id)).toEqual({ reason: 'connection' });
    expect(await pausedOf(c.id)).toEqual({ reason: 'connection' });
    expect((await allRules(pid)).find((r) => r.id === made.id)?.stats.nextRunAt).toBeNull();
    await restoreConnection(pid);
    expect(await pausedOf(made.id)).toBeNull();

    // A viewer holds no run:create, so a spawner they own cannot start runs.
    await inviteAndLogin(t, orgId, 'spawner-owner-viewer', 'viewer', { type: 'org' });
    const viewerId = await userIdOf(t, 'spawner-owner-viewer');
    await withOrg(t.db, orgId, (tx) =>
      tx.update(rulesTable).set({ ownerUserId: viewerId }).where(eq(rulesTable.id, made.id)),
    );
    expect(await pausedOf(made.id)).toEqual({ reason: 'owner_cannot_run' });
    expect(await pausedOf(c.id)).toBeNull();
    // BR-30: an admin who can run saves it and becomes the owner; Paused clears.
    const saved = await patch(made.id, { enabled: true });
    expect(expectContract('rules.update', saved)).toMatchObject({ paused: null });
    expect(await pausedOf(made.id)).toBeNull();
  });

  it('BR-30: create and update set the owner to the caller, and another admin edit moves it', async () => {
    const pid = await newProject();
    const aliceId = await userIdOf(t, 'alice');
    const made = await make(pid, sched('Owned'));
    expect((await rowOf(made.id))?.ownerUserId).toBe(aliceId);
    const c = await make(pid, cmd('owned-cmd'));
    expect((await rowOf(c.id))?.ownerUserId).toBe(aliceId);

    const other = await inviteAndLogin(t, orgId, 'spawner-second-admin', 'admin', { type: 'org' });
    const otherId = await userIdOf(t, 'spawner-second-admin');
    expectContract('rules.update', await patch(made.id, { enabled: false }, other));
    expect((await rowOf(made.id))?.ownerUserId).toBe(otherId);
    expectContract('rules.update', await patch(made.id, { enabled: true }));
    expect((await rowOf(made.id))?.ownerUserId).toBe(aliceId);
  });

  it('schedule sync follows the spawner: create, edit, toggle, switch and delete', async () => {
    const pid = await newProject();
    t.temporal.reset();
    const calls = () => t.temporal.calls.map((c) => `${c.kind}:${c.scheduleId}`);

    const off = await make(pid, sched('Sync off', { enabled: false }));
    expect(calls()).toEqual([]);

    const on = await make(pid, sched('Sync on'));
    const id = `spawn-${on.id}`;
    expect(calls()).toEqual([`scheduleCreate:${id}`]);
    const created = t.temporal.callsOfKind('scheduleCreate')[0]?.args[0] as {
      spec: { cronExpressions: string[]; timezone: string };
    };
    expect(created.spec).toEqual({ cronExpressions: ['0 9 * * 1'], timezone: 'Asia/Saigon' });

    t.temporal.reset();
    t.temporal.scheduleCreateError = new ScheduleAlreadyRunning('exists', id);
    expectContract(
      'rules.update',
      await patch(on.id, { trigger: { type: 'schedule', cron: '0 10 * * 1', timeZone: 'UTC' } }),
    );
    expect(calls()).toEqual([`scheduleUpdate:${id}`]);

    t.temporal.reset();
    expectContract('rules.update', await patch(on.id, { enabled: false }));
    expect(calls()).toEqual([`scheduleDelete:${id}`]);
    t.temporal.reset();
    expectContract('rules.update', await patch(on.id, { enabled: true }));
    expect(calls()).toEqual([`scheduleCreate:${id}`]);
    t.temporal.reset();
    expectContract(
      'rules.update',
      await patch(on.id, { trigger: { type: 'command', command: 'sync-cmd', labelFilter: [], target: 'any' } }),
    );
    expect(calls()).toEqual([`scheduleDelete:${id}`]);

    t.temporal.reset();
    expectContract('rules.update', await patch(off.id, { name: 'Sync off renamed' }));
    expect((await make(pid, cmd('sync-cmd-2'))).id).toBeTruthy();
    expect(calls()).toEqual([]);

    const gone = await make(pid, sched('Sync gone'));
    t.temporal.reset();
    const del = await t.app.inject({ method: 'DELETE', url: `/api/rules/${gone.id}`, headers: { cookie: alice } });
    expect(del.statusCode).toBe(204);
    expect(calls()).toEqual([`scheduleDelete:spawn-${gone.id}`]);
  });

  it('a Temporal failure does not fail the save', async () => {
    const pid = await newProject();
    t.temporal.failing = true;
    const res = await create(sched('Failing sync'), pid);
    expect(res.statusCode).toBe(201);
    const made = expectContract('rules.create', res) as RuleDto;
    expect(expectContract('rules.update', await patch(made.id, { enabled: false }))).toMatchObject({ enabled: false });
    expect(await rowOf(made.id)).toMatchObject({ enabled: false });
  });

  it('BR-31: Run now on an Off spawner starts one ticketless manual run owned by the caller', async () => {
    const pid = await newProject();
    const made = await make(pid, sched('Run now off', { enabled: false }));
    const res = await runNow(made.id, alice);
    expect(res.statusCode).toBe(202);
    const { runId } = expectContract('rules.runNow', res) as { runId: string };
    const rows = await runsOf(made.id);
    expect(rows.map((r) => r.id)).toEqual([runId]);
    expect(rows[0]).toMatchObject({
      ownerUserId: await userIdOf(t, 'alice'),
      triggerSource: 'manual',
      triggerType: 'schedule',
      ticketRef: null,
      ruleName: 'Run now off',
    });
    expect(rows[0]?.triggerConfig).toEqual({ cron: '0 9 * * 1', timeZone: 'Asia/Saigon' });
    expect(t.temporal.callsOfKind('start').map((c) => c.workflowId)).toContain(`run-${runId}`);
  });

  it('BR-32: Run now while a run from the spawner is active is 409 with the message', async () => {
    const pid = await newProject();
    const made = await make(pid, sched('Run now busy'));
    expect((await runNow(made.id, alice)).statusCode).toBe(202);
    const again = await runNow(made.id, alice);
    expect(again.statusCode).toBe(409);
    expect((again.json() as { detail: string }).detail).toBe('A run from this spawner is still going.');
    expect(await runsOf(made.id)).toHaveLength(1);
  });

  it('BR-33: Run now while Paused is 409 with the reason and starts nothing', async () => {
    const pid = await newProject();
    const made = await make(pid, sched('Run now paused'));
    await revokeConnection(pid);
    const res = await runNow(made.id, alice);
    expect(res.statusCode).toBe(409);
    expect(errorsOf(res)).toEqual([{ pointer: '/paused/reason', detail: 'connection' }]);
    expect(await runsOf(made.id)).toHaveLength(0);
  });

  it('BR-34: Run now on a command spawner is 422', async () => {
    const c = await make(await newProject(), cmd('run-now-cmd'));
    const res = await runNow(c.id, alice);
    expect(res.statusCode).toBe(422);
    expect(await runsOf(c.id)).toHaveLength(0);
  });

  it('BR-35, BR-36: Run now is 403 for a member and a viewer, 202 for owner and admin, 401 signed out, 404 cross-org and out of project scope', async () => {
    const pid = await newProject();
    const other = await newProject();
    const made = await make(pid, sched('Run now guarded'));
    const viewer = await inviteAndLogin(t, orgId, 'spawner-runnow-viewer', 'viewer', { type: 'org' });
    expect((await runNow(made.id, viewer)).statusCode).toBe(403);
    const member = await inviteAndLogin(t, orgId, 'spawner-runnow-member', 'member', { type: 'org' });
    expect((await runNow(made.id, member)).statusCode).toBe(403);
    expect(await runsOf(made.id)).toHaveLength(0);
    const orgAdmin = await inviteAndLogin(t, orgId, 'spawner-runnow-org-admin', 'admin', { type: 'org' });
    expect((await runNow(made.id, orgAdmin)).statusCode).toBe(202);
    expect((await runNow(made.id)).statusCode).toBe(401);
    expect((await runNow(made.id, bob)).statusCode).toBe(404);
    const admin = await inviteAndLogin(t, orgId, 'spawner-runnow-admin', 'admin', {
      type: 'project',
      projectIds: [other],
    });
    expect((await runNow(made.id, admin)).statusCode).toBe(404);
    expect(await runsOf(made.id)).toHaveLength(1);
    const own = await make(other, sched('Run now own project'), admin);
    expect((await runNow(own.id, admin)).statusCode).toBe(202);
  });

  it('BR-35: a member cannot create, edit, toggle or delete a schedule spawner', async () => {
    const pid = await newProject();
    const made = await make(pid, sched('Member blocked'));
    const member = await inviteAndLogin(t, orgId, 'spawner-blocked-member', 'member', { type: 'org' });
    expect((await create(sched('Member made'), pid, member)).statusCode).toBe(403);
    expect((await patch(made.id, { enabled: false }, member)).statusCode).toBe(403);
    expect(
      (await t.app.inject({ method: 'DELETE', url: `/api/rules/${made.id}`, headers: { cookie: member } })).statusCode,
    ).toBe(403);
    expect((await allRules(pid)).find((r) => r.id === made.id)).toEqual(made);
  });
});

describe('rule runner', () => {
  const runnerRule = (command: string, runnerId?: string | null) => ({
    ...valid,
    trigger: { ...valid.trigger, command },
    ...(runnerId === undefined ? {} : { runnerId }),
  });
  const rename = (runnerId: string, name: string) =>
    t.app.inject({ method: 'PATCH', url: `/api/runners/${runnerId}`, headers: { cookie: alice }, payload: { name } });

  it('BR-19: create and update with a runner of the project return runnerId and runnerName; null keeps Project default', async () => {
    const runner = await createRunner(t, alice, projectId, { name: 'rule-runner-a' });
    const made = expectContract('rules.create', await create(runnerRule('rr-a', runner.id))) as RuleDto;
    expect(made).toMatchObject({ runnerId: runner.id, runnerName: 'rule-runner-a' });
    const plain = expectContract('rules.create', await create(runnerRule('rr-plain'))) as RuleDto;
    expect(plain).toMatchObject({ runnerId: null, runnerName: null });
    const moved = expectContract('rules.update', await patch(plain.id, { runnerId: runner.id }));
    expect(moved).toMatchObject({ runnerId: runner.id, runnerName: 'rule-runner-a' });
    const reset = expectContract('rules.update', await patch(plain.id, { runnerId: null }));
    expect(reset).toMatchObject({ runnerId: null, runnerName: null });
    const kept = expectContract('rules.update', await patch(made.id, { enabled: false }));
    expect(kept).toMatchObject({ runnerId: runner.id });
  });

  it('BR-37: a runner of another project or another org is 422 on /runnerId and creates nothing', async () => {
    const other = (await makeProject(t, alice, await installFake(t, alice))).projectId;
    const foreign = await createRunner(t, alice, other, { name: 'rule-runner-foreign' });
    const bobProject = (await makeProject(t, bob, await installFake(t, bob))).projectId;
    const bobRunner = await createRunner(t, bob, bobProject, { name: 'rule-runner-bob' });
    const before = (await allRules()).length;
    for (const id of [foreign.id, bobRunner.id]) {
      const res = await create(runnerRule('rr-foreign', id));
      expect(res.statusCode).toBe(422);
      expect(errorsOf(res)).toEqual([{ pointer: '/runnerId', detail: 'Runner not found in this project' }]);
    }
    expect((await allRules()).length).toBe(before);
    const own = expectContract('rules.create', await create(runnerRule('rr-foreign-upd'))) as RuleDto;
    const res = await patch(own.id, { runnerId: foreign.id });
    expect(res.statusCode).toBe(422);
    expect(errorsOf(res)).toEqual([{ pointer: '/runnerId', detail: 'Runner not found in this project' }]);
  });

  it('BR-39: a runner deleted since the form opened is 422 on /runnerId', async () => {
    const runner = await createRunner(t, alice, projectId, { name: 'rule-runner-gone' });
    await withOrg(t.db, orgId, (tx) => tx.delete(runners).where(eq(runners.id, runner.id)));
    const res = await create(runnerRule('rr-gone', runner.id));
    expect(res.statusCode).toBe(422);
    expect(errorsOf(res)).toEqual([{ pointer: '/runnerId', detail: 'Runner not found in this project' }]);
  });

  it('BR-41: a rename shows the new runnerName on the rule', async () => {
    const runner = await createRunner(t, alice, projectId, { name: 'rule-runner-old' });
    const made = expectContract('rules.create', await create(runnerRule('rr-rename', runner.id))) as RuleDto;
    expect((await rename(runner.id, 'rule-runner-new')).statusCode).toBe(200);
    const found = (await allRules()).find((r) => r.id === made.id);
    expect(found).toMatchObject({ runnerId: runner.id, runnerName: 'rule-runner-new' });
  });
});
