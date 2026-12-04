import { expect, test, type Page } from '@playwright/test';
import { AUDIT_MOCK_NOW } from '../../src/mocks/dto/audit';
import { ORG, seedTenantAdmin } from './mock';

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
