import { randomBytes } from 'node:crypto';
import { expect, test, type APIRequestContext } from '@playwright/test';
import {
  OrgResourcesSchema,
  PlatformResourceAllocationsResponse,
  PlatformResourcePoolSchema,
  type AllocationLimits,
} from '@agentdesk/contracts';
import {
  exclusivePlatform,
  API,
  asPlatformAdmin,
  createOrg,
  inviteAndSignIn,
  ok,
  platformAdminContext,
  ensureGuaranteeRoom,
} from './helpers';

exclusivePlatform();

/*
 * Local end-to-end for the platform Capacity save (spec 2026-12-01-hierarchical-resource-allocation-design.md
 * "E2E requirements": TC-1.2, TC-7.5, TC-7.6, TC-23.6, TC-23.7). Every case makes fresh `e2e-<rand>` orgs at 0 and 0
 * (orgs cannot be deleted) and asserts their limits through the allocation route, never by position in the table.
 * The cases take the platform total from the running stack and size their numbers from it (a guarantee of one core
 * above what is free is over the total on any stack that has one).
 */
test.describe.configure({ timeout: 300_000, mode: 'serial' });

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

async function row(orgId: string) {
  const list = PlatformResourceAllocationsResponse.parse(
    await ok(await pa.get('/api/platform/resource-allocations?pageSize=100'), 200, 'platform allocations'),
  );
  const found = list.items.find((r) => r.orgId === orgId);
  expect(found, `org ${orgId} is in the allocation list`).toBeTruthy();
  return found as NonNullable<typeof found>;
}

const limits = (cpuG: number, cpuM: number, memG: number, memM: number): AllocationLimits => ({
  cpu: { guaranteed: cpuG, maximum: cpuM },
  memory: { guaranteed: memG, maximum: memM },
});

/** Free guarantee on the platform: total minus what is given out (millicores and MiB), or null when the total is unset. */
async function freeCpu(): Promise<number | null> {
  const pool = PlatformResourcePoolSchema.parse(await ok(await pa.get('/api/platform/resource-pool'), 200, 'pool'));
  const { maximum, guaranteed } = pool.figures.cpu;
  return maximum === null ? null : maximum - guaranteed;
}

async function newOrg(): Promise<{ id: string; name: string }> {
  const t = tag();
  const name = `e2e-cap-${t}`;
  const org = await createOrg(pa, name, name);
  return { id: org.id, name };
}

test.describe('BR-1: an org gets limits from the platform admin', () => {
  test('TC-1.2: limits set on the Capacity page show on the org Resources tab, after a reload', async ({ browser }) => {
    test.skip((await freeCpu()) === null, 'needs a platform total');
    await ensureGuaranteeRoom(pa, { cpuMillicores: 4_000, memoryMiB: 16_384 });
    const org = await newOrg();
    const ctx = await platformAdminContext(browser);
    const owner = await browser.newContext();
    try {
      const page = await ctx.newPage();
      await page.goto('/platform/capacity');
      await expect(page.getByRole('heading', { name: 'Capacity', level: 1 })).toBeVisible();
      const field = (kind: 'Guaranteed' | 'Maximum', dim: 'CPU (cores)' | 'Memory (GB)') =>
        page.getByRole('slider', { name: `${org.name} ${kind} ${dim}`, exact: true });
      await expect(field('Maximum', 'CPU (cores)')).toBeVisible();
      // Millicores and MiB; Maximum first, because Guaranteed cannot pass it.
      await field('Maximum', 'CPU (cores)').fill('8000');
      await field('Maximum', 'Memory (GB)').fill('32768');
      await field('Guaranteed', 'CPU (cores)').fill('4000');
      await field('Guaranteed', 'Memory (GB)').fill('16384');
      await page.getByRole('button', { name: 'Review changes', exact: true }).click();
      await page
        .getByRole('dialog', { name: 'Review changes' })
        .getByRole('button', { name: 'Save all', exact: true })
        .click();
      await expect(page.getByText('Capacity saved', { exact: true })).toBeVisible();

      const ownerPage = await owner.newPage();
      await inviteAndSignIn(ownerPage, pa, org.id, `e2e-own-${tag()}`, 'owner', { type: 'org' });
      await ownerPage.goto(`/o/${org.name}/settings/resources`);
      await ownerPage.reload();
      const body = OrgResourcesSchema.parse(
        await ok(await owner.request.get(`/api/orgs/${org.id}/resources`), 200, 'org resources'),
      );
      expect([body.cpu.guaranteed, body.cpu.maximum]).toEqual([4_000, 8_000]);
      expect([body.memory.guaranteed, body.memory.maximum]).toEqual([16_384, 32_768]);
    } finally {
      await ctx.close().catch(() => null);
      await owner.close().catch(() => null);
    }
  });
});

test.describe('BR-7 and BR-23: one save is all or nothing', () => {
  test('TC-23.7: two valid org rows are saved together', async () => {
    const [a, b] = [await newOrg(), await newOrg()];
    const rows = await Promise.all(
      [a, b].map(async (o, i) => ({
        orgId: o.id,
        version: (await row(o.id)).version,
        limits: limits(0, 2_000 + i, 0, 2_048 + i),
      })),
    );
    await ok(await pa.put('/api/platform/resource-allocations', { data: { rows } }), 200, 'save two orgs');
    for (const [i, o] of [a, b].entries()) {
      expect((await row(o.id)).limits).toEqual(limits(0, 2_000 + i, 0, 2_048 + i));
    }
  });

  test('TC-23.6 and TC-7.5: a save with one row over the platform total is refused whole, and neither org changed', async () => {
    const free = await freeCpu();
    test.skip(free === null, 'needs a platform total');
    const [a, b] = [await newOrg(), await newOrg()];
    const over = (free ?? 0) + 1_000;
    const res = await pa.put('/api/platform/resource-allocations', {
      data: {
        rows: [
          { orgId: a.id, version: (await row(a.id)).version, limits: limits(1_000, 2_000, 0, 2_048) },
          { orgId: b.id, version: (await row(b.id)).version, limits: limits(over, over, 0, 2_048) },
        ],
      },
    });
    expect(res.ok(), `the save is refused: ${res.status()} ${await res.text()}`).toBe(false);
    expect((await row(a.id)).limits).toEqual(limits(0, 0, 0, 0));
    expect((await row(b.id)).limits).toEqual(limits(0, 0, 0, 0));
  });

  test('TC-7.6: a second save with a stale version is refused and the first values remain', async () => {
    const org = await newOrg();
    const stale = (await row(org.id)).version;
    await ok(
      await pa.put('/api/platform/resource-allocations', {
        data: { rows: [{ orgId: org.id, version: stale, limits: limits(0, 2_000, 0, 2_048) }] },
      }),
      200,
      'first save',
    );
    const second = await pa.put('/api/platform/resource-allocations', {
      data: { rows: [{ orgId: org.id, version: stale, limits: limits(0, 3_000, 0, 3_072) }] },
    });
    expect(second.status(), await second.text()).toBe(409);
    expect((await row(org.id)).limits).toEqual(limits(0, 2_000, 0, 2_048));
  });
});
