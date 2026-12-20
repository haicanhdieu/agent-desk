import { randomBytes } from 'node:crypto';
import { expect, test, type Locator, type Page } from '@playwright/test';
import {
  AgentDto,
  AuditEntryDto,
  ProjectDto,
  RuleDto,
  SetupScriptDto,
  SetupTestDto,
  pageOf,
} from '@agentdesk/contracts';
import { API, ok } from './helpers';
import { buildCast, disposeCast, disposeSecondOrg, secondOrg, type Actor, type Cast } from './rbac-cast';
import { auditUrl, projectAuditApi, projectMembersApi } from './project-admin';

/*
 * Local end-to-end for P1's Audit log entries (ADR-0104: BR-16, BR-17, BR-18, BR-19, BR-25). A is the
 * admin of P1 only, B the member of P1 and P2, C the member of P1, D the org admin, O the owner; RB is B's run on P1
 * (`buildCast`). Every case runs in a fresh org. The changes of a case are made over the API as the person the case
 * names (their own browser context's cookie, through the real guard); what the case reads is the Audit log page in the
 * browser, and the audit API for what a page cannot show (the whole entry list, the absence of a secret value).
 * Dev-login people are named after their handle, so a person's name in an entry is their handle.
 *
 * What an entry shows (`toAuditRow`, `describeAction`, `AuditRow`): every entry reads as a sentence, never a raw key.
 * The `METHOD route-key` rows the interceptor writes for settings, agent, rules, skills, setup and run actions read as
 * the actor and what they did ("alice updated a project"); `PHRASE` lists each. Those rows are tagged with a project
 * and a route target. The project, credential and run entries name their target ("alice updated project Harbor");
 * `NAMED_PHRASE` lists those, and the others name none. An entry with recorded old and new values adds a "Show changes"
 * toggle after the sentence; TC-18.9 opens it.
 *
 * TC-18.7 (an environment entry with a secret value) is deferred to #176: environment entries need that feature.
 * Rows written in one transaction can share a timestamp, so no case asserts an order among them; TC-16.4 compares two
 * requests made one after the other.
 */

test.describe.configure({ timeout: 300_000 });

test.beforeAll(async ({ request }) => {
  const ready = await request.get(`${API}/readyz`).catch(() => null);
  expect(ready?.ok(), `${API}/readyz is not ready: start the stack with \`pnpm dev\` at the repo root`).toBe(true);
});

let cast: Cast;
/** The cast to dispose: unset until a build succeeded, and again after its disposal, so a failed build never disposes a stale one. */
let built: Cast | undefined;

test.beforeEach(async ({ browser }) => {
  built = undefined;
  built = await buildCast(browser);
  cast = built;
});

test.afterEach(async () => {
  const done = built;
  built = undefined;
  if (done) await disposeCast(done);
});

/** Cleanup that never masks the failure of the test it runs after. */
async function quietly(action: () => Promise<unknown>): Promise<void> {
  await action().catch(() => null);
}

const hex = (): string => randomBytes(3).toString('hex');

/** Deletes P1's rules whose command `matches`, as the owner; never throws, so it never masks a test failure. */
async function removeRules(o: Actor, projectId: string, matches: (command: string) => boolean): Promise<void> {
  await quietly(async () => {
    const rules = pageOf(RuleDto).parse(
      await ok(await o.api.get(`/api/projects/${projectId}/rules?pageSize=100`), 200, 'rules'),
    ).items;
    for (const r of rules.filter((x) => matches(x.name))) await quietly(() => o.api.delete(`/api/rules/${r.id}`));
  });
}

/** The exact text of a cell (whitespace is normalised by the matcher). */
const exact = (text: string): RegExp => new RegExp(`^${text.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}$`);

const WHO = 'td:nth-child(2)';
const WHAT = 'td:nth-child(3)';

const heading = (page: Page): Locator => page.getByRole('heading', { level: 1, name: 'Audit log' });
const forbidden = (page: Page): Locator => page.getByRole('heading', { name: "You don't have access" });

/** The audit rows of `who` whose What cell reads exactly `what`, plus the "Show changes" toggle when values were recorded. */
function entries(page: Page, who: string, what: string): Locator {
  return page
    .locator('tbody tr')
    .filter({ has: page.locator(WHO, { hasText: exact(who) }) })
    .filter({ has: page.locator(WHAT, { hasText: sentenceCell(what) }) });
}

/** What the log says for each request key the interceptor writes: the sentence after the actor's name. */
const PHRASE: Record<string, string> = {
  'PATCH projects.update': 'updated a project',
  'PUT agents.put': 'updated an agent',
  'PUT agents.putCredential': 'updated a credential',
  'POST rules.create': 'created a spawner',
  'PUT skills.put': 'updated a skill',
  'PUT setupScript.put': 'updated a setup script',
  'POST setupTests.create': 'created a setup test',
  'POST runs.cancel': 'cancelled a run',
};

/**
 * The same actions when the entry's target is named (issue 397): a project, a credential's agent and a run have a
 * label, so the sentence names them ("alice updated project Harbor"). The rules, agent, skill and setup routes carry the
 * project id as their target and name nothing.
 */
const NAMED_PHRASE: Record<string, string> = {
  'PATCH projects.update': 'updated project',
  'PUT agents.putCredential': 'updated credential',
  'POST runs.cancel': 'cancelled run',
};

/**
 * A project's setup script and setup tests are written to its default runner, so the log names that runner
 * ("alice updated the setup script on runner Default", #550): the sentence after the actor's name, then the runner's name.
 */
const RUNNER_PHRASE: Record<string, string> = {
  'PUT setupScript.put': 'updated the setup script on runner',
  'POST setupTests.create': 'started a setup test on runner',
};

const escaped = (text: string): string => text.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');

/** The exact sentence of `who` for the request `key` when its target is not named, for example "alice updated an agent". */
function sentenceOf(who: string, key: string): string {
  const phrase = PHRASE[key];
  if (phrase === undefined) throw new Error(`no sentence is known for ${key}`);
  return `${who} ${phrase}`;
}

/** The pattern (no anchors) of the sentence of `who` for `key`: the plain phrase, or the named phrase and the name. */
function sentencePattern(who: string, key: string): string {
  const named = NAMED_PHRASE[key];
  const plain = escaped(sentenceOf(who, key));
  const onRunner = RUNNER_PHRASE[key];
  if (onRunner !== undefined) return `(?:${plain}|${escaped(`${who} ${onRunner}`)} \\S.*?)`;
  return named === undefined ? plain : `(?:${plain}|${escaped(`${who} ${named}`)} \\S.*?)`;
}

/** The exact text of a What cell that reads `sentence`, with the "Show changes" toggle an entry with recorded values adds. */
const sentenceCell = (sentence: string): RegExp => new RegExp(`^${escaped(sentence)}\\s*(Show changes)?$`);

/** The What cell of `who`'s entry for `key`, in either form, with the toggle an entry with recorded values adds. */
const requestCell = (who: string, key: string): RegExp =>
  new RegExp(`^${sentencePattern(who, key)}\\s*(Show changes)?$`);

/** The audit rows of `who` for the request `key`: the sentence of that action, never the raw key. */
function requestEntries(page: Page, who: string, key: string): Locator {
  return page
    .locator('tbody tr')
    .filter({ has: page.locator(WHO, { hasText: exact(who) }) })
    .filter({ has: page.locator(WHAT, { hasText: requestCell(who, key) }) });
}

async function openLog(page: Page, url: string): Promise<void> {
  await page.goto(url);
  await expect(heading(page)).toBeVisible();
  await expect(page.locator('tbody tr').first()).toBeVisible();
}

/** The What texts of the shown rows, in screen order. */
async function whatTexts(page: Page): Promise<string[]> {
  return (await page.locator(`tbody tr ${WHAT}`).allInnerTexts()).map((t) => t.replace(/\s+/g, ' ').trim());
}

/** P1's whole audit list as `who` reads it over the API (exactly 200). */
async function projectEntries(who: Actor, projectId: string): Promise<AuditEntryDto[]> {
  return pageOf(AuditEntryDto).parse(await ok(await projectAuditApi(who, projectId), 200, 'project audit')).items;
}

/** The org's whole audit list as `who` reads it over the API. */
async function orgEntries(who: Actor, orgId: string): Promise<AuditEntryDto[]> {
  return pageOf(AuditEntryDto).parse(
    await ok(await who.api.get(`/api/orgs/${orgId}/audit?pageSize=100`), 200, 'org audit'),
  ).items;
}

const patchProject = (who: Actor, projectId: string, data: object, what: string): Promise<unknown> =>
  who.api.patch(`/api/projects/${projectId}`, { data }).then((res) => ok(res, 200, what));

/** What every credential `buildCast` stores starts with. */
const CREDENTIAL_PREFIX = 'sk-ant-e2e-';

const POLLING = { triggerMode: 'polling', pollIntervalSeconds: 1800 };

const ruleBody = (command: string) => ({
  trigger: { type: 'command', command, labelFilter: [], target: 'any' },
  enabled: true,
  kind: 'prompt',
  prompt: 'Answer in two words.',
});

const skillBody = (name: string): string => `---\nname: ${name}\ndescription: Project audit check.\n---\n\n# ${name}\n`;

/** The project audit after the cast's own entries: the entries of `who` (by name) with `action`. */
const byActor = (all: AuditEntryDto[], who: Actor, action: string): AuditEntryDto[] =>
  all.filter((e) => e.actor?.userId === who.userId && e.action === action);

test.describe('BR-16: P1 Audit log, newest first', () => {
  /** A changes P1's trigger mode, then creates a rule: two requests, one after the other. */
  async function twoChanges(): Promise<void> {
    const { a, p1 } = cast;
    await patchProject(a, p1, POLLING, 'projects.update as A');
    const rule = await a.api.post(`/api/projects/${p1}/rules`, { data: ruleBody(`audit-a-${hex()}`) });
    RuleDto.parse(await ok(rule, 201, 'rules.create as A'));
  }

  /** On the open log: both of A's entries show, the rule entry above the trigger-mode entry. */
  async function expectBothNewestFirst(page: Page): Promise<void> {
    const { a } = cast;
    const trigger = requestEntries(page, a.handle, 'PATCH projects.update');
    const rule = requestEntries(page, a.handle, 'POST rules.create');
    await expect(trigger).toHaveCount(1);
    await expect(rule).toHaveCount(1);
    const rows = page.locator('tbody tr');
    const triggerPattern = sentencePattern(a.handle, 'PATCH projects.update');
    const rulePattern = sentencePattern(a.handle, 'POST rules.create');
    const triggerAt = await rows.evaluateAll(
      (trs, pattern) => trs.findIndex((tr) => new RegExp(pattern).test(tr.textContent ?? '')),
      triggerPattern,
    );
    const ruleAt = await rows.evaluateAll(
      (trs, pattern) => trs.findIndex((tr) => new RegExp(pattern).test(tr.textContent ?? '')),
      rulePattern,
    );
    expect(triggerAt, 'the trigger-mode entry is listed').toBeGreaterThanOrEqual(0);
    expect(ruleAt, 'the rule entry is listed').toBeGreaterThanOrEqual(0);
    expect(ruleAt, 'newest first: the rule entry is above the trigger-mode entry').toBeLessThan(triggerAt);
  }

  test('TC-16.4: A changed the trigger mode, then added a rule; A opens P1 Audit log and both entries show, the rule entry above', async () => {
    const { a, o, p1 } = cast;
    await twoChanges();
    try {
      await openLog(a.page, auditUrl(cast, p1));
      await expectBothNewestFirst(a.page);
    } finally {
      await removeRules(o, p1, (command) => command.startsWith('audit-a-'));
    }
  });

  test('TC-16.5: O opens P1 Audit log and the same two entries of A show, the rule entry above', async () => {
    const { o, p1 } = cast;
    await twoChanges();
    await openLog(o.page, auditUrl(cast, p1));
    await expectBothNewestFirst(o.page);
  });
});

test.describe('BR-17: member changes are audited', () => {
  test('TC-17.1: A adds D to P1 as Member; P1 Audit shows the sentence, the org Audit log shows the assignment.granted entry', async () => {
    const { a, d, o, p1, roleIds } = cast;
    const added = await projectMembersApi(a, p1).add(d.userId, roleIds.member);
    expect(added.status(), `A adds D to P1: ${await added.text()}`).toBe(201);

    await openLog(a.page, auditUrl(cast, p1));
    await expect(entries(a.page, a.handle, `${a.handle} added ${d.handle} to this project as Member`)).toHaveCount(1);

    await openLog(o.page, `/o/${cast.slug}/settings/audit`);
    // The org Audit log words assignment.granted as a sentence about the person, never as the raw key.
    const orgRow = o.page
      .locator('tbody tr')
      .filter({ has: o.page.locator(WHO, { hasText: exact(a.handle) }) })
      .filter({ has: o.page.locator(WHAT, { hasText: sentenceCell(`${a.handle} granted a role to ${d.handle}`) }) });
    await expect(orgRow).toHaveCount(1);
    await expect(orgRow.locator('.mono')).toHaveCount(0);
    await expect(o.page.getByText('assignment.granted')).toHaveCount(0);
  });

  test('TC-17.2: A changes C from Member to Viewer; P1 Audit shows the sentence, the org Audit log an entry with A, C and both roles', async () => {
    const { a, c, o, p1, roleIds } = cast;
    const changed = await projectMembersApi(a, p1).setRole(c.userId, roleIds.viewer);
    expect(changed.status(), `A changes C to Viewer: ${await changed.text()}`).toBe(200);
    const sentence = `${a.handle} changed ${c.handle}'s project role from Member to Viewer`;

    await openLog(a.page, auditUrl(cast, p1));
    await expect(entries(a.page, a.handle, sentence)).toHaveCount(1);

    await openLog(o.page, `/o/${cast.slug}/settings/audit`);
    const orgRow = entries(o.page, a.handle, sentence);
    await expect(orgRow).toHaveCount(1);
    await expect(orgRow.locator(WHAT).locator('b')).toHaveText([a.handle, c.handle]);
  });

  test('TC-17.3: A removes C from P1; P1 Audit shows the sentence with the role C had, the org Audit log an entry with A and C', async () => {
    const { a, c, o, p1 } = cast;
    const removed = await projectMembersApi(a, p1).remove(c.userId);
    expect(removed.status(), `A removes C from P1: ${await removed.text()}`).toBe(204);
    const sentence = `${a.handle} removed ${c.handle} from this project (was Member)`;

    await openLog(a.page, auditUrl(cast, p1));
    await expect(entries(a.page, a.handle, sentence)).toHaveCount(1);

    await openLog(o.page, `/o/${cast.slug}/settings/audit`);
    const orgRow = entries(o.page, a.handle, sentence);
    await expect(orgRow).toHaveCount(1);
    await expect(orgRow.locator(WHAT).locator('b')).toHaveText([a.handle, c.handle]);
  });
});

test.describe('BR-18: project changes are audited', () => {
  /**
   * On P1's open log: `count` entries of A for the request `key` show, each with A as actor and the What cell reading
   * only A's sentence for that action (naming its target only where `NAMED_PHRASE` says so), with no raw key anywhere on the page.
   */
  async function expectEntry(page: Page, key: string, count = 1): Promise<void> {
    const rows = requestEntries(page, cast.a.handle, key);
    await expect(rows).toHaveCount(count);
    for (let n = 0; n < count; n++) {
      await expect(rows.nth(n).locator(WHO)).toHaveText(cast.a.handle);
      await expect(rows.nth(n).locator(WHAT)).toHaveText(requestCell(cast.a.handle, key));
      await expect(rows.nth(n).locator(`${WHAT} .mono`)).toHaveCount(0);
    }
    await expect(page.getByText(key)).toHaveCount(0);
    // No secret value appears: the cast set P1's agent credential to `sk-ant-e2e-<hex>` (`buildCast`), so any leak of a
    // stored value into the page or the audit list shows as that prefix. The entries are on the page, so this reads a loaded log.
    await expect(page.locator('body')).not.toContainText(CREDENTIAL_PREFIX);
    expect(await page.content(), 'the page markup').not.toContain(CREDENTIAL_PREFIX);
    expect(JSON.stringify(await projectEntries(cast.a, cast.p1)), 'P1 audit API').not.toContain(CREDENTIAL_PREFIX);
  }

  // TC-18.1 to TC-18.6 make their changes over the API as A, through the real guard: the screens that save them are
  // driven by BR-22's cases (rbac-project-admin-desk.spec.ts). The Agent & settings screen sends one `PATCH projects.update`
  // per save: the trigger-mode save (`useSaveTrigger`: triggerMode, with pollIntervalSeconds when polling, one request per
  // pick) and the limits save (`useSaveLimits`: the run limits as one PATCH, the agent times as one `PUT agents.put`).
  // So the case sends one PATCH per change below, and each shows as its own entry.
  test('TC-18.1: A changes the trigger mode, name, poll interval and a limit of P1; each change shows as a PATCH projects.update entry by A', async () => {
    const { a, p1 } = cast;
    await patchProject(a, p1, POLLING, 'trigger mode');
    await patchProject(a, p1, { name: `Audit ${hex()}` }, 'name');
    await patchProject(a, p1, { pollIntervalSeconds: 900 }, 'poll interval');
    await patchProject(a, p1, { maxRunsPerTicket: 4 }, 'a limit');
    // The owner's own PATCH of the cast is another actor's; A made these four.
    await openLog(a.page, auditUrl(cast, p1));
    await expectEntry(a.page, 'PATCH projects.update', 4);
  });

  test('TC-18.2: A changes the agent configuration of P1; the PUT agents.put entry shows', async () => {
    const { a, o, p1 } = cast;
    const agent = AgentDto.parse(await ok(await o.api.get(`/api/projects/${p1}/agent`), 200, 'agent'));
    await ok(
      await a.api.put(`/api/projects/${p1}/agent`, {
        data: { model: agent.model, timeoutSeconds: agent.timeoutSeconds + 60 },
      }),
      200,
      'agents.put as A',
    );
    await openLog(a.page, auditUrl(cast, p1));
    await expectEntry(a.page, 'PUT agents.put');
  });

  test('TC-18.3: A sets the agent credential to a known value; the PUT agents.putCredential entry shows and the value is nowhere', async () => {
    const { a, o, p1 } = cast;
    const value = `sk-ant-e2e-audit-${randomBytes(12).toString('hex')}`;
    const agent = AgentDto.parse(await ok(await o.api.get(`/api/projects/${p1}/agent`), 200, 'agent'));
    await ok(
      await a.api.put(`/api/agents/${agent.id}/credential`, { data: { type: 'api_key', value } }),
      200,
      'agents.putCredential as A',
    );
    await openLog(a.page, auditUrl(cast, p1));
    await expectEntry(a.page, 'PUT agents.putCredential');
    // The entry is on the page, so the absence below is read from a loaded log.
    await expect(a.page.locator('body')).not.toContainText(value);
    expect(await a.page.content(), 'the page markup').not.toContain(value);
    expect(JSON.stringify(await projectEntries(a, p1)), 'P1 audit API').not.toContain(value);
    expect(JSON.stringify(await orgEntries(o, cast.orgId)), 'org audit API').not.toContain(value);
  });

  test('TC-18.4: A creates a spawner on P1; the POST rules.create entry shows', async () => {
    const { a, o, p1 } = cast;
    const command = `audit-r-${hex()}`;
    try {
      RuleDto.parse(
        await ok(await a.api.post(`/api/projects/${p1}/rules`, { data: ruleBody(command) }), 201, 'rules.create as A'),
      );
      await openLog(a.page, auditUrl(cast, p1));
      await expectEntry(a.page, 'POST rules.create');
    } finally {
      await removeRules(o, p1, (c) => c === command);
    }
  });

  test('TC-18.5: A adds a skill to P1; the PUT skills.put entry shows', async () => {
    const { a, o, p1 } = cast;
    const skill = `audit-s-${hex()}`;
    try {
      await ok(
        await a.api.put(`/api/projects/${p1}/skills/${skill}`, {
          data: { body: skillBody(skill), message: `add ${skill}` },
        }),
        200,
        'skills.put as A',
      );
      await openLog(a.page, auditUrl(cast, p1));
      await expectEntry(a.page, 'PUT skills.put');
    } finally {
      await quietly(() => o.api.delete(`/api/projects/${p1}/skills/${skill}?message=cleanup`));
    }
  });

  test('TC-18.6: A changes the setup script of P1 and starts a setup test; both entries show', async () => {
    const { a, o, p1 } = cast;
    const script = `#!/usr/bin/env bash\necho audit-${hex()}\n`;
    try {
      const before = SetupScriptDto.nullable().parse(
        await ok(await a.api.get(`/api/projects/${p1}/setup-script`), 200, 'setupScript.get'),
      );
      await ok(
        await a.api.put(`/api/projects/${p1}/setup-script`, {
          data: { body: script, baseVersion: before?.version ?? null },
        }),
        200,
        'setupScript.put as A',
      );
      const started = await a.api.post(`/api/projects/${p1}/setup-tests`, { data: { script } });
      expect(started.ok(), `setupTests.create as A: ${started.status()} ${await started.text()}`).toBe(true);

      await openLog(a.page, auditUrl(cast, p1));
      await expectEntry(a.page, 'PUT setupScript.put');
      await expectEntry(a.page, 'POST setupTests.create');
    } finally {
      // The test's id is only known once the answer is parsed: end whatever the project's latest setup test is.
      await quietly(async () => {
        const latest = SetupTestDto.nullable().parse(
          await ok(await o.api.get(`/api/projects/${p1}/setup-tests/latest`), 200, 'latest'),
        );
        if (latest) await o.api.post(`/api/setup-tests/${latest.id}/end`);
      });
    }
  });

  // TC-18.7 (an environment entry with a secret value) is deferred to #176: environment entries need that feature.

  test('TC-18.8: A cancels RB on P1; the POST runs.cancel entry shows', async () => {
    const { a, rb } = cast;
    const cancelled = await a.api.post(`/api/runs/${rb}/cancel`);
    expect(cancelled.ok(), `runs.cancel as A: ${cancelled.status()} ${await cancelled.text()}`).toBe(true);
    await openLog(a.page, auditUrl(cast, cast.p1));
    await expectEntry(a.page, 'POST runs.cancel');
    // the run is a labelled target: the sentence names it ("A cancelled run #12"), not just "cancelled a run"
    await expect(
      a.page.locator('tbody tr').filter({ has: a.page.locator(WHAT, { hasText: /cancelled run #\d+/ }) }),
    ).toHaveCount(1);
  });

  test('TC-18.9: A renames P1 and changes a limit; the entry names the project and its Show changes table has the old and new values, in the P1 and the org logs', async () => {
    const { a, o, p1 } = cast;
    const project = ProjectDto.parse(await ok(await o.api.get(`/api/projects/${p1}`), 200, 'P1'));
    const before = project.name;
    const oldLimit = project.maxRunsPerTicket;
    const renamed = `Audit ${hex()}`;
    await patchProject(a, p1, { name: renamed, maxRunsPerTicket: 7 }, 'name and a limit as A');

    /** The entry's table on `page`: the sentence names the project, and the toggle opens Field / Old value / New value. */
    const expectTable = async (page: Page, url: string): Promise<void> => {
      await openLog(page, url);
      // Located by the sentence alone: once the table opens, the cell holds its text too.
      const row = page.locator('tbody tr').filter({ hasText: `${a.handle} updated project ${renamed}` });
      await expect(row).toHaveCount(1);
      await row.getByRole('button', { name: /^Show changes/ }).click();
      const table = row.getByRole('table', { name: 'Changes' });
      await expect(table.getByRole('columnheader')).toHaveText(['Field', 'Old value', 'New value']);
      await expect(table.locator('tbody tr').filter({ hasText: 'Name' })).toHaveText(
        new RegExp(`Name\\s*${escaped(before)}\\s*${escaped(renamed)}`),
      );
      await expect(table.locator('tbody tr').filter({ hasText: 'Max runs per ticket' })).toHaveText(
        new RegExp(`Max runs per ticket\\s*${oldLimit}\\s*7$`),
      );
    };
    await expectTable(a.page, auditUrl(cast, p1));
    // the org Audit log shows the same entry to the owner
    await expectTable(o.page, `/o/${cast.slug}/settings/audit`);
  });
});

test.describe('BR-19: P1 Audit never shows other projects or orgs', () => {
  test('TC-19.2: O changes P2 trigger mode; A opens P1 Audit log and the P2 change is not listed', async () => {
    const { a, o, p1, p2 } = cast;
    // The owner's own settings entry of P1 (the cast set the project up) is the baseline the page must keep showing.
    const baseline = byActor(await projectEntries(a, p1), o, 'PATCH projects.update').length;
    expect(baseline, 'the cast made one settings change of P1 as O').toBeGreaterThan(0);

    const p2Before = byActor(await projectEntries(o, p2), o, 'PATCH projects.update').length;
    await patchProject(o, p2, POLLING, 'P2 trigger mode as O');
    // Control: the P2 change is in P2's own log, so it exists where it belongs.
    expect(
      byActor(await projectEntries(o, p2), o, 'PATCH projects.update'),
      "P2's own log has the change",
    ).toHaveLength(p2Before + 1);
    // A newer entry of P1, so the log is read after the P2 change and its newest entry is P1's.
    await patchProject(a, p1, { maxRunsPerTicket: 4 }, 'P1 limit as A');

    // The cast's provider user mappings add many newer entries; show 100 rows so O's older settings entry is on the page.
    await a.page.addInitScript(() => localStorage.setItem('agentdesk.pageSize', '100'));
    await openLog(a.page, auditUrl(cast, p1));
    await expect(requestEntries(a.page, a.handle, 'PATCH projects.update')).toHaveCount(1);
    await expect(requestEntries(a.page, o.handle, 'PATCH projects.update')).toHaveCount(baseline);
    const all = await projectEntries(a, p1);
    expect(
      all.filter((e) => e.target.id === p2),
      'no entry targets P2',
    ).toEqual([]);
    expect(byActor(all, o, 'PATCH projects.update')).toHaveLength(baseline);
  });

  test('TC-19.3: O changes an org setting; A opens P1 Audit log and the org-only entries are not listed', async () => {
    const { a, o, p1 } = cast;
    const renamed = `Audit ${hex()}`;
    await ok(await o.api.patch(`/api/orgs/${cast.orgId}`, { data: { name: renamed } }), 200, 'org rename as O');
    // The org entry exists for the org's owner.
    expect(
      (await orgEntries(o, cast.orgId)).some((e) => e.action === 'org.updated'),
      'the org Audit log has the org.updated entry',
    ).toBe(true);
    // A newer entry of P1, so the log is read after the org change and its newest entry is P1's.
    await patchProject(a, p1, { maxRunsPerTicket: 4 }, 'P1 limit as A');

    await openLog(a.page, auditUrl(cast, p1));
    await expect(requestEntries(a.page, a.handle, 'PATCH projects.update')).toHaveCount(1);
    await expect(a.page.locator('tbody tr').filter({ hasText: /organization/i })).toHaveCount(0);
    await expect(a.page.locator('tbody tr').filter({ hasText: renamed })).toHaveCount(0);
    expect(
      (await whatTexts(a.page)).filter((t) => t.includes('the organization name')),
      'no organization sentence',
    ).toEqual([]);
    const all = await projectEntries(a, p1);
    expect(all.filter((e) => e.action === 'org.updated' || e.action === 'PATCH orgs.update')).toEqual([]);
  });

  test('TC-19.4: a second org has activity in a project of the same name; A opens P1 Audit log and none of it shows', async ({
    browser,
  }) => {
    const { a, o, p1 } = cast;
    const second = await secondOrg(browser, cast.pa);
    try {
      const name = ProjectDto.parse(await ok(await o.api.get(`/api/projects/${p1}`), 200, 'P1')).name;
      const secondChanges = async (): Promise<number> =>
        (await orgEntries(second.owner, second.orgId)).filter(
          (e) =>
            e.actor?.userId === second.owner.userId &&
            e.action === 'PATCH projects.update' &&
            e.target.id === second.project,
        ).length;
      const before = await secondChanges();
      await patchProject(second.owner, second.project, { name }, 'rename the second org project as its owner');
      await patchProject(second.owner, second.project, POLLING, 'second org trigger mode');
      // Control: the second org's own Audit log has both changes, so they exist where they belong.
      expect(await secondChanges(), "the second org's own log has both changes").toBe(before + 2);
      expect(
        ProjectDto.parse(await ok(await second.owner.api.get(`/api/projects/${second.project}`), 200, 'Y project'))
          .name,
        'the second org project has the name of P1',
      ).toBe(name);
      // A newer entry of P1, so the log is read after the second org's activity and its newest entry is P1's.
      await patchProject(a, p1, { maxRunsPerTicket: 4 }, 'P1 limit as A');

      await openLog(a.page, auditUrl(cast, p1));
      await expect(requestEntries(a.page, a.handle, 'PATCH projects.update')).toHaveCount(1);
      await expect(a.page.locator('tbody tr').filter({ hasText: second.owner.handle })).toHaveCount(0);
      const all = await projectEntries(a, p1);
      expect(
        all.filter((e) => e.actor?.userId === second.owner.userId || e.target.id === second.project),
        "no entry of the second org's owner or project",
      ).toEqual([]);
    } finally {
      await disposeSecondOrg(second);
    }
  });
});

test.describe('BR-25: a demoted admin with the Audit log open', () => {
  test('TC-25.3: A has P1 Audit log open, O demotes A to Member on P1, A reloads and the Forbidden page shows, no entries', async () => {
    const { a, o, p1, roleIds } = cast;
    await openLog(a.page, auditUrl(cast, p1));

    const demoted = await projectMembersApi(o, p1).setRole(a.userId, roleIds.member);
    expect(demoted.status(), `O demotes A to Member on P1: ${await demoted.text()}`).toBe(200);

    await a.page.reload();
    await expect(forbidden(a.page)).toBeVisible();
    await expect(a.page.getByRole('table')).toHaveCount(0);
    await expect(a.page.getByRole('row')).toHaveCount(0);
    await expect(heading(a.page)).toHaveCount(0);
  });
});
