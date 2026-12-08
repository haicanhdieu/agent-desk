import { randomBytes, randomInt } from 'node:crypto';
import { readFile, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { expect, test, type APIRequestContext, type Browser, type BrowserContext, type Page } from '@playwright/test';
import {
  AgentDto,
  InstallResponse,
  PlatformResourceAllocationsResponse,
  PlatformResourcePoolSchema,
  ProjectDto,
  RuleDto,
  type AllocationLimits,
} from '@agentdesk/contracts';
import {
  AMPLE_LIMITS,
  API,
  CommentResult,
  REPO,
  asPlatformAdmin,
  createOrg,
  inviteAndSignIn,
  mappedAuthorOn,
  ok,
  platformAdminContext,
  runOf,
  seedOrgLimits,
  seedProjectLimits,
  setRunnerSize,
  signInAs,
  waitForStatus,
} from './helpers';

/*
 * Local end-to-end for a platform whose total is not set (spec 2026-12-01-hierarchical-resource-allocation-design.md
 * "E2E requirements": TC-26.3, TC-28.2, TC-28.3).
 *
 * The total comes from the stack's environment (RESOURCE_POOL_CPU_MILLICORES and RESOURCE_POOL_MEMORY_MIB). Config reads a
 * blank value as unset, so the unset stack is the normal one started with both keys blank, without editing .env:
 *
 *   RESOURCE_POOL_CPU_MILLICORES= RESOURCE_POOL_MEMORY_MIB= scripts/runner-stack.sh up
 *
 * TC-26.3 and TC-28.2 run on that stack and skip on a stack that has a total. TC-28.3 needs the same two orgs on a stack
 * restarted with the total set: TC-28.2 writes its orgs and blocked runs to a state file, and TC-28.3 reads it, so run
 * the spec once on the unset stack, restart the stack with the keys set, and run it again.
 */
test.describe.configure({ timeout: 300_000, mode: 'serial' });

const STATE = join(tmpdir(), 'agentdesk-e2e-platform-unset.json');
/** What one run reserves: small, so the limits below never hold a run back once the total is set. */
const RUNNER_SIZE = { cpuMillicores: 500, memoryMiB: 1024 };
const NOT_SET_NOTE = 'Blocked: platform capacity is not set';
const NOT_SET_BANNER = 'Platform capacity is not set. Runs wait until the operator sets it.';
const REPOS = [REPO, 'dev/demo-2'] as const;

let pa: APIRequestContext;
let poolSet: boolean;

test.beforeAll(async ({ request }) => {
  const ready = await request.get(`${API}/readyz`).catch(() => null);
  expect(ready?.ok(), `${API}/readyz is not ready: start the stack with \`scripts/runner-stack.sh up\``).toBe(true);
  pa = await asPlatformAdmin();
  const pool = PlatformResourcePoolSchema.parse(await ok(await pa.get('/api/platform/resource-pool'), 200, 'pool'));
  poolSet = pool.figures.cpu.maximum !== null;
});

test.afterAll(async () => {
  await pa?.dispose().catch(() => null);
});

const tag = (): string => randomBytes(4).toString('hex');

interface Tenant {
  orgId: string;
  slug: string;
  handle: string;
  projectId: string;
  repo: string;
  runId: string;
  ticketNumber: number;
}

interface Owner {
  ctx: BrowserContext;
  page: Page;
  api: APIRequestContext;
}

async function signInOwner(browser: Browser, orgId: string, handle: string): Promise<Owner> {
  const ctx = await browser.newContext();
  const page = await ctx.newPage();
  await inviteAndSignIn(page, pa, orgId, handle, 'owner', { type: 'org' });
  return { ctx, page, api: ctx.request };
}

/** A fresh org with ample limits, an owner, a project on `repo` with a credential and the rule `/unset-run`, and one run waiting on it. */
async function tenantWithRun(browser: Browser, repo: string): Promise<{ tenant: Tenant; owner: Owner }> {
  const t = tag();
  const slug = `e2e-unset-${t}`;
  const org = await createOrg(pa, slug, slug);
  await seedOrgLimits(pa, org.id, AMPLE_LIMITS);
  const handle = `e2e-unset-own-${t}`;
  const owner = await signInOwner(browser, org.id, handle);

  const install = InstallResponse.parse(
    await ok(await owner.api.post('/api/connections/fake/install'), 201, 'install fake connection'),
  );
  const url = new URL(install.url);
  const callback = await owner.api.get(`${url.pathname}${url.search}`, { maxRedirects: 0 });
  expect(callback.status(), 'fake install callback').toBe(302);
  const connectionId = new URL(callback.headers()['location'] ?? '', 'http://localhost').searchParams.get('connection');
  expect(connectionId, 'fake install callback location').toBeTruthy();

  const project = ProjectDto.parse(
    await ok(
      await owner.api.post('/api/projects', {
        data: { connectionId: connectionId ?? '', repoPath: repo, triggerMode: 'webhook' },
      }),
      201,
      `create project ${repo}`,
    ),
  );
  await setRunnerSize(owner.api, project.id, RUNNER_SIZE);
  await seedProjectLimits(owner.api, org.id, project.id, AMPLE_LIMITS);
  const agent = AgentDto.parse(await ok(await owner.api.get(`/api/projects/${project.id}/agent`), 200, 'agent'));
  await ok(
    await owner.api.put(`/api/agents/${agent.id}/credential`, {
      data: { type: 'api_key', value: `sk-ant-e2e-${randomBytes(8).toString('hex')}` },
    }),
    200,
    'set credential',
  );
  RuleDto.parse(
    await ok(
      await owner.api.post(`/api/projects/${project.id}/rules`, {
        data: {
          command: 'unset-run',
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
    await owner.api.post('/dev/fake/tickets', {
      data: { repoPath: repo, number: ticketNumber, kind: 'pr', title: `unset ${handle}` },
    }),
    201,
    'fake ticket',
  );
  const as = await mappedAuthorOn(owner.api, project.id);
  const comment = CommentResult.parse(
    await ok(
      await owner.api.post('/dev/fake/comments', {
        data: {
          repoPath: repo,
          ticketNumber,
          body: '/unset-run',
          deliver: 'webhook',
          projectId: project.id,
          author: as.providerLogin,
          authorId: as.providerUserId,
        },
      }),
      201,
      'fake comment',
    ),
  );
  expect(comment.runId, `comment outcome ${comment.outcome}`).toBeTruthy();
  return {
    tenant: {
      orgId: org.id,
      slug,
      handle,
      projectId: project.id,
      repo,
      runId: comment.runId ?? '',
      ticketNumber,
    },
    owner,
  };
}

async function orgRow(orgId: string) {
  const list = PlatformResourceAllocationsResponse.parse(
    await ok(await pa.get('/api/platform/resource-allocations?pageSize=100'), 200, 'platform allocations'),
  );
  const found = list.items.find((r) => r.orgId === orgId);
  expect(found, `org ${orgId} is in the allocation list`).toBeTruthy();
  return found as NonNullable<typeof found>;
}

const NONE: AllocationLimits = { cpu: { guaranteed: 0, maximum: 0 }, memory: { guaranteed: 0, maximum: 0 } };

test.describe('BR-26: the total unset blocks guarantees above 0', () => {
  test('TC-26.3: a guarantee above 0 cannot be set on the page, the API rejects it, and the org is unchanged after a reload', async ({
    browser,
  }) => {
    test.skip(poolSet, 'needs a stack started with both RESOURCE_POOL_* keys blank');
    const name = `e2e-unset-cap-${tag()}`;
    const org = await createOrg(pa, name, name);
    const ctx = await platformAdminContext(browser);
    try {
      const page = await ctx.newPage();
      await page.goto('/platform/capacity');
      await expect(page.getByRole('heading', { name: 'Capacity', level: 1 })).toBeVisible();
      const guaranteedCpu = page.getByRole('slider', { name: `${name} Guaranteed CPU (cores)`, exact: true });
      await expect(guaranteedCpu).toBeVisible();
      await guaranteedCpu.fill('1000');
      await expect(guaranteedCpu).toHaveValue('0');
      await expect(page.getByRole('button', { name: 'Review changes', exact: true })).toBeDisabled();

      // The API refuses the same save, whole, with the pool_unset code.
      const version = (await orgRow(org.id)).version;
      const res = await pa.put('/api/platform/resource-allocations', {
        data: {
          rows: [
            {
              orgId: org.id,
              version,
              limits: { cpu: { guaranteed: 1_000, maximum: 1_000 }, memory: { guaranteed: 0, maximum: 0 } },
            },
          ],
        },
      });
      expect(res.status(), await res.text()).toBe(409);
      expect(await res.text()).toContain('pool_unset');

      await page.reload();
      await expect(page.getByRole('slider', { name: `${name} Guaranteed CPU (cores)`, exact: true })).toHaveValue('0');
      expect((await orgRow(org.id)).limits).toEqual(NONE);
    } finally {
      await ctx.close().catch(() => null);
    }
  });
});

test.describe('BR-28: the total unset blocks every run', () => {
  test('TC-28.2: with the total unset, a run in each of two orgs with limits is blocked and neither starts', async ({
    browser,
  }) => {
    test.skip(poolSet, 'needs a stack started with both RESOURCE_POOL_* keys blank');
    const made: { tenant: Tenant; owner: Owner }[] = [];
    try {
      for (const repo of REPOS) made.push(await tenantWithRun(browser, repo));
      await writeFile(STATE, JSON.stringify(made.map((m) => m.tenant)));

      for (const { tenant, owner } of made) {
        await expect
          .poll(async () => (await runOf(owner.page, tenant.runId)).waitReason, { timeout: 60_000 })
          .toBe('pool_unset');
        const run = await runOf(owner.page, tenant.runId);
        expect(run.status).toBe('queued');

        const { page } = owner;
        await page.goto(`/o/${tenant.slug}/p/${tenant.projectId}/runs`);
        const link = page.getByRole('link', { name: `Run ${run.number}`, exact: true });
        await expect(link).toBeVisible();
        await expect(page.getByRole('row').filter({ has: link })).toContainText(NOT_SET_NOTE);
        await link.click();
        await expect(page.getByRole('status', { name: 'Waiting for capacity' })).toContainText(NOT_SET_NOTE);

        // The project's Limits tab and the org's Resources tab show the platform-unset state.
        await page.goto(`/o/${tenant.slug}/p/${tenant.projectId}/desk/agent?tab=limits`);
        await expect(page.getByText(NOT_SET_BANNER, { exact: true })).toBeVisible();
        await page.goto(`/o/${tenant.slug}/settings/resources`);
        await expect(page.getByText(NOT_SET_BANNER, { exact: true })).toBeVisible();
        await expect(page.getByText('Project limits can be set once the platform capacity is set.')).toBeVisible();

        expect((await runOf(page, tenant.runId)).status, 'still not started').toBe('queued');
      }
    } finally {
      for (const m of made) {
        // The blocked runs stay queued: TC-28.3 starts them once the stack has a total.
        await m.owner.ctx.close().catch(() => null);
      }
    }
  });

  test('TC-28.3: once the total is set and the limits are set, the blocked run starts', async ({ browser }) => {
    test.skip(
      !poolSet,
      'needs the stack restarted with the total set (own stack), after TC-28.2 ran on the unset stack',
    );
    const saved = JSON.parse(await readFile(STATE, 'utf8').catch(() => '[]')) as Tenant[];
    test.skip(saved.length === 0, 'needs the state file TC-28.2 writes on the unset stack');
    for (const tenant of saved) {
      const ctx = await browser.newContext();
      const owner: Owner = { ctx, page: await signInAs(ctx, tenant.handle), api: ctx.request };
      try {
        // The platform admin's org limits and the org owner's project limits were saved on the unset stack (TC-28.2)
        // and survive the restart: save them again (the platform route and the org route) and the run must start.
        await seedOrgLimits(pa, tenant.orgId, AMPLE_LIMITS);
        await seedProjectLimits(owner.api, tenant.orgId, tenant.projectId, AMPLE_LIMITS);
        await waitForStatus(owner.page, tenant.runId, 'idle', 120_000);

        await owner.page.goto(`/o/${tenant.slug}/p/${tenant.projectId}/runs`);
        const { number } = await runOf(owner.page, tenant.runId);
        const link = owner.page.getByRole('link', { name: `Run ${number}`, exact: true });
        await expect(link).toBeVisible();
        await expect(owner.page.getByRole('row').filter({ has: link })).not.toContainText(NOT_SET_NOTE);
      } finally {
        await owner.api.post(`/api/runs/${tenant.runId}/cancel`).catch(() => null);
        await owner.ctx.close().catch(() => null);
      }
    }
  });
});
