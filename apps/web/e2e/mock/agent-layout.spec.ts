import { expect, test, type Locator, type Page } from '@playwright/test';
import { agentLink, agentTitle, answerRequest, INVOICER_API, ORG, openAgentDestination, seedAgents } from './mock';
import { ids } from '../../src/mocks/dto/ids';

/*
 * BR-61: Agent & settings fits the window and only the open destination's panel scrolls. Layout is asserted from boxes
 * and scroll positions only (model: rules-layout.spec.ts). Short windows make the panels overflow; the scenario
 * `manyAgents` lists many agents. The agent rows live on Connections (merge-agents-into-connectors), one list with no pager.
 */
test.describe.configure({ timeout: 60_000 });
test.use({ timezoneId: 'UTC', locale: 'en-US' });

const AGENT = `/o/${ORG}/p/${INVOICER_API}/desk/connections`;

const pageScroll = (page: Page) =>
  page.evaluate(() => ({ scroll: document.documentElement.scrollHeight, inner: window.innerHeight }));

const box = async (loc: Locator) => {
  const b = await loc.boundingBox();
  if (!b) throw new Error('the element has no box');
  return b;
};

const heading = (page: Page) => page.getByRole('heading', { level: 1 });
const panel = (page: Page, name: string) => page.getByRole('region', { name, exact: true });

async function open(page: Page, height: number, search = ''): Promise<void> {
  await seedAgents(page, 'manyAgents');
  await page.setViewportSize({ width: 1280, height });
  await page.goto(`${AGENT}${search}`);
  await expect(heading(page)).toBeVisible();
}

/** The page does not scroll and the top bar sits at the top of the window. */
async function expectPageFits(page: Page): Promise<void> {
  const o = await pageScroll(page);
  expect(o.scroll).toBe(o.inner);
  expect((await box(page.getByRole('banner'))).y).toBe(0);
}

/** The column itself does not scroll at this height: only the open destination's panel does. */
async function expectColumnFits(page: Page): Promise<void> {
  const main = page.locator('main').filter({ has: heading(page) });
  const o = await main.evaluate((el) => ({ scroll: el.scrollHeight, client: el.clientHeight, top: el.scrollTop }));
  expect(o.scroll).toBe(o.client);
  expect(o.top).toBe(0);
}

/** Scrolls the panel; returns how far it went. The page and the window stay where they are. */
async function scrollPanel(page: Page, scroller: Locator): Promise<number> {
  await scroller.evaluate((el) => el.scrollTo(0, 300));
  expect(await page.evaluate(() => window.scrollY)).toBe(0);
  return scroller.evaluate((el) => el.scrollTop);
}

test('TC-61.1: the Connectors rows scroll under a fixed top bar and heading', async ({ page }) => {
  await open(page, 420);
  const list = panel(page, 'Connectors list');
  const first = list.getByRole('listitem').first();
  await expect(first).toBeVisible();
  await expectPageFits(page);

  // The help line stays in the window (visible, not hidden to make room).
  await expect(page.getByText(/^Agents, repositories and boards this project is connected to\./)).toBeVisible();

  const h0 = await box(heading(page));
  const t0 = await box(await agentLink(page, 'Connections'));
  const row0 = await box(first);
  await expectColumnFits(page);

  expect(await scrollPanel(page, list)).toBeGreaterThan(0);
  expect((await box(first)).y).toBeLessThan(row0.y);
  expect((await box(heading(page))).y).toBe(h0.y);
  expect((await box(await agentLink(page, 'Connections'))).y).toBe(t0.y);
  await expectPageFits(page);
  await expectColumnFits(page);
});

test('TC-61.3: the Limits cards scroll under a fixed top bar and heading', async ({ page }) => {
  await open(page, 420);
  await openAgentDestination(page, 'Limits');
  const area = panel(page, 'Limits');
  const first = area.getByRole('region', { name: 'New runs', exact: true });
  await expect(first).toBeVisible();
  await expectPageFits(page);
  const h0 = await box(heading(page));
  const card0 = await box(first);
  expect(await scrollPanel(page, area)).toBeGreaterThan(0);
  expect((await box(first)).y).toBeLessThan(card0.y);
  expect((await box(heading(page))).y).toBe(h0.y);
  await expectPageFits(page);
  await expectColumnFits(page);
});

test('TC-314: Save limits sits at the bottom of the Edit pane, beside Cancel', async ({ page }) => {
  await open(page, 900);
  await openAgentDestination(page, 'Limits');
  await page.getByRole('button', { name: 'Edit live runs' }).click();
  const pane = await box(page.getByRole('complementary', { name: 'Edit live runs' }));
  const save = await box(page.getByRole('button', { name: 'Save limits' }));
  const cancel = await box(page.getByRole('button', { name: 'Cancel', exact: true }));
  expect(save.y).toBe(cancel.y);
  expect(save.x).toBeGreaterThan(cancel.x + cancel.width - 1);
  // Both on the right of the pane.
  expect(cancel.x).toBeGreaterThan(pane.x + pane.width / 2);
  await expectPageFits(page);
});

test('TC-314: at a narrow width the supporting row stays above the cards', async ({ page }) => {
  await seedAgents(page, 'manyAgents');
  await page.setViewportSize({ width: 640, height: 900 });
  await page.goto(AGENT);
  await expect(heading(page)).toBeVisible();
  await openAgentDestination(page, 'Limits');
  const copy = await box(page.getByText(/Applies to every agent in this project\./));
  const card = await box(page.getByRole('region', { name: 'New runs', exact: true }));
  expect(copy.y + copy.height).toBeLessThanOrEqual(card.y);
  await expectPageFits(page);
});

test('TC-61.3: the banner of a failed save stays with Save limits while the pane scrolls', async ({ page }) => {
  await answerRequest(page, {
    method: 'PATCH',
    path: '/api/projects/',
    times: 1,
    problem: { status: 409, title: 'Conflict', detail: 'Limits cannot be saved right now. Try again.' },
  });
  await open(page, 420);
  await openAgentDestination(page, 'Limits');
  await page.getByRole('button', { name: 'Edit live runs' }).click();
  await page.getByLabel('Run time limit', { exact: true }).fill('36');
  const save = page.getByRole('button', { name: 'Save limits' });
  await save.click();
  const banner = page.getByRole('alert').filter({ hasText: 'Not saved. Something went wrong. Try again.' });
  await expect(banner).toBeVisible();
  const [save0, banner0] = [await box(save), await box(banner)];
  expect(save0.y + save0.height).toBeLessThanOrEqual(420);
  expect(banner0.y + banner0.height).toBeLessThanOrEqual(save0.y);
  await page.getByRole('switch', { name: 'Automatic resumes after a crash' }).scrollIntoViewIfNeeded();
  expect((await box(save)).y).toBe(save0.y);
  expect((await box(banner)).y).toBe(banner0.y);
});

// At 360 px the Repository and board panel overflows. The Danger zone panel holds one short card and fits at 420 px, so it
// has no scroll range to prove: it must stay at 0 (an unscrollable panel moves nothing) while the rest stays put.
for (const [name, overflows, height] of [
  ['Repository and board', true, 360],
  ['Delete project', false, 420],
] as const) {
  test(`TC-61.4: only the ${name} panel scrolls`, async ({ page }) => {
    await open(page, height);
    await openAgentDestination(page, name);
    // The Delete project destination titles its panel "Danger zone".
    const area = panel(page, agentTitle(name));
    await expect(area).toBeVisible();
    await expectPageFits(page);
    const h0 = await box(heading(page));
    const t0 = await box(await agentLink(page, name));
    await expectColumnFits(page);
    // Whatever the panel scrolls, it scrolls inside itself: the heading, the menu, the column and the page stay.
    const range = await area.evaluate((el) => el.scrollHeight - el.clientHeight);
    const moved = await scrollPanel(page, area);
    if (overflows) {
      expect(range).toBeGreaterThan(0);
      expect(moved).toBeGreaterThan(0);
    } else {
      expect({ range, moved }).toEqual({ range: 0, moved: 0 });
    }
    expect((await box(heading(page))).y).toBe(h0.y);
    expect((await box(await agentLink(page, name))).y).toBe(t0.y);
    await expectPageFits(page);
    await expectColumnFits(page);
  });
}

for (const [name, height] of [
  ['Connectors list', 420],
  ['Limits', 420],
  ['Repository and board', 360],
] as const) {
  test(`TC-61.5: Tab reaches the ${name} panel and PageDown scrolls it`, async ({ page }) => {
    await open(page, height);
    if (name !== 'Connectors list') await openAgentDestination(page, name);
    const area = panel(page, name);
    await expect(area).toBeVisible();
    await expect(area).toHaveAttribute('tabindex', '0');
    await (await agentLink(page, name === 'Connectors list' ? 'Connections' : name)).focus();
    for (let presses = 0; presses < 20; presses += 1) {
      if (await area.evaluate((el) => el === document.activeElement)) break;
      await page.keyboard.press('Tab');
    }
    await expect(area).toBeFocused();
    await page.keyboard.press('PageDown');
    await expect.poll(() => area.evaluate((el) => el.scrollTop)).toBeGreaterThan(0);
  });
}

test.describe('TC-61.6: a 240 px window keeps a scroll area of at least 120 px and reaches the last control', () => {
  interface Case {
    destination: string;
    area: string;
    last: (page: Page) => Locator;
  }

  async function reachesLastControl(page: Page, c: Case): Promise<void> {
    await open(page, 240);
    await openAgentDestination(page, c.destination);
    const area = panel(page, c.area);
    await expect(area).toBeVisible();
    expect((await box(area)).height).toBeGreaterThanOrEqual(120);
    // Scroll the way a person does: the wheel over a part of the page that is in the window. At 240 px the area's
    // centre is below the window, so first the column (over the heading), then the area (now in view).
    const head = await box(heading(page));
    await page.mouse.move(head.x + head.width / 2, head.y + head.height / 2);
    for (let i = 0; i < 6; i += 1) await page.mouse.wheel(0, 400);
    const a = await box(area);
    await page.mouse.move(a.x + a.width / 2, a.y + a.height / 2);
    for (let i = 0; i < 6; i += 1) await page.mouse.wheel(0, 400);
    await expect(c.last(page).first()).toBeInViewport();
  }

  // Literal titles, so the gate's case picker can select each one by name.
  test('Limits', async ({ page }) => {
    await reachesLastControl(page, {
      destination: 'Limits',
      area: 'Limits',
      last: (p) => p.getByRole('link', { name: 'Change in organization Resources' }),
    });
  });

  test('Delete project', async ({ page }) => {
    await reachesLastControl(page, {
      destination: 'Delete project',
      area: 'Danger zone',
      last: (p) => p.getByRole('button', { name: 'Delete project' }),
    });
  });

  test('Repository and board', async ({ page }) => {
    await reachesLastControl(page, {
      destination: 'Repository and board',
      area: 'Repository and board',
      // Only that the last block's last button can be on screen at the end of the scroll. It can be the header's Edit (in
      // view because the header is pinned), so this says nothing about the body controls.
      last: (p) => p.getByRole('region', { name: 'Repository and board' }).getByRole('button').last(),
    });
  });
});

/** A polling project's Repository block (it ends with "Check now") in a 240 px high window of the given width. */
async function openPinnedBlock(page: Page, width: number) {
  await page.setViewportSize({ width: 1280, height: 240 });
  await page.goto(`/o/${ORG}/p/${ids.project.invoicerWeb}/desk/connections`);
  await openAgentDestination(page, 'Repository and board');
  const area = panel(page, 'Repository and board');
  const repository = area.getByRole('region', { name: 'Repository settings' });
  const header = repository.locator('> div').first();
  const check = repository.getByRole('button', { name: 'Check now' });
  await expect(check).toBeVisible();
  await page.setViewportSize({ width, height: 240 });
  // The column first, so the whole area is in the window.
  const h = await box(heading(page));
  await page.mouse.move(h.x + h.width / 2, h.y + h.height / 2);
  for (let i = 0; i < 6; i += 1) await page.mouse.wheel(0, 400);
  // Under half a pixel of the area may stay below the window (subpixel layout).
  await expect.poll(async () => (await box(area)).y + (await box(area)).height).toBeLessThan(241);
  return { area, repository, header, check };
}

// 320x240 is what a 1280x960 window shows at 400% zoom: the header's description wraps to several lines there.
test('at 320x240 a body control scrolls fully clear of its pinned block header', async ({ page }) => {
  const { area, header, check } = await openPinnedBlock(page, 320);
  // Put the control and its 4 px focus outline right under the header.
  const a = await box(area);
  const by = (await box(check)).y - 4 - (a.y + (await box(header)).height);
  await area.evaluate((el, top) => el.scrollBy(0, top), by);

  const head = await box(header);
  const button = await box(check);
  // The header is pinned (at the area's top), and the whole control is between it and the area's bottom.
  expect(Math.abs(head.y - a.y)).toBeLessThan(1);
  expect(button.y).toBeGreaterThan(head.y + head.height - 0.5);
  expect(button.y + button.height).toBeLessThan(a.y + a.height + 0.5);
  await expect(check).toBeInViewport({ ratio: 1 });
  // The header has a bottom edge, so content does not end mid-line with no border.
  expect(await header.evaluate((el) => getComputedStyle(el, '::after').borderBottomWidth)).toBe('1px');
});

test('PageDown in a short window skips no line under the pinned block header', async ({ page }) => {
  const { area, header } = await openPinnedBlock(page, 1280);
  await area.focus();
  const visible = (await box(area)).height - (await box(header)).height;
  await page.keyboard.press('PageDown');
  await expect.poll(() => area.evaluate((el) => el.scrollTop)).toBeGreaterThan(0);
  // The scroll is animated: wait until it stops.
  let last = -1;
  await expect
    .poll(
      async () => {
        const now = await area.evaluate((el) => el.scrollTop);
        const still = now === last;
        last = now;
        return still;
      },
      { intervals: [200] },
    )
    .toBe(true);
  expect(last).toBeLessThanOrEqual(visible);
});

// WCAG 2.4.11: the pinned block header must not cover a control the keyboard moves to. 390 px wraps the header to two
// lines.
test('a control focused by keyboard is not covered by its pinned block header', async ({ page }) => {
  await page.setViewportSize({ width: 1280, height: 240 });
  // A polling project: its Repository block ends with "Check now".
  await page.goto(`/o/${ORG}/p/${ids.project.invoicerWeb}/desk/connections`);
  await openAgentDestination(page, 'Repository and board');
  const area = panel(page, 'Repository and board');
  const repository = area.getByRole('region', { name: 'Repository settings' });
  const header = repository.locator('> div').first();
  const check = repository.getByRole('button', { name: 'Check now' });
  const next = area.getByRole('region', { name: 'Board settings' }).getByRole('button', { name: 'Edit board' });
  await expect(check).toBeVisible();

  for (const width of [1280, 390]) {
    await page.setViewportSize({ width, height: 240 });
    // The column first, so the whole area is in the window.
    const h = await box(heading(page));
    await page.mouse.move(h.x + h.width / 2, h.y + h.height / 2);
    for (let i = 0; i < 6; i += 1) await page.mouse.wheel(0, 400);
    // Under half a pixel of the area may stay below the window (subpixel layout).
    await expect.poll(async () => (await box(area)).y + (await box(area)).height).toBeLessThan(241);

    // Focus sits on the next control, "Check now" is scrolled under the pinned header, and Shift+Tab goes back.
    await next.evaluate((el: HTMLElement) => el.focus({ preventScroll: true }));
    const under = (await box(check)).y - (await box(area)).y - 10;
    await area.evaluate((el, by) => el.scrollBy(0, by), under);
    expect((await box(check)).y).toBeLessThan((await box(header)).y + (await box(header)).height);

    await page.keyboard.press('Shift+Tab');
    await expect(check).toBeFocused();
    await expect(check).toBeInViewport({ ratio: 1 });
    const head = await box(header);
    // The control and its 4 px focus outline are below the header (half a pixel of subpixel layout allowed).
    expect((await box(check)).y - 4).toBeGreaterThan(head.y + head.height - 0.5);

    // Edit is in the pinned header, so it is already in view: moving focus to it scrolls nothing.
    const top = await area.evaluate((el) => el.scrollTop);
    await page.keyboard.press('Shift+Tab');
    await expect(repository.getByRole('button', { name: 'Edit repository' })).toBeFocused();
    expect(await area.evaluate((el) => el.scrollTop)).toBe(top);
  }
});

/** The Project menu's own scroll area: the menu or the first descendant that scrolls vertically. */
async function menuScroller(page: Page) {
  const menu = page.getByRole('navigation', { name: 'Project menu' });
  await expect(menu).toBeVisible();
  const handle = await menu.evaluateHandle((el) => {
    const scrolls = (n: HTMLElement) => ['auto', 'scroll'].includes(getComputedStyle(n).overflowY);
    const all = [el as HTMLElement, ...Array.from(el.querySelectorAll<HTMLElement>('*'))];
    return all.find((n) => scrolls(n) && n.scrollHeight > n.clientHeight) ?? null;
  });
  const found = handle.asElement();
  if (!found) throw new Error('the Project menu has no scrolling area that overflows');
  return found;
}

// TC-6.4 (ADR-0101, page fit with the shell): at 1280x420 and at the 240 px window the page does not scroll,
// scrolling the side menu moves no heading or footer, and the 120 px scroll area holds. The menu's own links
// do move with it, as they are inside the scroller.
for (const height of [420, 240]) {
  test(`sidebar TC-6.4: scrolling the Project menu at 1280x${height} moves no heading or footer`, async ({ page }) => {
    await open(page, height);
    await openAgentDestination(page, 'Repository and board');
    await expect(panel(page, 'Repository and board')).toBeVisible();
    await expectPageFits(page);
    const h0 = await box(heading(page));
    const area0 = await box(panel(page, 'Repository and board'));
    expect(area0.height).toBeGreaterThanOrEqual(120);

    const scroller = await menuScroller(page);
    await scroller.evaluate((el) => el.scrollTo(0, 5000));
    expect(await scroller.evaluate((el) => el.scrollTop)).toBeGreaterThan(0);
    expect(await page.evaluate(() => window.scrollY)).toBe(0);
    await expectPageFits(page);
    // The menu's scrollbar can change the main column width; what matters is that its contents stay put.
    const h1 = await box(heading(page));
    expect([h1.x, h1.y, h1.height]).toEqual([h0.x, h0.y, h0.height]);
    expect((await box(panel(page, 'Repository and board'))).height).toBe(area0.height);

    // The Limits page's heading stays too.
    await openAgentDestination(page, 'Limits');
    const card = page.getByRole('region', { name: 'New runs', exact: true });
    await expect(card).toBeVisible();
    const card0 = await box(card);
    await (await menuScroller(page)).evaluate((el) => el.scrollTo(0, 0));
    await (await menuScroller(page)).evaluate((el) => el.scrollTo(0, 5000));
    const card1 = await box(card);
    expect([card1.x, card1.y, card1.height]).toEqual([card0.x, card0.y, card0.height]);
    await expectPageFits(page);
  });
}
