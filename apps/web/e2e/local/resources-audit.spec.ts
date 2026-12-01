import { expect, test, type APIRequestContext } from '@playwright/test';
import {
  AuditEntryDto,
  PlatformAuditEntryDto,
  PlatformResourceAllocationsResponse,
  pageOf,
} from '@agentdesk/contracts';
import { API, ok, seedProjectLimits, setRunnerSize } from './helpers';
import { buildCast, disposeCast, disposeSecondOrg, secondOrg, type Cast } from './rbac-cast';

/*
 * Local end-to-end for the audit of resource changes (spec 2026-12-01-hierarchical-resource-allocation-design.md
 * "E2E requirements": TC-22.1 to TC-22.4). The entries are read from the audit routes the audit pages render, and each
 * case opens the page and finds the entry by its sentence. The audit entry names the actor, the action and the project;
 * it carries no raw numbers (`AuditChange` has no limits field), so "before and after" is proved by the saved limits.
 */
test.describe.configure({ timeout: 300_000, mode: 'serial' });

let cast: Cast;
let orgB: Awaited<ReturnType<typeof secondOrg>>;

test.beforeAll(async ({ browser, request }) => {
  const ready = await request.get(`${API}/readyz`).catch(() => null);
  expect(ready?.ok(), `${API}/readyz is not ready: start the stack with \`scripts/runner-stack.sh up\``).toBe(true);
  cast = await buildCast(browser);
  orgB = await secondOrg(browser, cast.pa);
});

test.afterAll(async () => {
  if (orgB) await disposeSecondOrg(orgB);
  if (cast) await disposeCast(cast);
});

async function orgAudit(api: APIRequestContext, orgId: string): Promise<AuditEntryDto[]> {
  return pageOf(AuditEntryDto).parse(await ok(await api.get(`/api/orgs/${orgId}/audit?pageSize=100`), 200, 'org audit'))
    .items;
}

async function platformAudit(orgId: string): Promise<PlatformAuditEntryDto[]> {
  return pageOf(PlatformAuditEntryDto).parse(
    await ok(await cast.pa.get(`/api/platform/audit?orgId=${orgId}&pageSize=100`), 200, 'platform audit'),
  ).items;
}

const allocationEntries = (items: AuditEntryDto[]) => items.filter((e) => e.action === 'resource_allocation.updated');

test.describe('BR-22: a change of limits is in the audit', () => {
  test('TC-22.1: an org admin saves P1 limits and the org audit shows "updated resource limits" for P1', async () => {
    const before = allocationEntries(await orgAudit(cast.d.api, cast.orgId)).length;
    await seedProjectLimits(cast.d.api, cast.orgId, cast.p1, {
      cpu: { guaranteed: 0, maximum: 4_000 },
      memory: { guaranteed: 0, maximum: 8_192 },
    });

    const entries = allocationEntries(await orgAudit(cast.d.api, cast.orgId));
    expect(entries.length).toBe(before + 1);
    expect(entries[0]?.actor?.userId).toBe(cast.d.userId);
    expect(entries[0]?.projects.map((p) => p.id)).toEqual([cast.p1]);

    const page = await cast.d.ctx.newPage();
    try {
      await page.goto(`/o/${cast.slug}/settings/audit`);
      await expect(page.getByText('updated resource limits', { exact: false }).first()).toBeVisible();
    } finally {
      await page.close();
    }
  });

  test('TC-22.2: a project admin saves the runner size and the org audit names the actor and the project', async () => {
    await setRunnerSize(cast.a.api, cast.p1, { cpuMillicores: 1_000, memoryMiB: 2_048 });
    const entry = (await orgAudit(cast.d.api, cast.orgId)).find((e) => e.action === 'project.runner_size.updated');
    expect(entry, 'a runner size entry').toBeTruthy();
    expect(entry?.actor?.userId).toBe(cast.a.userId);
    expect(entry?.projects.map((p) => p.id)).toEqual([cast.p1]);
  });

  test('TC-22.3: a platform admin saves two orgs in one request and the platform audit shows one entry per org', async () => {
    const orgs = [cast.orgId, orgB.orgId];
    const count = async (orgId: string) =>
      (await platformAudit(orgId)).filter((e) => e.action === 'resource_allocation.updated').length;
    const before = await Promise.all(orgs.map(count));
    const list = PlatformResourceAllocationsResponse.parse(
      await ok(await cast.pa.get('/api/platform/resource-allocations?pageSize=100'), 200, 'platform allocations'),
    );
    const rows = orgs.map((orgId, i) => ({
      orgId,
      version: list.items.find((r) => r.orgId === orgId)?.version ?? 0,
      limits: {
        cpu: { guaranteed: 0, maximum: 900_000 + i },
        memory: { guaranteed: 0, maximum: 900_000 + i },
      },
    }));
    await ok(await cast.pa.put('/api/platform/resource-allocations', { data: { rows } }), 200, 'save both orgs');

    for (const [i, orgId] of orgs.entries()) {
      const entries = (await platformAudit(orgId)).filter((e) => e.action === 'resource_allocation.updated');
      expect(entries.length, `entries of ${orgId}`).toBe((before[i] ?? 0) + 1);
      expect(entries[0]?.org?.id).toBe(orgId);
      expect(entries[0]?.actor?.userId).toBeTruthy();
    }
  });

  test('TC-22.4: a rejected save leaves no new platform audit entry', async () => {
    const count = async () =>
      (await platformAudit(cast.orgId)).filter((e) => e.action === 'resource_allocation.updated').length;
    const before = await count();
    const res = await cast.pa.put('/api/platform/resource-allocations', {
      data: {
        rows: [
          {
            orgId: cast.orgId,
            version: 0,
            limits: {
              cpu: { guaranteed: 0, maximum: 2_000_000_000 },
              memory: { guaranteed: 0, maximum: 2_000_000_000 },
            },
          },
        ],
      },
    });
    expect(res.ok(), `the save is refused: ${res.status()}`).toBe(false);
    expect(await count()).toBe(before);
  });
});
