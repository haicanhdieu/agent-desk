import { randomBytes, randomInt } from 'node:crypto';
import { readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { z } from 'zod';
import { expect, test, type APIRequestContext, type Browser } from '@playwright/test';
import {
  AgentDto,
  InstallResponse,
  PlatformResourceAllocationsResponse,
  PlatformResourcePoolSchema,
  ProjectDto,
  RuleDto,
  type AllocationLimits,
  type RunnerSize,
} from '@agentdesk/contracts';
import {
  exclusivePlatform,
  API,
  CommentResult,
  REPO,
  asPlatformAdmin,
  createOrg,
  ensureGuaranteeRoom,
  inviteAndSignIn,
  ok,
  platformAdminContext,
  runOf,
  seedOrgLimits,
  setRunnerSize,
  signInAs,
  waitForStatus,
} from './helpers';

exclusivePlatform();

/*
 * Local end-to-end for a platform total that is below the org guarantees (spec
 * 2026-12-01-hierarchical-resource-allocation-design.md "E2E requirements": TC-25.4).
 *
 * The total comes from the stack's environment, and orgs hold guarantees in the database, so the state needs two phases
 * like TC-28.4 of resources-compat.spec.ts:
 *   phase 1, a stack with a total: the free guarantee is made room for (ensureGuaranteeRoom), the org under test is given
 *     two cores as its guarantee and one run is left running; a state file records them and the total
 *     phase 2 must run on (`restartTotalMillicores`, half of what is guaranteed; phase 1 prints it). Run it first.
 *   phase 2, the same stack restarted with the total below what is guaranteed, for example
 *     RESOURCE_POOL_CPU_MILLICORES=<that number> scripts/runner-stack.sh up
 *     (the keys keep their other value): the warning shows, a raise is rejected, a lowering saves, the run keeps running.
 *     Phase 2 gives the org's limits back at its end, so run it to the end.
 * Each phase skips on the other kind of stack, so a plain run of this file never reaches phase 2. To prove TC-25.4, run
 * phase 1, restart the stack with the printed total, and run phase 2 with `E2E_REQUIRE_OVER_ALLOCATED=1`: then phase 2
 * fails instead of skipping when the stack is not over-allocated or phase 1 left no state
 * (docs/runbooks/tests-and-e2e.md §3a).
 */
test.describe.configure({ timeout: 300_000, mode: 'serial' });

const STATE = join(tmpdir(), 'agentdesk-e2e-over-allocated.json');
const RUNNER_SIZE: RunnerSize = { cpuMillicores: 500, memoryMiB: 512 };
const BANNER =
  'Platform capacity is below what organizations are guaranteed. Running runs keep going. You can save only changes that do not raise any guarantee.';
const RAISE_ERROR =
  'Platform capacity is below what organizations are guaranteed. Lower a guarantee instead of raising it.';
const NO_LIMITS: AllocationLimits = { cpu: { guaranteed: 0, maximum: 0 }, memory: { guaranteed: 0, maximum: 0 } };

const SavedSchema = z.object({
  orgId: z.string().uuid(),
  name: z.string().min(1),
  handle: z.string().min(1),
  runId: z.string().uuid(),
  guaranteedMillicores: z.number().int().positive(),
  restartTotalMillicores: z.number().int().positive(),
});
type Saved = z.infer<typeof SavedSchema>;

/** The state phase 1 left (`null` when there is none or it is not what phase 1 writes). */
async function readState(): Promise<Saved | null> {
  const text = await readFile(STATE, 'utf8').catch(() => null);
  if (text === null) return null;
  try {
    const parsed = SavedSchema.safeParse(JSON.parse(text));
    return parsed.success ? parsed.data : null;
  } catch {
    return null;
  }
}

/** Phase 2 must run (not skip) when `E2E_REQUIRE_OVER_ALLOCATED` is set. */
const REQUIRE_PHASE_2 = process.env['E2E_REQUIRE_OVER_ALLOCATED'] === '1';

let pa: APIRequestContext;

test.beforeAll(async ({ request }) => {
  const ready = await request.get(`${API}/readyz`).catch(() => null);
  expect(ready?.ok(), `${API}/readyz is not ready: start the stack with \`scripts/runner-stack.sh up\``).toBe(true);
  pa = await asPlatformAdmin();
});

test.afterAll(async () => {
  await pa?.dispose().catch(() => null);
});

const tag = (): string => randomBytes(4).toString('hex');

async function cpuFigures() {
  const pool = PlatformResourcePoolSchema.parse(await ok(await pa.get('/api/platform/resource-pool'), 200, 'pool'));
  return pool.figures.cpu;
}

/** True when the stack has a total that is below the sum of the guarantees. */
async function overAllocated(): Promise<boolean> {
  const cpu = await cpuFigures();
  return cpu.maximum !== null && cpu.guaranteed > cpu.maximum;
}

async function allocationRow(orgId: string) {
  const list = PlatformResourceAllocationsResponse.parse(
    await ok(await pa.get('/api/platform/resource-allocations?pageSize=100'), 200, 'platform allocations'),
  );
  const found = list.items.find((r) => r.orgId === orgId);
  expect(found, `org ${orgId} is in the allocation list`).toBeTruthy();
  return found as NonNullable<typeof found>;
}

/**
 * Gives back what an earlier phase 1 left (its run and its guarantee) when no phase 2 ever consumed it: a stack that is
 * never restarted with a lower total would otherwise keep one more run and guarantee for every spec run.
 */
async function dropLeftover(browser: Browser): Promise<void> {
  const left = await readState();
  if (left === null) return;
  const ctx = await browser.newContext();
  try {
    await signInAs(ctx, left.handle).then((p) => p.close());
    await ctx.request.post(`/api/runs/${left.runId}/cancel`).catch(() => null);
    await seedOrgLimits(pa, left.orgId, NO_LIMITS).catch(() => null);
  } finally {
    await ctx.close().catch(() => null);
  }
  await rm(STATE, { force: true });
}

test.describe('BR-25: the total is below the guarantees', () => {
  test('over-allocated setup, phase 1 (a stack with a total): an org takes the free guarantee and one run is left running', async ({
    browser,
  }) => {
    const cpu = await cpuFigures();
    test.skip(
      await overAllocated(),
      'phase 1 needs a stack that is not over-allocated; phase 2 runs on the restarted one',
    );
    test.skip(cpu.maximum === null, 'needs a platform total');
    await dropLeftover(browser);
    await ensureGuaranteeRoom(pa, { cpuMillicores: 2_000, memoryMiB: 0 });
    // Two cores are enough to raise and lower; taking every free core would leave the other specs without a guarantee
    // for as long as the state waits for phase 2.
    const guaranteedMillicores = 2_000;

    const name = `e2e-over-${tag()}`;
    const handle = `${name}-own`;
    const org = await createOrg(pa, name, name);
    await seedOrgLimits(pa, org.id, {
      // One core of Maximum above the guarantee, so phase 2 can raise the guarantee without touching the Maximum.
      cpu: { guaranteed: guaranteedMillicores, maximum: guaranteedMillicores + 1_000 },
      memory: { guaranteed: 0, maximum: 16_384 },
    });
    const ctx = await browser.newContext();
    try {
      const page = await ctx.newPage();
      await inviteAndSignIn(page, pa, org.id, handle, 'owner', { type: 'org' });
      const install = InstallResponse.parse(
        await ok(await page.request.post('/api/connections/fake/install'), 201, 'install fake connection'),
      );
      const url = new URL(install.url);
      const callback = await page.request.get(`${url.pathname}${url.search}`, { maxRedirects: 0 });
      expect(callback.status(), 'fake install callback').toBe(302);
      const connectionId = new URL(callback.headers()['location'] ?? '', 'http://localhost').searchParams.get(
        'connection',
      );
      expect(connectionId, 'fake install callback location').toBeTruthy();
      const project = ProjectDto.parse(
        await ok(
          await page.request.post('/api/projects', {
            data: { connectionId: connectionId ?? '', repoPath: REPO, triggerMode: 'webhook' },
          }),
          201,
          'create project',
        ),
      );
      await setRunnerSize(page.request, project.id, RUNNER_SIZE);
      const agent = AgentDto.parse(await ok(await page.request.get(`/api/projects/${project.id}/agent`), 200, 'agent'));
      await ok(
        await page.request.put(`/api/agents/${agent.id}/credential`, {
          data: { type: 'api_key', value: `sk-ant-e2e-${randomBytes(8).toString('hex')}` },
        }),
        200,
        'set credential',
      );
      RuleDto.parse(
        await ok(
          await page.request.post(`/api/projects/${project.id}/rules`, {
            data: {
              command: 'e2e-run',
              labelFilter: [],
              target: 'any',
              enabled: true,
              kind: 'prompt',
              prompt: 'Reply with one short sentence.',
            },
          }),
          201,
          'create rule',
        ),
      );
      const ticketNumber = randomInt(100_000, 1_000_000_000);
      await ok(
        await page.request.post('/dev/fake/tickets', {
          data: { repoPath: REPO, number: ticketNumber, kind: 'pr', title: `over ${tag()}` },
        }),
        201,
        'fake ticket',
      );
      const comment = CommentResult.parse(
        await ok(
          await page.request.post('/dev/fake/comments', {
            data: {
              repoPath: REPO,
              ticketNumber,
              body: '/e2e-run',
              deliver: 'webhook',
              projectId: project.id,
              author: handle,
            },
          }),
          201,
          'fake comment',
        ),
      );
      expect(comment.runId, `comment outcome ${comment.outcome}`).toBeTruthy();
      const runId = comment.runId ?? '';
      await waitForStatus(page, runId, 'idle', 120_000);
      const restartTotalMillicores = Math.floor((await cpuFigures()).guaranteed / 2);
      const saved: Saved = {
        orgId: org.id,
        name,
        handle,
        runId,
        guaranteedMillicores,
        restartTotalMillicores,
      };
      await writeFile(STATE, JSON.stringify(saved));
      console.log(
        `TC-25.4 phase 2: restart the stack with RESOURCE_POOL_CPU_MILLICORES=${restartTotalMillicores}, then run phase 2 with E2E_REQUIRE_OVER_ALLOCATED=1`,
      );
    } finally {
      await ctx.close().catch(() => null);
    }
  });

  test('TC-25.4 phase 2 (the restarted stack with the total below the guarantees): a raise is rejected, a lowering saves, the run keeps running', async ({
    browser,
  }) => {
    const over = await overAllocated();
    const saved = await readState();
    if (REQUIRE_PHASE_2) {
      expect(over, 'phase 2 needs a stack whose total is below the guarantees: restart it with the lower total').toBe(
        true,
      );
      expect(saved, 'phase 2 needs the state file that phase 1 writes: run phase 1 first').not.toBeNull();
    }
    test.skip(!over, 'phase 2 needs a stack whose total is below the guarantees');
    test.skip(saved === null, 'needs the state file that phase 1 writes');
    if (saved === null) return;
    const cores = saved.guaranteedMillicores / 1000;
    const field = (page: import('@playwright/test').Page, kind: 'Guaranteed' | 'Maximum') =>
      page.getByRole('textbox', { name: `${saved.name} ${kind} CPU (cores)`, exact: true });
    const review = (page: import('@playwright/test').Page) =>
      page.getByRole('button', { name: 'Review changes', exact: true });
    const dialog = (page: import('@playwright/test').Page) => page.getByRole('dialog', { name: 'Review changes' });

    const ctx = await platformAdminContext(browser);
    const ownerCtx = await browser.newContext();
    try {
      // Signed in first, so the clean-up below can cancel the run whatever fails after this.
      const ownerPage = await signInAs(ownerCtx, saved.handle);
      const page = await ctx.newPage();
      await page.goto('/platform/capacity');
      await expect(page.getByRole('heading', { name: 'Capacity', level: 1 })).toBeVisible();
      await expect(page.getByText(BANNER, { exact: true })).toBeVisible();

      // A raise of the guarantee only (the Maximum is left within the total's reach): the review shows the error, Save
      // all is blocked, and the route refuses the same change with 409 not_reducing.
      await field(page, 'Guaranteed').fill(String(cores + 1));
      await review(page).click();
      await expect(page.getByText(RAISE_ERROR, { exact: true })).toBeVisible();
      await expect(dialog(page).getByRole('button', { name: 'Save all', exact: true })).toBeDisabled();
      const before = await allocationRow(saved.orgId);
      const raised = await pa.put('/api/platform/resource-allocations', {
        data: {
          rows: [
            {
              orgId: saved.orgId,
              version: before.version,
              limits: {
                cpu: { guaranteed: saved.guaranteedMillicores + 1_000, maximum: before.limits.cpu.maximum },
                memory: before.limits.memory,
              },
            },
          ],
        },
      });
      expect(raised.status(), `the raise is refused: ${await raised.text()}`).toBe(409);
      expect(await raised.text(), 'the raise is refused as not reducing').toContain('not_reducing');
      expect((await allocationRow(saved.orgId)).limits.cpu.guaranteed, 'the guarantee did not change').toBe(
        saved.guaranteedMillicores,
      );

      // A lowering: the total stays over, and the save is accepted.
      await page.reload();
      await expect(page.getByText(BANNER, { exact: true })).toBeVisible();
      await field(page, 'Guaranteed').fill(String(cores - 1));
      await review(page).click();
      await dialog(page).getByRole('button', { name: 'Save all', exact: true }).click();
      await expect(page.getByText('Capacity saved', { exact: true })).toBeVisible();
      expect((await allocationRow(saved.orgId)).limits.cpu.guaranteed).toBe(saved.guaranteedMillicores - 1_000);

      // The run that was running when the total was lowered is still running.
      const run = await runOf(ownerPage, saved.runId);
      expect(run.status, 'the running run was not stopped').toBe('idle');
      expect(run.waitReason, 'the running run shows no wait reason').toBeNull();
    } finally {
      const ownerApi = ownerCtx.request;
      await ownerApi.post(`/api/runs/${saved.runId}/cancel`).catch(() => null);
      await seedOrgLimits(pa, saved.orgId, NO_LIMITS).catch(() => null);
      await ctx.close().catch(() => null);
      await ownerCtx.close().catch(() => null);
      await rm(STATE, { force: true });
    }
  });
});
