import { expect, test } from '@playwright/test';
import { INVOICER_API, ORG } from './mock';

// New skill opens a local draft; nothing is written until Submit, and the created skill opens in the editor.

const SKILLS = `/o/${ORG}/p/${INVOICER_API}/desk/skills`;

test('New skill opens a draft, and submitting creates and opens the skill', async ({ page }) => {
  await page.goto(SKILLS);
  await page.getByRole('button', { name: 'New skill' }).click();
  await page.getByLabel('Skill name').fill('e2e-new-skill');
  await expect(page.getByText('.claude/skills/e2e-new-skill/SKILL.md')).toBeVisible();
  await page.getByRole('button', { name: 'Submit changes' }).click();
  await expect(page.getByRole('heading', { level: 2, name: 'e2e-new-skill' })).toBeVisible();
  await expect(
    page.getByRole('navigation', { name: 'Skills' }).getByRole('link', { name: /e2e-new-skill/ }),
  ).toBeVisible();
});
