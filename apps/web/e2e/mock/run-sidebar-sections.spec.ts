import { expect, test, type Page } from '@playwright/test';
import { INVOICER_API, ORG, seedProjectSpace, STOP_DONE_RUN } from './mock';

/*
 * The run page's side panel (#730): every section collapses and expands, and a section's content has one maximum
 * height past which it scrolls inside the section. Mock env; run 60 of invoicer-api succeeded and has a prompt.
 */
test.use({ viewport: { width: 1440, height: 900 } });

const MAX_HEIGHT = 360;

const panel = (page: Page) => page.getByRole('complementary', { name: 'Run context' });

async function openRun(page: Page): Promise<void> {
  await seedProjectSpace(page, { role: 'projectAdmin' });
  await page.goto(`/o/${ORG}/p/${INVOICER_API}/runs/60`);
  await expect(panel(page)).toBeVisible();
  await expect(panel(page).getByText('Chain on this ticket')).toBeVisible();
}

test('every section of the side panel collapses and expands', async ({ page }) => {
  await openRun(page);
  const sections = panel(page).locator(':scope > section');
  const total = await sections.count();
  expect(total).toBeGreaterThanOrEqual(5);
  for (let i = 0; i < total; i++) {
    const section = sections.nth(i);
    // The section's own toggle is in its header; the Usage section has a second one for its Models table.
    const toggle = section.locator(':scope > div').first().getByRole('button');
    const body = page.locator(`[id="${await toggle.getAttribute('aria-controls')}"]`);
    const wasOpen = (await toggle.getAttribute('aria-expanded')) === 'true';
    if (!wasOpen) await toggle.click();
    await expect(body).toBeVisible();
    await toggle.click();
    await expect(toggle).toHaveAttribute('aria-expanded', 'false');
    await expect(body).toBeHidden();
    await toggle.click();
    await expect(body).toBeVisible();
  }
});

test('content past the maximum height scrolls inside its section, by keyboard too', async ({ page }) => {
  await openRun(page);
  const toggle = panel(page).getByRole('button', { name: 'Hide Run', exact: true });
  const body = page.locator(`[id="${await toggle.getAttribute('aria-controls')}"]`);
  const region = panel(page).getByRole('region', { name: 'Run', exact: true });
  await expect(body).not.toHaveAttribute('tabindex');
  await expect(region).toHaveCount(0);
  // No fixture run has facts this long: grow the Run section's content.
  await body.evaluate((el) => {
    const filler = document.createElement('div');
    filler.style.height = '900px';
    filler.style.flex = '0 0 auto';
    el.firstElementChild?.append(filler);
  });
  await expect(body).toHaveAttribute('tabindex', '0');
  await expect(region).toBeVisible();
  const box = await body.boundingBox();
  expect(box?.height).toBeLessThanOrEqual(MAX_HEIGHT);
  expect(await body.evaluate((el) => el.scrollHeight > el.clientHeight)).toBe(true);
  await body.focus();
  await page.keyboard.press('End');
  await expect.poll(() => body.evaluate((el) => el.scrollTop)).toBeGreaterThan(0);
});

test('a prompt that was not recorded has its own collapsible section', async ({ page }) => {
  await seedProjectSpace(page, { role: 'projectAdmin' });
  await page.goto(`/o/${ORG}/p/${INVOICER_API}/runs/${STOP_DONE_RUN}`);
  const toggle = panel(page).getByRole('button', { name: /^(Show|Hide) Prompt$/ });
  const sentence = panel(page).getByText('No prompt was recorded for this run.');
  await expect(toggle).toHaveAttribute('aria-expanded', 'false');
  await expect(sentence).toBeHidden();
  await toggle.click();
  await expect(sentence).toBeVisible();
  await toggle.click();
  await expect(sentence).toBeHidden();
});

test('every section of a ticketless run collapses and expands, by a toggle named after it', async ({ page }) => {
  await seedProjectSpace(page, { role: 'projectAdmin' });
  await page.goto(`/o/${ORG}/p/${INVOICER_API}/runs/175`);
  await expect(panel(page).getByText('No ticket.', { exact: false })).toBeVisible();
  for (const title of ['Spawned by', 'Run']) {
    const hide = panel(page).getByRole('button', { name: `Hide ${title}`, exact: true });
    const body = page.locator(`[id="${await hide.getAttribute('aria-controls')}"]`);
    await hide.click();
    await expect(body).toBeHidden();
    await panel(page)
      .getByRole('button', { name: `Show ${title}`, exact: true })
      .click();
    await expect(body).toBeVisible();
  }
});
