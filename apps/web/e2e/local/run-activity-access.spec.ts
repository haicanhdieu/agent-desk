import { randomInt, randomUUID } from 'node:crypto';
import { expect, test, type APIResponse } from '@playwright/test';
import { AgentActivity, PlatformMemberDto, RunListResponse, pageOf } from '@agentdesk/contracts';
import { API, ok, postFakeComment, revoke, runOf } from './helpers';
import { REPO_P2, buildCast, disposeCast, disposeSecondOrg, providerUserOf, secondOrg, type Cast } from './rbac-cast';

/*
 * Local end-to-end for access to a run's activity (BR-19, BR-20, BR-28: TC-19.1, TC-19.2, TC-20.1, TC-20.2, TC-20.3,
 * TC-28.2, TC-28.3). Every case runs in a fresh org (`buildCast`): A is admin of P1 only, B and C are members, V is the
 * org viewer, RC is a run in P1, RP2 a run in P2.
 *
 * A member "whose role has no `run:read`" (TC-19.2, TC-28.2) is V after PA removes every assignment V has: V stays an
 * active org member but holds no permission. Per the spec's open questions (Q1, Q5) TC-19.2 asserts the 403 and that no
 * activity items or chip show, and TC-28.2 asserts the 403 for the project's run list.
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

/** Removes every assignment of V: an active org member whose roles give no permission, not even `run:read`. */
async function stripViewer(c: Cast): Promise<void> {
  const members = pageOf(PlatformMemberDto).parse(
    await ok(await c.pa.get(`/api/platform/orgs/${c.orgId}/members?pageSize=100`), 200, 'members'),
  );
  const assignments = members.items.find((m) => m.userId === c.v.userId)?.assignments ?? [];
  expect(assignments.length, 'V has assignments to remove').toBeGreaterThan(0);
  for (const assignment of assignments) await revoke(c.pa, c.orgId, assignment.id);
}

/** What an answer says about the record, without the per-request id: status, content type and the problem body's fixed fields. */
async function refusalShape(res: APIResponse): Promise<{ status: number; body: Record<string, unknown> }> {
  const parsed: unknown = JSON.parse(await res.text());
  const body = typeof parsed === 'object' && parsed !== null ? { ...(parsed as Record<string, unknown>) } : {};
  delete body.requestId;
  delete body.instance;
  return { status: res.status(), body };
}

test.describe('BR-19: refused without run:read', () => {
  test('TC-19.1: an admin of P1 reading the activity of a run in P1 gets 200 with the activity', async () => {
    const { a, rc } = cast;
    const res = await a.api.get(`/api/runs/${rc}/activity`);
    const activity = AgentActivity.parse(await ok(res, 200, 'runs.activity as admin of P1'));
    expect(activity.rev).toBeGreaterThanOrEqual(0);
    expect(activity.tasks).toBeInstanceOf(Array);
  });

  test('TC-19.2: a member without run:read gets 403 for the activity and the run page shows no activity', async () => {
    const { v, rc, slug, p1 } = cast;
    const run = await runOf(cast.o.page, rc);
    await stripViewer(cast);

    const res = await v.api.get(`/api/runs/${rc}/activity`);
    expect(res.status(), `runs.activity without run:read: ${res.status()} ${await res.text()}`).toBe(403);

    await v.page.goto(`/o/${slug}/p/${p1}/runs/${run.number}`);
    await v.page.waitForLoadState('networkidle');
    await expect(v.page.getByRole('heading', { name: 'Activity' })).toHaveCount(0);
    await expect(v.page.getByRole('list', { name: 'Tasks' })).toHaveCount(0);
    await expect(v.page.getByRole('list', { name: 'Subagents' })).toHaveCount(0);
    await expect(v.page.getByRole('list', { name: 'Background' })).toHaveCount(0);
    await expect(v.page.getByText(/^Working on/)).toHaveCount(0);
  });
});

test.describe('BR-20: another project or org gives 404', () => {
  test('TC-20.1: an admin of P1 only reading the activity of a run in P2 gets 404, the same as a missing run', async () => {
    const { a, rp2 } = cast;
    const other = await a.api.get(`/api/runs/${rp2}/activity`);
    const missing = await a.api.get(`/api/runs/${randomUUID()}/activity`);
    expect(other.status(), `runs.activity of a P2 run as admin of P1: ${await other.text()}`).toBe(404);
    expect(await refusalShape(other)).toEqual(await refusalShape(missing));
  });

  test("TC-20.2: a member of org Y reading the activity of a run in the cast's org gets 404, the same as a missing run", async ({
    browser,
  }) => {
    const { pa, rc } = cast;
    const y = await secondOrg(browser, pa);
    try {
      const other = await y.owner.api.get(`/api/runs/${rc}/activity`);
      const missing = await y.owner.api.get(`/api/runs/${randomUUID()}/activity`);
      expect(other.status(), `runs.activity of another org's run: ${await other.text()}`).toBe(404);
      expect(await refusalShape(other)).toEqual(await refusalShape(missing));
    } finally {
      await disposeSecondOrg(y);
    }
  });

  test('TC-20.3: a missing run id gives an admin of P1 the same 404 as a run in P2', async () => {
    const { a, rp2 } = cast;
    const missing = await a.api.get(`/api/runs/${randomUUID()}/activity`);
    expect(missing.status(), `runs.activity of a missing run: ${await missing.text()}`).toBe(404);
    expect(await refusalShape(missing)).toEqual(await refusalShape(await a.api.get(`/api/runs/${rp2}/activity`)));
  });
});

test.describe('BR-28: the run list needs run:read on the project', () => {
  test('TC-28.2: a member without run:read gets 403 for the run list of P1 and no run comes back', async () => {
    const { v, p1, rb, rc } = cast;
    await stripViewer(cast);
    const res = await v.api.get(`/api/projects/${p1}/runs`);
    const text = await res.text();
    expect(res.status(), `runs.list without run:read: ${res.status()} ${text}`).toBe(403);
    expect(text).not.toContain(rb);
    expect(text).not.toContain(rc);
  });

  // The case's task "XYZ": the fake pod names its running work itself, so the P2 run is started with the scenario whose
  // task "Fake task" and helper "ABC" stay on the run while it is Running.
  test('TC-28.3: a member of P1 only gets no row of the P2 run on the P1 list and 404 for the P2 list', async () => {
    const { c, o, p1, p2, rp2, rc, slug } = cast;
    const number = randomInt(100_000, 1_000_000_000);
    await ok(
      await o.api.post('/dev/fake/tickets', {
        data: { repoPath: REPO_P2, number, kind: 'pr', title: 'rbac activity' },
      }),
      201,
      'fake ticket',
    );
    const comment = await postFakeComment(o.api, {
      side: 'code',
      repoPath: REPO_P2,
      ticketRef: String(number),
      projectId: p2,
      authorId: providerUserOf(o).providerUserId,
      authorHandle: o.handle,
      body: '/rbac-run --fake-activity-background',
    });
    expect(comment.runId, `comment outcome ${comment.outcome}`).toBeTruthy();
    const running = comment.runId ?? '';
    try {
      // The run works in P2: its helper is open and the run reads Running.
      await expect
        .poll(
          async () => {
            const res = await o.api.get(`/api/runs/${running}/activity`);
            if (res.status() !== 200) return false;
            const activity = AgentActivity.parse(await res.json());
            return activity.subagents.some((s) => s.text === 'ABC' && s.status === 'running');
          },
          { timeout: 60_000, intervals: [200, 500, 1000] },
        )
        .toBe(true);
      expect((await runOf(o.page, running)).status).toBe('running');

      await c.page.goto(`/o/${slug}/p/${p1}/runs`);
      await c.page.waitForLoadState('networkidle');
      await expect(c.page.getByRole('heading', { name: 'Runs', level: 1 })).toBeVisible({ timeout: 30_000 });
      await expect(c.page.getByRole('row')).not.toHaveCount(0);
      await expect(c.page.locator('body')).not.toContainText('Fake task');
      await expect(c.page.locator('body')).not.toContainText('ABC');
    } finally {
      await o.api.post(`/api/runs/${running}/cancel`).catch(() => null);
    }
    const own = RunListResponse.parse(
      await ok(await c.api.get(`/api/projects/${p1}/runs?pageSize=100`), 200, 'P1 list'),
    );
    expect(own.items.map((run) => run.id)).toContain(rc);
    expect(own.items.map((run) => run.id)).not.toContain(rp2);
    const other = await c.api.get(`/api/projects/${p2}/runs?pageSize=100`);
    expect(other.status(), `runs.list of P2 as a member of P1 only: ${await other.text()}`).toBe(404);
    expect(await other.text()).not.toContain(rp2);
  });
});
