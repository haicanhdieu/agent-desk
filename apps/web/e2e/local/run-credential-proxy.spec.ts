import { randomInt } from 'node:crypto';
import { expect, test } from '@playwright/test';
import {
  API,
  REPO,
  cancelRun,
  commentOn,
  commentOnNewTicket,
  newTokenValue,
  ok,
  podJob,
  podLogLines,
  postedComments,
  readAgent,
  signInAndCreateProject,
  waitForStatus,
} from './helpers';

/*
 * Local end-to-end for the run pod's hardening (ADR-0107): the credential proxy and the fork refusal. Real API, worker
 * and the fake pod. With RUN_CREDENTIAL_PROXY=on (.env.example) the fake pod gets what the agent container would: the
 * proxy placeholder in the credential variable and the proxy address on loopback, and its launch line still shows the
 * address the proxy forwards to. The fork case uses the fake SCM's test-only `fake-fork` label on a pull request.
 * Every test signs in as a new user and starts its own project.
 */

test.describe.configure({ timeout: 180_000 });

test.beforeAll(async ({ request }) => {
  const ready = await request.get(`${API}/readyz`).catch(() => null);
  expect(ready?.ok(), `${API}/readyz is not ready: start the stack with \`pnpm dev\` at the repo root`).toBe(true);
});

const GATEWAY = 'https://gateway.harbor-labs.com';

test('a proxied run: the launch line shows the real address and the agent container holds no credential', async ({
  page,
}) => {
  const { handle, projectId } = await signInAndCreateProject(page);
  const token = newTokenValue();
  await ok(
    await page.request.put(`/api/agents/${(await readAgent(page, projectId)).id}/credential`, {
      data: { type: 'oauth_token', value: token, baseUrl: `${GATEWAY}/v1/anthropic` },
    }),
    200,
    'set address and credential',
  );
  const runId = await commentOnNewTicket(page, handle, projectId, '/code-review');
  try {
    const placeholder = /^agentdesk: credential \S+ is the proxy placeholder$/;
    await expect
      .poll(async () => (await podLogLines(runId)).some((l) => placeholder.test(l)), {
        timeout: 60_000,
        intervals: [200, 500, 1000],
      })
      .toBe(true);
    const lines = await podLogLines(runId);
    expect(lines[0], 'the launch line names the address the proxy forwards to, not the loopback one').toMatch(
      new RegExp(`^agentdesk: agent claude model \\S+ effort default endpoint ${GATEWAY}$`),
    );
    expect(lines.join('\n'), 'the real credential is not in the pod log').not.toContain(token);
  } finally {
    await cancelRun(page, runId);
  }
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
