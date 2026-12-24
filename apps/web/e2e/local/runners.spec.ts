import { createHash, randomBytes, randomInt } from 'node:crypto';
import { mkdir, writeFile } from 'node:fs/promises';
import {
  expect,
  test,
  type APIRequestContext,
  type Browser,
  type BrowserContext,
  type Locator,
  type Page,
} from '@playwright/test';
import {
  AgentDto,
  RuleDto,
  RunListResponse,
  RunnerDto,
  SetupScriptDto,
  SetupTestDto,
  ProjectDto,
  pageOf,
  type AllocationLimits,
  type RunnerSize,
} from '@agentdesk/contracts';
import {
  API,
  CommentResult,
  FAKE_STATE_DIR,
  REPO,
  asPlatformAdmin,
  createOrg,
  createRunner,
  defaultRunnerId,
  exclusivePlatform,
  inviteAndSignIn,
  mappedAuthorOn,
  ok,
  podJob,
  podLimits,
  podLogLines,
  runOf,
  seedOrgLimits,
  seedProjectLimits,
  setRunnerSizeById,
  setupTestLogLines,
  waitForStatus,
} from './helpers';
import { createFakeProject } from './rbac-cast';

exclusivePlatform();

/*
 * Local end-to-end for named runners (runners spec, ## E2E requirements, local cases): BR-13 TC-13.8, BR-14 TC-14.5,
 * BR-19 TC-19.1, BR-24 TC-24.1 to TC-24.3, BR-32 TC-32.4, BR-36 TC-36.1 to TC-36.5, BR-37 TC-37.4, BR-38 TC-38.1 to
 * TC-38.3, BR-39 TC-39.1 to TC-39.3, BR-40 TC-40.4 and TC-40.5, BR-47 TC-47.4, BR-49 TC-49.3 and TC-49.4.
 *
 * The serial setup: one `e2e-rnr-<rand>` org (orgs cannot be deleted) with a project whose maximum is 8 cores / 16 GB,
 * and two runners made through the API: Default (the default, 1 core / 2 GB) and Large (4 cores / 8 GB), with different
 * `E2E_` variable values of the same name, each its own secret, and scripts at different versions. Runs start by fake
 * comment or by Run now, never by a schedule firing. The fake pod logs `agentdesk: env <NAME> <first 12 hex of
 * sha256(value)>` for every `E2E_` variable and keeps the Job's limits in `kube/run-<id>/job.json`; it never runs a
 * script (`--fake-setup-fail` in a script makes its setup fail).
 *
 * A case that needs a clean Large script runs before the cases that save the failing script (TC-24.x, last).
 */
test.describe.configure({ timeout: 300_000, mode: 'serial' });

const DEFAULT_SIZE: RunnerSize = { cpuMillicores: 1000, memoryMiB: 2048 };
const LARGE_SIZE: RunnerSize = { cpuMillicores: 4000, memoryMiB: 8192 };
const CHANGED_SIZE: RunnerSize = { cpuMillicores: 3000, memoryMiB: 6144 };
const MAX_LIMITS: AllocationLimits = {
  cpu: { guaranteed: 0, maximum: 8000 },
  memory: { guaranteed: 0, maximum: 16384 },
};
const LOW_LIMITS: AllocationLimits = {
  cpu: { guaranteed: 0, maximum: 3000 },
  memory: { guaranteed: 0, maximum: 16384 },
};
const NO_LIMITS: AllocationLimits = { cpu: { guaranteed: 0, maximum: 0 }, memory: { guaranteed: 0, maximum: 0 } };
const ORG_LIMITS: AllocationLimits = {
  cpu: { guaranteed: 0, maximum: 16000 },
  memory: { guaranteed: 0, maximum: 32768 },
};
const FAIL_MARKER = '--fake-setup-fail';
const HOLD_MARKER = '--fake-setup-hold';
const TERMINAL = /^(cancelled|succeeded|failed|timed_out|expired)$/;

const tag = (): string => randomBytes(4).toString('hex');
const hash12 = (value: string): string => createHash('sha256').update(value).digest('hex').slice(0, 12);
const envLine = (name: string, value: string): string => `agentdesk: env ${name} ${hash12(value)}`;
const linesOf = (lines: string[], name: string): string[] =>
  lines.filter((l) => l.startsWith(`agentdesk: env ${name} `));

const rnd = tag();
const VAR = 'E2E_RVAR';
const LARGE_SECRET = 'E2E_LSECRET';
const DEFAULT_SECRET = 'E2E_DSECRET';
const largeVar = `large-var-${rnd}`;
const defaultVar = `default-var-${rnd}`;
const largeSecret = `large-secret-value-${rnd}`;
const defaultSecret = `default-secret-value-${rnd}`;
const CLEAN_LARGE_SCRIPT = `#!/usr/bin/env bash\necho large uses $${LARGE_SECRET}\n`;
const FAILING_LARGE_SCRIPT = `#!/usr/bin/env bash\necho large uses $${LARGE_SECRET} ${FAIL_MARKER}\n`;

let pa: APIRequestContext;
let ownerCtx: BrowserContext;
let adminCtx: BrowserContext;
let memberCtx: BrowserContext;
let owner: Page;
let admin: Page;
let member: Page;
let orgId = '';
let orgName = '';
let projectId = '';
let defaultId = '';
let largeId = '';
let defaultName = 'Default';
const live: string[] = [];

// ---- the stack, through the API ----

async function startRun(command: string): Promise<string> {
  const ticketNumber = randomInt(100_000, 1_000_000_000);
  await ok(
    await owner.request.post('/dev/fake/tickets', {
      data: { repoPath: REPO, number: ticketNumber, kind: 'pr', title: `rnr ${tag()}` },
    }),
    201,
    'fake ticket',
  );
  const as = await mappedAuthorOn(owner.request, projectId);
  const comment = CommentResult.parse(
    await ok(
      await owner.request.post('/dev/fake/comments', {
        data: {
          repoPath: REPO,
          ticketNumber,
          body: `/${command}`,
          deliver: 'webhook',
          projectId,
          author: as.providerLogin,
          authorId: as.providerUserId,
        },
      }),
      201,
      'fake comment',
    ),
  );
  expect(comment.runId, `comment outcome ${comment.outcome}`).toBeTruthy();
  live.push(comment.runId ?? '');
  return comment.runId ?? '';
}

/** Ends every run this spec started and waits until each is final, so the next case has the whole project maximum. */
async function endRuns(): Promise<void> {
  const ids = live.splice(0);
  for (const id of ids) await owner.request.post(`/api/runs/${id}/cancel`).catch(() => null);
  for (const id of ids) {
    await expect
      .poll(
        async () => {
          const { status } = await runOf(owner, id);
          // A cancel that lands while a resume is not up yet only gives up the resume and leaves the run paused
          // (BR-38, run.workflow cancelEffect): cancel again until the run itself ends.
          if (!TERMINAL.test(status)) await owner.request.post(`/api/runs/${id}/cancel`).catch(() => null);
          return status;
        },
        { timeout: 60_000, intervals: [200, 500, 1000] },
      )
      .toMatch(TERMINAL);
  }
}

async function createCommandSpawner(command: string, runnerId: string | null): Promise<RuleDto> {
  return RuleDto.parse(
    await ok(
      await owner.request.post(`/api/projects/${projectId}/rules`, {
        data: {
          trigger: { type: 'command', command, labelFilter: [], target: 'any' },
          enabled: true,
          kind: 'prompt',
          prompt: 'Reply with one short sentence.',
          runnerId,
        },
      }),
      201,
      `create spawner ${command}`,
    ),
  );
}

async function createScheduledSpawner(name: string, runnerId: string): Promise<RuleDto> {
  return RuleDto.parse(
    await ok(
      await owner.request.post(`/api/projects/${projectId}/rules`, {
        data: {
          name,
          trigger: { type: 'schedule', cron: '0 9 * * 1', timeZone: 'UTC' },
          enabled: true,
          kind: 'prompt',
          prompt: 'Reply with one short sentence.',
          runnerId,
        },
      }),
      201,
      `create spawner ${name}`,
    ),
  );
}

async function addVar(runnerId: string, name: string, value: string): Promise<void> {
  await ok(await owner.request.post(`/api/runners/${runnerId}/env-vars`, { data: { name, value } }), 201, name);
}

async function addSecret(runnerId: string, name: string, value: string): Promise<void> {
  await ok(
    await owner.request.post(`/api/runners/${runnerId}/env-secrets`, { data: { name, value, mode: 'exposed' } }),
    201,
    name,
  );
}

/** The runner's latest saved script version (0 when none). */
async function scriptVersion(runnerId: string): Promise<number> {
  const saved = SetupScriptDto.nullable().parse(
    await ok(await owner.request.get(`/api/runners/${runnerId}/setup-script`), 200, 'setup script'),
  );
  return saved?.version ?? 0;
}

async function putScript(runnerId: string, body: string, note: string): Promise<number> {
  const base = await scriptVersion(runnerId);
  const saved = SetupScriptDto.parse(
    await ok(
      await owner.request.put(`/api/runners/${runnerId}/setup-script`, {
        data: { body, note, baseVersion: base === 0 ? null : base },
      }),
      200,
      'save setup script',
    ),
  );
  return saved.version;
}

async function latestTest(runnerId: string): Promise<SetupTestDto | null> {
  return SetupTestDto.nullable().parse(
    await ok(await owner.request.get(`/api/runners/${runnerId}/setup-tests/latest`), 200, 'latest setup test'),
  );
}

async function runnersOf(who: APIRequestContext): Promise<RunnerDto[]> {
  return pageOf(RunnerDto).parse(await ok(await who.get(`/api/projects/${projectId}/runners`), 200, 'runners list'))
    .items;
}

async function runsOfSpawner(name: string): Promise<{ id: string; number: number }[]> {
  const listed = RunListResponse.parse(
    await ok(await owner.request.get(`/api/projects/${projectId}/runs?pageSize=100`), 200, 'runs'),
  );
  return listed.items.filter((r) => r.ruleName === name).map((r) => ({ id: r.id, number: r.number }));
}

/** `POST /api/runs/:id/stop`, then waits for the stopped state. */
async function stopRun(runId: string): Promise<void> {
  await ok(await owner.request.post(`/api/runs/${runId}/stop`), 202, 'stop');
  await waitForStatus(owner, runId, 'paused', 60_000);
}

/** `POST /api/runs/:id/resume`, then waits for the new pod: the run is no longer paused. */
async function resumeRun(runId: string): Promise<void> {
  await ok(await owner.request.post(`/api/runs/${runId}/resume`), 204, 'resume');
  await expect
    .poll(async () => (await runOf(owner, runId)).status, { timeout: 90_000, intervals: [200, 500, 1000] })
    .not.toBe('paused');
}

async function expectPodLine(runId: string, line: string): Promise<void> {
  await expect.poll(async () => (await podLogLines(runId)).includes(line), { timeout: 60_000 }).toBe(true);
}

async function startIdleRun(command: string): Promise<string> {
  const runId = await startRun(command);
  await waitForStatus(owner, runId, 'idle', 120_000);
  return runId;
}

// ---- the screens ----

const runnersUrl = (runnerId: string, tab: 'general' | 'environment' | 'script' = 'general'): string =>
  `/o/${orgName}/p/${projectId}/desk/runners?runner=${runnerId}&tab=${tab}`;
const spawnersUrl = (): string => `/o/${orgName}/p/${projectId}/desk/spawners`;

const runnersList = (page: Page): Locator => page.getByRole('navigation', { name: 'Runners list' });
const runnerRow = (page: Page, name: string): Locator =>
  runnersList(page)
    .getByRole('listitem')
    .filter({ has: page.locator(`b[title=${JSON.stringify(name)}]`) });
const defaultChip = (scope: Locator): Locator => scope.locator('[class*="lbl"]').filter({ hasText: /^Default$/ });
const paneTitle = (page: Page): Locator => page.locator('h2[tabindex="-1"]');
const scriptEditor = (page: Page): Locator => page.getByRole('textbox', { name: 'Setup script' });
const spawnerPane = (page: Page): Locator => page.getByRole('complementary', { name: /^(New|Edit) spawner$/ });
const whereOf = (pane: Locator): Locator => pane.getByRole('region', { name: 'Where', exact: true });
/** The run's recorded size, now part of the Runner fact ("Large, 4 CPU, 8 GB, setup v2", #554). */
const RUNNER_SIZE = '(?:, \\d+(?:\\.\\d+)? CPU, \\d+(?:\\.\\d+)? GB)?';

const runnerFact = (page: Page): Locator =>
  page.locator('dt', { hasText: /^Runner$/ }).locator('xpath=following-sibling::dd[1]');

async function openRunner(page: Page, runnerId: string, tab: 'general' | 'environment' | 'script' = 'general') {
  await page.goto(runnersUrl(runnerId, tab));
  await expect(page.getByRole('heading', { name: 'Runners', level: 1 })).toBeVisible();
  await expect(paneTitle(page)).toBeVisible();
}

async function openRun(page: Page, runId: string): Promise<void> {
  const { number } = await runOf(owner, runId);
  await page.goto(`/o/${orgName}/p/${projectId}/runs/${number}`);
  await expect(runnerFact(page)).toBeVisible();
}

/** Ticks "Use as the project default" on the runner's General tab and saves. */
async function makeDefaultInUi(page: Page, runnerId: string): Promise<void> {
  await openRunner(page, runnerId);
  await page.getByRole('checkbox', { name: 'Use as the project default' }).check();
  await page.getByRole('button', { name: 'Save changes', exact: true }).click();
  await expect(page.getByText(/is now the default runner$/)).toBeVisible();
}

/** Points the spawner (by its row name) at a runner (a name pattern) or at Project default, and saves. */
async function pointSpawnerAt(page: Page, spawner: string, runner: RegExp): Promise<void> {
  await page.goto(spawnersUrl());
  await expect(page.getByRole('heading', { name: 'Spawners', level: 1 })).toBeVisible({ timeout: 30_000 });
  await page.getByRole('button', { name: `Edit spawner ${spawner}`, exact: true }).click();
  const pane = spawnerPane(page);
  await whereOf(pane).getByRole('radio', { name: runner }).check();
  await pane.getByRole('button', { name: 'Save changes', exact: true }).click();
  await expect(pane).toHaveCount(0);
}

/** Opens a runner's Setup script tab, presses "Test setup" and returns the setup test it started (once it has a result). */
async function testSetup(
  page: Page,
  runnerId: string,
  edit?: (editor: Locator) => Promise<void>,
  whileLive?: (setupTestId: string) => Promise<void>,
): Promise<SetupTestDto> {
  const before = (await latestTest(runnerId))?.id ?? null;
  await openRunner(page, runnerId, 'script');
  await expect(scriptEditor(page)).toBeVisible();
  if (edit) await edit(scriptEditor(page));
  await page.getByRole('button', { name: 'Test setup' }).click();
  if (whileLive) {
    // The fake pod holds the result (`--fake-setup-hold`) while `whileLive` reads the live pod, then is released.
    await expect.poll(async () => (await latestTest(runnerId))?.id !== before, { timeout: 30_000 }).toBe(true);
    const live = await latestTest(runnerId);
    if (!live) throw new Error('no setup test');
    try {
      await whileLive(live.id);
    } finally {
      const podDir = `${FAKE_STATE_DIR}/kube/setup-test-${live.id}`;
      await mkdir(podDir, { recursive: true });
      await writeFile(`${podDir}/release-setup`, '');
    }
  }
  await expect
    .poll(
      async () => {
        const t = await latestTest(runnerId);
        return t !== null && t.id !== before && (t.status === 'passed' || t.status === 'failed');
      },
      { timeout: 120_000, intervals: [500, 1000, 2000] },
    )
    .toBe(true);
  const test = await latestTest(runnerId);
  if (!test) throw new Error('no setup test');
  return test;
}

// ---- setup ----

async function setup(browser: Browser): Promise<void> {
  orgName = `e2e-rnr-${tag()}`;
  const org = await createOrg(pa, orgName, orgName);
  orgId = org.id;
  await seedOrgLimits(pa, orgId, ORG_LIMITS);
  ownerCtx = await browser.newContext();
  owner = await ownerCtx.newPage();
  await inviteAndSignIn(owner, pa, orgId, `${orgName}-own`, 'owner', { type: 'org' });
  const dto = await createFakeProject({ api: owner.request }, { repoPath: REPO, triggerMode: 'webhook' });
  projectId = dto.id;
  await seedProjectLimits(owner.request, orgId, projectId, MAX_LIMITS);
  const agent = AgentDto.parse(await ok(await owner.request.get(`/api/projects/${projectId}/agent`), 200, 'agent'));
  await ok(
    await owner.request.put(`/api/agents/${agent.id}/credential`, {
      data: { type: 'api_key', value: `sk-ant-e2e-${randomBytes(8).toString('hex')}` },
    }),
    200,
    'set credential',
  );

  // Default (made with the project) and Large: different sizes, same variable name with different values, own secrets,
  // scripts at different versions (Default 2, Large 2 and later more).
  defaultId = await defaultRunnerId(owner.request, projectId);
  await setRunnerSizeById(owner.request, defaultId, DEFAULT_SIZE);
  await addVar(defaultId, VAR, defaultVar);
  await addSecret(defaultId, DEFAULT_SECRET, defaultSecret);
  await putScript(defaultId, '#!/usr/bin/env bash\necho default one\n', 'one');
  await putScript(defaultId, '#!/usr/bin/env bash\necho default two\n', 'two');
  const large = await createRunner(owner.request, projectId, { name: 'Large' });
  largeId = large.id;
  await setRunnerSizeById(owner.request, largeId, LARGE_SIZE);
  await addVar(largeId, VAR, largeVar);
  await addSecret(largeId, LARGE_SECRET, largeSecret);
  await putScript(largeId, '#!/usr/bin/env bash\necho large one\n', 'one');
  await putScript(largeId, CLEAN_LARGE_SCRIPT, 'two');
  defaultName = (await runnersOf(owner.request)).find((r) => r.id === defaultId)?.name ?? 'Default';

  await createCommandSpawner('e2e-large', largeId);
  await createCommandSpawner('e2e-default', null);
  await createScheduledSpawner('E2E nightly', largeId);

  adminCtx = await browser.newContext();
  admin = await adminCtx.newPage();
  await inviteAndSignIn(admin, pa, orgId, `${orgName}-adm`, 'admin', { type: 'project', projectIds: [projectId] });
  memberCtx = await browser.newContext();
  member = await memberCtx.newPage();
  await inviteAndSignIn(member, pa, orgId, `${orgName}-mem`, 'member', { type: 'project', projectIds: [projectId] });
}

test.beforeAll(async ({ browser, request }) => {
  const ready = await request.get(`${API}/readyz`).catch(() => null);
  expect(ready?.ok(), `${API}/readyz is not ready: start the stack with \`scripts/runner-stack.sh up\``).toBe(true);
  pa = await asPlatformAdmin();
  await setup(browser);
});

test.afterAll(async () => {
  await endRuns().catch(() => null);
  if (projectId) await seedProjectLimits(owner.request, orgId, projectId, NO_LIMITS).catch(() => null);
  if (orgId) await seedOrgLimits(pa, orgId, { cpu: NO_LIMITS.cpu, memory: NO_LIMITS.memory }).catch(() => null);
  await ownerCtx?.close().catch(() => null);
  await adminCtx?.close().catch(() => null);
  await memberCtx?.close().catch(() => null);
  await pa?.dispose().catch(() => null);
});

// ---- BR-36 and BR-37: a run starts on its spawner's runner ----

test.describe('BR-36: a run starts on its spawner runner', () => {
  test('TC-36.1: a run of the spawner on Large has a pod of Large size, not Default size', async () => {
    try {
      const largeRun = await startIdleRun('e2e-large');
      expect(await podLimits(largeRun)).toEqual(LARGE_SIZE);
      expect(await podLimits(largeRun)).not.toEqual(DEFAULT_SIZE);
    } finally {
      await endRuns();
    }
  });

  test('TC-36.2: the pod log holds the E2E_ hash lines of Large values and none of Default values', async () => {
    try {
      const largeRun = await startIdleRun('e2e-large');
      await expectPodLine(largeRun, envLine(VAR, largeVar));
      await expectPodLine(largeRun, envLine(LARGE_SECRET, largeSecret));
      const lines = await podLogLines(largeRun);
      expect(lines).not.toContain(envLine(VAR, defaultVar));
      expect(linesOf(lines, DEFAULT_SECRET)).toEqual([]);
    } finally {
      await endRuns();
    }
  });

  test('TC-36.3: the run detail Runner fact reads "Large, setup v<latest>"', async () => {
    try {
      const largeRun = await startIdleRun('e2e-large');
      const v = await scriptVersion(largeId);
      await openRun(admin, largeRun);
      await expect(runnerFact(admin)).toHaveText(new RegExp(`^Large${RUNNER_SIZE}, setup v${v}`));
    } finally {
      await endRuns();
    }
  });

  test('TC-37.4: the fact reads "Large, setup v<latest>" and clicking the runner name opens Large Setup script tab', async () => {
    try {
      const largeRun = await startIdleRun('e2e-large');
      const v = await scriptVersion(largeId);
      await openRun(admin, largeRun);
      await expect(runnerFact(admin)).toHaveText(new RegExp(`^Large${RUNNER_SIZE}, setup v${v}`));
      await runnerFact(admin).getByRole('link', { name: 'Large' }).click();
      await expect(admin).toHaveURL(new RegExp(`/desk/runners\\?runner=${largeId}&tab=script$`));
      await expect(admin.getByRole('tab', { name: 'Setup script' })).toHaveAttribute('aria-selected', 'true');
    } finally {
      await endRuns();
    }
  });

  test('TC-36.4: a run of a spawner on Project default has Default pod size, hash lines and Runner fact', async () => {
    const runId = await startIdleRun('e2e-default');
    expect(await podLimits(runId)).toEqual(DEFAULT_SIZE);
    await expectPodLine(runId, envLine(VAR, defaultVar));
    await expectPodLine(runId, envLine(DEFAULT_SECRET, defaultSecret));
    expect(await podLogLines(runId)).not.toContain(envLine(VAR, largeVar));
    expect(linesOf(await podLogLines(runId), LARGE_SECRET)).toEqual([]);
    const v = await scriptVersion(defaultId);
    await openRun(admin, runId);
    await expect(runnerFact(admin)).toHaveText(new RegExp(`^${defaultName}${RUNNER_SIZE}, setup v${v}`));
    await endRuns();
  });

  test('TC-36.5: Run now on a scheduled spawner on Large starts a run with Large pod size and Runner fact', async () => {
    const before = (await runsOfSpawner('E2E nightly')).length;
    await admin.goto(spawnersUrl());
    await expect(admin.getByRole('heading', { name: 'Spawners', level: 1 })).toBeVisible({ timeout: 30_000 });
    await admin.getByRole('button', { name: 'More actions for E2E nightly' }).click();
    await admin
      .getByRole('dialog', { name: 'Actions for E2E nightly' })
      .getByRole('button', { name: 'Run now' })
      .click();
    await expect(admin.getByText('Run started', { exact: true })).toBeVisible();
    await expect.poll(async () => (await runsOfSpawner('E2E nightly')).length, { timeout: 30_000 }).toBe(before + 1);
    const started = (await runsOfSpawner('E2E nightly')).find((r) => !live.includes(r.id));
    if (!started) throw new Error('the Run now run is not listed');
    live.push(started.id);
    await waitForStatus(owner, started.id, 'idle', 120_000);
    expect(await podLimits(started.id)).toEqual(LARGE_SIZE);
    const v = await scriptVersion(largeId);
    await admin.goto(`/o/${orgName}/p/${projectId}/runs/${started.number}`);
    await expect(runnerFact(admin)).toHaveText(new RegExp(`^Large${RUNNER_SIZE}, setup v${v}`));
    await endRuns();
  });
});

// ---- BR-13: Duplicate copies the secret ----

test('TC-13.8: a run on Large copy, made with Duplicate, has the same secret hash line as a run on Large', async () => {
  const largeRun = await startIdleRun('e2e-large');
  await expectPodLine(largeRun, envLine(LARGE_SECRET, largeSecret));
  const onLarge = linesOf(await podLogLines(largeRun), LARGE_SECRET);
  await endRuns();

  await openRunner(admin, largeId);
  await admin.getByRole('button', { name: 'Duplicate', exact: true }).click();
  const dialog = admin.getByRole('dialog', { name: 'Duplicate Large' });
  await expect(dialog.getByLabel('Name', { exact: true })).toHaveValue('Large copy');
  await dialog.getByRole('button', { name: 'Duplicate runner' }).click();
  await expect(paneTitle(admin)).toHaveText('Large copy');

  await createCommandSpawner('e2e-copy', null);
  await pointSpawnerAt(admin, '/e2e-copy', /^Large copy/);
  const copyRun = await startIdleRun('e2e-copy');
  await expectPodLine(copyRun, onLarge[0] ?? 'missing Large secret line');
  expect(linesOf(await podLogLines(copyRun), LARGE_SECRET)).toEqual(onLarge);
  await endRuns();
});

// ---- BR-38: a run keeps its size and script, a resume gets the current variables ----

test.describe('BR-38: a run and its resumes', () => {
  test('TC-38.1: after Large size changes, a stopped and resumed run keeps the size it started with', async () => {
    const runId = await startIdleRun('e2e-large');
    const started = await podLimits(runId);
    expect(started).toEqual(LARGE_SIZE);
    try {
      await setRunnerSizeById(owner.request, largeId, CHANGED_SIZE);
      await stopRun(runId);
      const stoppedAt = Date.now();
      await resumeRun(runId);
      await expect
        .poll(async () => Date.parse((await podJob(runId))?.createdAt ?? '1970-01-01') > stoppedAt, {
          timeout: 60_000,
        })
        .toBe(true);
      expect(await podLimits(runId)).toEqual(started);
    } finally {
      await setRunnerSizeById(owner.request, largeId, LARGE_SIZE);
      await endRuns();
    }
  });

  test('TC-38.2: after a new script version on Large, a stopped and resumed run still shows its old setup version', async () => {
    const runId = await startIdleRun('e2e-large');
    const v = await scriptVersion(largeId);
    try {
      await openRun(admin, runId);
      await expect(runnerFact(admin)).toHaveText(new RegExp(`^Large${RUNNER_SIZE}, setup v${v}`));
      await putScript(largeId, `${CLEAN_LARGE_SCRIPT}echo another\n`, 'three');
      await stopRun(runId);
      await resumeRun(runId);
      await openRun(admin, runId);
      await expect(runnerFact(admin)).toHaveText(new RegExp(`^Large${RUNNER_SIZE}, setup v${v}`));
    } finally {
      await endRuns();
    }
  });

  test('TC-38.3: after a Large variable changes, a stopped and resumed run logs the hash line of the new value', async () => {
    const runId = await startIdleRun('e2e-large');
    const next = `large-var-new-${tag()}`;
    try {
      await expectPodLine(runId, envLine(VAR, largeVar));
      await ok(
        await owner.request.put(`/api/runners/${largeId}/env-vars/${VAR}`, { data: { value: next } }),
        200,
        'change variable',
      );
      await stopRun(runId);
      await resumeRun(runId);
      await expectPodLine(runId, envLine(VAR, next));
    } finally {
      await ok(
        await owner.request.put(`/api/runners/${largeId}/env-vars/${VAR}`, { data: { value: largeVar } }),
        200,
        'restore variable',
      );
      await endRuns();
    }
  });
});

// ---- BR-39: a rename keeps past runs and moves spawners ----

test.describe('BR-39: renaming Large', () => {
  /** Renames Large through the API (idempotent): the state TC-39.2 and TC-39.3 start from. */
  const renameLarge = async (name: string): Promise<void> => {
    await ok(await owner.request.patch(`/api/runners/${largeId}`, { data: { name } }), 200, `rename to ${name}`);
  };

  test('TC-39.1: after Large is renamed, a finished run still shows its old name in the Runner fact', async () => {
    try {
      const finished = await startIdleRun('e2e-large');
      const v = await scriptVersion(largeId);
      await endRuns();
      await openRunner(admin, largeId);
      await admin.getByLabel('Name', { exact: true }).fill('Large renamed');
      await admin.getByRole('button', { name: 'Save changes', exact: true }).click();
      await expect(admin.getByText('Runner saved', { exact: true })).toBeVisible();
      await openRun(admin, finished);
      await expect(runnerFact(admin)).toHaveText(new RegExp(`^Large${RUNNER_SIZE}, setup v${v}`));
    } finally {
      await endRuns();
      await renameLarge('Large');
    }
  });

  test('TC-39.2: the spawner row chip and Where show the new name', async () => {
    try {
      await renameLarge('Large renamed');
      await admin.goto(spawnersUrl());
      const row = admin.getByRole('button', { name: 'Edit spawner /e2e-large', exact: true });
      await expect(row).toBeVisible({ timeout: 30_000 });
      await expect(
        row.locator('xpath=ancestor::div[contains(@class, "ruleRow")][1]').getByText('Large renamed', { exact: true }),
      ).toBeVisible();
      await row.click();
      await expect(whereOf(spawnerPane(admin)).getByRole('radio', { name: /^Large renamed/ })).toBeChecked();
    } finally {
      await renameLarge('Large');
    }
  });

  test('TC-39.3: a new run of the spawner shows "Large renamed, setup v<latest>"', async () => {
    try {
      await renameLarge('Large renamed');
      const runId = await startIdleRun('e2e-large');
      const v = await scriptVersion(largeId);
      await openRun(admin, runId);
      await expect(runnerFact(admin)).toHaveText(new RegExp(`^Large renamed${RUNNER_SIZE}, setup v${v}`));
    } finally {
      await endRuns();
      await renameLarge('Large');
    }
  });
});

// ---- BR-14 and BR-49: the default moves ----

test('TC-14.5: ticking "Use as the project default" on Large and saving makes it the only default, also after a reload', async () => {
  try {
    await makeDefaultInUi(admin, largeId);
    await admin.reload();
    await expect(paneTitle(admin)).toBeVisible();
    await expect(defaultChip(runnerRow(admin, 'Large'))).toBeVisible();
    await expect(defaultChip(runnerRow(admin, defaultName))).toHaveCount(0);
    await expect(defaultChip(runnersList(admin))).toHaveCount(1);
    const defaults = (await runnersOf(admin.request)).filter((r) => r.isDefault);
    expect(defaults.map((r) => r.id)).toEqual([largeId]);
  } finally {
    await ok(await owner.request.post(`/api/runners/${defaultId}/default`), 200, 'restore the default');
  }
});

test.describe('BR-49: a new default takes the next run of a Project default spawner', () => {
  test('TC-49.3: after Large becomes the default, a new run of the Project default spawner shows "Large, setup v<latest>"', async () => {
    try {
      await makeDefaultInUi(admin, largeId);
      const runId = await startIdleRun('e2e-default');
      const v = await scriptVersion(largeId);
      await openRun(admin, runId);
      await expect(runnerFact(admin)).toHaveText(new RegExp(`^Large${RUNNER_SIZE}, setup v${v}`));
    } finally {
      await endRuns();
      await ok(await owner.request.post(`/api/runners/${defaultId}/default`), 200, 'restore the default');
    }
  });

  test('TC-49.4: the earlier run still shows "Default, setup v<n>"', async () => {
    try {
      await ok(await owner.request.post(`/api/runners/${defaultId}/default`), 200, 'make Default the default');
      const earlier = await startIdleRun('e2e-default');
      const earlierVersion = await scriptVersion(defaultId);
      await endRuns();
      await ok(await owner.request.post(`/api/runners/${largeId}/default`), 200, 'make Large the default');
      await openRun(admin, earlier);
      await expect(runnerFact(admin)).toHaveText(new RegExp(`^${defaultName}${RUNNER_SIZE}, setup v${earlierVersion}`));
    } finally {
      await endRuns();
      await ok(await owner.request.post(`/api/runners/${defaultId}/default`), 200, 'restore the default');
    }
  });
});

// ---- BR-19: a deleted runner keeps its name on finished runs ----

test('TC-19.1: after Spare is deleted, its finished run still reads "Spare, setup v1", as plain text', async () => {
  const spare = await createRunner(owner.request, projectId, { name: 'Spare' });
  await putScript(spare.id, '#!/usr/bin/env bash\necho spare\n', 'one');
  await createCommandSpawner('e2e-spare', spare.id);
  const runId = await startRun('e2e-spare');
  await waitForStatus(owner, runId, 'idle', 120_000);
  await endRuns();
  await pointSpawnerAt(admin, '/e2e-spare', /^Project default/);
  await openRunner(admin, spare.id);
  await admin.getByRole('button', { name: 'Delete runner' }).click();
  await admin
    .getByRole('dialog', { name: 'Delete the runner Spare?' })
    .getByRole('button', { name: 'Delete runner' })
    .click();
  await expect(runnerRow(admin, 'Spare')).toHaveCount(0);
  await openRun(admin, runId);
  await expect(runnerFact(admin)).toHaveText(new RegExp(`^Spare${RUNNER_SIZE}, setup v1`));
  await expect(runnerFact(admin).getByRole('link')).toHaveCount(0);
});

// ---- BR-32: a runner above the project maximum ----

test('TC-32.4: with the maximum below Large, a run of the spawner on Large fails without a pod', async () => {
  try {
    await seedProjectLimits(owner.request, orgId, projectId, LOW_LIMITS);
    await admin.goto(spawnersUrl());
    await admin.getByRole('button', { name: 'Edit spawner /e2e-large', exact: true }).click();
    await expect(
      whereOf(spawnerPane(admin)).getByText(
        /is above the project maximum\. Runs from this spawner will fail until it is made smaller\./,
      ),
    ).toBeVisible();
    await spawnerPane(admin).getByRole('button', { name: 'Cancel' }).click();

    const runId = await startRun('e2e-large');
    await waitForStatus(owner, runId, 'failed', 90_000);
    await admin.goto(`/o/${orgName}/p/${projectId}/runs`);
    await expect(
      admin.getByText("Failed: run size is larger than this project's maximum", { exact: true }).first(),
    ).toBeVisible();
    expect(await podJob(runId), 'no pod was made').toBeNull();
  } finally {
    await seedProjectLimits(owner.request, orgId, projectId, MAX_LIMITS);
    await endRuns();
  }
});

// ---- BR-40: members cannot use runners ----

test.describe('BR-40: a project member', () => {
  test('TC-40.4: sees no Runners nav, the Forbidden page, and a 403 on creating a runner', async () => {
    await member.goto(`/o/${orgName}/p/${projectId}/runs`);
    await expect(member.getByRole('navigation', { name: 'Project menu' })).toBeVisible();
    await expect(
      member.getByRole('navigation', { name: 'Project menu' }).getByRole('link', { name: 'Runners' }),
    ).toHaveCount(0);
    await member.goto(`/o/${orgName}/p/${projectId}/desk/runners`);
    await expect(member.getByRole('heading', { name: "You don't have access" })).toBeVisible();
    const res = await member.request.post(`/api/projects/${projectId}/runners`, { data: { name: 'Member runner' } });
    expect(res.status()).toBe(403);
    expect((await runnersOf(owner.request)).map((r) => r.name)).not.toContain('Member runner');
  });

  test('TC-40.5: gets 403 on listing runners and on deleting Large, which stays listed', async () => {
    expect((await member.request.get(`/api/projects/${projectId}/runners`)).status()).toBe(403);
    expect((await member.request.delete(`/api/runners/${largeId}`)).status()).toBe(403);
    expect((await runnersOf(owner.request)).map((r) => r.id)).toContain(largeId);
  });
});

// ---- BR-24 and BR-47: setup tests per runner (the last cases: they save a failing script on Large) ----

test.describe('BR-24 and BR-47: setup tests', () => {
  test('TC-47.4: a setup test on Large runs at the Large runner size, not the default size', async () => {
    const project = ProjectDto.parse(await ok(await owner.request.get(`/api/projects/${projectId}`), 200, 'project'));
    expect(LARGE_SIZE.cpuMillicores, 'Large is larger than the default size').toBeGreaterThan(
      project.defaultRunnerSize.cpuMillicores,
    );
    await testSetup(
      admin,
      largeId,
      async (editor) => {
        await editor.press('Control+End');
        await editor.pressSequentially(`\n# ${HOLD_MARKER}`);
      },
      async (id) => {
        await expect.poll(async () => await podLimits(id, 'setup-test'), { timeout: 30_000 }).not.toBeNull();
        expect(await podLimits(id, 'setup-test')).toEqual(LARGE_SIZE);
        expect(await podLimits(id, 'setup-test')).not.toEqual(project.defaultRunnerSize);
      },
    );
  });

  test('TC-24.1: a test of Large saved failing script fails, a test of Default passing script passes', async () => {
    await putScript(largeId, FAILING_LARGE_SCRIPT, 'fails');
    try {
      const large = await testSetup(admin, largeId);
      expect(large.status).toBe('failed');
      await expect(admin.getByText(/^Last test failed/)).toBeVisible();
      const other = await testSetup(admin, defaultId);
      expect(other.status).toBe('passed');
      await expect(admin.getByText(/^Last test passed/)).toBeVisible();
    } finally {
      await putScript(largeId, CLEAN_LARGE_SCRIPT, 'clean again');
    }
  });

  test('TC-24.2: a test of the unsaved editor text with the marker fails although the saved script passes', async () => {
    const result = await testSetup(admin, defaultId, async (editor) => {
      await editor.press('Control+End');
      await editor.pressSequentially(`\n# ${FAIL_MARKER}`);
    });
    expect(result.status).toBe('failed');
    await expect(admin.getByText(/^Last test failed/)).toBeVisible();
  });

  test('TC-24.3: the setup test pod of Large holds the hash lines of Large variable and named secret and none of Default', async () => {
    await putScript(largeId, FAILING_LARGE_SCRIPT, 'fails');
    try {
      await testSetup(
        admin,
        largeId,
        async (editor) => {
          await editor.press('Control+End');
          await editor.pressSequentially(`\n# ${HOLD_MARKER}`);
        },
        async (id) => {
          await expect
            .poll(async () => (await setupTestLogLines(id)).includes(envLine(VAR, largeVar)), { timeout: 30_000 })
            .toBe(true);
          const lines = await setupTestLogLines(id);
          expect(lines).toContain(envLine(LARGE_SECRET, largeSecret));
          expect(lines).not.toContain(envLine(VAR, defaultVar));
          expect(linesOf(lines, DEFAULT_SECRET)).toEqual([]);
        },
      );
    } finally {
      await putScript(largeId, CLEAN_LARGE_SCRIPT, 'clean again');
    }
  });
});
