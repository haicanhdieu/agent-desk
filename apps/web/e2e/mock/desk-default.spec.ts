import { expect, test } from '@playwright/test';
import { INVOICER_API, ORG } from './mock';

test('Spawners opens from the Project menu, after Runners and Skills in dependency order', async ({ page }) => {
  await page.goto(`/o/${ORG}/p/${INVOICER_API}/runs`);
  const menu = page.getByRole('navigation', { name: 'Project menu' });
  await menu.getByRole('link', { name: 'Spawners' }).click();

  await expect(page).toHaveURL(new RegExp(`/o/${ORG}/p/${INVOICER_API}/desk/spawners$`));
  await expect(page.getByRole('heading', { name: 'Spawners', level: 1 })).toBeVisible();

  const items = menu.getByRole('link');
  const labels = (await items.allTextContents()).map((t) => t.replace(/\d+ needs you$/, '').trim());
  // Dependency order: Connections right after Runs; Spawners after Skills, which follows Runners.
  expect(labels.indexOf('Connections')).toBe(labels.indexOf('Runs') + 1);
  expect(labels.slice(labels.indexOf('Runners'), labels.indexOf('Runners') + 3)).toEqual([
    'Runners',
    'Skills',
    'Spawners',
  ]);
  await expect(menu.getByRole('link', { name: 'Spawners' })).toHaveAttribute('aria-current', 'page');
});

test("the shell shows the project's name in the bar and the repository in the menu, not a generic Desk label", async ({
  page,
}) => {
  await page.goto(`/o/${ORG}/p/${INVOICER_API}/desk/spawners`);
  await expect(page.getByRole('heading', { name: 'Spawners', level: 1 })).toBeVisible();

  const menu = page.getByRole('navigation', { name: 'Project menu' });
  await expect(page.getByRole('button', { name: 'Switch project, currently invoicer-api' })).toBeVisible();
  await expect(menu.getByRole('region', { name: 'Repository' })).toContainText('invoicer-api');
  await expect(menu.getByText('Desk', { exact: true })).toHaveCount(0);
});
