import { expect, test } from '@playwright/test';
import { INVOICER_API, ORG } from './mock';

// The Skills page names the folders it searches: the folders the default agent loads. The mock project's
// default agent is Claude Code.

const SKILLS = `/o/${ORG}/p/${INVOICER_API}/desk/skills`;

test('the skill list header names the shared store, then .claude/skills/', async ({ page }) => {
  await page.goto(SKILLS);
  await expect(page.getByRole('navigation', { name: 'Skills' })).toBeVisible();
  await expect(page.getByText('.agent/skills/ or .claude/skills/ on main')).toBeVisible();
});
