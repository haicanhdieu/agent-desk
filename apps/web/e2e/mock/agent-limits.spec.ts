import { expect, test } from '@playwright/test';
import { INVOICER_API, ORG, openAgentDestination } from './mock';

// BR-43: Limits is its own destination, apart from Agents. #365: its copy is one full-width row directly below the
// page header, not an intro column in the panel.
test('TC-43.1: Limits shows the every-agent line under the page title, and the limits, not the Agents rows', async ({
  page,
}) => {
  await page.goto(`/o/${ORG}/p/${INVOICER_API}/desk/connections`);
  await openAgentDestination(page, 'Limits');
  const title = page.getByRole('heading', { level: 1, name: 'Limits', exact: true });
  const copy = page.getByText('Applies to every agent in this project.', { exact: true });
  // The copy sits in the page header, above the panel that holds the fields.
  await expect(title.locator('xpath=ancestor::header[1]')).toContainText('Applies to every agent in this project.');
  await expect(page.getByRole('region', { name: 'Limits' })).not.toContainText(
    'Applies to every agent in this project.',
  );
  // ...and no intro column is left: no section heading, no badge.
  await expect(page.getByRole('heading', { level: 2, name: 'Limits' })).toHaveCount(0);
  await expect(page.getByText('Project-wide', { exact: true })).toHaveCount(0);
  // The supporting row keeps the look of the copy it replaced: 13px, muted (the board's `<p class="muted">`).
  const look = await copy.evaluate((el) => {
    const probe = el.ownerDocument.createElement('span');
    probe.style.color = 'var(--muted)';
    el.ownerDocument.body.appendChild(probe);
    const muted = getComputedStyle(probe).color;
    probe.remove();
    const style = getComputedStyle(el);
    return { fontSize: style.fontSize, color: style.color, muted };
  });
  expect(look.fontSize).toBe('13px');
  expect(look.color).toBe(look.muted);
  // Title first, the supporting row under it, the content under that.
  const titleBox = await title.boundingBox();
  const copyBox = await copy.boundingBox();
  const fieldBox = await page.getByLabel('Run time limit', { exact: true }).boundingBox();
  expect(copyBox && titleBox && copyBox.y >= titleBox.y + titleBox.height).toBe(true);
  expect(fieldBox && copyBox && fieldBox.y >= copyBox.y + copyBox.height).toBe(true);
  for (const label of [
    'Run time limit',
    'Keep a paused run for',
    "Keep a finished run's session for",
    'Pause idle runs after',
    'Automatic resumes after a crash',
  ]) {
    await expect(page.getByLabel(label, { exact: true })).toBeVisible();
  }
  await expect(page.getByRole('heading', { level: 2, name: 'Agents', exact: true })).toHaveCount(0);
  await expect(page.getByRole('button', { name: 'Add agent' })).toHaveCount(0);
});

// #381: the run-lifecycle fields have a subject column on the left, and their two-column grid starts in the content column.
test('#381: Run lifecycle has a subject column and its two-column field grid sits in the content column', async ({
  page,
}) => {
  await page.setViewportSize({ width: 1280, height: 900 });
  await page.goto(`/o/${ORG}/p/${INVOICER_API}/desk/agent?tab=limits`);
  const subject = page.getByRole('heading', { level: 2, name: 'Run lifecycle', exact: true });
  await expect(subject).toBeVisible();
  const subjectBox = await subject.boundingBox();
  const timeBox = await page.getByLabel('Run time limit', { exact: true }).boundingBox();
  const pausedBox = await page.getByLabel('Keep a paused run for', { exact: true }).boundingBox();
  const doneBox = await page.getByLabel("Keep a finished run's session for", { exact: true }).boundingBox();
  // The Capacity card is the other content column on Limits (the runner size lives on the Runners page now).
  const capacityBox = await page
    .getByRole('meter')
    .first()
    .locator('xpath=ancestor::div[contains(@class, "card")][1]')
    .boundingBox();
  if (!subjectBox || !timeBox || !pausedBox || !doneBox || !capacityBox) throw new Error('missing box');
  // The field starts to the right of the subject column, not at the panel's left edge.
  expect(timeBox.x).toBeGreaterThanOrEqual(subjectBox.x + 260);
  // Aligned with the Capacity content column.
  expect(Math.abs(timeBox.x - capacityBox.x)).toBeLessThanOrEqual(1);
  // Two columns: the second field sits beside the first, not under it...
  expect(pausedBox.x).toBeGreaterThanOrEqual(timeBox.x + timeBox.width);
  // ...in the same row (a longer label may push one input lower).
  expect(pausedBox.y).toBeLessThan(timeBox.y + timeBox.height);
  expect(timeBox.y).toBeLessThan(pausedBox.y + pausedBox.height);
  // The third field starts a new row under the first two.
  expect(doneBox.y).toBeGreaterThanOrEqual(pausedBox.y + pausedBox.height);
  // The panel's scroll areas use overflow: hidden, so overflow never widens the document: ask the clipping ancestor of the last field.
  const limitsClips = () =>
    page.getByLabel('Automatic resumes after a crash', { exact: true }).evaluate((el) => {
      for (let node = el.parentElement; node; node = node.parentElement) {
        if (getComputedStyle(node).overflowX !== 'visible') return node.scrollWidth > node.clientWidth;
      }
      return document.documentElement.scrollWidth > window.innerWidth;
    });
  // Mid width (section side by side, grid still two columns): no horizontal overflow.
  await page.setViewportSize({ width: 800, height: 900 });
  expect(await limitsClips()).toBe(false);
  // Narrow: the subject stacks above the content, with no horizontal overflow.
  await page.setViewportSize({ width: 600, height: 900 });
  const narrowSubject = await subject.boundingBox();
  const narrowTime = await page.getByLabel('Run time limit', { exact: true }).boundingBox();
  if (!narrowSubject || !narrowTime) throw new Error('missing box');
  expect(narrowTime.y).toBeGreaterThan(narrowSubject.y);
  // Stacked, not side by side: the field starts under the subject column, not 260px to its right.
  expect(narrowTime.x).toBeLessThan(narrowSubject.x + 260);
  expect(await limitsClips()).toBe(false);
});

test('TC-43.2: the Connections page shows no limit field', async ({ page }) => {
  await page.goto(`/o/${ORG}/p/${INVOICER_API}/desk/connections`);
  // #365: the page header is the one and only heading named Connections.
  await expect(page.getByRole('heading', { level: 1, name: 'Connections', exact: true })).toBeVisible();
  await expect(page.getByRole('heading', { name: 'Connections', exact: true })).toHaveCount(1);
  for (const label of [
    'Run time limit',
    'Keep a paused run for',
    "Keep a finished run's session for",
    'Pause idle runs after',
    'Automatic resumes after a crash',
  ]) {
    await expect(page.getByLabel(label, { exact: true })).toHaveCount(0);
  }
});

const idleField = (page: import('@playwright/test').Page) => page.getByLabel('Pause idle runs after');

test('Pause idle runs after is editable, saved, and shown again after leaving the page', async ({ page }) => {
  await page.goto(`/o/${ORG}/p/${INVOICER_API}/desk/agent?tab=limits`);
  await expect(idleField(page)).toHaveValue('300');
  await expect(idleField(page)).toBeEditable();

  await idleField(page).fill('90');
  await page.getByRole('button', { name: 'Save limits' }).click();
  await expect(page.getByText('Limits saved')).toBeVisible();

  // Leave by link (a reload would reseed the mock store) and come back: the saved value is read from the agent.
  await page.getByRole('link', { name: 'Spawners' }).click();
  await openAgentDestination(page, 'Limits');
  await expect(idleField(page)).toHaveValue('90');
});

test('Pause idle runs after under 30 seconds is refused with a message and nothing is saved', async ({ page }) => {
  await page.goto(`/o/${ORG}/p/${INVOICER_API}/desk/agent?tab=limits`);
  await idleField(page).fill('2');
  await page.getByRole('button', { name: 'Save limits' }).click();
  await expect(page.getByText('Idle runs must pause after 30 to 600 whole seconds')).toBeVisible();
  await expect(idleField(page)).toHaveAttribute('aria-invalid', 'true');
  await expect(page.getByText('Limits saved')).toHaveCount(0);
});

test('an idle run screen shows the Pause idle runs after the agent was saved with, not the default 5 min', async ({
  page,
}) => {
  await page.goto(`/o/${ORG}/p/${INVOICER_API}/desk/agent?tab=limits`);
  await idleField(page).fill('90');
  await page.getByRole('button', { name: 'Save limits' }).click();
  await expect(page.getByText('Limits saved')).toBeVisible();

  // Client-side navigation keeps the mock store (a reload would reseed it).
  await page.getByRole('navigation', { name: 'Project menu' }).getByRole('link', { name: /^Runs/ }).click();
  await expect(page.getByText(/It pauses after 1 min 30 s without activity/)).toBeVisible();
  // The board can list several idle runs: every idle note must show the saved time, none the default.
  // The idle runs are listed under Needs you; the first page of the default view holds none of them.
  await page.getByRole('link', { name: /^Needs you/ }).click();
  const anyNote = page.getByText(/Pauses after .+ without activity$/);
  await expect(anyNote.first()).toBeVisible();
  const total = await anyNote.count();
  await expect(page.getByText(/Pauses after 1 min 30 s without activity/)).toHaveCount(total);
  await expect(page.getByText(/Pauses after 5 min without activity/)).toHaveCount(0);
});

test('Limits holds the Capacity and no runner size or max-concurrent field (#367)', async ({ page }) => {
  await page.goto(`/o/${ORG}/p/${INVOICER_API}/desk/agent?tab=limits`);
  await expect(page.getByRole('heading', { level: 2, name: 'Capacity', exact: true })).toBeVisible();
  await expect(page.getByRole('meter', { name: /^CPU:/ }).first()).toBeVisible();
  await expect(page.getByRole('meter', { name: /^Memory:/ }).first()).toBeVisible();
  // The runner size and its calculated Runs at once moved to each runner (the Runners page).
  await expect(page.getByLabel('CPU (cores)', { exact: true })).toHaveCount(0);
  await expect(page.getByLabel('Memory (GB)', { exact: true })).toHaveCount(0);
  await expect(page.getByLabel('Runs at once', { exact: true })).toHaveCount(0);
  await expect(page.getByLabel(/concurrent/i)).toHaveCount(0);
});
