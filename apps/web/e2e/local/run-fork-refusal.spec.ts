import { randomInt } from 'node:crypto';
import { expect, test } from '@playwright/test';
import {
  API,
  REPO,
  commentOn,
  ok,
  podJob,
  podLogLines,
  postedComments,
  signInAndCreateProject,
  waitForStatus,
} from './helpers';

/*
 * Local end-to-end for the fork refusal (ADR-0107): a run on a pull request whose head is in a fork never starts, so
 * outside code stays away from project credentials. Real API, worker and the fake pod. The fake SCM reports a fork
 * only for a pull request with its test-only `fake-fork` label. The run ends `failed`, no Job is created, and the
 * ticket gets the reason. The test signs in as a new user and starts its own project.
 */

test.describe.configure({ timeout: 180_000 });

test.beforeAll(async ({ request }) => {
  const ready = await request.get(`${API}/readyz`).catch(() => null);
  expect(ready?.ok(), `${API}/readyz is not ready: start the stack with \`pnpm dev\` at the repo root`).toBe(true);
});

test('a run on a pull request from a fork fails at once: no pod, and the ticket gets the reason', async ({ page }) => {
  const { projectId } = await signInAndCreateProject(page);
  const ticket = randomInt(100_000, 1_000_000_000);
  await ok(
    await page.request.post('/dev/fake/tickets', {
      data: { repoPath: REPO, number: ticket, kind: 'pr', title: 'e2e fork', labels: ['fake-fork'] },
    }),
    201,
    'fake fork pull request',
  );
  const { runId } = await commentOn(page, projectId, ticket, '/code-review');
  expect(runId, 'the comment starts a run').toBeTruthy();
  await waitForStatus(page, runId ?? '', 'failed', 90_000);
  expect(await podJob(runId ?? ''), 'no Job was created').toBeNull();
  expect(await podLogLines(runId ?? '')).toEqual([]);
  await expect
    .poll(
      async () =>
        (await postedComments(page)).filter((c) => c.ticketNumber === ticket && c.body.includes('from a fork')).length,
      { timeout: 30_000 },
    )
    .toBe(1);
});
