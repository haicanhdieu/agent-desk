import { expect, test } from '@playwright/test';
import { INVOICER_API, ORG, setSkillLinkGaps, setSkillReviewRequired } from './mock';

// The Skills page shows whether each configured agent loads the shared skills through a symlink in its own folder,
// and creates the missing ones on request. The mock project's default agent is Claude Code (`.claude/skills`).

const SKILLS = `/o/${ORG}/p/${INVOICER_API}/desk/skills`;
const panel = (page: import('@playwright/test').Page) => page.getByRole('region', { name: 'Agent skill links' });

test('every agent is linked: the panel says so and offers no action', async ({ page }) => {
  await page.goto(SKILLS);
  await expect(panel(page).getByText('Linked')).toBeVisible();
  await expect(panel(page).getByText('.claude/skills/')).toBeVisible();
  await expect(page.getByRole('button', { name: 'Create missing symlinks' })).toHaveCount(0);
});

test('missing links are named and Create missing symlinks makes the agent linked', async ({ page }) => {
  await setSkillLinkGaps(page, 'claude', { missing: ['code-build'] });
  await page.goto(SKILLS);
  await expect(panel(page).getByText('1 missing')).toBeVisible();
  await page.getByRole('button', { name: 'Create missing symlinks' }).click();
  await expect(page.getByText(/Symlinks created for/)).toBeVisible();
  await expect(page.getByText('.claude/skills/code-build').first()).toBeVisible();
  await expect(panel(page).getByText('Linked')).toBeVisible();
  await expect(page.getByRole('button', { name: 'Create missing symlinks' })).toHaveCount(0);
});

test('a taken path is a conflict that is named and left alone', async ({ page }) => {
  await setSkillLinkGaps(page, 'claude', { conflicts: ['code-review'] });
  await page.goto(SKILLS);
  await expect(panel(page).getByText('Needs attention')).toBeVisible();
  await expect(panel(page).getByRole('note')).toContainText('.claude/skills/code-review');
  await expect(page.getByRole('button', { name: 'Create missing symlinks' })).toHaveCount(0);
});

test('on a protected branch the links come as a change request and the agent stays missing', async ({ page }) => {
  await setSkillLinkGaps(page, 'claude', { missing: ['code-build'] });
  await setSkillReviewRequired(page);
  await page.goto(SKILLS);
  await page.getByRole('button', { name: 'Create missing symlinks' }).click();
  await expect(page.getByText(/submitted for review/)).toBeVisible();
  await expect(page.getByRole('link', { name: /View change request/ })).toBeVisible();
  await expect(panel(page).getByText('1 missing')).toBeVisible();
});
