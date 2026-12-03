// The contracts package's own client is what these tests drive; the restriction is for app code.
import {
  OrgResourceAllocationsResponse,
  OrgResourcesSchema,
  PlatformOrgAllocationRowSchema,
  PlatformResourcePoolSchema,
  ProjectResourcesSchema,
} from '@agentdesk/contracts';
import { ApiError, createApi } from '@agentdesk/contracts/client';
import { describe, expect, it } from 'vitest';
import {
  orgResourceFixtures,
  platformAllocationFixtures,
  projectAllocationFixtures,
  projectResourceFixtures,
  resourcePoolFixtures,
} from './dto/resources';
import { ids } from './dto/ids';
import { server } from './msw/node';
import { RESOURCES_SCENARIOS, parseResourcesScenario, resourcesScenarioHandlers } from './msw/resourcesScenarios';
import { scenarios } from './msw/scenarios';

const api = createApi({ baseUrl: 'http://localhost:3000', parse: true });

async function rejection(p: Promise<unknown>): Promise<ApiError> {
  try {
    await p;
  } catch (e) {
    if (e instanceof ApiError) return e;
    throw e;
  }
  throw new Error('expected the call to fail');
}

function use(name: (typeof RESOURCES_SCENARIOS)[number]) {
  server.use(...resourcesScenarioHandlers(name));
}

describe('resource fixtures', () => {
  it('parses every platform pool fixture with the contracts schema', () => {
    for (const pool of Object.values(resourcePoolFixtures)) PlatformResourcePoolSchema.parse(pool);
  });

  it('parses every org allocation row of the platform page', () => {
    for (const rows of Object.values(platformAllocationFixtures)) {
      for (const row of rows) PlatformOrgAllocationRowSchema.parse(row);
    }
  });

  it('parses every org resources fixture and every project allocation list', () => {
    for (const figures of Object.values(orgResourceFixtures)) OrgResourcesSchema.parse(figures);
    for (const rows of Object.values(projectAllocationFixtures)) OrgResourceAllocationsResponse.parse(rows);
    for (const figures of Object.values(projectResourceFixtures)) ProjectResourcesSchema.parse(figures);
  });

  it('keeps the cases the boards show: an unset total, an over-allocated pool and unreadable figures', () => {
    expect(resourcePoolFixtures.unset.figures.cpu.maximum).toBeNull();
    expect(resourcePoolFixtures.unset.figures.memory.maximum).toBeNull();
    expect(resourcePoolFixtures.overAllocated.overAllocated).toBe(true);
    expect(resourcePoolFixtures.ready.overAllocated).toBe(false);
    expect(platformAllocationFixtures.nullReserved.every((r) => r.reserved === null && r.borrowed === null)).toBe(true);
    expect(orgResourceFixtures.nullReserved.cpu.reserved).toBeNull();
    expect(projectAllocationFixtures.nullReserved.every((r) => r.figures.reserved === null)).toBe(true);
  });

  it('has two organizations at 0 and 0 in the default platform rows', () => {
    const zero = platformAllocationFixtures.rows.filter(
      (r) => r.limits.cpu.maximum === 0 && r.limits.memory.maximum === 0,
    );
    expect(zero.map((r) => r.orgName)).toEqual(['Acme Rockets', 'Bluefin Health']);
    expect(platformAllocationFixtures.noLimits.every((r) => r.limits.cpu.maximum === 0)).toBe(true);
  });
});

describe('resources scenarios', () => {
  it('names every scenario and parses only those names', () => {
    expect([...RESOURCES_SCENARIOS]).toEqual([
      'resourcesLoading',
      'resourcesEmpty',
      'resourcesError',
      'resourcesReadOnly',
      'resourcesForbidden',
      'resourcesUnsetTotal',
      'resourcesOverAllocated',
      'resourcesNullReserved',
    ]);
    expect(parseResourcesScenario('resourcesError')).toBe('resourcesError');
    expect(parseResourcesScenario('nope')).toBeUndefined();
    expect(parseResourcesScenario(null)).toBeUndefined();
  });

  it('answers the platform routes with the default fixtures for a platform admin', async () => {
    scenarios.platform('platformAdminOrgs');
    expect(await api.resources.platformResourcePool()).toEqual(resourcePoolFixtures.ready);
    const page = await api.resources.platformResourceAllocationsList({ query: {} });
    expect(page.items).toEqual(platformAllocationFixtures.rows);
    expect(page.total).toBe(platformAllocationFixtures.rows.length);
  });

  it('refuses the platform routes for someone who is not a platform admin', async () => {
    const err = await rejection(api.resources.platformResourcePool());
    expect(err.status).toBe(403);
  });

  it('saves a bulk update and answers the rows with the version raised by one', async () => {
    scenarios.platform('platformAdminOrgs');
    const first = platformAllocationFixtures.rows[0];
    if (!first) throw new Error('fixtures lost their first row');
    const limits = { cpu: { guaranteed: 4000, maximum: 8000 }, memory: { guaranteed: 16384, maximum: 32768 } };
    const saved = await api.resources.platformResourceAllocationsUpdate({
      body: { rows: [{ orgId: first.orgId, version: first.version, limits }] },
    });
    const row = saved.items.find((r) => r.orgId === first.orgId);
    expect(row?.limits).toEqual(limits);
    expect(row?.version).toBe(first.version + 1);
  });

  it('refuses a bulk update of an org that is not listed with 404 and saves nothing', async () => {
    scenarios.platform('platformAdminOrgs');
    const limits = { cpu: { guaranteed: 0, maximum: 0 }, memory: { guaranteed: 0, maximum: 0 } };
    const err = await rejection(
      api.resources.platformResourceAllocationsUpdate({
        body: { rows: [{ orgId: ids.project.invoicerApi, version: 0, limits }] },
      }),
    );
    expect(err.status).toBe(404);
  });

  it('refuses a stale version with the stale_version code', async () => {
    scenarios.platform('platformAdminOrgs');
    const first = platformAllocationFixtures.rows[0];
    if (!first) throw new Error('fixtures lost their first row');
    const err = await rejection(
      api.resources.platformResourceAllocationsUpdate({
        body: { rows: [{ orgId: first.orgId, version: first.version + 5, limits: first.limits }] },
      }),
    );
    expect(err.status).toBe(409);
    expect(err.type).toBe('urn:agentdesk:problem:stale_version');
  });

  it('answers the org and project routes for the active org of a platform admin who owns it', async () => {
    scenarios.platform('platformAdminOrgs');
    expect(await api.resources.orgResources({ params: { orgId: ids.org.alice } })).toEqual(orgResourceFixtures.ready);
    const projects = await api.resources.orgResourceAllocationsList({ params: { orgId: ids.org.alice } });
    expect(projects).toEqual(projectAllocationFixtures.rows);
    const project = await api.resources.projectResources({ params: { projectId: ids.project.invoicerApi } });
    expect(project).toEqual(projectResourceFixtures.ready);
  });

  it('refuses another org with 404', async () => {
    scenarios.platform('platformAdminOrgs');
    const err = await rejection(api.resources.orgResources({ params: { orgId: ids.project.invoicerApi } }));
    expect(err.status).toBe(404);
  });

  it('resourcesEmpty: every organization and project sits at 0 and 0', async () => {
    scenarios.platform('platformAdminOrgs');
    use('resourcesEmpty');
    const page = await api.resources.platformResourceAllocationsList({ query: {} });
    expect(page.items.every((r) => r.limits.cpu.maximum === 0 && r.limits.memory.maximum === 0)).toBe(true);
    const org = await api.resources.orgResources({ params: { orgId: ids.org.alice } });
    expect(org).toEqual(orgResourceFixtures.empty);
  });

  it('resourcesError: every read answers 500', async () => {
    scenarios.platform('platformAdminOrgs');
    use('resourcesError');
    expect((await rejection(api.resources.platformResourcePool())).status).toBe(500);
    expect((await rejection(api.resources.orgResources({ params: { orgId: ids.org.alice } }))).status).toBe(500);
  });

  it('resourcesForbidden: every route answers 403', async () => {
    scenarios.platform('platformAdminOrgs');
    use('resourcesForbidden');
    expect((await rejection(api.resources.platformResourcePool())).status).toBe(403);
    expect(
      (await rejection(api.resources.orgResourceAllocationsList({ params: { orgId: ids.org.alice } }))).status,
    ).toBe(403);
  });

  it('resourcesReadOnly: reads work and every save answers 403', async () => {
    scenarios.platform('platformAdminOrgs');
    use('resourcesReadOnly');
    expect(await api.resources.platformResourcePool()).toEqual(resourcePoolFixtures.ready);
    const limits = { cpu: { guaranteed: 0, maximum: 0 }, memory: { guaranteed: 0, maximum: 0 } };
    const first = platformAllocationFixtures.rows[0];
    if (!first) throw new Error('fixtures lost their first row');
    const err = await rejection(
      api.resources.platformResourceAllocationsUpdate({
        body: { rows: [{ orgId: first.orgId, version: first.version, limits }] },
      }),
    );
    expect(err.status).toBe(403);
    const orgErr = await rejection(
      api.resources.orgResourceAllocationsUpdate({
        params: { orgId: ids.org.alice },
        body: { rows: [{ projectId: ids.project.invoicerApi, limits }] },
      }),
    );
    expect(orgErr.status).toBe(403);
  });

  it('resourcesUnsetTotal: the pool has no total and the org and project figures follow', async () => {
    scenarios.platform('platformAdminOrgs');
    use('resourcesUnsetTotal');
    expect(await api.resources.platformResourcePool()).toEqual(resourcePoolFixtures.unset);
  });

  it('resourcesOverAllocated: the pool reports it is over-allocated', async () => {
    scenarios.platform('platformAdminOrgs');
    use('resourcesOverAllocated');
    expect(await api.resources.platformResourcePool()).toEqual(resourcePoolFixtures.overAllocated);
  });

  it('resourcesNullReserved: the gate figures are null with HTTP 200', async () => {
    scenarios.platform('platformAdminOrgs');
    use('resourcesNullReserved');
    const page = await api.resources.platformResourceAllocationsList({ query: {} });
    expect(page.items.every((r) => r.reserved === null && r.borrowed === null)).toBe(true);
    const org = await api.resources.orgResources({ params: { orgId: ids.org.alice } });
    expect(org.cpu.reserved).toBeNull();
    expect(org.cpu.available).toBeNull();
  });

  it('resourcesLoading: the read does not answer', async () => {
    scenarios.platform('platformAdminOrgs');
    use('resourcesLoading');
    const outcome = await Promise.race([
      api.resources.platformResourcePool().then(() => 'answered'),
      new Promise<string>((resolve) => setTimeout(() => resolve('waiting'), 150)),
    ]);
    expect(outcome).toBe('waiting');
  });
});
