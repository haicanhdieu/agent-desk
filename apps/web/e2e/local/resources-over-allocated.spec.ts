import { randomBytes, randomInt } from 'node:crypto';
import { readFile, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { expect, test, type APIRequestContext } from '@playwright/test';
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

/*
 * Local end-to-end for a platform total that is below the org guarantees (spec
 * 2026-12-01-hierarchical-resource-allocation-design.md "E2E requirements": TC-25.4).
 *
 * The total comes from the stack's environment, and orgs hold guarantees in the database, so the state needs two phases
 * like TC-28.4 of resources-compat.spec.ts:
 *   phase 1, a stack with a total: the free guarantee is made room for (ensureGuaranteeRoom), a holder org takes 2 cores
 *     of it and the org under test takes every other free whole core, and one run is left running in the org under test.
 *     A state file records them and the total phase 2 must run on. Run it first.
 *   phase 2, the same stack restarted with the total 2 cores below what is guaranteed (the state file's
 *     `restartTotalMillicores`), for example RESOURCE_POOL_CPU_MILLICORES=<that number> scripts/runner-stack.sh up
 *     (the keys keep their other value): the warning shows, a raise is rejected, a lowering saves, the run keeps running.
 *     The total must stay at or above the org's own guarantee: its maximum equals it, and a maximum above the total is
 *     refused inline (BR-6), which would block any save of that row. The holder org carries the rest of the overage.
 *     Phase 2 gives both orgs' limits back at its end, so run it to the end.
 * Each phase skips on the other kind of stack.
 */
test.describe.configure({ timeout: 300_000, mode: 'serial' });

const STATE = join(tmpdir(), 'agentdesk-e2e-over-allocated.json');
const RUNNER_SIZE: RunnerSize = { cpuMillicores: 500, memoryMiB: 512 };
const BANNER =
  'Platform capacity is below what organizations are guaranteed. Running runs keep going. You can save only changes that do not raise any guarantee.';
const RAISE_ERROR =
  'Platform capacity is below what organizations are guaranteed. Lower a guarantee instead of raising it.';
/** The guarantee the holder org keeps, so the restart total can sit under the sum and above the org's own guarantee. */
const HOLDER_MILLICORES = 2_000;
const NO_LIMITS: AllocationLimits = { cpu: { guaranteed: 0, maximum: 0 }, memory: { guaranteed: 0, maximum: 0 } };

interface Saved {
  orgId: string;
  name: string;
  handle: string;
  runId: string;
  guaranteedMillicores: number;
  holderOrgId: string;
  restartTotalMillicores: number;
}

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

test.describe('BR-25: the total is below the guarantees', () => {
  test('TC-25.4 phase 1 (a stack with a total): an org takes the free guarantee and one run is left running', async ({
    browser,
  }) => {
    const cpu = await cpuFigures();
    test.skip(
      await overAllocated(),
      'phase 1 needs a stack that is not over-allocated; phase 2 runs on the restarted one',
    );
    test.skip(cpu.maximum === null, 'needs a platform total');
    await ensureGuaranteeRoom(pa, { cpuMillicores: HOLDER_MILLICORES + 1_000, memoryMiB: 0 });
    const room = await cpuFigures();
    const free = (room.maximum ?? 0) - room.guaranteed;
    const guaranteedMillicores = Math.floor((free - HOLDER_MILLICORES) / 1000) * 1000;
    const holder = await createOrg(pa, `e2e-over-hold-${tag()}`, `e2e-over-hold-${tag()}`);
    await seedOrgLimits(pa, holder.id, {
      cpu: { guaranteed: HOLDER_MILLICORES, maximum: HOLDER_MILLICORES },
      memory: { guaranteed: 0, maximum: 16_384 },
    });

    const name = `e2e-over-${tag()}`;
    const handle = `${name}-own`;
    const org = await createOrg(pa, name, name);
    await seedOrgLimits(pa, org.id, {
      cpu: { guaranteed: guaranteedMillicores, maximum: guaranteedMillicores },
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
      const restartTotalMillicores = (await cpuFigures()).guaranteed - HOLDER_MILLICORES;
      expect(restartTotalMillicores, 'the restart total keeps the org own guarantee under it').toBeGreaterThanOrEqual(
        guaranteedMillicores,
      );
      const saved: Saved = {
        orgId: org.id,
        name,
        handle,
        runId,
        guaranteedMillicores,
        holderOrgId: holder.id,
        restartTotalMillicores,
      };
      await writeFile(STATE, JSON.stringify(saved));
    } finally {
      await ctx.close().catch(() => null);
    }
  });

  test('TC-25.4 phase 2 (the restarted stack with the total below the guarantees): a raise is rejected, a lowering saves, the run keeps running', async ({
    browser,
  }) => {
    test.skip(!(await overAllocated()), 'phase 2 needs a stack whose total is below the guarantees');
    const saved = JSON.parse(await readFile(STATE, 'utf8').catch(() => 'null')) as Saved | null;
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
      const page = await ctx.newPage();
      await page.goto('/platform/capacity');
      await expect(page.getByRole('heading', { name: 'Capacity', level: 1 })).toBeVisible();
      await expect(page.getByText(BANNER, { exact: true })).toBeVisible();

      // A raise: the review shows the error, Save all is blocked, and the route refuses the same change.
      await field(page, 'Guaranteed').fill(String(cores + 1));
      await field(page, 'Maximum').fill(String(cores + 1));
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
                cpu: { guaranteed: saved.guaranteedMillicores + 1_000, maximum: saved.guaranteedMillicores + 1_000 },
                memory: before.limits.memory,
              },
            },
          ],
        },
      });
      expect(raised.ok(), `the raise is refused: ${raised.status()}`).toBe(false);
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
      const ownerPage = await signInAs(ownerCtx, saved.handle);
      const run = await runOf(ownerPage, saved.runId);
      expect(run.status, 'the running run was not stopped').toBe('idle');
      expect(run.waitReason, 'the running run shows no wait reason').toBeNull();
    } finally {
      const ownerApi = ownerCtx.request;
      await ownerApi.post(`/api/runs/${saved.runId}/cancel`).catch(() => null);
      await seedOrgLimits(pa, saved.orgId, NO_LIMITS).catch(() => null);
      await seedOrgLimits(pa, saved.holderOrgId, NO_LIMITS).catch(() => null);
      await ctx.close().catch(() => null);
      await ownerCtx.close().catch(() => null);
    }
  });
});
