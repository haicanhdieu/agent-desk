import { expect, test, type Page } from '@playwright/test';
import { INVOICER_API, ORG } from './mock';

// The History link is built from the provider-specific file prefix the API supplies for the connected repository.

const SKILLS = `/o/${ORG}/p/${INVOICER_API}/desk/skills`;
const REPO = 'https://github.com/harbor-labs/invoicer-api/blob/main';

/**
 * Changes only the project response, leaving the app and the rest of the mock API untouched. The mock API is answered
 * inside the page by a service worker, which `page.route` never sees, so the fetch of the page is wrapped instead.
 */
async function withProject(page: Page, fields: Record<string, unknown>) {
  await page.addInitScript(
    ([projectId, patch]) => {
      const original = window.fetch.bind(window);
      window.fetch = async (input, init) => {
        const response = await original(input, init);
        const req = input instanceof Request ? input : undefined;
        const method = (init?.method ?? req?.method ?? 'GET').toUpperCase();
        const url = new URL(req ? req.url : String(input), window.location.href);
        if (method !== 'GET' || url.pathname !== `/api/projects/${projectId}`) return response;
        const project: unknown = await response.json();
        return new Response(JSON.stringify({ ...(project as object), ...(patch as object) }), {
          status: response.status,
          headers: response.headers,
        });
      };
    },
    [INVOICER_API, fields] as const,
  );
}

test('History follows the selected skill to its file on the repo default branch', async ({ page }) => {
  await page.goto(SKILLS);
  const history = page.getByRole('link', { name: 'History' });
  await expect(history).toHaveAttribute('href', `${REPO}/.claude/skills/code-build/SKILL.md`);

  await page
    .getByRole('navigation', { name: 'Skills' })
    .getByRole('link', { name: /code-e2e/ })
    .click();
  await expect(history).toHaveAttribute('href', `${REPO}/.claude/skills/code-e2e/SKILL.md`);
});

test('History uses the file prefix of the connected provider', async ({ page }) => {
  await withProject(page, {
    codeProvider: 'fake',
    skillFileBaseUrl: 'https://git.example.com/harbor-labs/invoicer-api/-/blob/trunk/',
  });
  await page.goto(SKILLS);
  await expect(page.getByRole('link', { name: 'History' })).toHaveAttribute(
    'href',
    'https://git.example.com/harbor-labs/invoicer-api/-/blob/trunk/.claude/skills/code-build/SKILL.md',
  );
});

test('History is absent when the connected repo has no file prefix', async ({ page }) => {
  await withProject(page, { skillFileBaseUrl: null });
  await page.goto(SKILLS);
  await expect(page.getByRole('textbox', { name: 'SKILL.md source' })).toBeVisible();
  await expect(page.getByRole('link', { name: 'History' })).toHaveCount(0);
  await expect(page.getByRole('button', { name: 'History' })).toHaveCount(0);
});
