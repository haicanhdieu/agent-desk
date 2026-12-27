import { expect, test, type Locator, type Page } from '@playwright/test';
import {
  answerJson,
  answerRequest,
  INVOICER_API,
  ORG,
  openAgentDestination,
  resourcesOf,
  seedOnboarding,
  seedProjectSpace,
  TRANSCRIPT_TIMED_OUT_RUN,
} from './mock';

/*
 * The Limits page (#718): the saved values on four cards, changed in one Edit pane at a time. A reload reseeds the mock
 * store, so what was saved is read back after leaving by a link.
 */
test.describe.configure({ timeout: 60_000 });

const PROJECT = `/o/${ORG}/p/${INVOICER_API}`;
const LIMITS = `${PROJECT}/desk/agent?tab=limits`;

type CardName = 'New runs' | 'Live runs' | 'Saved sessions' | 'Capacity';
const card = (page: Page, name: CardName) => page.getByRole('region', { name, exact: true });
const paneOf = (page: Page, name: 'new runs' | 'live runs' | 'saved sessions') =>
  page.getByRole('complementary', { name: `Edit ${name}`, exact: true });
const editButton = (page: Page, name: 'new runs' | 'live runs' | 'saved sessions') =>
  page.getByRole('button', { name: `Edit ${name}`, exact: true });
const save = (page: Page) => page.getByRole('button', { name: 'Save limits', exact: true });
const discardDialog = (page: Page) => page.getByRole('dialog', { name: 'Discard changes?' });
const perTicket = (page: Page) => page.getByRole('textbox', { name: 'Runs per ticket, number' });
const resumes = (page: Page) => page.getByRole('textbox', { name: 'Automatic resumes after a crash, times in a row' });
const field = (page: Page, label: string) => page.getByLabel(label, { exact: true });

async function openLimits(page: Page): Promise<void> {
  await page.goto(LIMITS);
  await expect(card(page, 'New runs')).toBeVisible();
}

async function edit(page: Page, name: 'new runs' | 'live runs' | 'saved sessions'): Promise<void> {
  await editButton(page, name).click();
  await expect(paneOf(page, name)).toBeVisible();
}

/** Saves the open pane: it closes, the toast says so and the card's Edit button has the focus again. */
async function saved(page: Page, name: 'new runs' | 'live runs' | 'saved sessions'): Promise<void> {
  await save(page).click();
  await expect(page.getByText('Limits saved').first()).toBeVisible();
  await expect(paneOf(page, name)).toHaveCount(0);
  await expect(editButton(page, name)).toBeFocused();
}

async function leaveAndComeBack(page: Page): Promise<void> {
  await page.getByRole('link', { name: 'Spawners', exact: true }).click();
  await openAgentDestination(page, 'Limits');
}

/**
 * Whether the focused control shows its focus: an outline or box shadow that goes away with the focus, on the control,
 * the mark beside it (radios) or the box around it (inputs).
 */
const showsFocus = (target: Locator) =>
  target.evaluate((el: HTMLElement) => {
    const rings = () =>
      [el, el.nextElementSibling, el.parentElement].map((node) => {
        if (!node) return '';
        const { outlineStyle, outlineWidth, outlineColor, boxShadow } = getComputedStyle(node);
        const outline =
          outlineStyle !== 'none' && parseFloat(outlineWidth) > 0
            ? `${outlineStyle} ${outlineWidth} ${outlineColor}`
            : '';
        return outline || boxShadow !== 'none' ? `${outline} ${boxShadow}` : '';
      });
    const focused = rings();
    el.blur();
    const blurred = rings();
    el.focus();
    return focused.some((ring, i) => ring !== '' && ring !== blurred[i]);
  });

const box = async (loc: Locator) => {
  const b = await loc.boundingBox();
  if (!b) throw new Error('the element has no box');
  return b;
};

test('TC-43.1: Limits shows its description under the page title, the four cards in order and their exact words', async ({
  page,
}) => {
  await openLimits(page);
  const title = page.getByRole('heading', { level: 1, name: 'Limits', exact: true });
  await expect(title.locator('xpath=ancestor::header[1]')).toContainText(
    'How runs start, how long they stay live and how long their sessions are kept. Applies to every agent in this project.',
  );
  await expect(page.getByRole('heading', { level: 2 })).toHaveText([
    'New runs',
    'Live runs',
    'Saved sessions',
    'Capacity',
  ]);
  for (const text of ['At most 10', 'Further commands on that ticket are ignored.']) {
    await expect(card(page, 'New runs')).toContainText(text);
  }
  for (const text of [
    '24 hours, then the run is paused',
    'Its work is saved. Press Resume to continue.',
    '5 minutes',
    'A run in Needs you becomes Paused. A Done run becomes Succeeded.',
    'Up to 5 times in a row',
    'After the last try the run stays Paused.',
  ]) {
    await expect(card(page, 'Live runs')).toContainText(text);
  }
  for (const text of [
    '7 days',
    'Then the run expires and its session is deleted for good.',
    '24 hours, at most 10 sessions',
    'Whichever comes first. Until then you can reopen the run.',
    'Failed, cancelled and timed out runs keep no session.',
  ]) {
    await expect(card(page, 'Saved sessions')).toContainText(text);
  }
  await expect(card(page, 'Capacity')).toContainText('Set by your organization');
  await expect(card(page, 'Capacity')).toContainText('Borrowed, spare room above the guarantee');
  await expect(card(page, 'Capacity')).toContainText(
    'Counts what runs reserve, not what they use. Runs wait for room and start by themselves.',
  );
  await expect(card(page, 'Capacity').getByRole('button', { name: /^Edit/ })).toHaveCount(0);
  await expect(page.getByRole('button', { name: /^Edit (new runs|live runs|saved sessions)$/ })).toHaveCount(3);
  // Nothing is typed on the page itself, and it has no Save bar.
  await expect(page.getByRole('region', { name: 'Limits', exact: true }).getByRole('textbox')).toHaveCount(0);
  await expect(save(page)).toHaveCount(0);
  await expect(page.getByText(/\bpod\b|requeue/i)).toHaveCount(0);
});

test('the cards are full width one under the other, and on a phone each value goes under its label', async ({
  page,
}) => {
  await page.setViewportSize({ width: 1440, height: 900 });
  await openLimits(page);
  const first = await box(card(page, 'New runs'));
  const last = await box(card(page, 'Capacity'));
  expect(last.width).toBeCloseTo(first.width, 0);
  expect(last.x).toBeCloseTo(first.x, 0);
  const label = card(page, 'New runs').getByText('Runs per ticket', { exact: true });
  const value = card(page, 'New runs').getByText('At most 10', { exact: true });
  expect((await box(value)).x).toBeGreaterThan((await box(label)).x + (await box(label)).width - 1);

  await page.setViewportSize({ width: 390, height: 844 });
  // The page lays out in steps after a resize, so both positions are read from one layout on every attempt.
  await expect
    .poll(async () =>
      value.evaluate((v, l) => v.getBoundingClientRect().y - l.getBoundingClientRect().y, await label.elementHandle()),
    )
    .toBeGreaterThan(0);
  expect((await box(card(page, 'New runs'))).width).toBeLessThanOrEqual(390);
  expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBeLessThanOrEqual(390);
});

test('TC-43.2: the Connections page shows no limit', async ({ page }) => {
  await page.goto(`${PROJECT}/desk/connections`);
  await expect(page.getByRole('heading', { level: 1, name: 'Connections', exact: true })).toBeVisible();
  for (const label of ['Run time limit', 'Keep paused runs for', 'Pause after no activity', 'Runs per ticket']) {
    await expect(page.getByText(label, { exact: true })).toHaveCount(0);
  }
});

test('each pane saves its changes and the card reads them back in words', async ({ page }) => {
  await openLimits(page);

  await edit(page, 'new runs');
  await expect(paneOf(page, 'new runs')).toContainText('Applies from the next command.');
  await expect(save(page)).toBeDisabled();
  await page.getByRole('radio', { name: 'No limit' }).check();
  await saved(page, 'new runs');

  await edit(page, 'live runs');
  await expect(paneOf(page, 'live runs')).toContainText(
    'Applies to runs created after you save. Older runs keep their values, also when resumed. Only When time is up applies to every run.',
  );
  await field(page, 'Run time limit unit').selectOption('minutes');
  await field(page, 'Run time limit').fill('90');
  await page.getByRole('radio', { name: /^Keep going/ }).check();
  await field(page, 'Pause after no activity unit').selectOption('seconds');
  await field(page, 'Pause after no activity').fill('90');
  await page.getByRole('switch', { name: 'Automatic resumes after a crash' }).click();
  await saved(page, 'live runs');

  await edit(page, 'saved sessions');
  await expect(paneOf(page, 'saved sessions')).toContainText(
    "Applies the next time a run pauses or succeeds. Dates already set don't move.",
  );
  await field(page, 'Keep paused runs for unit').selectOption('days');
  await field(page, 'Keep paused runs for').fill('1');
  await page.getByRole('switch', { name: 'Keep succeeded sessions' }).click();
  await saved(page, 'saved sessions');

  await leaveAndComeBack(page);
  await expect(card(page, 'New runs')).toContainText('No limit');
  await expect(card(page, 'New runs')).toContainText('A ticket can start any number of runs.');
  await expect(card(page, 'Live runs')).toContainText('90 minutes, then a working run keeps going');
  await expect(card(page, 'Live runs')).toContainText(
    'It gives way when another run needs the room, and continues by itself. A run in Needs you is paused.',
  );
  await expect(card(page, 'Live runs')).toContainText('90 seconds');
  await expect(card(page, 'Live runs')).toContainText('A crashed run stays Paused until someone resumes it.');
  await expect(card(page, 'Saved sessions')).toContainText('24 hours');
  await expect(card(page, 'Saved sessions')).toContainText('Keep succeeded sessions');
  await expect(card(page, 'Saved sessions')).toContainText("New succeeded runs can't be reopened.");
  for (const name of ['New runs', 'Live runs', 'Saved sessions'] as const) {
    await expect(card(page, name).getByText(/(^|\s)0(\s|$)/)).toHaveCount(0);
  }

  // Turned on again, a setting starts from its default.
  await edit(page, 'saved sessions');
  await page.getByRole('switch', { name: 'Keep succeeded sessions' }).click();
  await expect(field(page, 'Keep for')).toHaveValue('24');
  await expect(field(page, 'Keep for unit')).toHaveValue('hours');
  await saved(page, 'saved sessions');
  await expect(card(page, 'Saved sessions')).toContainText('24 hours, at most 10 sessions');
});

test('Save limits is off until a value really changes, and off again when the old value is typed back', async ({
  page,
}) => {
  await openLimits(page);
  await edit(page, 'new runs');
  await expect(save(page)).toBeDisabled();
  await perTicket(page).fill('11');
  await expect(save(page)).toBeEnabled();
  await perTicket(page).fill('10');
  await expect(save(page)).toBeDisabled();
});

test('every field says what is wrong with it, and takes both ends of its range', async ({ page }) => {
  await openLimits(page);

  /** Each case: the field, its unit, a value outside, the message, and the two ends. */
  const check = async (input: Locator, unit: Locator | undefined, wrong: [string, string?], message: string) => {
    if (unit && wrong[1]) await unit.selectOption(wrong[1]);
    await input.fill(wrong[0]);
    await input.blur();
    await expect(page.getByText(message, { exact: true })).toBeVisible();
    await expect(input).toHaveAttribute('aria-invalid', 'true');
    await expect(save(page)).toBeDisabled();
  };
  const ends = async (input: Locator, unit: Locator | undefined, values: [string, string?][]) => {
    for (const [value, name] of values) {
      if (unit && name) await unit.selectOption(name);
      await input.fill(value);
      await expect(input).not.toHaveAttribute('aria-invalid', 'true');
    }
  };

  await edit(page, 'new runs');
  await check(perTicket(page), undefined, ['51'], 'Enter a whole number from 1 to 50.');
  await check(perTicket(page), undefined, [''], 'Enter a whole number from 1 to 50.');
  await ends(perTicket(page), undefined, [['1'], ['50']]);
  await page.getByRole('button', { name: 'Cancel', exact: true }).click();
  await discardDialog(page).getByRole('button', { name: 'Discard' }).click();

  await edit(page, 'live runs');
  const time = field(page, 'Run time limit');
  const timeUnit = field(page, 'Run time limit unit');
  await check(time, timeUnit, ['8', 'days'], 'Enter a time from 1 minute to 7 days.');
  await ends(time, timeUnit, [
    ['1', 'minutes'],
    ['7', 'days'],
  ]);
  const idle = field(page, 'Pause after no activity');
  const idleUnit = field(page, 'Pause after no activity unit');
  await check(idle, idleUnit, ['29', 'seconds'], 'Enter a time from 30 seconds to 10 minutes.');
  await ends(idle, idleUnit, [
    ['30', 'seconds'],
    ['10', 'minutes'],
  ]);
  await check(resumes(page), undefined, ['11'], 'Enter a whole number from 1 to 10.');
  await ends(resumes(page), undefined, [['1'], ['10']]);
  await page.getByRole('button', { name: 'Cancel', exact: true }).click();
  await discardDialog(page).getByRole('button', { name: 'Discard' }).click();

  await edit(page, 'saved sessions');
  const paused = field(page, 'Keep paused runs for');
  const pausedUnit = field(page, 'Keep paused runs for unit');
  await check(paused, pausedUnit, ['31', 'days'], 'Enter a time from 1 hour to 30 days.');
  await ends(paused, pausedUnit, [
    ['1', 'hours'],
    ['30', 'days'],
  ]);
  const done = field(page, 'Keep for');
  const doneUnit = field(page, 'Keep for unit');
  await check(done, doneUnit, ['8', 'days'], 'Enter a time from 1 minute to 7 days.');
  await ends(done, doneUnit, [
    ['1', 'minutes'],
    ['7', 'days'],
  ]);
  const kept = page.getByRole('textbox', { name: 'Sessions to keep at most, number' });
  await check(kept, undefined, ['0'], 'Enter a whole number, 1 or more.');
  await ends(kept, undefined, [['1'], ['100000']]);
  await check(kept, undefined, ['2147483648'], 'Enter a whole number, at most 2147483647.');
  await ends(kept, undefined, [['2147483647']]);
});

test('while saving the button says Saving, the fields are off, and a double click saves once', async ({ page }) => {
  await answerRequest(page, { method: 'PATCH', path: '/api/projects/', times: 1, hold: true });
  await openLimits(page);
  await edit(page, 'new runs');
  await perTicket(page).fill('4');
  await save(page).dblclick();
  const saving = page.getByRole('button', { name: 'Saving…' });
  await expect(saving).toHaveAttribute('aria-busy', 'true');
  await expect(perTicket(page)).toBeDisabled();
  await page.evaluate(() => (window as unknown as { __releaseHeldRequest(): void }).__releaseHeldRequest());
  await expect(page.getByText('Limits saved')).toHaveCount(1);
  await expect(card(page, 'New runs')).toContainText('At most 4');
});

test('a save that fails says Not saved above the buttons and keeps what was typed', async ({ page }) => {
  await answerRequest(page, {
    method: 'PATCH',
    path: '/api/projects/',
    times: 1,
    problem: { status: 500, title: 'Internal server error' },
  });
  await openLimits(page);
  await edit(page, 'new runs');
  await perTicket(page).fill('4');
  await save(page).click();
  const banner = page.getByRole('alert').filter({ hasText: 'Not saved. Something went wrong. Try again.' });
  await expect(banner).toBeVisible();
  expect((await box(banner)).y).toBeLessThan((await box(save(page))).y);
  await expect(perTicket(page)).toHaveValue('4');
  await expect(card(page, 'New runs')).toContainText('At most 10');
  // Save was off while saving: the focus comes back to it.
  await expect(save(page)).toBeFocused();
});

/** Saves "4 runs per ticket" with the request held, then asks for Spawners while it is still saving. */
async function leaveWhileSaving(page: Page): Promise<void> {
  await page.goto(`${PROJECT}/desk/connections`);
  await openAgentDestination(page, 'Limits');
  await edit(page, 'new runs');
  await perTicket(page).fill('4');
  await save(page).click();
  await expect(page.getByRole('button', { name: 'Saving…' })).toBeVisible();
  await page.getByRole('link', { name: 'Spawners', exact: true }).click();
}

const release = (page: Page) =>
  page.evaluate(() => (window as unknown as { __releaseHeldRequest(): void }).__releaseHeldRequest());

test('leaving while a save is in flight asks nothing and goes on once it is saved', async ({ page }) => {
  await answerRequest(page, { method: 'PATCH', path: '/api/projects/', times: 1, hold: true });
  await leaveWhileSaving(page);
  await expect(discardDialog(page)).toHaveCount(0);
  await expect(paneOf(page, 'new runs')).toBeVisible();
  await release(page);
  await expect(page.getByRole('heading', { level: 1, name: 'Spawners', exact: true })).toBeVisible();
  await expect(page.getByText('Limits saved')).toHaveCount(1);
  await expect(discardDialog(page)).toHaveCount(0);
});

test('leaving while a save is in flight asks once it fails', async ({ page }) => {
  await answerRequest(page, {
    method: 'PATCH',
    path: '/api/projects/',
    times: 1,
    hold: true,
    problem: { status: 500, title: 'Internal server error' },
  });
  await leaveWhileSaving(page);
  await expect(discardDialog(page)).toHaveCount(0);
  await release(page);
  await expect(discardDialog(page)).toContainText('What you changed is not saved.');
  await expect(discardDialog(page).locator(':focus')).toHaveCount(1);
  await discardDialog(page).getByRole('button', { name: 'Keep editing' }).click();
  await expect(perTicket(page)).toHaveValue('4');
  await expect(page.getByRole('alert').filter({ hasText: 'Not saved.' })).toBeVisible();
});

const projectResources = '^/api/projects/[^/]+/resources$';

test('Capacity says what of the running is borrowed and what is guaranteed', async ({ page }) => {
  await answerJson(page, [{ path: projectResources, body: resourcesOf([2, 8, 3], [4, 32, 6]) }]);
  await openLimits(page);
  const capacity = card(page, 'Capacity');
  await expect(capacity).toContainText('Running now 3, 1 of it borrowed');
  await expect(capacity).toContainText('Running now 6, 2 of it borrowed');
  await expect(capacity).toContainText('Guaranteed 2');
  await expect(capacity).toContainText('Guaranteed 4');
  await expect(capacity).not.toContainText('above the maximum');
});

test('Capacity above the maximum says that runs wait, and the whole bar is red', async ({ page }) => {
  // No guarantee for CPU: all that runs is borrowed.
  await answerJson(page, [{ path: projectResources, body: resourcesOf([0, 4, 6], [4, 8, 10]) }]);
  await openLimits(page);
  const capacity = card(page, 'Capacity');
  const above = capacity.getByText('2 CPU above the maximum. New and resumed runs wait.', { exact: true });
  await expect(above).toBeVisible();
  await expect(capacity).toContainText('2 GB above the maximum. New and resumed runs wait.');
  const red = await above.evaluate((el) => getComputedStyle(el).color);
  for (const name of [/^CPU:/, /^Memory:/]) {
    const borrowed = page.getByRole('meter', { name }).first().locator('[data-segment="borrowed"]');
    expect(await borrowed.evaluate((el) => getComputedStyle(el).backgroundImage)).toContain(red);
  }
});

test('when Capacity cannot be read the settings still open and save', async ({ page }) => {
  await answerJson(page, [
    { path: projectResources, status: 500, body: { type: 'about:blank', title: 'Internal server error', status: 500 } },
  ]);
  await openLimits(page);
  await expect(card(page, 'Capacity').getByRole('button', { name: 'Retry' })).toBeVisible();
  await expect(card(page, 'New runs')).toContainText('At most 10');
  await edit(page, 'new runs');
  await perTicket(page).fill('4');
  await saved(page, 'new runs');
  await expect(card(page, 'New runs')).toContainText('At most 4');
});

/** Opens Limits from the menu (so there is a page to go Back to) with an unsaved time limit. */
async function dirty(page: Page): Promise<void> {
  await page.goto(`${PROJECT}/desk/connections`);
  await openAgentDestination(page, 'Limits');
  await edit(page, 'live runs');
  await field(page, 'Run time limit').fill('36');
}

const WAYS_OUT: [string, (page: Page) => Promise<unknown>][] = [
  ['Cancel', (page) => page.getByRole('button', { name: 'Cancel', exact: true }).click()],
  ['x', (page) => paneOf(page, 'live runs').getByRole('button', { name: 'Close' }).click()],
  ['Escape', (page) => page.keyboard.press('Escape')],
  ["another card's Edit", (page) => editButton(page, 'new runs').click()],
  ['a menu item', (page) => page.getByRole('link', { name: 'Spawners', exact: true }).click()],
  ['Repository and board', (page) => page.getByRole('link', { name: 'Repository and board', exact: true }).click()],
  ['browser Back', (page) => page.evaluate(() => window.history.back())],
];

for (const [name, leave] of WAYS_OUT) {
  test(`${name} asks before dropping changes`, async ({ page }) => {
    await dirty(page);
    await leave(page);
    await expect(discardDialog(page)).toContainText('What you changed is not saved.');
    await discardDialog(page).getByRole('button', { name: 'Keep editing' }).click();
    await expect(field(page, 'Run time limit')).toHaveValue('36');
    await leave(page);
    await discardDialog(page).getByRole('button', { name: 'Discard' }).click();
    await expect(paneOf(page, 'live runs')).toHaveCount(0);
  });
}

for (const [from, title] of [
  ['paused', 'Resume gives this run its old time limit again'],
  ['timed_out', "This run timed out before its agent started, so it can't be resumed"],
] as const) {
  for (const [width, height] of [
    [1440, 900],
    [390, 844],
  ] as const) {
    test(`arriving from a ${from} run at ${width}px shows the note without scrolling and opens no pane`, async ({
      page,
    }) => {
      await page.setViewportSize({ width, height });
      await page.goto(`${LIMITS}&run=424&from=${from}`);
      await expect(card(page, 'Live runs').getByText(title)).toBeInViewport();
      // The card arrived at has the selected border; the others keep the plain one.
      const plain = await card(page, 'New runs').evaluate((el) => getComputedStyle(el).borderTopColor);
      await expect(card(page, 'Live runs')).not.toHaveCSS('border-top-color', plain);
      await expect(page.getByRole('link', { name: 'Back to the run' })).toHaveAttribute('href', `${PROJECT}/runs/424`);
      await expect(page.getByRole('complementary')).toHaveCount(0);
    });
  }
}

for (const [width, height] of [
  [1440, 900],
  [390, 844],
] as const) {
  test(`Change time limit on a timed out run at ${width}px leads to its note, and back to the run`, async ({
    page,
  }) => {
    await page.setViewportSize({ width, height });
    await page.goto(`${PROJECT}/runs/${TRANSCRIPT_TIMED_OUT_RUN}`);
    await page.getByRole('link', { name: 'Change time limit' }).click();
    await expect(page).toHaveURL(new RegExp(`tab=limits&run=${TRANSCRIPT_TIMED_OUT_RUN}&from=timed_out$`));
    const note = card(page, 'Live runs');
    await expect(
      note.getByText("This run timed out before its agent started, so it can't be resumed"),
    ).toBeInViewport();
    await expect(note).toContainText(
      'A new limit counts for runs created after you save. Post the command again to start one.',
    );
    await expect(page.getByRole('complementary')).toHaveCount(0);
    await page.getByRole('link', { name: 'Back to the run' }).click();
    await expect(page).toHaveURL(new RegExp(`/runs/${TRANSCRIPT_TIMED_OUT_RUN}$`));
  });
}

test('bad arrival values are ignored', async ({ page }) => {
  await page.goto(`${LIMITS}&run=abc&from=paused`);
  await expect(card(page, 'Live runs')).toBeVisible();
  await expect(page.getByRole('link', { name: 'Back to the run' })).toHaveCount(0);
});

test('an organization admin gets the Resources link on Capacity; a project admin is told whom to ask', async ({
  page,
}) => {
  await openLimits(page);
  await expect(card(page, 'Capacity').getByRole('link', { name: 'Change in organization Resources' })).toHaveAttribute(
    'href',
    `/o/${ORG}/settings/resources`,
  );
  // The organization's own Resources page keeps its wording.
  await card(page, 'Capacity').getByRole('link', { name: 'Change in organization Resources' }).click();
  await expect(page.getByRole('slider', { name: 'invoicer-api Maximum CPU (cores)', exact: true })).toBeVisible();
  await expect(page.getByText('Borrowed, spare room above the guarantee')).toHaveCount(0);
});

test('a project admin sees no Resources link on Capacity', async ({ page }) => {
  await seedProjectSpace(page, { role: 'projectAdmin' });
  await openLimits(page);
  await expect(card(page, 'Capacity')).toContainText('Ask an organization admin to change it.');
  await expect(page.getByRole('link', { name: 'Change in organization Resources' })).toHaveCount(0);
});

test('keyboard only: change every field in every pane, save each and end on the same Edit button', async ({ page }) => {
  await openLimits(page);
  const tabTo = async (target: Locator) => {
    for (let i = 0; i < 80; i += 1) {
      if (await target.evaluate((el) => el === document.activeElement)) break;
      await page.keyboard.press('Tab');
    }
    await expect(target).toBeFocused();
    expect(await showsFocus(target), `visible focus on ${target.toString()}`).toBe(true);
  };
  const retype = async (target: Locator, value: string) => {
    await tabTo(target);
    await page.keyboard.press('ControlOrMeta+a');
    await page.keyboard.type(value);
  };
  /** A closed select takes the first letter of an option. */
  const pick = async (label: string, unit: 'seconds' | 'minutes' | 'hours' | 'days') => {
    await tabTo(field(page, label));
    await page.keyboard.press(unit.charAt(0));
    await expect(field(page, label)).toHaveValue(unit);
  };
  const radio = (name: string) => page.getByRole('radio', { name, exact: true });
  /** Goes to No limit and back with the arrow keys. */
  const tryNoLimit = async () => {
    await tabTo(radio('At most'));
    await page.keyboard.press('ArrowDown');
    await expect(radio('No limit')).toBeChecked();
    await page.keyboard.press('ArrowUp');
    await expect(radio('At most')).toBeChecked();
  };
  const offAndOn = async (name: string) => {
    const toggle = page.getByRole('switch', { name, exact: true });
    await tabTo(toggle);
    await page.keyboard.press('Space');
    await expect(toggle).not.toBeChecked();
    await page.keyboard.press('Space');
    await expect(toggle).toBeChecked();
  };
  const open = async (name: 'new runs' | 'live runs' | 'saved sessions') => {
    await tabTo(editButton(page, name));
    await page.keyboard.press('Enter');
    await expect(paneOf(page, name)).toBeFocused();
  };
  const saveByKeyboard = async (name: 'new runs' | 'live runs' | 'saved sessions') => {
    await tabTo(save(page));
    await page.keyboard.press('Enter');
    await expect(paneOf(page, name)).toHaveCount(0);
    await expect(editButton(page, name)).toBeFocused();
  };

  await open('new runs');
  await page.keyboard.press('Escape');
  await expect(editButton(page, 'new runs')).toBeFocused();

  await open('new runs');
  await tryNoLimit();
  await retype(perTicket(page), '7');
  await saveByKeyboard('new runs');
  await expect(card(page, 'New runs')).toContainText('At most 7');

  await open('live runs');
  await retype(field(page, 'Run time limit'), '2');
  await pick('Run time limit unit', 'days');
  await tabTo(radio('Pause the run'));
  await page.keyboard.press('ArrowDown');
  await expect(radio('Keep going')).toBeChecked();
  await retype(field(page, 'Pause after no activity'), '90');
  await pick('Pause after no activity unit', 'seconds');
  await offAndOn('Automatic resumes after a crash');
  await retype(resumes(page), '3');
  await saveByKeyboard('live runs');
  for (const text of ['2 days, then a working run keeps going', '90 seconds', 'Up to 3 times in a row']) {
    await expect(card(page, 'Live runs')).toContainText(text);
  }

  await open('saved sessions');
  await retype(field(page, 'Keep paused runs for'), '36');
  await pick('Keep paused runs for unit', 'hours');
  await offAndOn('Keep succeeded sessions');
  await retype(field(page, 'Keep for'), '90');
  await pick('Keep for unit', 'minutes');
  await tryNoLimit();
  await retype(page.getByRole('textbox', { name: 'Sessions to keep at most, number' }), '3');
  await saveByKeyboard('saved sessions');
  for (const text of ['36 hours', '90 minutes, at most 3 sessions']) {
    await expect(card(page, 'Saved sessions')).toContainText(text);
  }
});

test('opening a pane changes only the width of the page, nothing else moves', async ({ page }) => {
  await page.setViewportSize({ width: 1440, height: 900 });
  await openLimits(page);
  const title = page.getByRole('heading', { level: 1, name: 'Limits', exact: true });
  const header = title.locator('xpath=ancestor::header[1]');
  const menu = page.getByRole('navigation', { name: 'Project menu' });
  const names = ['New runs', 'Live runs', 'Saved sessions', 'Capacity'] as const;
  const layout = async () => {
    const cards = await Promise.all(names.map((name) => box(card(page, name))));
    const head = await box(header);
    let above = head.y + head.height;
    // The space above each card: a narrower page may wrap its own text, but puts nothing else between the cards.
    const gaps = cards.map((c) => {
      const gap = Math.round(c.y - above);
      above = c.y + c.height;
      return gap;
    });
    return {
      title: await box(title),
      menu: await box(menu),
      lefts: cards.map((c) => Math.round(c.x)),
      widths: cards.map((c) => Math.round(c.width)),
      gaps,
    };
  };
  const before = await layout();

  await edit(page, 'new runs');
  const after = await layout();
  expect(after.title.x).toBeCloseTo(before.title.x, 0);
  expect(after.title.y).toBeCloseTo(before.title.y, 0);
  for (const side of ['x', 'y', 'width'] as const) expect(after.menu[side]).toBeCloseTo(before.menu[side], 0);
  expect(after.lefts).toEqual(before.lefts);
  expect(after.gaps).toEqual(before.gaps);
  // Every card gets narrower by the same amount, and each value stays beside its label.
  expect(new Set(after.widths).size).toBe(1);
  expect(after.widths[0]).toBeLessThan(before.widths[0] ?? 0);
  const label = await box(card(page, 'New runs').getByText('Runs per ticket', { exact: true }));
  const value = await box(card(page, 'New runs').getByText('At most 10', { exact: true }));
  expect(value.x).toBeGreaterThan(label.x + label.width - 1);

  await page.getByRole('button', { name: 'Cancel', exact: true }).click();
  await expect(paneOf(page, 'new runs')).toHaveCount(0);
  const closed = await layout();
  expect([closed.lefts, closed.widths, closed.gaps]).toEqual([before.lefts, before.widths, before.gaps]);
});

test('a refused save shows the server message at that field and keeps what was typed', async ({ page }) => {
  const message = 'Your organization allows at most 12 hours.';
  await answerRequest(page, {
    method: 'PATCH',
    path: '/api/projects/',
    times: 1,
    problem: {
      status: 422,
      title: 'Validation failed',
      type: 'validation',
      errors: [{ pointer: '/timeoutSeconds', detail: message }],
    },
  });
  await openLimits(page);
  await edit(page, 'live runs');
  await field(page, 'Run time limit').fill('36');
  await save(page).click();
  await expect(paneOf(page, 'live runs').getByText(message, { exact: true })).toBeVisible();
  await expect(field(page, 'Run time limit')).toHaveAttribute('aria-invalid', 'true');
  await expect(field(page, 'Run time limit')).toHaveAccessibleDescription(new RegExp(message.replace('.', '\\.')));
  await expect(field(page, 'Run time limit')).toHaveValue('36');
  // The focus goes to the wrong field, which reads out its message.
  await expect(field(page, 'Run time limit')).toBeFocused();
  await expect(page.getByText('Not saved. Something went wrong. Try again.')).toHaveCount(0);
  await expect(card(page, 'Live runs')).toContainText('24 hours, then the run is paused');
});

test('a person who may view but not edit sees the four cards and no Edit button', async ({ page }) => {
  // No built-in role reads the agent without project:update; this mock role does.
  await seedOnboarding(page, 'ruleEditorNoSetupRead');
  await page.goto(`/o/acme/p/${INVOICER_API}/desk/agent?tab=limits`);
  await expect(page.getByRole('heading', { level: 2 })).toHaveText([
    'New runs',
    'Live runs',
    'Saved sessions',
    'Capacity',
  ]);
  await expect(card(page, 'Live runs')).toContainText('Run time limit');
  await expect(page.getByRole('button', { name: /^Edit (new runs|live runs|saved sessions)$/ })).toHaveCount(0);
  await expect(page.getByRole('main').getByRole('button', { name: 'Edit', exact: true })).toHaveCount(0);
  await expect(page.getByRole('region', { name: 'Limits', exact: true }).getByRole('textbox')).toHaveCount(0);
  await expect(save(page)).toHaveCount(0);
});

test('each control has a name, and a time field reads its range, help and message', async ({ page }) => {
  await openLimits(page);
  await edit(page, 'live runs');
  const idle = field(page, 'Pause after no activity');
  await expect(idle).toHaveAccessibleDescription(/30 seconds to 10 minutes .*A Done run becomes Succeeded\./);
  await expect(page.getByRole('switch', { name: 'Automatic resumes after a crash' })).toBeChecked();
  await expect(page.getByRole('radio', { name: /^Pause the run/ })).toBeChecked();
  await idle.fill('');
  await idle.blur();
  await expect(idle).toHaveAccessibleDescription(/Enter a time from 30 seconds to 10 minutes\./);
});

test('Limits holds the Capacity and no runner size or max-concurrent field (#367)', async ({ page }) => {
  await openLimits(page);
  await expect(page.getByRole('heading', { level: 2, name: 'Capacity', exact: true })).toBeVisible();
  await expect(page.getByRole('meter', { name: /^CPU:/ }).first()).toBeVisible();
  await expect(page.getByRole('meter', { name: /^Memory:/ }).first()).toBeVisible();
  await expect(page.getByLabel('CPU (cores)', { exact: true })).toHaveCount(0);
  await expect(page.getByLabel('Runs at once', { exact: true })).toHaveCount(0);
  await expect(page.getByLabel(/concurrent/i)).toHaveCount(0);
});

test('an idle run from before the save keeps its 5 min on the banner and on its Needs you row', async ({ page }) => {
  await openLimits(page);
  await edit(page, 'live runs');
  await field(page, 'Pause after no activity unit').selectOption('seconds');
  await field(page, 'Pause after no activity').fill('90');
  await saved(page, 'live runs');
  await expect(card(page, 'Live runs')).toContainText('90 seconds');

  // A saved time applies to runs created after the save; an older run keeps the one it has (#718).
  await page.getByRole('navigation', { name: 'Project menu' }).getByRole('link', { name: /^Runs/ }).click();
  await expect(page.getByText(/It pauses after 5 min without activity/)).toBeVisible();
  await page.getByRole('link', { name: /^Needs you/ }).click();
  // Needs you is paged and its first page holds paused runs only, so the idle run is found by its number.
  // Both idle runs existed before the save: 73 and 62.
  for (const run of [73, 62]) {
    await page.getByRole('searchbox', { name: 'Search runs' }).fill(`#${run}`);
    await expect(page.getByRole('row').filter({ hasText: `Run ${run}` })).toContainText(
      'Pauses after 5 min without activity',
    );
  }
});
