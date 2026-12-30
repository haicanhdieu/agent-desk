import { expect, test, type Page } from '@playwright/test';
import { AUDIT_MOCK_NOW } from '../../src/mocks/dto/audit';
import { ORG, answerJson, seedTenantAdmin } from './mock';

/*
 * Issue 397: an audit entry with recorded changes shows a "Show changes" toggle that opens a Field / Old value / New
 * value table; an entry without recorded changes has no toggle. Mock scenario `twoOwners` holds the default entries
 * (src/mocks/dto/audit.ts): two org.updated rows with a recorded name and slug change, and entries with none.
 */
test.describe.configure({ timeout: 60_000 });
test.use({ timezoneId: 'UTC', locale: 'en-US' });

async function open(page: Page): Promise<void> {
  await seedTenantAdmin(page, 'twoOwners');
  await page.clock.setFixedTime(new Date(AUDIT_MOCK_NOW));
  await page.goto(`/o/${ORG}/settings/audit`);
  await expect(page.getByRole('heading', { name: 'Audit log', level: 1 })).toBeVisible();
  await expect(page.locator('tbody tr').first()).toBeVisible();
}

test('issue 397: a renamed organization shows its old and new name in a keyboard-operable Field / Old value / New value table', async ({
  page,
}) => {
  await open(page);
  // Located by the entry's own text, never by the toggle label, which flips to "Hide changes" after the click.
  const row = page.getByRole('row').filter({ hasText: 'Harbor Labs' }).first();
  const toggle = row.getByRole('button', { name: 'Show changes' });
  await expect(toggle).toHaveAttribute('aria-expanded', 'false');
  await toggle.focus();
  await page.keyboard.press('Enter');
  const table = row.getByRole('table', { name: 'Changes' });
  await expect(table.getByRole('columnheader')).toHaveText(['Field', 'Old value', 'New value']);
  await expect(row.getByRole('button', { name: 'Hide changes' })).toHaveAttribute('aria-expanded', 'true');
  await expect(table.getByRole('row')).toHaveCount(2);
  await page.keyboard.press('Enter');
  await expect(table).toHaveCount(0);
});

test('issue 397: an entry without recorded changes has no toggle', async ({ page }) => {
  await open(page);
  // An invitation records no old value (role null to Viewer), so the row has nothing to compare.
  const row = page.getByRole('row').filter({ hasText: 'sam.reyes@contractor.io' }).first();
  await expect(row).toBeVisible();
  await expect(row.getByRole('button')).toHaveCount(0);
});

test('#772: a changed trigger mode reads in words', async ({ page }) => {
  const entry = {
    id: 'b5000000-0000-4000-8000-000000000772',
    at: AUDIT_MOCK_NOW,
    actor: null,
    actorKind: null,
    action: 'PATCH projects.update',
    target: { type: null, id: null, label: null },
    changes: [
      { field: 'triggerMode', from: 'polling', to: 'none' },
      { field: 'codeTriggerMode', from: 'none', to: 'webhook' },
    ],
    projects: [],
    networkProfile: null,
  };
  await answerJson(page, [
    { path: '^/api/orgs/[^/]+/audit$', body: { items: [entry], page: 1, pageSize: 20, total: 1 } },
  ]);
  await open(page);
  await page.getByRole('button', { name: 'Show changes' }).click();
  const rows = page.getByRole('table', { name: 'Changes' }).locator('tbody tr');
  await expect(rows.nth(0).locator('td')).toHaveText(['Board trigger mode', 'Polling', 'No automatic trigger']);
  await expect(rows.nth(1).locator('td')).toHaveText(['Repository trigger mode', 'No automatic trigger', 'Webhook']);
});

test('the changed limits of a project are named as on the Limits page', async ({ page }) => {
  const fields = [
    ['maxRunsPerTicket', 'Runs per ticket'],
    ['timeoutSeconds', 'Run time limit (seconds)'],
    ['autoRequeue', 'Auto requeue'],
    ['idleEndSeconds', 'Pause after no activity (seconds)'],
    ['autoResumeMax', 'Automatic resumes'],
    ['pausedKeepSeconds', 'Keep paused runs for (seconds)'],
    ['doneKeepSeconds', 'Keep succeeded sessions for (seconds)'],
    ['keptDoneSessionsMax', 'Sessions to keep at most'],
  ] as const;
  const entry = {
    id: 'b5000000-0000-4000-8000-000000000718',
    at: AUDIT_MOCK_NOW,
    actor: null,
    actorKind: null,
    action: 'PATCH projects.update',
    target: { type: null, id: null, label: null },
    changes: fields.map(([field]) => ({ field, from: '1', to: '2' })),
    projects: [],
    networkProfile: null,
  };
  await answerJson(page, [
    { path: '^/api/orgs/[^/]+/audit$', body: { items: [entry], page: 1, pageSize: 20, total: 1 } },
  ]);
  await open(page);
  await page.getByRole('button', { name: 'Show changes' }).click();
  const table = page.getByRole('table', { name: 'Changes' });
  await expect(table.locator('tbody tr td:first-child')).toHaveText(fields.map(([, label]) => label));
});
