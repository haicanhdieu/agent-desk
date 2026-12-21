import { expect, test, type Locator, type Page } from '@playwright/test';
import { orgResourceFixtures, projectResourceFixtures } from '../../src/mocks/dto/resources';
import { answerJson, INVOICER_API, ORG, queuedRun, queuedRunsOf, seedTenantAdmin } from './mock';

/*
 * Why a queued run waits, on the Run List and the run detail (ADR-0109:
 * TC-11.3, TC-11.4, TC-28.1).
 *
 * The browser mock has no queued run, so each test serves its runs with `answerJson` (mock.ts `queuedRun`: the fixtures of
 * src/mocks/dto/runs.ts, one per wait reason, with a ticket of their own). A page load reseeds the mock store, so each
 * test stays in the app after its first goto.
 */
test.describe('BR-11 and BR-28: waiting for capacity', () => {
  test.describe.configure({ timeout: 60_000 });

  const RUNS = `/o/${ORG}/p/${INVOICER_API}/runs`;
  const runLink = (page: Page, number: number): Locator =>
    page.getByRole('link', { name: `Run ${number}`, exact: true });
  const rowOf = (page: Page, number: number): Locator => page.getByRole('row').filter({ has: runLink(page, number) });
  const waiting = (page: Page): Locator => page.getByRole('status', { name: 'Waiting for capacity' });

  async function openList(page: Page): Promise<void> {
    await page.goto(RUNS);
    await expect(page.getByRole('link', { name: /^Run \d+$/ }).first()).toBeVisible();
  }

  test('TC-11.3: a queued run whose org is full shows "Waiting for capacity: organization is full" on the list and its place on the detail', async ({
    page,
  }) => {
    await answerJson(page, queuedRunsOf([queuedRun(202, 'org_full', 2)]));
    await openList(page);

    await expect(rowOf(page, 202)).toContainText('Waiting for capacity: organization is full');

    await runLink(page, 202).click();
    await expect(page.getByRole('heading', { name: /Run 202/ }).first()).toBeVisible();
    await expect(waiting(page)).toContainText('Waiting for capacity: organization is full');
    await expect(waiting(page)).toContainText('Queue position: 2');
  });

  test('TC-11.4: queued runs whose full level is the project and the platform say so on the list', async ({ page }) => {
    await answerJson(page, queuedRunsOf([queuedRun(201, 'project_full', 1), queuedRun(203, 'platform_full', 3)]));
    await openList(page);

    await expect(rowOf(page, 201)).toContainText('Waiting for capacity: project is full');
    await expect(rowOf(page, 203)).toContainText('Waiting for capacity: platform is full');
  });

  test('a queued run blocked on the credential broker says so on the list and the detail, with no queue place', async ({
    page,
  }) => {
    await answerJson(page, queuedRunsOf([queuedRun(205, 'broker_unavailable', 1)]));
    await openList(page);

    await expect(rowOf(page, 205)).toContainText('Blocked: the credential broker is unavailable');

    await runLink(page, 205).click();
    const notice = page.getByRole('status', { name: 'Waiting for the credential broker' });
    await expect(notice).toContainText('Blocked: the credential broker is unavailable');
    await expect(notice).not.toContainText('Queue position');
  });

  test('TC-28.1: with the platform total not set, a queued run is blocked, and the Limits and Resources tabs say so', async ({
    page,
  }) => {
    await seedTenantAdmin(page, 'twoOwners');
    await answerJson(page, [
      { path: '^/api/projects/[^/]+/resources$', body: projectResourceFixtures.platformUnset },
      { path: '^/api/orgs/[^/]+/resources$', body: orgResourceFixtures.platformUnset },
      ...queuedRunsOf([queuedRun(204, 'pool_unset', 1)]),
    ]);
    await openList(page);

    await expect(rowOf(page, 204)).toContainText('Blocked: platform capacity is not set');
    await runLink(page, 204).click();
    await expect(waiting(page)).toContainText('Blocked: platform capacity is not set');

    // The project's Limits tab.
    await page.goto(`/o/${ORG}/p/${INVOICER_API}/desk/agent?tab=limits`);
    await expect(
      page.getByText('Platform capacity is not set. Runs wait until the operator sets it.', { exact: true }),
    ).toBeVisible();

    // The org's Resources tab: the banner shows and the project rows are disabled.
    await page.goto(`/o/${ORG}/settings/resources`);
    await expect(
      page.getByText('Platform capacity is not set. Runs wait until the operator sets it.', { exact: true }),
    ).toBeVisible();
    await expect(page.getByText('Project limits can be set once the platform capacity is set.')).toBeVisible();
    await expect(page.getByRole('slider', { name: 'invoicer-api Maximum CPU (cores)', exact: true })).toBeDisabled();
  });
});
