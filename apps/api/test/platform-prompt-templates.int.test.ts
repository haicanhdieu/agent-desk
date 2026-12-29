import { randomUUID } from 'node:crypto';
import { eq, like } from 'drizzle-orm';
import pg from 'pg';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import {
  DEFAULT_TICKET_PROMPT_TEMPLATE,
  PROMPT_PREVIEW_VALUES,
  templateProblem,
  type PromptPreviewResponse,
  type PromptPurpose,
  type PromptTemplateDto,
} from '@agentdesk/contracts';
import { connections, platformAuditLog, platformPromptTemplates, projects, runs, withOrg } from '@agentdesk/db';
import { FORBIDDEN_DETAIL } from '../src/access/authorize';
import { createTestApp, type TestApp } from './helpers/app';
import { asPlatformAdmin, createOrg, inviteAndLogin } from './helpers/auth';
import { expectContract } from './helpers/contract';

let t: TestApp;
let admin: string;

const TOKENS = '{{ticket_url}} {{repository}} {{user_args}}';
const valid = (tag: string): string => `${tag}: ${TOKENS}`;
const TICKET = 'ticket-execution';
const SCHEDULE = 'schedule-execution';
const scheduled = (tag: string): string => `${tag}: {{repository}}`;
const validFor = (purpose: PromptPurpose, tag: string): string => (purpose === TICKET ? valid(tag) : scheduled(tag));

beforeAll(async () => {
  t = await createTestApp();
  admin = await asPlatformAdmin(t);
});
afterAll(async () => {
  await t.close();
});

// The platform table is shared by every org, so each test starts from an empty one (the owner role may delete).
beforeEach(async () => {
  const owner = new pg.Client({ connectionString: t.pg.ownerUrl });
  await owner.connect();
  try {
    await owner.query('delete from platform_prompt_templates');
    await owner.query(`delete from platform_audit_log where action like 'system_prompt.%'`);
  } finally {
    await owner.end();
  }
});

type Payload = Record<string, unknown>;
const headers = (cookie: string | undefined) => (cookie === undefined ? {} : { cookie });

const list = (cookie: string | undefined, purpose: PromptPurpose = TICKET) =>
  t.app.inject({
    method: 'GET',
    url: `/api/platform/prompt-templates?purpose=${purpose}`,
    headers: headers(cookie),
  });
const create = (cookie: string | undefined, payload: Payload) =>
  t.app.inject({ method: 'POST', url: '/api/platform/prompt-templates', headers: headers(cookie), payload });
const update = (cookie: string | undefined, id: string, payload: Payload) =>
  t.app.inject({ method: 'PUT', url: `/api/platform/prompt-templates/${id}`, headers: headers(cookie), payload });
const remove = (cookie: string | undefined, id: string) =>
  t.app.inject({ method: 'DELETE', url: `/api/platform/prompt-templates/${id}`, headers: headers(cookie) });
const preview = (cookie: string | undefined, payload: Payload) =>
  t.app.inject({ method: 'POST', url: '/api/platform/prompt-previews', headers: headers(cookie), payload });

const createValid = async (template: string, purpose: PromptPurpose = TICKET): Promise<PromptTemplateDto> =>
  expectContract('platformPromptTemplates.create', await create(admin, { purpose, template })) as PromptTemplateDto;
const listItems = async (purpose: PromptPurpose): Promise<PromptTemplateDto[]> =>
  (expectContract('platformPromptTemplates.list', await list(admin, purpose)) as { items: PromptTemplateDto[] }).items;
const storedRows = () => t.db.orm.select().from(platformPromptTemplates).orderBy(platformPromptTemplates.purpose);

const rowCount = async (): Promise<number> => (await t.db.orm.select().from(platformPromptTemplates)).length;
const auditRows = () =>
  t.db.orm.select().from(platformAuditLog).where(like(platformAuditLog.action, 'system_prompt.%'));
const pointers = (res: { json: () => unknown }): string[] =>
  (res.json() as { errors?: { pointer: string }[] }).errors?.map((e) => e.pointer) ?? [];

async function seedProject(orgId: string, name: string): Promise<string> {
  return withOrg(t.db, orgId, async (tx) => {
    const [project] = await tx.insert(projects).values({ orgId, name, repoPath: '' }).returning({ id: projects.id });
    const projectId = project?.id ?? '';
    const [conn] = await tx
      .insert(connections)
      .values({
        orgId,
        provider: 'fake',
        capabilities: { code: true, board: true },
        externalId: randomUUID(),
        accountName: 'dev',
        ownerProjectId: projectId,
      })
      .returning({ id: connections.id });
    await tx
      .update(projects)
      .set({
        repoPath: `dev/${name.toLowerCase()}`,
        boardPath: `dev/${name.toLowerCase()}`,
        codeConnectionId: conn?.id ?? null,
        boardConnectionId: conn?.id ?? null,
      })
      .where(eq(projects.id, projectId));
    return projectId;
  });
}

describe('access', () => {
  it('answers 403 to every non-platform caller on all five routes, reveals no template and writes nothing', async () => {
    const saved = [
      await createValid(valid('top-secret-template-text'), TICKET),
      await createValid(scheduled('top-secret-schedule-text'), SCHEDULE),
    ];
    const before = await storedRows();
    const org = await createOrg(t, 'Prompt Guard', 'prompt-guard');
    const other = await createOrg(t, 'Prompt Guard Other', 'prompt-guard-other');
    const p1 = await seedProject(org.id, 'PG1');
    const cookies = {
      owner: await inviteAndLogin(t, org.id, 'pg-owner', 'owner', { type: 'org' }),
      admin: await inviteAndLogin(t, org.id, 'pg-admin', 'admin', { type: 'org' }),
      projectAdmin: await inviteAndLogin(t, org.id, 'pg-padmin', 'admin', { type: 'project', projectIds: [p1] }),
      member: await inviteAndLogin(t, org.id, 'pg-member', 'member', { type: 'org' }),
      viewer: await inviteAndLogin(t, org.id, 'pg-viewer', 'viewer', { type: 'org' }),
      otherOrgOwner: await inviteAndLogin(t, other.id, 'pg-other-o', 'owner', { type: 'org' }),
    };
    for (const [who, cookie] of Object.entries(cookies)) {
      for (const row of saved) {
        const body = { purpose: row.purpose, template: validFor(row.purpose, 'hacked') };
        const responses = [
          await list(cookie, row.purpose),
          await create(cookie, body),
          await update(cookie, row.id, body),
          await update(cookie, randomUUID(), body),
          await remove(cookie, row.id),
          await remove(cookie, randomUUID()),
          await preview(cookie, body),
        ];
        for (const res of responses) {
          expect(res.statusCode, who).toBe(403);
          expect((res.json() as { detail: string }).detail, who).toBe(FORBIDDEN_DETAIL);
          expect(res.body, who).not.toContain('top-secret');
        }
      }
    }
    expect(await storedRows()).toEqual(before);
    expect(await auditRows()).toHaveLength(2);
  });

  it('answers 401 signed out on all five routes, for both purposes, and keeps both rows (access)', async () => {
    const saved = [
      await createValid(valid('top-secret-template-text'), TICKET),
      await createValid(scheduled('top-secret-schedule-text'), SCHEDULE),
    ];
    const before = await storedRows();
    for (const row of saved) {
      const body = { purpose: row.purpose, template: validFor(row.purpose, 'x') };
      const responses = [
        await list(undefined, row.purpose),
        await create(undefined, body),
        await update(undefined, row.id, body),
        await remove(undefined, row.id),
        await preview(undefined, body),
      ];
      for (const res of responses) {
        expect(res.statusCode).toBe(401);
        expect(res.body).not.toContain('top-secret');
      }
    }
    expect(await storedRows()).toEqual(before);
  });
});

describe('platform admin', () => {
  it('lists empty, then one item after the first save', async () => {
    const empty = expectContract('platformPromptTemplates.list', await list(admin)) as {
      items: unknown[];
      total: number;
    };
    expect(empty.items).toEqual([]);
    expect(empty.total).toBe(0);

    const saved = await createValid(valid('first'));
    const page = expectContract('platformPromptTemplates.list', await list(admin)) as {
      items: PromptTemplateDto[];
      total: number;
    };
    expect(page.total).toBe(1);
    expect(page.items[0]).toMatchObject({ id: saved.id, purpose: 'ticket-execution', template: valid('first') });
  });

  it('creates with 201, updates with 200 and removes with 204', async () => {
    const res = await create(admin, { purpose: 'ticket-execution', template: valid('one') });
    expect(res.statusCode).toBe(201);
    const saved = expectContract('platformPromptTemplates.create', res) as PromptTemplateDto;

    const put = await update(admin, saved.id, { template: valid('two') });
    expect(put.statusCode).toBe(200);
    const updated = expectContract('platformPromptTemplates.update', put) as PromptTemplateDto;
    expect(updated).toMatchObject({ id: saved.id, template: valid('two') });

    const del = await remove(admin, saved.id);
    expect(del.statusCode).toBe(204);
    expect(del.body).toBe('');
    expect(await rowCount()).toBe(0);
  });

  it('accepts 8000 characters and refuses 8001 with a /template pointer', async () => {
    const pad = (n: number) => `${TOKENS}${'x'.repeat(n - TOKENS.length)}`;
    expect((await create(admin, { purpose: 'ticket-execution', template: pad(8000) })).statusCode).toBe(201);
    const tooLong = await update(admin, (await t.db.orm.select().from(platformPromptTemplates))[0]?.id ?? '', {
      template: pad(8001),
    });
    expect(tooLong.statusCode).toBe(400);
    expect(pointers(tooLong)).toContain('/template');
  });

  it('answers 400 with a /template pointer for missing placeholders and blank text, saving nothing', async () => {
    const missing = await create(admin, { purpose: 'ticket-execution', template: 'no placeholders here' });
    expect(missing.statusCode).toBe(400);
    expect(pointers(missing)).toContain('/template');
    expect(missing.body).toContain('{{ticket_url}}');
    const blank = await create(admin, { purpose: 'ticket-execution', template: '   ' });
    expect(blank.statusCode).toBe(400);
    expect(pointers(blank)).toContain('/template');
    expect(await rowCount()).toBe(0);
    expect(await auditRows()).toHaveLength(0);
  });

  it('answers 409 to a second POST for the same purpose and keeps the first text', async () => {
    await createValid(valid('first'));
    const second = await create(admin, { purpose: 'ticket-execution', template: valid('second') });
    expect(second.statusCode).toBe(409);
    const rows = await t.db.orm.select().from(platformPromptTemplates);
    expect(rows.map((r) => r.template)).toEqual([valid('first')]);
  });

  it('gives one 201 and one 409 to two concurrent POSTs', async () => {
    const [a, b] = await Promise.all([
      create(admin, { purpose: 'ticket-execution', template: valid('a') }),
      create(admin, { purpose: 'ticket-execution', template: valid('b') }),
    ]);
    expect([a.statusCode, b.statusCode].sort()).toEqual([201, 409]);
    expect(await rowCount()).toBe(1);
    expect(await auditRows()).toHaveLength(1);
  });

  it('answers 404 to PUT and DELETE of an unknown id, and to a second DELETE', async () => {
    const unknown = randomUUID();
    expect((await update(admin, unknown, { template: valid('x') })).statusCode).toBe(404);
    expect((await remove(admin, unknown)).statusCode).toBe(404);

    const saved = await createValid(valid('x'));
    expect((await remove(admin, saved.id)).statusCode).toBe(204);
    expect((await remove(admin, saved.id)).statusCode).toBe(404);
  });
});

describe('two prompts', () => {
  it.each([
    [SCHEDULE, TICKET],
    [TICKET, SCHEDULE],
  ] as const)('are independent: updating and removing the %s row leaves the %s row', async (changed, kept) => {
    const target = await createValid(validFor(changed, 'changed'), changed);
    const other = await createValid(validFor(kept, 'kept'), kept);

    expect((await update(admin, target.id, { template: validFor(changed, 'changed again') })).statusCode).toBe(200);
    expect(await listItems(kept)).toEqual([other]);
    expect((await remove(admin, target.id)).statusCode).toBe(204);
    expect(await listItems(kept)).toEqual([other]);
    expect(await listItems(changed)).toEqual([]);
  });

  it('list filters by purpose', async () => {
    const ticket = await createValid(valid('t'), TICKET);
    const schedule = await createValid(scheduled('s'), SCHEDULE);
    expect(await listItems(TICKET)).toEqual([ticket]);
    expect(await listItems(SCHEDULE)).toEqual([schedule]);
    const all = await t.app.inject({ method: 'GET', url: '/api/platform/prompt-templates', headers: headers(admin) });
    expect((expectContract('platformPromptTemplates.list', all) as { total: number }).total).toBe(2);
  });
});

describe('schedule prompt', () => {
  it.each([
    ['blank', '   '],
    ['8001 characters', `{{repository}}${'x'.repeat(7987)}`],
    ['no repository', 'Run the schedule.'],
    ['a ticket URL', '{{repository}} {{ticket_url}}'],
    ['user arguments', '{{repository}} {{user_args}}'],
    ['both ticket placeholders', '{{repository}} {{ticket_url}} {{user_args}}'],
  ])('schedule: %s is refused the same way on POST, PUT and preview, saving nothing', async (_name, template) => {
    const detail = templateProblem(SCHEDULE, template);
    expect(detail).toBeDefined();
    const refused = async (res: { statusCode: number; json: () => unknown }) => {
      expect(res.statusCode).toBe(400);
      expect((res.json() as { errors: unknown }).errors).toEqual([{ pointer: '/template', detail }]);
    };

    await refused(await create(admin, { purpose: SCHEDULE, template }));
    expect(await rowCount()).toBe(0);
    expect(await auditRows()).toHaveLength(0);

    const saved = await createValid(scheduled('kept'), SCHEDULE);
    const before = await storedRows();
    await refused(await update(admin, saved.id, { template }));
    await refused(await preview(admin, { purpose: SCHEDULE, template }));
    expect(await storedRows()).toEqual(before);
    expect(await auditRows()).toHaveLength(1);
  });

  it("PUT checks the row's own purpose", async () => {
    const ticket = await createValid(valid('t'), TICKET);
    const schedule = await createValid(scheduled('s'), SCHEDULE);
    const before = await storedRows();
    for (const [id, template] of [
      [ticket.id, '{{repository}}'],
      [schedule.id, TOKENS],
    ] as const) {
      const res = await update(admin, id, { template });
      expect(res.statusCode).toBe(400);
      expect(pointers(res)).toEqual(['/template']);
    }
    expect(await storedRows()).toEqual(before);
  });

  it('PUT of an unknown id is 404 even with missing placeholders', async () => {
    expect((await update(admin, randomUUID(), { template: 'nothing' })).statusCode).toBe(404);
  });

  it('schedule: 8000 characters and an unknown placeholder are accepted', async () => {
    const long = `{{repository}} {{branch}}${'x'.repeat(8000 - '{{repository}} {{branch}}'.length)}`;
    const saved = await createValid(long, SCHEDULE);
    expect(saved.template).toBe(long);
    expect((await update(admin, saved.id, { template: '{{repository}} {{branch}}' })).statusCode).toBe(200);
  });

  it('schedule: preview fills the sample repository and saves nothing', async () => {
    const res = await preview(admin, { purpose: SCHEDULE, template: 'Scheduled in {{repository}}.' });
    expect(res.statusCode).toBe(200);
    const out = expectContract('platformPromptPreviews.create', res) as PromptPreviewResponse;
    expect(out.text).toBe(`Scheduled in ${PROMPT_PREVIEW_VALUES.repository}.`);
    expect(await rowCount()).toBe(0);
    expect(await auditRows()).toHaveLength(0);
  });

  it('preview without a purpose is the ticket prompt, so an unknown id or older tab keeps working', async () => {
    expect((await preview(admin, { template: TOKENS })).statusCode).toBe(200);
    expect((await preview(admin, { template: '{{repository}}' })).statusCode).toBe(400);
  });
});

describe('preview', () => {
  it('renders the sample values, stores nothing and starts no run', async () => {
    const runsBefore = (await t.db.orm.select().from(runs)).length;
    const res = await preview(admin, { template: 'Work on {{ticket_url}} in {{repository}}: {{user_args}}' });
    expect(res.statusCode).toBe(200);
    const out = expectContract('platformPromptPreviews.create', res) as PromptPreviewResponse;
    expect(out.text).toBe(
      `Work on ${PROMPT_PREVIEW_VALUES.ticketUrl} in ${PROMPT_PREVIEW_VALUES.repository}: ${PROMPT_PREVIEW_VALUES.userArgs}`,
    );
    expect(await rowCount()).toBe(0);
    expect(await auditRows()).toHaveLength(0);
    expect((await t.db.orm.select().from(runs)).length).toBe(runsBefore);
  });

  it('renders the built-in default without leaving a placeholder behind', async () => {
    const res = await preview(admin, { template: DEFAULT_TICKET_PROMPT_TEMPLATE });
    const out = expectContract('platformPromptPreviews.create', res) as PromptPreviewResponse;
    expect(out.text).not.toContain('{{');
    expect(out.text).toContain(PROMPT_PREVIEW_VALUES.repository);
  });

  it('answers the same 400 as a save for an invalid template', async () => {
    const res = await preview(admin, { template: 'nothing' });
    expect(res.statusCode).toBe(400);
    expect(pointers(res)).toContain('/template');
  });
});

describe('audit', () => {
  it('records action and length only, never the template body', async () => {
    const body = valid('audited-body-text');
    const saved = await createValid(body);
    const rows = await auditRows();
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({
      action: 'system_prompt.updated',
      targetType: 'prompt_template',
      targetId: saved.id,
    });
    expect(rows[0]?.payload).toEqual({ action: 'updated', purpose: TICKET, length: body.length });
    expect(JSON.stringify(rows[0])).not.toContain('audited-body-text');
  });

  it('audits two saves, the last write wins, and audits the restore', async () => {
    const saved = await createValid(valid('v1'));
    const second = valid('v2-longer');
    expect((await update(admin, saved.id, { template: second })).statusCode).toBe(200);
    const stored = await t.db.orm
      .select()
      .from(platformPromptTemplates)
      .where(eq(platformPromptTemplates.id, saved.id));
    expect(stored[0]?.template).toBe(second);

    expect((await remove(admin, saved.id)).statusCode).toBe(204);
    const rows = await auditRows();
    expect(rows.map((r) => r.action).sort()).toEqual([
      'system_prompt.restored',
      'system_prompt.updated',
      'system_prompt.updated',
    ]);
    const lengths = rows.map((r) => (r.payload as { length: number }).length).sort((a, b) => a - b);
    expect(lengths).toEqual([valid('v1').length, second.length, second.length].sort((a, b) => a - b));
    for (const r of rows) {
      expect(r.targetId).toBe(saved.id);
      expect(JSON.stringify(r.payload)).not.toContain('v2-longer');
    }
  });

  it('audit names the schedule prompt on save and restore, never its text', async () => {
    const saved = await createValid(scheduled('audited-schedule-text'), SCHEDULE);
    const next = scheduled('audited-schedule-text-two');
    expect((await update(admin, saved.id, { template: next })).statusCode).toBe(200);
    expect((await remove(admin, saved.id)).statusCode).toBe(204);

    const rows = await t.db.orm
      .select()
      .from(platformAuditLog)
      .where(like(platformAuditLog.action, 'system_prompt.%'))
      .orderBy(platformAuditLog.createdAt);
    expect(rows.map((r) => r.payload)).toEqual([
      { action: 'updated', purpose: SCHEDULE, length: saved.template.length },
      { action: 'updated', purpose: SCHEDULE, length: next.length },
      { action: 'restored', purpose: SCHEDULE, length: next.length },
    ]);
    expect(JSON.stringify(rows)).not.toContain('audited-schedule-text');
  });
});
