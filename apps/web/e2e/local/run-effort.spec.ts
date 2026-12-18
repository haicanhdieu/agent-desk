import { expect, test, type Page } from '@playwright/test';
import { RuleDto, RunDto, pageOf } from '@agentdesk/contracts';
import { API, commentOnNewTicket, ok, podLogLines, signInAndCreateProject } from './helpers';

/*
 * Local end-to-end for the effort a run starts with (ADR-0111): the rule's effort is frozen
 * on the run at intake, shown in run details, and passed to the pod, whose first log line is the launch line
 * `agentdesk: agent <kind> model <m> effort <e|default> endpoint <origin>`. Every test signs in as a new dev-login user
 * and creates its own project, so the tests do not depend on each other.
 */

test.describe.configure({ timeout: 180_000 });

test.beforeAll(async ({ request }) => {
  const ready = await request.get(`${API}/readyz`).catch(() => null);
  expect(ready?.ok(), `${API}/readyz is not ready: start the stack with \`pnpm dev\` at the repo root`).toBe(true);
});

const FOLLOW_UP = 'code-review';

async function followUpRule(page: Page, projectId: string): Promise<RuleDto> {
  const rules = pageOf(RuleDto).parse(
    await ok(await page.request.get(`/api/projects/${projectId}/rules?pageSize=100`), 200, 'rules'),
  ).items;
  const rule = rules.find((r) => r.trigger.type === 'command' && r.trigger.command === FOLLOW_UP);
  if (!rule) throw new Error(`the /${FOLLOW_UP} rule from the setup is missing`);
  return rule;
}

/** Given: the rule's own effort (null follows the agent's default), set through the rules API; the reply is checked. */
async function setRuleEffort(page: Page, ruleId: string, effort: string | null) {
  const rule = RuleDto.parse(
    await ok(await page.request.patch(`/api/rules/${ruleId}`, { data: { effort } }), 200, 'set rule effort'),
  );
  expect(rule.effort, 'the rule is saved with the given effort').toBe(effort);
}

async function readRun(page: Page, runId: string): Promise<RunDto> {
  return RunDto.parse(await ok(await page.request.get(`/api/runs/${runId}`), 200, 'run'));
}

/** The first line of the pod's log (the launch line), read from the fake pod's log file once the pod has written it. */
async function firstLogLine(runId: string): Promise<string> {
  let line = '';
  await expect
    .poll(
      async () => {
        line = (await podLogLines(runId))[0] ?? '';
        return line;
      },
      { timeout: 60_000, message: `the first log line of the pod of run ${runId}` },
    )
    .toMatch(/^agentdesk: agent /);
  return line;
}

async function cancelRun(page: Page, runId: string) {
  await ok(await page.request.post(`/api/runs/${runId}/cancel`), 202, 'cancel').catch(() => null);
}

test('TC-1.1: a run from a rule with effort high shows effort high in run details and in the launch line', async ({
  page,
}) => {
  const { handle, projectId } = await signInAndCreateProject(page);
  await setRuleEffort(page, (await followUpRule(page, projectId)).id, 'high');
  const runId = await commentOnNewTicket(page, handle, projectId, `/${FOLLOW_UP}`);
  try {
    expect(await firstLogLine(runId)).toMatch(/^agentdesk: agent claude model \S+ effort high endpoint \S+$/);
    const run = await readRun(page, runId);
    expect(run.effort, 'the effort frozen on the run').toBe('high');
    await page.goto(`/o/${handle}/p/${projectId}/runs/${run.number}`);
    const agentLine = page.locator('dt', { hasText: /^Agent$/ }).locator('xpath=following-sibling::dd[1]');
    await expect(agentLine).toContainText('effort high');
  } finally {
    await cancelRun(page, runId);
  }
});

test('TC-1.2: a run from a rule with no effort prints effort default and shows no effort in run details', async ({
  page,
}) => {
  const { handle, projectId } = await signInAndCreateProject(page);
  await setRuleEffort(page, (await followUpRule(page, projectId)).id, null);
  const runId = await commentOnNewTicket(page, handle, projectId, `/${FOLLOW_UP}`);
  try {
    expect(await firstLogLine(runId)).toMatch(/^agentdesk: agent claude model \S+ effort default endpoint \S+$/);
    const run = await readRun(page, runId);
    expect(run.effort, 'no effort on the run').toBeNull();
    await page.goto(`/o/${handle}/p/${projectId}/runs/${run.number}`);
    const agentLine = page.locator('dt', { hasText: /^Agent$/ }).locator('xpath=following-sibling::dd[1]');
    await expect(agentLine).not.toContainText('effort');
  } finally {
    await cancelRun(page, runId);
  }
});
