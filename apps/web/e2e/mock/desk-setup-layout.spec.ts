import { expect, test, type Locator, type Page } from '@playwright/test';
import { INVOICER_API, ORG } from './mock';

// The Setup page splits the viewport between the script editor and the test log: the page itself never scrolls, each
// area scrolls on its own, and the editor takes the log's space when the log is hidden.

const SETUP = `/o/${ORG}/p/${INVOICER_API}/desk/runners?tab=script`;

const pageScroll = (page: Page) =>
  page.evaluate(() => ({ scroll: document.documentElement.scrollHeight, inner: window.innerHeight }));

const box = async (loc: Locator) => {
  const b = await loc.boundingBox();
  if (!b) throw new Error('the element has no box');
  return b;
};

const scrolls = (loc: Locator) =>
  loc.evaluate((el) => ({ scrollHeight: el.scrollHeight, clientHeight: el.clientHeight, top: el.scrollTop }));

/** The scroll container of the script editor (the textarea sits inside it). */
const editorArea = (page: Page) =>
  page.getByRole('textbox', { name: 'Setup script' }).locator('xpath=ancestor::div[2]');

/** A script long enough to need scrolling in any viewport used here. */
const longScript = Array.from({ length: 120 }, (_, i) => `echo "step ${i}"`).join('\n');

async function fillEditor(page: Page, text: string) {
  const ta = page.getByRole('textbox', { name: 'Setup script' });
  await ta.fill(text);
}

test('the script editor fits the viewport and scrolls on its own when its script is long', async ({ page }) => {
  await page.setViewportSize({ width: 1280, height: 600 });
  await page.goto(SETUP);
  await expect(page.getByText('Version 1, saved by kim-hale')).toBeVisible();
  await fillEditor(page, longScript);

  // The page does not grow with the script.
  const o = await pageScroll(page);
  expect(o.scroll).toBe(o.inner);

  const editor = editorArea(page);
  const before = await scrolls(editor);
  expect(before.scrollHeight).toBeGreaterThan(before.clientHeight);
  await editor.evaluate((el) => el.scrollTo(0, 200));
  expect((await scrolls(editor)).top).toBeGreaterThan(0);
  expect(await page.evaluate(() => window.scrollY)).toBe(0);
  expect((await box(page.getByRole('banner'))).y).toBe(0);
});

test('the editor and the log split the viewport and scroll on their own; hiding the log gives the editor its space', async ({
  page,
}) => {
  await page.setViewportSize({ width: 1280, height: 520 });
  await page.goto(SETUP);
  await expect(page.getByText('Version 1, saved by kim-hale')).toBeVisible();
  await fillEditor(page, longScript);
  const editor = editorArea(page);

  await page.getByRole('button', { name: 'Test setup' }).click();
  // The pass ends the workspace; its stored log opens from the banner.
  await expect(page.getByText('Last test passed')).toBeVisible({ timeout: 15_000 });
  await page.getByRole('button', { name: 'View log' }).click();
  const log = page.getByRole('log', { name: 'Test workspace terminal' });
  await expect(log).toBeVisible();
  await expect(log).toContainText('setup passed');

  // Both areas are on screen, inside the viewport, and the page itself does not scroll.
  const o = await pageScroll(page);
  expect(o.scroll).toBe(o.inner);
  const e = await box(editor);
  const l = await box(log);
  expect(e.height).toBeGreaterThan(40);
  expect(l.height).toBeGreaterThan(40);
  expect(Math.round(l.y + l.height)).toBeLessThanOrEqual(o.inner);
  expect(e.y + e.height).toBeLessThanOrEqual(l.y);

  // The log has its own scroll area, the editor has its own; scrolling one moves neither the page nor the other.
  const logScroll = await scrolls(log);
  expect(logScroll.scrollHeight).toBeGreaterThan(logScroll.clientHeight);
  expect(await log.evaluate((el) => getComputedStyle(el).overflowY)).toBe('auto');
  await log.evaluate((el) => el.scrollTo(0, 0));
  expect((await scrolls(log)).top).toBe(0);
  await editor.evaluate((el) => el.scrollTo(0, 100));
  expect((await scrolls(editor)).top).toBeGreaterThan(0);
  expect((await scrolls(log)).top).toBe(0);
  expect(await page.evaluate(() => window.scrollY)).toBe(0);

  // Hiding the log (End closes an ended test's log) lets the editor take the space.
  await page.getByRole('button', { name: 'End test' }).click();
  await expect(log).toHaveCount(0);
  // The editor takes the whole column above the save bar, which sits right under it.
  const after = await box(editor);
  expect(after.height).toBeGreaterThanOrEqual(120);
  const note = await box(page.getByRole('textbox', { name: /Change note/ }));
  expect(note.y).toBeGreaterThanOrEqual(after.y + after.height);
  expect(note.y - (after.y + after.height)).toBeLessThan(120);
  const o2 = await pageScroll(page);
  expect(o2.scroll).toBe(o2.inner);
});

test('hiding the log makes the editor taller', async ({ page }) => {
  await page.setViewportSize({ width: 1280, height: 800 });
  await page.goto(SETUP);
  await expect(page.getByText('Version 1, saved by kim-hale')).toBeVisible();
  await fillEditor(page, longScript);
  const editor = editorArea(page);

  await page.getByRole('button', { name: 'Test setup' }).click();
  await expect(page.getByText('Last test passed')).toBeVisible({ timeout: 15_000 });
  await page.getByRole('button', { name: 'View log' }).click();
  const log = page.getByRole('log', { name: 'Test workspace terminal' });
  await expect(log).toBeVisible();
  const before = await box(editor);

  await page.getByRole('button', { name: 'End test' }).click();
  await expect(log).toHaveCount(0);
  const after = await box(editor);
  expect(after.height).toBeGreaterThan(before.height);
  const o = await pageScroll(page);
  expect(o.scroll).toBe(o.inner);
});

/** True when the element draws on one line and hides the rest behind its own scroll. */
const oneScrollingLine = (loc: Locator) =>
  loc.evaluate((el) => el.clientHeight <= parseFloat(getComputedStyle(el).lineHeight) + 1);

test('#784: in a short window the header is one row with a one-line description on every Runners tab', async ({
  page,
}) => {
  await page.setViewportSize({ width: 1280, height: 520 });
  await page.goto(SETUP);
  await expect(page.getByText('Version 1, saved by kim-hale')).toBeVisible();
  const title = page.getByRole('heading', { level: 1, name: 'Runners' });
  const create = page.getByRole('button', { name: 'New runner' });
  const description = page.getByRole('group', { name: 'About this page' });
  const tab = page.getByRole('tab', { name: 'Setup script' });

  const expectOneRow = async () => {
    const h = await box(title);
    const c = await box(create);
    expect(c.x).toBeGreaterThanOrEqual(h.x + h.width);
    expect(c.y).toBeLessThan(h.y + h.height);
  };
  await expectOneRow();
  expect(await oneScrollingLine(description)).toBe(true);

  // The hidden part of the description is reachable from the keyboard. Whether it all fits on the line at 1280
  // depends on the font (it does with some), so check this in a narrower window, where any font has to hide some.
  // There the description is wider than the row, so the button stays up only if the title column shrinks.
  await page.setViewportSize({ width: 800, height: 520 });
  await expectOneRow();
  expect(await oneScrollingLine(description)).toBe(true);
  const hidden = await scrolls(description);
  expect(hidden.scrollHeight).toBeGreaterThan(hidden.clientHeight);
  await description.focus();
  await expect(description).toBeFocused();
  await page.keyboard.press('ArrowDown');
  await expect.poll(async () => (await scrolls(description)).top).toBeGreaterThan(0);
  await page.setViewportSize({ width: 1280, height: 520 });

  // Another tab keeps the same header, so the tab strip does not jump.
  const strip = (await box(tab)).y;
  await page.getByRole('tab', { name: 'General' }).click();
  await expect(page.getByRole('tab', { name: 'General' })).toHaveAttribute('aria-selected', 'true');
  expect((await box(tab)).y).toBe(strip);
});

test('#784: in a short window the setup text and the test phases are one keyboard-reachable line each', async ({
  page,
}) => {
  await page.setViewportSize({ width: 1280, height: 520 });
  await page.goto(SETUP);
  const text = page.getByRole('group', { name: 'Script version' });
  await expect(text).toContainText('Version 1, saved by kim-hale');
  const run = page.getByRole('button', { name: 'Test setup' });
  const picker = page.getByRole('combobox', { name: 'Test with' });

  // The picker comes after the button: below it in this narrow column.
  const r = await box(run);
  expect((await box(picker)).y).toBeGreaterThanOrEqual(r.y + r.height);
  expect(await oneScrollingLine(text)).toBe(true);
  await text.focus();
  await page.keyboard.press('ArrowDown');
  await expect.poll(async () => (await scrolls(text)).top).toBeGreaterThan(0);
  await page.keyboard.press('Tab');
  await expect(run).toBeFocused();
  await page.keyboard.press('Tab');
  await expect(picker).toBeFocused();

  await run.click();
  await expect(page.getByText('Last test passed')).toBeVisible({ timeout: 15_000 });
  await page.getByRole('button', { name: 'View log' }).click();
  const phases = page.getByRole('group', { name: 'Test phases' });
  await expect(phases).toBeVisible();
  expect((await box(phases)).height).toBeLessThan(40);
  await phases.focus();
  await expect(phases).toBeFocused();
  await page.keyboard.press('ArrowRight');
  await expect.poll(() => phases.evaluate((el) => el.scrollLeft)).toBeGreaterThan(0);
});

/** The button is in the text's row and starts at or right of where the text ends. */
async function expectOnVersionLine(text: Locator, button: Locator) {
  const t = await box(text);
  const b = await box(button);
  const middle = b.y + b.height / 2;
  expect(middle).toBeGreaterThan(t.y);
  expect(middle).toBeLessThan(t.y + t.height);
  expect(b.x).toBeGreaterThanOrEqual(t.x + t.width);
}

const sideOverflow = (loc: Locator) => loc.evaluate((el) => el.scrollWidth - el.clientWidth);

for (const height of [800, 520]) {
  test(`#784: at 1280x${height} "Test setup" stays on the version line`, async ({ page }) => {
    await page.setViewportSize({ width: 1280, height });
    await page.goto(SETUP);
    const text = page.getByRole('group', { name: 'Script version' });
    await expect(text).toContainText('Version 1, saved by kim-hale');
    await expectOnVersionLine(text, page.getByRole('button', { name: 'Test setup' }));
    expect(await sideOverflow(page.getByRole('complementary', { name: 'Plugins and history' }))).toBeLessThanOrEqual(0);

    await page.getByRole('button', { name: 'Test setup' }).click();
    await expect(page.getByText('Last test passed')).toBeVisible({ timeout: 15_000 });
    // The log's view offers "Test again" in the same place.
    await page.getByRole('button', { name: 'View log' }).click();
    await expectOnVersionLine(text, page.getByRole('button', { name: 'Test again' }));
    expect(await sideOverflow(page.getByRole('complementary', { name: 'Test result' }))).toBeLessThanOrEqual(0);
  });
}
