import { expect, test, type APIResponse } from '@playwright/test';
import { OrgResourcesSchema, PlatformResourceAllocationsResponse, ProjectResourcesSchema } from '@agentdesk/contracts';
import { AMPLE_LIMITS, API, bareAdmin, deskAgentUrl, ok } from './helpers';
import { buildCast, disposeCast, disposeSecondOrg, secondOrg, type Actor, type Cast } from './rbac-cast';

/*
 * Local end-to-end for who can read and write resource allocations (spec 2026-12-01-hierarchical-resource-allocation-design.md
 * "E2E requirements": TC-1.3, TC-4.3 to TC-4.5, TC-5.4, TC-5.5, TC-19.1 to TC-19.3, TC-29.5, TC-30.5).
 *
 * One cast (`buildCast`: org A with an owner, an org admin, a project admin of P1, two members, a viewer, two projects)
 * and a second org (org B, with its owner and project PB) serve every case. No case here changes a limit that another
 * case reads: the writes that must be refused are the cases, and each one proves the limits did not change.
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

const NOT_ALLOWED = /You don't have access|Page not found/;

async function expectStatus(res: APIResponse, status: number, what: string): Promise<void> {
  expect(res.status(), `${what}: ${res.status()} ${await res.text()}`).toBe(status);
}

/** The org's saved limits as the org's own owner reads them: what a refused write must leave unchanged. */
async function orgLimits(): Promise<unknown> {
  const body = OrgResourcesSchema.parse(
    await ok(await cast.o.api.get(`/api/orgs/${cast.orgId}/resources`), 200, 'org resources'),
  );
  return { cpu: [body.cpu.guaranteed, body.cpu.maximum], memory: [body.memory.guaranteed, body.memory.maximum] };
}

async function projectLimits(projectId: string): Promise<unknown> {
  const body = ProjectResourcesSchema.parse(
    await ok(await cast.o.api.get(`/api/projects/${projectId}/resources`), 200, 'project resources'),
  );
  return { cpu: [body.cpu.guaranteed, body.cpu.maximum], memory: [body.memory.guaranteed, body.memory.maximum] };
}

const RAISED = {
  cpu: { guaranteed: 0, maximum: 2_000 },
  memory: { guaranteed: 0, maximum: 2_048 },
};

async function expectNoAccessPage(who: Actor, path: string, what: string): Promise<void> {
  const page = await who.ctx.newPage();
  try {
    await page.goto(path);
    await expect(page.getByRole('heading', { name: NOT_ALLOWED }), what).toBeVisible();
    await expect(page.getByRole('slider'), `${what}: no limit handle`).toHaveCount(0);
  } finally {
    await page.close();
  }
}

test.describe('BR-1 and BR-30: the platform capacity page is for platform admins', () => {
  test('TC-1.3: an org admin does not reach the capacity table', async () => {
    await expectNoAccessPage(cast.d, '/platform/capacity', 'org admin on /platform/capacity');
  });

  test('TC-30.5: an org owner sees no capacity page, and the pool route answers 403', async () => {
    await expectNoAccessPage(cast.o, '/platform/capacity', 'org owner on /platform/capacity');
    await expectStatus(await cast.o.api.get('/api/platform/resource-pool'), 403, 'GET /api/platform/resource-pool');
  });
});

test.describe('BR-4: a setter writes only the level below it', () => {
  test('TC-4.3: an org admin cannot save platform allocations, and the org limits are unchanged', async () => {
    const before = await orgLimits();
    const list = PlatformResourceAllocationsResponse.parse(
      await ok(await cast.pa.get('/api/platform/resource-allocations?pageSize=100'), 200, 'platform allocations'),
    );
    const row = list.items.find((r) => r.orgId === cast.orgId);
    const res = await cast.d.api.put('/api/platform/resource-allocations', {
      data: { rows: [{ orgId: cast.orgId, version: row?.version ?? 0, limits: RAISED }] },
    });
    await expectStatus(res, 403, 'PUT /api/platform/resource-allocations as an org admin');
    expect(await orgLimits()).toEqual(before);
  });

  test('TC-4.4: a project admin cannot save project allocations, and the project limits are unchanged', async () => {
    const before = await projectLimits(cast.p1);
    const res = await cast.a.api.put(`/api/orgs/${cast.orgId}/resource-allocations`, {
      data: { rows: [{ projectId: cast.p1, limits: RAISED }] },
    });
    await expectStatus(res, 403, 'PUT /api/orgs/:orgId/resource-allocations as a project admin');
    expect(await projectLimits(cast.p1)).toEqual(before);
  });

  test('TC-4.5: a platform admin cannot save project allocations either, and the project limits are unchanged', async () => {
    const before = await projectLimits(cast.p1);
    // A platform admin with no membership anywhere (`bareAdmin`), not the shared `admin@dev.local`, which another spec
    // may have made an owner of some org: its org-path writes for another org are then refused 404, not 403.
    const bare = await bareAdmin(cast.pa, cast.orgId);
    try {
      const res = await bare.api.put(`/api/orgs/${cast.orgId}/resource-allocations`, {
        data: { rows: [{ projectId: cast.p1, limits: AMPLE_LIMITS }] },
      });
      await expectStatus(res, 403, 'PUT /api/orgs/:orgId/resource-allocations as a platform admin');
    } finally {
      await bare.done();
    }
    expect(await projectLimits(cast.p1)).toEqual(before);
  });
});

test.describe('BR-5 and BR-29: a member or viewer has no access to Limits or the org figures', () => {
  test('TC-5.4: a member gets no access to the Limits page, and the project and org figures answer 403', async () => {
    const page = await cast.b.ctx.newPage();
    try {
      await page.goto(`${deskAgentUrl(cast.slug, cast.p1)}?tab=limits`);
      await expect(page.getByRole('heading', { name: "You don't have access" })).toBeVisible();
      await expect(page.getByRole('meter')).toHaveCount(0);
    } finally {
      await page.close();
    }
    await expectStatus(
      await cast.b.api.get(`/api/projects/${cast.p1}/resources`),
      403,
      'GET /api/projects/:projectId/resources',
    );
    await expectStatus(
      await cast.b.api.get(`/api/orgs/${cast.orgId}/resources`),
      403,
      'GET /api/orgs/:orgId/resources',
    );
  });

  test('TC-5.5: a viewer who visits the org Resources tab sees "You don\'t have access", and the allocations answer 403', async () => {
    const page = await cast.v.ctx.newPage();
    try {
      await page.goto(`/o/${cast.slug}/settings/resources`);
      await expect(page.getByRole('heading', { name: "You don't have access" })).toBeVisible();
      await expect(page.getByRole('slider')).toHaveCount(0);
    } finally {
      await page.close();
    }
    await expectStatus(
      await cast.v.api.get(`/api/orgs/${cast.orgId}/resource-allocations`),
      403,
      'GET /api/orgs/:orgId/resource-allocations',
    );
  });

  test('TC-29.5: a member and a viewer get 403 and no figures from the org resources route', async () => {
    for (const [who, name] of [
      [cast.b, 'member'],
      [cast.v, 'viewer'],
    ] as const) {
      const res = await who.api.get(`/api/orgs/${cast.orgId}/resources`);
      await expectStatus(res, 403, `GET /api/orgs/:orgId/resources as a ${name}`);
      expect(await res.text(), `${name}: no figures in the refusal`).not.toMatch(/guaranteed|maximum|reserved/);
    }
  });
});

test.describe('BR-19: another org is never visible', () => {
  test("TC-19.1: an org owner reading another org's resources and allocations gets 404 with no data", async () => {
    for (const path of [`/api/orgs/${orgB.orgId}/resources`, `/api/orgs/${orgB.orgId}/resource-allocations`]) {
      const res = await cast.o.api.get(path);
      await expectStatus(res, 404, `GET ${path} as an org A owner`);
      expect(await res.text(), `${path}: no limits, usage or project in the body`).not.toMatch(
        /guaranteed|maximum|reserved|projectName/,
      );
    }
  });

  test("TC-19.2: a project admin of P1 reading another org's project resources gets 404 with no data", async () => {
    const res = await cast.a.api.get(`/api/projects/${orgB.project}/resources`);
    await expectStatus(res, 404, 'GET /api/projects/<PB>/resources as a P1 admin');
    expect(await res.text()).not.toMatch(/guaranteed|maximum|reserved/);
  });

  test("TC-19.3: an org owner who opens another org's Resources tab sees a not-found page with no figures", async () => {
    const page = await cast.o.ctx.newPage();
    try {
      await page.goto(`/o/${orgB.slug}/settings/resources`);
      await expect(page.getByRole('heading', { name: 'Page not found' })).toBeVisible();
      await expect(page.getByRole('slider')).toHaveCount(0);
      await expect(page.getByRole('meter')).toHaveCount(0);
    } finally {
      await page.close();
    }
  });
});
