import { expect, test, type APIResponse } from '@playwright/test';
import { API } from './helpers';
import { buildCast, disposeCast, type Actor, type Cast } from './rbac-cast';

/*
 * The org connection routes are gone (ADR-0052): a connection belongs to a project, so `POST /api/connections/:provider/sync`
 * (the call behind Refresh repositories) answers 404 for every role, and the list of connections is the project's
 * `GET /api/projects/:projectId/connections`, which is connection:list at project level: an org owner and the admin of
 * that project get it, a viewer and a project member are refused with a 403 before any id lookup, and an admin of
 * another project gets a 404 (issue 284 kept the 403-before-lookup order; the fake provider stands in for GitHub).
 */

test.describe.configure({ timeout: 300_000 });

test.beforeAll(async ({ request }) => {
  const ready = await request.get(`${API}/readyz`).catch(() => null);
  expect(ready?.ok(), `${API}/readyz is not ready: start the stack with \`pnpm dev\` at the repo root`).toBe(true);
});

let cast: Cast;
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

async function expectForbidden(res: APIResponse, what: string): Promise<void> {
  const text = await res.text();
  expect(res.status(), `${what}: ${res.status()} ${text}`).toBe(403);
  expect(text, `${what}: names no connection`).not.toContain(cast.connectionId);
}

const projectConnections = (projectId: string): string => `/api/projects/${projectId}/connections`;

test('an org owner and the admin of P1 list the connections of P1', async () => {
  for (const [who, what] of [
    [cast.o, 'org owner'],
    [cast.a, 'project admin of P1'],
  ] as const) {
    const listed = await who.api.get(projectConnections(cast.p1));
    expect(listed.status(), `${what}: ${await listed.text()}`).toBe(200);
    expect(await listed.text(), `${what}: P1's connection is listed`).toContain(cast.connectionId);
  }
});

test('listing the connections of P1 is closed to a viewer and a project member, and the admin of P1 does not see P2', async () => {
  await expectForbidden(await cast.v.api.get(projectConnections(cast.p1)), 'viewer');
  await expectForbidden(await cast.b.api.get(projectConnections(cast.p1)), 'project member');
  const other = await cast.a.api.get(projectConnections(cast.p2));
  expect(other.status(), `project admin of P1 on P2: ${await other.text()}`).toBe(404);
  expect(await other.text(), 'project admin of P1 on P2: names no connection').not.toContain(cast.connectionIdP2);
});

for (const [name, pick] of [
  ['an org owner', (c: Cast): Actor => c.o],
  ['an org admin', (c: Cast): Actor => c.d],
  ['a project admin', (c: Cast): Actor => c.a],
  ['a project member', (c: Cast): Actor => c.b],
  ['a viewer', (c: Cast): Actor => c.v],
] as const) {
  test(`${name} gets 404 on the retired org sync route`, async () => {
    const res = await pick(cast).api.post('/api/connections/fake/sync');
    expect(res.status(), await res.text()).toBe(404);
  });
}
