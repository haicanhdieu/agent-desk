import { expect, test, type Locator, type Page } from '@playwright/test';
import { ids } from '../../src/mocks/dto/ids';
import { runnerIds } from '../../src/mocks/dto/runners';
import type { MockLists } from '../../src/mocks/msw/e2eLists';
import { customTemplateText } from '../../src/mocks/dto/promptTemplates';
import {
  INVOICER_API,
  ORG,
  OTHER_PROJECT,
  answerRequest,
  currentProjectItem,
  options,
  projectNav,
  seedAgents,
  seedLists,
  seedOnboarding,
  useMockPromptTemplateScenario as seedPromptTemplates,
} from './mock';
import { filledSchedulePrompt } from '../ticket-prompt';

/*
 * The Spawners page and its form (spec 2026-12-17-spawners-design, ## E2E requirements: BR-1, 2, 4 to 22, 28, 29, 33,
 * 34, 37 and 43). Mock env, clock 2026-12-17 08:00 Asia/Saigon (a Thursday). The mock store lives in the page and is
 * seeded on every load, so a Given that is not a fixture is made through the form and a test never reloads after a
 * save. The spec's example spawners map to the fixtures like this (src/mocks/dto/rules.ts):
 *   "Nightly docs" (scheduled, Weekly Monday 09:00 Asia/Saigon, On) = MONDAY, "Monday report";
 *   a scheduled spawner that is Off = CLEANUP, "Nightly cleanup";
 *   "update-wiki" (By command) = WIKI, "Update the wiki" (command update-wiki); a nameless command spawner = /code-build.
 * Pages of cases that are not here: BR-6 TC-6.4, BR-20 TC-20.2/20.3, BR-24, BR-39 (run.spec.ts), BR-40 (setup.spec.ts,
 * project-audit.spec.ts), BR-41 (rule-model.spec.ts), BR-42 (rule-effort.spec.ts), BR-43 TC-43.3 (phone-pages.spec.ts).
 */
test.describe.configure({ timeout: 60_000 });
test.use({ timezoneId: 'Asia/Saigon', locale: 'en-US' });

const SPAWNERS = `/o/${ORG}/p/${INVOICER_API}/desk/spawners`;
/** 2026-12-17 08:00 in Asia/Saigon. */
const NOW = new Date('2026-12-17T01:00:00.000Z');
/** The skills of the project: update-wiki is the first, so a new spawner starts on it. */
const SKILLS = ['update-wiki', 'code-build', 'code-e2e'];

const MONDAY = 'Monday report';
const CLEANUP = 'Nightly cleanup';
const WIKI = 'Update the wiki';
const PAUSED_CONNECTION = 'Daily triage sweep';
const PAUSED_OWNER = 'Friday release notes';
const MONDAY_ID = 'e0000000-0000-4000-8000-000000000007';
const WIKI_ID = 'e0000000-0000-4000-8000-000000000012';
/** The first generated schedule spawner of `seedLists({ spawners })`: "Spawner 01". */
const GENERATED_ID = 'e2000000-0000-4000-8000-000000000001';

const rows = (page: Page): Locator => page.getByRole('button', { name: /^Edit spawner / });
const rowButton = (page: Page, name: string): Locator =>
  page.getByRole('button', { name: `Edit spawner ${name}`, exact: true });
const rowOf = (page: Page, name: string): Locator =>
  rowButton(page, name).locator('xpath=ancestor::div[contains(@class, "ruleRow")][1]');
const statOf = (page: Page, name: string): Locator => rowOf(page, name).locator('[class*="stats"]');
const rowSwitch = (page: Page, name: string): Locator => page.getByRole('switch', { name: `Enable spawner ${name}` });
const moreButton = (page: Page, name: string): Locator =>
  page.getByRole('button', { name: `More actions for ${name}` });
const moreMenu = (page: Page, name: string): Locator => page.getByRole('dialog', { name: `Actions for ${name}` });
/**
 * Opens a row's More menu once the list has stopped moving. The page keeps loading after its heading shows (agents,
 * skill folders), and a row that grows moves the More button; a menu opened before that is closed by the next scroll
 * and its items leave the DOM under the click. So wait until the button holds still across two frames.
 */
async function openMore(page: Page, name: string): Promise<void> {
  const button = moreButton(page, name);
  await expect(button).toBeVisible();
  await expect
    .poll(async () => {
      const before = await button.boundingBox();
      await page.evaluate(
        () => new Promise<void>((r) => requestAnimationFrame(() => requestAnimationFrame(() => r()))),
      );
      const after = await button.boundingBox();
      return before !== null && after !== null && before.x === after.x && before.y === after.y;
    })
    .toBe(true);
  await button.click();
  await expect(moreMenu(page, name)).toBeVisible();
}
const pane = (page: Page): Locator => page.getByRole('complementary', { name: /^(New|Edit) spawner$/ });
const tab = (page: Page, name: string): Locator => page.getByRole('tab', { name, exact: true });

// The form's fields, inside the pane.
const nameField = (p: Locator): Locator => p.getByLabel('Name', { exact: true });
const commandField = (p: Locator): Locator => p.getByRole('textbox', { name: 'Command' });
const skillField = (p: Locator): Locator => p.getByRole('combobox', { name: 'Skill', exact: true });
const agentField = (p: Locator): Locator => p.getByLabel('With agent');
const headerSwitch = (p: Locator): Locator => p.getByRole('switch', { name: 'Enabled' });
const repeatsField = (p: Locator): Locator => p.getByLabel('Repeats');
const cronField = (p: Locator): Locator => p.getByLabel('Cron', { exact: true });
const zoneField = (p: Locator): Locator => p.getByLabel('Time zone');
const atField = (p: Locator): Locator => p.getByLabel('At', { exact: true });
const minuteField = (p: Locator): Locator => p.getByLabel('Minute past the hour');
const dayField = (p: Locator): Locator => p.getByLabel('On', { exact: true });
const promptField = (p: Locator): Locator => p.getByRole('textbox', { name: 'Prompt' });
const nextRuns = (p: Locator): Locator => p.getByRole('region', { name: /^Next runs/ });
const nextTimes = (p: Locator): Locator => nextRuns(p).getByRole('listitem');
const sentence = (p: Locator): Locator =>
  p
    .locator('p')
    .filter({ hasText: /run (skill|a custom prompt)/ })
    .first();
const saveButton = (p: Locator): Locator => p.getByRole('button', { name: /^Save (spawner|changes)$/ });
const invalid = (field: Locator) => expect(field).toHaveAttribute('aria-invalid', 'true');

type Repeats = 'Hourly' | 'Daily' | 'Weekdays' | 'Weekly' | 'Custom (cron)';
interface Schedule {
  repeats?: Repeats;
  time?: string;
  minute?: number;
  day?: string;
  cron?: string;
  zone?: string;
}

/** Fills the schedule fields that the chosen Repeats shows, in page order. */
async function fillSchedule(p: Locator, s: Schedule): Promise<void> {
  if (s.repeats) await repeatsField(p).selectOption({ label: s.repeats });
  if (s.minute !== undefined) await minuteField(p).fill(String(s.minute));
  if (s.day) await dayField(p).selectOption({ label: s.day });
  if (s.time) await atField(p).fill(s.time);
  if (s.cron !== undefined) await cronField(p).fill(s.cron);
  if (s.zone) await zoneField(p).selectOption(s.zone);
}

/** Opens the Spawners page at the fixed clock, with the project's skills and any other list the case seeds. */
async function open(page: Page, lists: MockLists = {}, search = ''): Promise<void> {
  await page.clock.setFixedTime(NOW);
  await seedLists(page, { skills: SKILLS, ...lists });
  await page.goto(`${SPAWNERS}${search}`);
  await expect(page.getByRole('heading', { name: 'Spawners', level: 1 })).toBeVisible();
}

/**
 * Leaves the Spawners page by the project nav (Runs) and comes back by the nav (Spawners). A reload would reseed the
 * mock store, so this is the in-app proof that the change is what the page reads back; a reload is not proven here.
 */
async function leaveAndReturn(page: Page): Promise<void> {
  await projectNav(page).getByRole('link', { name: /^Runs/ }).click();
  await expect(page.getByRole('heading', { name: 'Runs', level: 1 })).toBeVisible();
  await projectNav(page)
    .getByRole('link', { name: /^Spawners/ })
    .click();
  await expect(page.getByRole('heading', { name: 'Spawners', level: 1 })).toBeVisible();
}

async function openNew(page: Page, lists: MockLists = {}): Promise<Locator> {
  await open(page, lists);
  await page.getByRole('button', { name: 'New spawner' }).click();
  await expect(page.getByRole('heading', { name: 'New spawner' })).toBeVisible();
  return pane(page);
}

async function openSpawner(page: Page, name: string): Promise<Locator> {
  await rowButton(page, name).click();
  await expect(page.getByRole('heading', { name: 'Edit spawner' })).toBeVisible();
  return pane(page);
}

/** Switches the open form to "On a schedule" and fills it; the name is typed first. */
async function scheduled(p: Locator, name: string, s: Schedule = { repeats: 'Daily', time: '09:00' }): Promise<void> {
  await nameField(p).fill(name);
  await p.getByRole('radio', { name: 'On a schedule' }).check();
  await fillSchedule(p, s);
}

/** Creates a scheduled spawner through the open "New spawner" form. */
async function createScheduled(page: Page, name: string, s?: Schedule): Promise<void> {
  const p = pane(page);
  await scheduled(p, name, s);
  await saveButton(p).click();
  await expect(rowButton(page, name)).toBeVisible();
}

/** The pane stays open on "New spawner" and the list has the rows it had before. */
async function expectNotSaved(page: Page, before: number): Promise<void> {
  await expect(page.getByRole('heading', { name: 'New spawner' })).toBeVisible();
  await expect(rows(page)).toHaveCount(before);
}

// ---------------------------------------------------------------------------------------------------------------------
// The cases that were already here (rules.spec.ts), kept.

test('create a spawner, then edit it', async ({ page }) => {
  await page.goto(`/o/${ORG}/p/${INVOICER_API}/desk/spawners`);
  await expect(page.getByRole('heading', { name: 'Spawners', level: 1 })).toBeVisible();

  await page.getByRole('button', { name: 'New spawner' }).click();
  await page.getByRole('textbox', { name: 'Command' }).fill('code-docs');
  await page.getByRole('combobox', { name: 'Skill', exact: true }).selectOption('code-build');
  await page.getByRole('button', { name: 'Save spawner' }).click();

  const created = page.getByRole('button', { name: 'Edit spawner /code-docs' });
  await expect(created).toBeVisible();
  await expect(created).toContainText('run skill code-build with the project default agent');

  await created.click();
  await expect(page.getByRole('textbox', { name: 'Command' })).toHaveValue('code-docs');
  await page.getByRole('radio', { name: 'Pull request' }).check();
  await page.getByRole('button', { name: 'Save changes' }).click();

  await expect(page.getByRole('button', { name: 'Edit spawner /code-docs' })).toContainText(
    'is posted on a pull request',
  );
});

test('the More menu edits and deletes a spawner', async ({ page }) => {
  await page.goto(`/o/${ORG}/p/${INVOICER_API}/desk/spawners`);
  await expect(page.getByRole('heading', { name: 'Spawners', level: 1 })).toBeVisible();

  await page.getByRole('button', { name: 'More actions for /code-e2e' }).click();
  await page.getByRole('dialog', { name: 'Actions for /code-e2e' }).getByRole('button', { name: 'Edit' }).click();
  const editPane = page.getByRole('complementary', { name: 'Edit spawner' });
  await expect(editPane.getByRole('textbox', { name: 'Command' })).toHaveValue('code-e2e');

  await page.getByRole('button', { name: 'More actions for /code-e2e' }).click();
  await page.getByRole('dialog', { name: 'Actions for /code-e2e' }).getByRole('button', { name: 'Delete' }).click();
  // BR-19: the delete asks first.
  await page
    .getByRole('dialog', { name: 'Delete the spawner /code-e2e?' })
    .getByRole('button', { name: 'Delete spawner' })
    .click();
  await expect(page.getByRole('button', { name: 'Edit spawner /code-e2e' })).toHaveCount(0);
  await expect(editPane).toHaveCount(0);
});

test('the More menu of the last spawner opens in full, not cut off by the list', async ({ page }) => {
  await page.goto(`/o/${ORG}/p/${INVOICER_API}/desk/spawners`);
  const more = page.getByRole('button', { name: /^More actions for \// }).last();
  await more.click();
  const menu = page.getByRole('dialog', { name: /^Actions for \// });
  await expect(menu.getByRole('button', { name: 'Delete' })).toBeVisible();
  // The Delete item is the topmost element at its own centre: nothing clips or covers it.
  const del = menu.getByRole('button', { name: 'Delete' });
  const hit = await del.evaluate((el) => {
    const r = el.getBoundingClientRect();
    return el.contains(document.elementFromPoint(r.x + r.width / 2, r.y + r.height / 2));
  });
  expect(hit).toBe(true);
});

// ---------------------------------------------------------------------------------------------------------------------

test.describe('BR-1: Spawners in the project nav', () => {
  test('TC-1.1: the nav has "Spawners" and no "Routing rules"', async ({ page }) => {
    await open(page);
    await expect(projectNav(page).getByRole('link', { name: /^Spawners/ })).toBeVisible();
    await expect(projectNav(page).getByText('Routing rules')).toHaveCount(0);
  });

  test('TC-1.2: clicking Spawners opens /desk/spawners with its title, meta and crumb', async ({ page }) => {
    await page.goto(`/o/${ORG}/p/${INVOICER_API}/runs`);
    await projectNav(page)
      .getByRole('link', { name: /^Spawners/ })
      .click();
    await expect(page).toHaveURL(new RegExp(`/o/${ORG}/p/${INVOICER_API}/desk/spawners$`));
    await expect(page.getByRole('heading', { name: 'Spawners', level: 1 })).toBeVisible();
    await expect(
      page.getByText('A spawner starts runs: when a command is posted on a ticket, or on a schedule.'),
    ).toBeVisible();
    await expect(page.getByRole('navigation', { name: 'Breadcrumb' }).locator('[aria-current="page"]')).toHaveText(
      'Spawners',
    );
  });

  test('TC-1.3: opening /desk/spawners directly shows the page with Spawners as the current nav item', async ({
    page,
  }) => {
    await open(page);
    await expect(page.getByRole('button', { name: 'New spawner' })).toBeVisible();
    await expect(currentProjectItem(page)).toContainText('Spawners');
  });
});

test.describe('BR-2: /desk/rules redirects to /desk/spawners', () => {
  test('TC-2.1: /desk/rules lands on /desk/spawners with no pane open', async ({ page }) => {
    await page.goto(`/o/${ORG}/p/${INVOICER_API}/desk/rules`);
    await expect(page).toHaveURL(new RegExp(`/o/${ORG}/p/${INVOICER_API}/desk/spawners$`));
    await expect(page.getByRole('heading', { name: 'Spawners', level: 1 })).toBeVisible();
    await expect(pane(page)).toHaveCount(0);
  });

  test('TC-2.2: /desk/rules?rule=<id> lands on /desk/spawners?spawner=<id> with that spawner open', async ({
    page,
  }) => {
    await page.goto(`/o/${ORG}/p/${INVOICER_API}/desk/rules?rule=${MONDAY_ID}`);
    await expect(page).toHaveURL(new RegExp(`/desk/spawners\\?spawner=${MONDAY_ID}$`));
    const p = pane(page);
    await expect(p.getByRole('heading', { name: 'Edit spawner' })).toBeVisible();
    await expect(nameField(p)).toHaveValue(MONDAY);
    // The new address itself opens the same spawner.
    await page.goto(`${SPAWNERS}?spawner=${MONDAY_ID}`);
    await expect(pane(page).getByRole('heading', { name: 'Edit spawner' })).toBeVisible();
    await expect(nameField(pane(page))).toHaveValue(MONDAY);
  });

  test('TC-2.3: the page of the list is kept', async ({ page }) => {
    // 45 command spawners and one scheduled one: the scheduled one is past page 1.
    await seedLists(page, { skills: SKILLS, rules: 45, spawners: 1 });
    await page.goto(`/o/${ORG}/p/${INVOICER_API}/desk/rules?rule=${GENERATED_ID}&page=2`);
    await expect(page).toHaveURL(new RegExp(`/desk/spawners\\?.*spawner=${GENERATED_ID}`));
    expect(new URL(page.url()).searchParams.get('page')).toBe('2');
    await expect(nameField(pane(page))).toHaveValue('Spawner 01');
    await expect(page.getByRole('navigation', { name: 'Pagination' })).toBeVisible();
  });

  test('TC-2.4: the redirect replaces the history entry: Back returns to the Runs page', async ({ page }) => {
    await page.goto(`/o/${ORG}/p/${INVOICER_API}/runs`);
    await expect(page.getByRole('heading', { name: 'Runs', level: 1 })).toBeVisible();
    await page.goto(`/o/${ORG}/p/${INVOICER_API}/desk/rules`);
    await expect(page).toHaveURL(new RegExp(`/desk/spawners$`));
    await page.goBack();
    await expect(page).toHaveURL(new RegExp(`/o/${ORG}/p/${INVOICER_API}/runs$`));
    await expect(page.getByRole('heading', { name: 'Runs', level: 1 })).toBeVisible();
  });
});

test.describe('BR-4: New spawner form order, header switch and summary', () => {
  test('TC-4.1: the pane shows the summary, Name, then When, What, Who', async ({ page }) => {
    const p = await openNew(page);
    const ys: number[] = [];
    for (const part of [
      sentence(p),
      nameField(p),
      p.getByRole('heading', { name: 'When', exact: true }),
      p.getByRole('heading', { name: 'What', exact: true }),
      p.getByRole('heading', { name: 'Who', exact: true }),
    ]) {
      const box = await part.boundingBox();
      if (!box) throw new Error('a part of the form has no box');
      ys.push(box.y);
    }
    expect([...ys].sort((a, b) => a - b)).toEqual(ys);
    expect(new Set(ys).size).toBe(ys.length);
  });

  test('TC-4.2: the pane header has an "Enabled" switch showing On', async ({ page }) => {
    const p = await openNew(page);
    await expect(headerSwitch(p)).toHaveAttribute('aria-checked', 'true');
    await expect(p.getByText('On', { exact: true })).toBeVisible();
  });

  test('TC-4.3: the summary reads the trigger, then the skill, then the agent', async ({ page }) => {
    const p = await openNew(page);
    await commandField(p).fill('update-wiki');
    await p.getByRole('radio', { name: 'Issue' }).check();
    await p.getByPlaceholder('Add label').fill('docs');
    await p.getByPlaceholder('Add label').press('Enter');
    await skillField(p).selectOption('update-wiki');
    await expect(sentence(p)).toHaveText(
      'When /update-wiki is posted on an issue labelled docs, run skill update-wiki with the project default agent on the project default runner.',
    );
  });

  test('TC-4.4: with a schedule the order and the header switch stay', async ({ page }) => {
    const p = await openNew(page);
    await p.getByRole('radio', { name: 'On a schedule' }).check();
    const ys: number[] = [];
    for (const part of [
      sentence(p),
      nameField(p),
      p.getByRole('heading', { name: 'When', exact: true }),
      p.getByRole('heading', { name: 'What', exact: true }),
      p.getByRole('heading', { name: 'Who', exact: true }),
    ]) {
      const box = await part.boundingBox();
      if (!box) throw new Error('a part of the form has no box');
      ys.push(box.y);
    }
    expect([...ys].sort((a, b) => a - b)).toEqual(ys);
    await expect(headerSwitch(p)).toBeVisible();
  });
});

test.describe('BR-5: the summary sentence follows the fields', () => {
  test('TC-5.1: By command sentence', async ({ page }) => {
    const p = await openNew(page);
    await commandField(p).fill('update-wiki');
    await p.getByRole('radio', { name: 'Issue' }).check();
    await p.getByPlaceholder('Add label').fill('docs');
    await p.getByPlaceholder('Add label').press('Enter');
    await skillField(p).selectOption('update-wiki');
    await expect(sentence(p)).toHaveText(
      'When /update-wiki is posted on an issue labelled docs, run skill update-wiki with the project default agent on the project default runner.',
    );
  });

  test('TC-5.2: weekly sentence', async ({ page }) => {
    const p = await openNew(page);
    await p.getByRole('radio', { name: 'On a schedule' }).check();
    await fillSchedule(p, { repeats: 'Weekly', day: 'Monday', time: '09:00' });
    await skillField(p).selectOption('update-wiki');
    await expect(sentence(p)).toHaveText(
      'On Mondays at 09:00 Asia/Saigon, run skill update-wiki with the project default agent on the project default runner.',
    );
  });

  const openings: [string, Schedule, string][] = [
    ['TC-5.3', { repeats: 'Hourly', minute: 15 }, 'Every hour at :15'],
    ['TC-5.4', { repeats: 'Daily', time: '09:00' }, 'Every day at 09:00'],
    ['TC-5.5', { repeats: 'Weekdays', time: '09:00' }, 'On weekdays at 09:00'],
    ['TC-5.6', { repeats: 'Custom (cron)', cron: '0 9 * * 1' }, 'On schedule 0 9 * * 1 (Asia/Saigon)'],
  ];
  for (const [id, schedule, opening] of openings) {
    test(`${id}: the sentence starts "${opening}"`, async ({ page }) => {
      const p = await openNew(page);
      await p.getByRole('radio', { name: 'On a schedule' }).check();
      await fillSchedule(p, schedule);
      await expect(sentence(p)).toContainText(opening);
      expect((await sentence(p).innerText()).trim().startsWith(opening)).toBe(true);
    });
  }

  test('TC-5.7: changing At updates the sentence without a save', async ({ page }) => {
    const p = await openNew(page);
    await p.getByRole('radio', { name: 'On a schedule' }).check();
    await fillSchedule(p, { repeats: 'Weekly', day: 'Monday', time: '09:00' });
    await fillSchedule(p, { time: '10:30' });
    await expect(sentence(p)).toContainText('On Mondays at 10:30 Asia/Saigon, ');
  });

  test('TC-5.8: changing Command updates the sentence without a save', async ({ page }) => {
    const p = await openNew(page);
    await commandField(p).fill('update-wiki');
    await p.getByPlaceholder('Add label').fill('docs');
    await p.getByPlaceholder('Add label').press('Enter');
    await commandField(p).fill('sync-docs');
    await expect(sentence(p)).toContainText('When /sync-docs is posted on an issue labelled docs');
  });
});

test.describe('BR-6: a command spawner with an empty name uses its command', () => {
  test('TC-6.1: an empty Name saves and the list shows the command as the name', async ({ page }) => {
    const p = await openNew(page);
    await commandField(p).fill('sync-docs');
    await saveButton(p).click();
    await expect(pane(page)).toHaveCount(0);
    await expect(rowButton(page, '/sync-docs')).toBeVisible();
    await expect(rowOf(page, '/sync-docs').getByText('By command')).toBeAttached();
  });

  test('TC-6.2: a Name of only spaces counts as empty', async ({ page }) => {
    const p = await openNew(page);
    await nameField(p).fill('   ');
    await commandField(p).fill('sync-docs');
    await saveButton(p).click();
    await expect(pane(page)).toHaveCount(0);
    await expect(rowButton(page, '/sync-docs')).toBeVisible();
  });

  test('TC-6.3: a typed Name is the row name', async ({ page }) => {
    const p = await openNew(page);
    await nameField(p).fill('Wiki updater');
    await commandField(p).fill('sync-docs');
    await saveButton(p).click();
    await expect(rowButton(page, 'Wiki updater')).toBeVisible();
  });

  test('TC-6.5: the Name help says an empty name uses the command', async ({ page }) => {
    const p = await openNew(page);
    await expect(p.getByText('Shown in the list and on runs. Leave empty to use the command.')).toBeVisible();
  });
});

test.describe('BR-7: a scheduled spawner needs a name', () => {
  test('TC-7.1: an empty Name shows the error and saves nothing', async ({ page }) => {
    const p = await openNew(page);
    const before = await rows(page).count();
    await p.getByRole('radio', { name: 'On a schedule' }).check();
    await fillSchedule(p, { repeats: 'Daily', time: '09:00' });
    await saveButton(p).click();
    await expect(p.getByText('Give the spawner a name.')).toBeVisible();
    await invalid(nameField(p));
    await expect(pane(page)).toBeVisible();
    await expect(atField(p)).toHaveValue('09:00');
    await expectNotSaved(page, before);
  });

  test('TC-7.2: a Name of only spaces shows the same error', async ({ page }) => {
    const p = await openNew(page);
    const before = await rows(page).count();
    await scheduled(p, '   ');
    await saveButton(p).click();
    await expect(p.getByText('Give the spawner a name.')).toBeVisible();
    await expectNotSaved(page, before);
  });

  test('TC-7.3: a one-character Name saves', async ({ page }) => {
    await openNew(page);
    await createScheduled(page, 'a');
    await expect(rowOf(page, 'a').getByText('Scheduled')).toBeAttached();
  });

  test('TC-7.4: the Name error clears when the name is typed', async ({ page }) => {
    const p = await openNew(page);
    await p.getByRole('radio', { name: 'On a schedule' }).check();
    await saveButton(p).click();
    await expect(p.getByText('Give the spawner a name.')).toBeVisible();
    await nameField(p).fill('Nightly docs');
    await expect(p.getByText('Give the spawner a name.')).toHaveCount(0);
  });
});

test.describe('BR-8: spawner names are unique in the project, any case', () => {
  test('TC-8.1: a scheduled spawner with a name already used shows a Name error', async ({ page }) => {
    const p = await openNew(page);
    const before = await rows(page).count();
    await scheduled(p, MONDAY);
    await saveButton(p).click();
    await invalid(nameField(p));
    await expectNotSaved(page, before);
    await expect(rowButton(page, MONDAY)).toHaveCount(1);
  });

  test('TC-8.2: the match ignores case and crosses kinds', async ({ page }) => {
    const p = await openNew(page);
    const before = await rows(page).count();
    await nameField(p).fill('monday REPORT');
    await commandField(p).fill('sync-docs');
    await saveButton(p).click();
    await invalid(nameField(p));
    await expectNotSaved(page, before);
  });

  test('TC-8.3: a spawner keeps its own name when it is edited', async ({ page }) => {
    await open(page);
    const p = await openSpawner(page, MONDAY);
    await fillSchedule(p, { time: '10:00' });
    await saveButton(p).click();
    await expect(pane(page)).toHaveCount(0);
    await expect(rowButton(page, MONDAY)).toContainText('at 10:00');
  });

  test('TC-8.4: another name saves and both rows are listed', async ({ page }) => {
    await openNew(page);
    await createScheduled(page, `${MONDAY} 2`);
    await expect(rowButton(page, MONDAY)).toBeVisible();
    await expect(rowButton(page, `${MONDAY} 2`)).toBeVisible();
  });
});

test.describe('BR-9: the command checks', () => {
  async function saveCommand(page: Page, command: string): Promise<{ p: Locator; before: number }> {
    const p = await openNew(page);
    const before = await rows(page).count();
    await commandField(p).fill(command);
    await saveButton(p).click();
    return { p, before };
  }

  const refused: [string, string, string][] = [
    ['TC-9.1', 'update-wiki', 'a command already used'],
    ['TC-9.2', 'reply', 'the reserved command reply'],
    ['TC-9.3', 'Update-Wiki', 'capitals'],
    ['TC-9.4', 'update_wiki', 'an underscore'],
    ['TC-9.5', 'update wiki', 'a space'],
  ];
  for (const [id, command, why] of refused) {
    test(`${id}: ${why} shows a Command error and saves nothing`, async ({ page }) => {
      const { p, before } = await saveCommand(page, command);
      await invalid(commandField(p));
      await expectNotSaved(page, before);
    });
  }

  test('TC-9.6: lowercase letters, digits and dashes save', async ({ page }) => {
    const { before } = await saveCommand(page, 'update-wiki-2');
    await expect(pane(page)).toHaveCount(0);
    await expect(rowButton(page, '/update-wiki-2')).toBeVisible();
    await expect(rows(page)).toHaveCount(before + 1);
  });
});

test.describe('BR-10: fields per trigger type', () => {
  test('TC-10.1: By command shows Command, Posted on and labels; no schedule fields', async ({ page }) => {
    const p = await openNew(page);
    await expect(p.getByRole('radio', { name: 'By command' })).toBeChecked();
    await expect(commandField(p)).toBeVisible();
    await expect(p.getByText('Posted on', { exact: true })).toBeVisible();
    await expect(p.getByLabel('Only if the ticket has all labels')).toBeVisible();
    await expect(repeatsField(p)).toHaveCount(0);
    await expect(zoneField(p)).toHaveCount(0);
    await expect(nextRuns(p)).toHaveCount(0);
  });

  test('TC-10.2: On a schedule shows Repeats; the command fields are gone', async ({ page }) => {
    const p = await openNew(page);
    await p.getByRole('radio', { name: 'On a schedule' }).check();
    await expect(repeatsField(p)).toBeVisible();
    await expect(commandField(p)).toHaveCount(0);
    await expect(p.getByText('Posted on', { exact: true })).toHaveCount(0);
    await expect(p.getByLabel('Only if the ticket has all labels')).toHaveCount(0);
  });

  const cases: [string, Repeats, ('minute' | 'day' | 'at' | 'cron')[]][] = [
    ['TC-10.3', 'Hourly', ['minute']],
    ['TC-10.4', 'Daily', ['at']],
    ['TC-10.5', 'Weekdays', ['at']],
    ['TC-10.6', 'Weekly', ['day', 'at']],
    ['TC-10.7', 'Custom (cron)', ['cron']],
  ];
  for (const [id, repeats, shownKeys] of cases) {
    test(`${id}: Repeats ${repeats} shows its own fields, the time zone and Next runs`, async ({ page }) => {
      const p = await openNew(page);
      await p.getByRole('radio', { name: 'On a schedule' }).check();
      await repeatsField(p).selectOption({ label: repeats });
      const fields = { minute: minuteField(p), day: dayField(p), at: atField(p), cron: cronField(p) };
      for (const [key, field] of Object.entries(fields)) {
        if ((shownKeys as string[]).includes(key)) await expect(field).toBeVisible();
        else await expect(field).toHaveCount(0);
      }
      await expect(zoneField(p)).toBeVisible();
      await expect(nextRuns(p)).toBeVisible();
      if (repeats === 'Custom (cron)') {
        await expect(
          p.getByText('Five fields: minute hour day month weekday. Runs at least 15 minutes apart.'),
        ).toBeVisible();
      }
    });
  }

  test('TC-10.8: Repeats offers Hourly, Daily, Weekdays, Weekly, Custom (cron)', async ({ page }) => {
    const p = await openNew(page);
    await p.getByRole('radio', { name: 'On a schedule' }).check();
    await expect(options(repeatsField(p))).toHaveText(['Hourly', 'Daily', 'Weekdays', 'Weekly', 'Custom (cron)']);
  });
});

test.describe('BR-11: a custom cron must be well formed and at least 15 minutes apart', () => {
  async function saveCron(page: Page, cron: string): Promise<{ p: Locator; before: number }> {
    const p = await openNew(page);
    const before = await rows(page).count();
    await scheduled(p, 'Cron test', { repeats: 'Custom (cron)', cron });
    await saveButton(p).click();
    return { p, before };
  }

  const refused: [string, string, string][] = [
    ['TC-11.1', '0 9 * *', '4 fields'],
    ['TC-11.2', '0 0 9 * * 1', '6 fields'],
    ['TC-11.3', '0 9 * * MON', 'letters'],
    ['TC-11.4', '0 9 * * 1; ls', 'shell characters'],
    ['TC-11.5', '*/14 * * * *', 'every 14 minutes'],
    ['TC-11.7', '* * * * *', 'every minute'],
    ['TC-11.8', '0,10 * * * *', 'a 10-minute gap inside the hour'],
  ];
  for (const [id, cron, why] of refused) {
    test(`${id}: cron "${cron}" (${why}) shows a Cron error and saves nothing`, async ({ page }) => {
      const { p, before } = await saveCron(page, cron);
      await invalid(cronField(p));
      await expectNotSaved(page, before);
    });
  }

  test('TC-11.6: */15 * * * * saves', async ({ page }) => {
    await saveCron(page, '*/15 * * * *');
    await expect(rowButton(page, 'Cron test')).toBeVisible();
  });
});

test.describe('BR-12: Next runs', () => {
  const next = async (page: Page, schedule: Schedule): Promise<Locator> => {
    const p = await openNew(page);
    await p.getByRole('radio', { name: 'On a schedule' }).check();
    await fillSchedule(p, schedule);
    return p;
  };

  const cases: [string, Schedule, string[]][] = [
    ['TC-12.1', { repeats: 'Daily', time: '09:00' }, ['Thu 17 Dec, 09:00', 'Fri 18 Dec, 09:00', 'Sat 19 Dec, 09:00']],
    ['TC-12.2', { repeats: 'Daily', time: '07:00' }, ['Fri 18 Dec, 07:00', 'Sat 19 Dec, 07:00', 'Sun 20 Dec, 07:00']],
    [
      'TC-12.3',
      { repeats: 'Weekdays', time: '09:00' },
      ['Thu 17 Dec, 09:00', 'Fri 18 Dec, 09:00', 'Mon 21 Dec, 09:00'],
    ],
    [
      'TC-12.4',
      { repeats: 'Weekly', day: 'Monday', time: '09:00' },
      ['Mon 21 Dec, 09:00', 'Mon 28 Dec, 09:00', 'Mon 4 Jan, 09:00'],
    ],
    ['TC-12.5', { repeats: 'Hourly', minute: 15 }, ['Thu 17 Dec, 08:15', 'Thu 17 Dec, 09:15', 'Thu 17 Dec, 10:15']],
    [
      'TC-12.6',
      { repeats: 'Daily', time: '09:00', zone: 'America/New_York' },
      ['Thu 17 Dec, 09:00', 'Fri 18 Dec, 09:00', 'Sat 19 Dec, 09:00'],
    ],
    [
      'TC-12.7',
      { repeats: 'Custom (cron)', cron: '0 9 * * 1', zone: 'Asia/Saigon' },
      ['Mon 21 Dec, 09:00', 'Mon 28 Dec, 09:00', 'Mon 4 Jan, 09:00'],
    ],
  ];
  for (const [id, schedule, times] of cases) {
    test(`${id}: the next three times of ${JSON.stringify(schedule)}`, async ({ page }) => {
      const p = await next(page, schedule);
      await expect(nextTimes(p)).toHaveText(times);
      if (schedule.zone) await expect(nextRuns(p)).toContainText(schedule.zone);
    });
  }

  const hint = 'Fix the schedule to see the next runs.';
  test('TC-12.8: a malformed cron shows the hint and no times', async ({ page }) => {
    const p = await next(page, { repeats: 'Custom (cron)', cron: '0 9 * *' });
    await expect(nextRuns(p).getByText(hint)).toBeVisible();
    await expect(nextTimes(p)).toHaveCount(0);
  });

  test('TC-12.9: a cron under the 15-minute gap shows the hint and no times', async ({ page }) => {
    const p = await next(page, { repeats: 'Custom (cron)', cron: '*/5 * * * *' });
    await expect(nextRuns(p).getByText(hint)).toBeVisible();
    await expect(nextTimes(p)).toHaveCount(0);
  });

  test('TC-12.10: correcting the cron replaces the hint with the times', async ({ page }) => {
    const p = await next(page, { repeats: 'Custom (cron)', cron: '0 9 * *' });
    await expect(nextRuns(p).getByText(hint)).toBeVisible();
    await fillSchedule(p, { cron: '0 9 * * 1' });
    await expect(nextTimes(p)).toHaveText(['Mon 21 Dec, 09:00', 'Mon 28 Dec, 09:00', 'Mon 4 Jan, 09:00']);
  });

  test('TC-12.11: changing At updates the times without a save', async ({ page }) => {
    const p = await next(page, { repeats: 'Daily', time: '09:00' });
    await expect(nextTimes(p).first()).toHaveText('Thu 17 Dec, 09:00');
    await fillSchedule(p, { time: '10:00' });
    await expect(nextTimes(p)).toHaveText(['Thu 17 Dec, 10:00', 'Fri 18 Dec, 10:00', 'Sat 19 Dec, 10:00']);
  });
});

test.describe('BR-13: the time zone defaults to the browser zone', () => {
  test('TC-13.1: Asia/Saigon', async ({ page }) => {
    const p = await openNew(page);
    await p.getByRole('radio', { name: 'On a schedule' }).check();
    await expect(zoneField(p)).toHaveValue('Asia/Saigon');
  });

  test('TC-13.3: a changed zone is saved and shown again', async ({ page }) => {
    const p = await openNew(page);
    await scheduled(p, 'Berlin nightly', { repeats: 'Daily', time: '09:00', zone: 'Europe/Berlin' });
    await saveButton(p).click();
    await expect(rowButton(page, 'Berlin nightly')).toBeVisible();
    const reopened = await openSpawner(page, 'Berlin nightly');
    await expect(zoneField(reopened)).toHaveValue('Europe/Berlin');
  });

  test.describe('in New York', () => {
    test.use({ timezoneId: 'America/New_York' });

    test('TC-13.2: America/New_York', async ({ page }) => {
      const p = await openNew(page);
      await p.getByRole('radio', { name: 'On a schedule' }).check();
      await expect(zoneField(p)).toHaveValue('America/New_York');
    });

    test('TC-13.4: a saved spawner keeps its own zone', async ({ page }) => {
      await open(page);
      const p = await openSpawner(page, MONDAY);
      await expect(zoneField(p)).toHaveValue('Asia/Saigon');
    });
  });
});

test.describe('BR-14: the What and Who checks', () => {
  const OVER = 'Write what the agent should do, up to 4,000 characters.';

  async function newPrompt(page: Page, lists: MockLists = {}): Promise<Locator> {
    const p = await openNew(page, lists);
    await commandField(p).fill('sync-docs');
    await p.getByRole('radio', { name: 'Custom prompt' }).check();
    return p;
  }

  test('TC-14.1: with no skill to pick the Skill field shows an error and nothing saves', async ({ page }) => {
    const p = await openNew(page, { skills: 0 });
    const before = await rows(page).count();
    await commandField(p).fill('sync-docs');
    await saveButton(p).click();
    await invalid(skillField(p));
    await expectNotSaved(page, before);
  });

  test('TC-14.2: an empty prompt shows a Prompt error', async ({ page }) => {
    const p = await newPrompt(page);
    const before = await rows(page).count();
    await saveButton(p).click();
    await invalid(promptField(p));
    await expectNotSaved(page, before);
  });

  test('TC-14.3: a prompt of 1 character saves', async ({ page }) => {
    const p = await newPrompt(page);
    await promptField(p).fill('x');
    await saveButton(p).click();
    await expect(rowButton(page, '/sync-docs')).toBeVisible();
  });

  test('TC-14.4: a prompt of 4000 characters shows 4000 / 4000 and saves', async ({ page }) => {
    const p = await newPrompt(page);
    await promptField(p).fill('a'.repeat(4000));
    await expect(p.getByText('4000 / 4000')).toBeVisible();
    await saveButton(p).click();
    await expect(rowButton(page, '/sync-docs')).toBeVisible();
  });

  test('TC-14.5: a prompt of 4001 characters cannot be saved', async ({ page }) => {
    const p = await newPrompt(page);
    const before = await rows(page).count();
    await promptField(p).fill('a'.repeat(4001));
    await saveButton(p).click();
    await invalid(promptField(p));
    await expect(p.getByText(OVER)).toBeVisible();
    await expectNotSaved(page, before);
  });

  test('TC-14.6: the prompt shows the warning and a counter', async ({ page }) => {
    const p = await newPrompt(page);
    await expect(p.getByText("Don't paste passwords or tokens. This text is stored.")).toBeVisible();
    await expect(p.getByText('0 / 4000')).toBeVisible();
  });

  test('TC-14.7: a 422 for a skill missing from the repo shows a Skill error and keeps the input', async ({ page }) => {
    await page.addInitScript(() => {
      const original = window.fetch.bind(window);
      window.fetch = async (input, init) => {
        const req = input instanceof Request ? input : undefined;
        const method = (init?.method ?? req?.method ?? 'GET').toUpperCase();
        const url = new URL(req ? req.url : String(input), window.location.href);
        if (method !== 'POST' || !/\/rules$/.test(url.pathname)) return original(input, init);
        return new Response(
          JSON.stringify({
            type: 'validation',
            title: 'Validation failed',
            status: 422,
            errors: [{ pointer: '/skillName', detail: 'Skill update-wiki is not in the repository.' }],
          }),
          { status: 422, headers: { 'content-type': 'application/problem+json' } },
        );
      };
    });
    const p = await openNew(page);
    await commandField(p).fill('sync-docs');
    await saveButton(p).click();
    await invalid(skillField(p));
    await expect(commandField(p)).toHaveValue('sync-docs');
  });

  test("TC-14.8: only the project default and this project's agents are offered", async ({ page }) => {
    await seedAgents(page, 'perAgentModels');
    const p = await openNew(page);
    // An agent of another project, made through the mock API route.
    await page.evaluate(async (project) => {
      const res = await fetch(`/api/projects/${project}/agents`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ provider: 'claude', name: 'P2 only' }),
      });
      if (!res.ok) throw new Error(`create agent: ${res.status}`);
    }, OTHER_PROJECT);
    const offered = await options(agentField(p)).allTextContents();
    expect(offered[0]).toMatch(/^Project default/);
    expect(offered).toContain('Claude - Personal');
    expect(offered).toContain('Claude - Work');
    expect(offered).not.toContain('P2 only');
  });
});

test.describe('BR-15: switching the trigger type on edit', () => {
  test('TC-15.1: a command spawner saved as scheduled lists under Scheduled only', async ({ page }) => {
    await open(page);
    const p = await openSpawner(page, WIKI);
    await p.getByRole('radio', { name: 'On a schedule' }).check();
    await fillSchedule(p, { repeats: 'Daily', time: '09:00' });
    await saveButton(p).click();
    await expect(pane(page)).toHaveCount(0);
    await tab(page, 'Scheduled').click();
    await expect(rowButton(page, WIKI)).toBeVisible();
    await tab(page, 'By command').click();
    await expect(rowButton(page, WIKI)).toHaveCount(0);
  });

  test('TC-15.2: the switched spawner keeps its id and opens as scheduled', async ({ page }) => {
    await open(page);
    const p = await openSpawner(page, WIKI);
    await p.getByRole('radio', { name: 'On a schedule' }).check();
    await fillSchedule(p, { repeats: 'Daily', time: '09:00' });
    await saveButton(p).click();
    await expect(pane(page)).toHaveCount(0);
    // Open the address itself (the mock store lives in the page, so it is a history navigation, not a reload).
    await page.evaluate((id) => {
      window.history.pushState({}, '', `${window.location.pathname}?spawner=${id}`);
      window.dispatchEvent(new PopStateEvent('popstate'));
    }, WIKI_ID);
    await expect(page).toHaveURL(new RegExp(`/desk/spawners\\?spawner=${WIKI_ID}`));
    await expect(pane(page).getByRole('radio', { name: 'On a schedule' })).toBeChecked();
    await expect(nameField(pane(page))).toHaveValue(WIKI);
  });

  test('TC-15.3: the command settings are dropped once saved as scheduled', async ({ page }) => {
    await open(page);
    const p = await openSpawner(page, WIKI);
    // Give the command spawner a label first, so that "no label is set" later proves the label was dropped.
    await p.getByPlaceholder('Add label').fill('docs');
    await p.getByPlaceholder('Add label').press('Enter');
    await p.getByRole('radio', { name: 'On a schedule' }).check();
    await fillSchedule(p, { repeats: 'Daily', time: '09:00' });
    await saveButton(p).click();
    await expect(pane(page)).toHaveCount(0);
    const again = await openSpawner(page, WIKI);
    await again.getByRole('radio', { name: 'By command' }).check();
    await expect(commandField(again)).toHaveValue('');
    await expect(sentence(again)).not.toContainText('labelled');
    await expect(again.getByPlaceholder('Add label')).toHaveValue('');
    // No label chip is shown either: the label docs set before saving as scheduled is gone.
    await expect(again.getByText('docs', { exact: true })).toHaveCount(0);
  });

  test('TC-15.4: the schedule settings are dropped once saved as a command spawner', async ({ page }) => {
    const p = await openNew(page);
    await scheduled(p, 'Monthly docs', { repeats: 'Custom (cron)', cron: '0 9 1 * *' });
    await saveButton(p).click();
    await expect(rowButton(page, 'Monthly docs')).toBeVisible();
    const edit = await openSpawner(page, 'Monthly docs');
    await expect(cronField(edit)).toHaveValue('0 9 1 * *');
    await edit.getByRole('radio', { name: 'By command' }).check();
    await commandField(edit).fill('monthly-docs');
    await saveButton(edit).click();
    await expect(pane(page)).toHaveCount(0);
    await tab(page, 'By command').click();
    await expect(rowButton(page, 'Monthly docs')).toBeVisible();
    const again = await openSpawner(page, 'Monthly docs');
    await again.getByRole('radio', { name: 'On a schedule' }).check();
    await expect(cronField(again)).toHaveCount(0);
  });

  test("TC-15.5: the draft keeps the other type's fields until save", async ({ page }) => {
    await open(page);
    const p = await openSpawner(page, '/code-build');
    await p.getByRole('radio', { name: 'On a schedule' }).check();
    await p.getByRole('radio', { name: 'By command' }).check();
    await expect(commandField(p)).toHaveValue('code-build');
    // The label is in the sentence at the top and in the labels field: the field comes last.
    await expect(p.getByText('user-story', { exact: true }).last()).toBeVisible();
  });

  test('TC-15.6: Cancel keeps the spawner as it was', async ({ page }) => {
    await open(page);
    const p = await openSpawner(page, WIKI);
    await p.getByRole('radio', { name: 'On a schedule' }).check();
    await fillSchedule(p, { repeats: 'Daily', time: '09:00' });
    await p.getByRole('button', { name: 'Cancel' }).click();
    await expect(pane(page)).toHaveCount(0);
    await tab(page, 'By command').click();
    await expect(rowButton(page, WIKI)).toBeVisible();
    const again = await openSpawner(page, WIKI);
    await expect(commandField(again)).toHaveValue('update-wiki');
  });
});

test.describe('BR-16: the header switch saves with the form', () => {
  test('TC-16.1: Off then Cancel leaves the spawner On', async ({ page }) => {
    await open(page);
    const p = await openSpawner(page, MONDAY);
    await headerSwitch(p).click();
    await expect(headerSwitch(p)).toHaveAttribute('aria-checked', 'false');
    await p.getByRole('button', { name: 'Cancel' }).click();
    await expect(rowSwitch(page, MONDAY)).toHaveAttribute('aria-checked', 'true');
    const again = await openSpawner(page, MONDAY);
    await expect(headerSwitch(again)).toHaveAttribute('aria-checked', 'true');
    // The header's On/Off text comes before the form's own "On" label (Weekly's day field).
    await expect(again.getByText('On', { exact: true }).first()).toBeVisible();
  });

  test('TC-16.2: Off then Save changes turns the spawner Off', async ({ page }) => {
    await open(page);
    const p = await openSpawner(page, MONDAY);
    await headerSwitch(p).click();
    await saveButton(p).click();
    await expect(pane(page)).toHaveCount(0);
    await expect(rowSwitch(page, MONDAY)).toHaveAttribute('aria-checked', 'false');
    await expect(statOf(page, MONDAY)).toHaveText('Next run: none while off');
    await leaveAndReturn(page);
    await expect(rowSwitch(page, MONDAY)).toHaveAttribute('aria-checked', 'false');
    await expect(statOf(page, MONDAY)).toHaveText('Next run: none while off');
  });

  test('TC-16.3: On then Save changes turns an Off spawner On with a next run', async ({ page }) => {
    await open(page);
    const p = await openSpawner(page, CLEANUP);
    await headerSwitch(p).click();
    await saveButton(p).click();
    await expect(pane(page)).toHaveCount(0);
    await expect(rowSwitch(page, CLEANUP)).toHaveAttribute('aria-checked', 'true');
    await expect(statOf(page, CLEANUP)).toContainText(/^Next run in /);
  });

  test('TC-16.4: a new spawner saved with the switch Off is Off', async ({ page }) => {
    const p = await openNew(page);
    await scheduled(p, 'Off one');
    await headerSwitch(p).click();
    await saveButton(p).click();
    await expect(rowButton(page, 'Off one')).toBeVisible();
    await expect(rowSwitch(page, 'Off one')).toHaveAttribute('aria-checked', 'false');
    await expect(statOf(page, 'Off one')).toHaveText('Next run: none while off');
  });

  test('TC-16.5: the row switch does not change while the pane is unsaved', async ({ page }) => {
    await open(page);
    const p = await openSpawner(page, MONDAY);
    await headerSwitch(p).click();
    await expect(headerSwitch(p)).toHaveAttribute('aria-checked', 'false');
    await expect(rowSwitch(page, MONDAY)).toHaveAttribute('aria-checked', 'true');
  });
});

test.describe('BR-17: the row switch saves at once', () => {
  test('TC-17.1: turning a spawner Off needs no pane', async ({ page }) => {
    await open(page);
    await rowSwitch(page, MONDAY).click();
    await expect(rowSwitch(page, MONDAY)).toHaveAttribute('aria-checked', 'false');
    await expect(pane(page)).toHaveCount(0);
    await leaveAndReturn(page);
    await expect(rowSwitch(page, MONDAY)).toHaveAttribute('aria-checked', 'false');
  });

  test('TC-17.2: turning a spawner On needs no pane', async ({ page }) => {
    await open(page);
    await rowSwitch(page, CLEANUP).click();
    await expect(rowSwitch(page, CLEANUP)).toHaveAttribute('aria-checked', 'true');
    await expect(pane(page)).toHaveCount(0);
    await leaveAndReturn(page);
    await expect(rowSwitch(page, CLEANUP)).toHaveAttribute('aria-checked', 'true');
  });

  test('TC-17.3: a failed save flips the switch back and shows an error toast', async ({ page }) => {
    // The save is held, so the switch is seen Off before the failure flips it back On.
    await open(page, { hold: [{ route: 'rules.update', ms: 1500 }], fail: [{ route: 'rules.update', times: 1 }] });
    await expect(rowSwitch(page, MONDAY)).toHaveAttribute('aria-checked', 'true');
    await rowSwitch(page, MONDAY).click();
    await expect(rowSwitch(page, MONDAY)).toHaveAttribute('aria-checked', 'false');
    await expect(page.getByText('Internal server error').first()).toBeVisible();
    await expect(rowSwitch(page, MONDAY)).toHaveAttribute('aria-checked', 'true');
  });
});

test.describe('BR-18 and BR-43: the footer', () => {
  const buttonX = async (button: Locator): Promise<number> => {
    const box = await button.boundingBox();
    if (!box) throw new Error('the button has no box');
    return box.x;
  };

  test('TC-18.1: editing shows Delete spawner on the left and Cancel, Save changes on the right', async ({ page }) => {
    await open(page);
    const p = await openSpawner(page, MONDAY);
    const del = p.getByRole('button', { name: 'Delete spawner' });
    const cancel = p.getByRole('button', { name: 'Cancel' });
    const save = p.getByRole('button', { name: 'Save changes' });
    await expect(del).toBeVisible();
    expect(await buttonX(del)).toBeLessThan(await buttonX(cancel));
    expect(await buttonX(cancel)).toBeLessThan(await buttonX(save));
  });

  test('TC-18.2: creating shows no Delete and Cancel, Save spawner', async ({ page }) => {
    const p = await openNew(page);
    await expect(p.getByRole('button', { name: 'Delete spawner' })).toHaveCount(0);
    const cancel = p.getByRole('button', { name: 'Cancel' });
    const save = p.getByRole('button', { name: 'Save spawner' });
    expect(await buttonX(cancel)).toBeLessThan(await buttonX(save));
  });

  test('TC-43.1: Delete spawner is a danger button with the trash icon', async ({ page }) => {
    await open(page);
    const p = await openSpawner(page, MONDAY);
    const del = p.getByRole('button', { name: 'Delete spawner' });
    await expect(del).toHaveClass(/danger/);
    await expect(del.locator('svg')).toBeVisible();
  });

  test('TC-43.2: creating leaves the left of the footer empty', async ({ page }) => {
    const p = await openNew(page);
    await expect(p.getByRole('button', { name: 'Delete spawner' })).toHaveCount(0);
    const paneBox = await p.boundingBox();
    if (!paneBox) throw new Error('the pane has no box');
    // Cancel starts in the right half of the pane: nothing sits on the left of it.
    expect(await buttonX(p.getByRole('button', { name: 'Cancel' }))).toBeGreaterThan(paneBox.x + paneBox.width * 0.4);
  });
});

test.describe('BR-19 and BR-20: Delete asks first', () => {
  const title = `Delete the spawner ${MONDAY}?`;
  const dialog = (page: Page): Locator => page.getByRole('dialog', { name: title });

  test('TC-19.1: the footer Delete opens the dialog', async ({ page }) => {
    await open(page);
    const p = await openSpawner(page, MONDAY);
    await p.getByRole('button', { name: 'Delete spawner' }).click();
    await expect(dialog(page)).toBeVisible();
    await expect(dialog(page).getByText('Runs it started stay on the Runs page.')).toBeVisible();
    await expect(dialog(page).getByRole('button', { name: 'Keep it' })).toBeVisible();
    await expect(dialog(page).getByRole('button', { name: 'Delete spawner' })).toBeVisible();
  });

  test('TC-19.2: More > Delete opens the same dialog', async ({ page }) => {
    await open(page);
    await openMore(page, MONDAY);
    await moreMenu(page, MONDAY).getByRole('button', { name: 'Delete' }).click();
    await expect(dialog(page)).toBeVisible();
    await expect(dialog(page).getByRole('button', { name: 'Keep it' })).toBeVisible();
  });

  test('TC-19.3: Keep it from the pane changes nothing', async ({ page }) => {
    await open(page);
    const p = await openSpawner(page, MONDAY);
    await p.getByRole('button', { name: 'Delete spawner' }).click();
    await dialog(page).getByRole('button', { name: 'Keep it' }).click();
    await expect(dialog(page)).toHaveCount(0);
    await expect(nameField(pane(page))).toHaveValue(MONDAY);
    await expect(rowButton(page, MONDAY)).toBeVisible();
  });

  test('TC-19.4: Keep it from the More menu returns the focus to the More button', async ({ page }) => {
    await open(page);
    await openMore(page, MONDAY);
    await moreMenu(page, MONDAY).getByRole('button', { name: 'Delete' }).click();
    await dialog(page).getByRole('button', { name: 'Keep it' }).click();
    await expect(dialog(page)).toHaveCount(0);
    await expect(rowButton(page, MONDAY)).toBeVisible();
    await expect(moreButton(page, MONDAY)).toBeFocused();
  });

  test('TC-20.1: Delete spawner shows Deleting… while pending, then the spawner leaves the list', async ({ page }) => {
    await answerRequest(page, { method: 'DELETE', path: '/api/rules/', times: 1, hold: true });
    await open(page);
    const p = await openSpawner(page, MONDAY);
    await p.getByRole('button', { name: 'Delete spawner' }).click();
    await dialog(page).getByRole('button', { name: 'Delete spawner' }).click();
    await expect(dialog(page).getByRole('button', { name: 'Deleting…' })).toBeVisible();
    await page.evaluate(() => (window as unknown as { __releaseHeldRequest: () => void }).__releaseHeldRequest());
    await expect(dialog(page)).toHaveCount(0);
    await expect(pane(page)).toHaveCount(0);
    await expect(rowButton(page, MONDAY)).toHaveCount(0);
    await leaveAndReturn(page);
    await expect(rowButton(page, MONDAY)).toHaveCount(0);
  });

  test('TC-20.4: a failed delete keeps the dialog open with the error and a request id', async ({ page }) => {
    await open(page, { fail: [{ route: 'rules.remove' }] });
    await moreButton(page, MONDAY).click();
    await moreMenu(page, MONDAY).getByRole('button', { name: 'Delete' }).click();
    await dialog(page).getByRole('button', { name: 'Delete spawner' }).click();
    await expect(dialog(page).getByText('Internal server error')).toBeVisible();
    await expect(dialog(page).getByText(/Request ID: /)).toBeVisible();
    await expect(rowButton(page, MONDAY)).toBeVisible();
  });
});

test.describe('BR-21: the content of a row', () => {
  test('TC-21.1: a command row has the slash icon, name, sentence and its 30-day stat', async ({ page }) => {
    await open(page);
    const row = rowOf(page, WIKI);
    await expect(rowSwitch(page, WIKI)).toBeVisible();
    await expect(row.getByText('By command', { exact: true })).toBeAttached();
    await expect(row.getByText(WIKI, { exact: true })).toBeVisible();
    await expect(rowButton(page, WIKI)).toContainText('When /update-wiki is posted on');
    await expect(statOf(page, WIKI)).toContainText(/^2 runs in 30 days · last /);
  });

  test('TC-21.2: a scheduled row has the clock icon, name, sentence and a next run', async ({ page }) => {
    await open(page);
    const row = rowOf(page, MONDAY);
    await expect(rowSwitch(page, MONDAY)).toBeVisible();
    await expect(row.getByText('Scheduled', { exact: true })).toBeAttached();
    await expect(row.getByText(MONDAY, { exact: true })).toBeVisible();
    await expect(rowButton(page, MONDAY)).toContainText(
      'On Mondays at 09:00 Asia/Saigon, run skill code-build with the project default agent',
    );
    await expect(statOf(page, MONDAY)).toContainText(/^Next run/);
  });

  test('TC-21.3: a scheduled spawner that is Off reads "Next run: none while off"', async ({ page }) => {
    await open(page);
    await expect(statOf(page, CLEANUP)).toHaveText('Next run: none while off');
  });
});

test.describe('BR-22: tabs', () => {
  test('TC-22.1: All is selected and lists both kinds', async ({ page }) => {
    await open(page);
    await expect(tab(page, 'All')).toHaveAttribute('aria-selected', 'true');
    await expect(tab(page, 'By command')).toBeVisible();
    await expect(tab(page, 'Scheduled')).toBeVisible();
    await expect(rowButton(page, WIKI)).toBeVisible();
    await expect(rowButton(page, MONDAY)).toBeVisible();
  });

  test('TC-22.2: By command lists only command spawners and sets tab=command', async ({ page }) => {
    await open(page);
    await tab(page, 'By command').click();
    await expect(page).toHaveURL(/tab=command/);
    await expect(rowButton(page, WIKI)).toBeVisible();
    await expect(rowButton(page, MONDAY)).toHaveCount(0);
  });

  test('TC-22.3: Scheduled lists only scheduled spawners and sets tab=schedule', async ({ page }) => {
    await open(page);
    await tab(page, 'Scheduled').click();
    await expect(page).toHaveURL(/tab=schedule/);
    await expect(rowButton(page, MONDAY)).toBeVisible();
    await expect(rowButton(page, WIKI)).toHaveCount(0);
  });

  test('TC-22.4: the tab survives a reload', async ({ page }) => {
    await open(page);
    await tab(page, 'Scheduled').click();
    await expect(page).toHaveURL(/tab=schedule/);
    await page.reload();
    await expect(tab(page, 'Scheduled')).toHaveAttribute('aria-selected', 'true');
    await expect(rowButton(page, MONDAY)).toBeVisible();
    await expect(rowButton(page, WIKI)).toHaveCount(0);
  });

  test('TC-22.5: Scheduled with only command spawners shows its empty state', async ({ page }) => {
    await open(page, { rules: ['code-build'] });
    await tab(page, 'Scheduled').click();
    await expect(page.getByRole('heading', { name: 'No scheduled spawners' })).toBeVisible();
  });

  test('TC-22.6: By command with only scheduled spawners shows its empty state', async ({ page }) => {
    await open(page, { rules: 0, spawners: 2 });
    await tab(page, 'By command').click();
    await expect(page.getByRole('heading', { name: 'No command spawners' })).toBeVisible();
  });

  test('TC-22.7: no spawners shows "No spawners yet" on All', async ({ page }) => {
    await open(page, { rules: 0 });
    await expect(page.getByRole('heading', { name: 'No spawners yet' })).toBeVisible();
  });

  test('TC-22.8: an unknown tab in the URL shows All', async ({ page }) => {
    await open(page, {}, '?tab=bogus');
    await expect(tab(page, 'All')).toHaveAttribute('aria-selected', 'true');
    await expect(rowButton(page, WIKI)).toBeVisible();
    await expect(rowButton(page, MONDAY)).toBeVisible();
  });
});

/** A suspended organization: the guard refuses the list with 403, so the page shows no spawner rows. */
async function openSuspended(page: Page): Promise<void> {
  await answerRequest(page, {
    method: 'GET',
    path: '/api/projects/[^/]+/rules$',
    times: 50,
    problem: { status: 403, title: 'Forbidden' },
  });
  await page.clock.setFixedTime(NOW);
  await seedLists(page, { skills: SKILLS });
  await page.goto(SPAWNERS);
  await expect(page.getByRole('heading', { name: "You don't have access", level: 1 })).toBeVisible();
}

test.describe('BR-28 and BR-29: Paused', () => {
  test('TC-28.2: a command spawner Paused for a connection shows "A connection needs reconnecting"', async ({
    page,
  }) => {
    // Fixture: the "update-wiki" command spawner comes back Paused, reason connection (the seed has none).
    await page.addInitScript(() => {
      const original = window.fetch.bind(window);
      window.fetch = async (input, init) => {
        const res = await original(input, init);
        const req = input instanceof Request ? input : undefined;
        const method = (init?.method ?? req?.method ?? 'GET').toUpperCase();
        const url = new URL(req ? req.url : String(input), window.location.href);
        if (method !== 'GET' || !/\/api\/projects\/[^/]+\/rules$/.test(url.pathname) || !res.ok) return res;
        const body = (await res.json()) as { items: { trigger: { type: string; command?: string } }[] };
        const items = body.items.map((r) =>
          r.trigger.type === 'command' && r.trigger.command === 'update-wiki'
            ? { ...r, paused: { reason: 'connection' } }
            : r,
        );
        return new Response(JSON.stringify({ ...body, items }), {
          status: res.status,
          headers: { 'content-type': 'application/json' },
        });
      };
    });
    await open(page);
    await expect(rowOf(page, WIKI)).toContainText('Paused: A connection needs reconnecting');
  });

  test('TC-28.1: a connection that needs reconnecting', async ({ page }) => {
    await open(page);
    await expect(rowOf(page, PAUSED_CONNECTION)).toContainText('Paused: A connection needs reconnecting');
  });

  test('TC-28.3: an organization that is suspended shows no rows', async ({ page }) => {
    await openSuspended(page);
    await expect(rows(page)).toHaveCount(0);
    await expect(page.getByText('Organization suspended')).toHaveCount(0);
  });

  test('TC-29.1: an owner who can no longer start runs', async ({ page }) => {
    await open(page);
    await expect(rowOf(page, PAUSED_OWNER)).toContainText('Paused: Owner can no longer start runs');
  });

  test('TC-29.2: a spawner that is not paused shows no Paused status', async ({ page }) => {
    await open(page);
    await expect(rowOf(page, MONDAY)).not.toContainText('Paused');
  });
});

test.describe('BR-33 and BR-34: Run now', () => {
  const runNow = (page: Page, name: string): Locator => moreMenu(page, name).getByRole('button', { name: 'Run now' });

  const paused: [string, string, string][] = [
    ['TC-33.1', PAUSED_CONNECTION, 'A connection needs reconnecting'],
    ['TC-33.2', PAUSED_OWNER, 'Owner can no longer start runs'],
  ];
  for (const [id, name, reason] of paused) {
    test(`${id}: Run now is disabled on "${name}" with "${reason}"`, async ({ page }) => {
      await open(page);
      await moreButton(page, name).click();
      await expect(runNow(page, name)).toBeDisabled();
      await expect(moreMenu(page, name).getByText(reason)).toBeVisible();
    });
  }

  test('TC-33.3: a suspended organization shows no row, so Run now cannot be reached', async ({ page }) => {
    await openSuspended(page);
    await expect(rows(page)).toHaveCount(0);
    await expect(page.getByRole('button', { name: /^More actions for / })).toHaveCount(0);
  });

  test('TC-33.4: Run now is enabled on a spawner that is not paused', async ({ page }) => {
    await open(page);
    await moreButton(page, MONDAY).click();
    await expect(runNow(page, MONDAY)).toBeEnabled();
  });

  test('TC-34.1: a command row has no Run now', async ({ page }) => {
    await open(page);
    await moreButton(page, '/code-build').click();
    await expect(moreMenu(page, '/code-build').getByRole('button', { name: 'Edit' })).toBeVisible();
    await expect(runNow(page, '/code-build')).toHaveCount(0);
  });

  test('TC-34.2: a scheduled row has Run now', async ({ page }) => {
    await open(page);
    await moreButton(page, MONDAY).click();
    await expect(runNow(page, MONDAY)).toBeVisible();
  });
});

test.describe('BR-37: an agent without a working credential', () => {
  const NO_CRED = 'Claude - New';
  const WORKING = 'Claude - Personal';
  const warning = `${NO_CRED} has no working credential. Runs from this spawner will fail.`;
  const CREDLESS = 'Credless nightly';

  /** Opens the project list, makes the spawner through the API, then follows the nav link so the list reads fresh. */
  async function openWithCredlessSpawner(page: Page): Promise<void> {
    await page.clock.setFixedTime(NOW);
    await seedLists(page, { skills: SKILLS });
    await seedAgents(page, 'perAgentModels');
    await page.goto(`/o/${ORG}/projects`);
    await expect(page.getByRole('heading', { name: 'Projects', level: 1 })).toBeVisible();
    await page.evaluate(
      async ({ projectId, agentName, name }) => {
        const base = `/api/projects/${projectId}`;
        const listed: { items: Array<{ id: string; name: string }> } = await (await fetch(`${base}/agents`)).json();
        const agent = listed.items.find((a) => a.name === agentName);
        if (!agent) throw new Error(`agent ${agentName} not listed`);
        const res = await fetch(`${base}/rules`, {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({
            kind: 'skill',
            name,
            trigger: { type: 'schedule', cron: '0 9 * * 1', timeZone: 'Asia/Saigon' },
            skillName: 'code-build',
            enabled: true,
            agentId: agent.id,
          }),
        });
        if (!res.ok) throw new Error(`spawner ${name}: ${res.status}`);
      },
      { projectId: INVOICER_API, agentName: NO_CRED, name: CREDLESS },
    );
    await page.getByRole('link', { name: 'invoicer-api', exact: true }).click();
    await expect(page.getByRole('heading', { name: 'Runs', level: 1 })).toBeVisible();
    await projectNav(page)
      .getByRole('link', { name: /^Spawners/ })
      .click();
    await expect(page.getByRole('heading', { name: 'Spawners', level: 1 })).toBeVisible();
  }

  test('TC-37.1: the row warns that runs from this spawner will fail', async ({ page }) => {
    await openWithCredlessSpawner(page);
    await expect(rowOf(page, CREDLESS)).toContainText(warning);
  });

  test('TC-37.2: the form shows the same warning', async ({ page }) => {
    await openWithCredlessSpawner(page);
    const p = await openSpawner(page, CREDLESS);
    await expect(p.getByText(warning)).toBeVisible();
  });

  test('TC-37.3: picking the agent shows the warning and picking a working agent clears it', async ({ page }) => {
    await seedAgents(page, 'perAgentModels');
    const p = await openNew(page);
    await agentField(p).selectOption({ label: NO_CRED });
    await expect(p.getByText(warning)).toBeVisible();
    await agentField(p).selectOption({ label: WORKING });
    await expect(p.getByText(warning)).toHaveCount(0);
  });

  test('TC-37.4: a spawner whose agent has a working credential shows no warning', async ({ page }) => {
    await open(page);
    await expect(page.getByText('has no working credential')).toHaveCount(0);
    const p = await openSpawner(page, '/code-build');
    await expect(p.getByText('has no working credential')).toHaveCount(0);
  });
});

/*
 * Where, the runner chip and the slot of a spawner (runners spec BR-3 TC-3.4, BR-29 to BR-33, BR-35, BR-44, BR-49 and
 * BR-53). The drawn spawners: r1 is the nameless command spawner /code-build and names Large build; r2 is
 * /code-review and names Default (the current default); /code-e2e and the rest follow Project default. The test names
 * start with the rule, because the ids of the older spawners spec repeat these numbers.
 */
const R1 = '/code-build';
const R2 = '/code-review';
const ON_PROJECT_DEFAULT = '/code-e2e';
const RUNNERS = `/o/${ORG}/p/${INVOICER_API}/desk/runners`;

const whereOf = (p: Locator): Locator => p.getByRole('region', { name: 'Where', exact: true });
const runnerCard = (p: Locator, name: RegExp): Locator => whereOf(p).getByRole('radio', { name });
/** The card around a runner's radio: its title, description and aside (the bare input has no text). */
const runnerCardBox = (p: Locator, name: RegExp): Locator =>
  runnerCard(p, name).locator('xpath=ancestor::div[contains(@class, "radio-card")][1]');
const chipOf = (page: Page, spawner: string, runner: string): Locator =>
  rowOf(page, spawner).getByText(runner, { exact: true });
const noChip = (page: Page, spawner: string): Locator => rowOf(page, spawner).getByText('Runner', { exact: true });
const NO_LONGER = 'This runner no longer exists. Pick another runner or the project default before you save.';

/** Makes Large build the default through its General tab, in the app (the mock store lives in the page). */
async function makeLargeBuildDefault(page: Page): Promise<void> {
  await page.evaluate((to) => {
    window.history.pushState({}, '', to);
    window.dispatchEvent(new PopStateEvent('popstate'));
  }, `${RUNNERS}?runner=${runnerIds.largeBuild}`);
  await expect(page.getByRole('heading', { level: 2, name: 'Large build', exact: true })).toBeVisible();
  await page.getByRole('checkbox', { name: 'Use as the project default' }).check();
  await page.getByRole('button', { name: 'Save changes', exact: true }).click();
  await expect(page.getByText('Large build is now the default runner')).toBeVisible();
}

/** Back to the Spawners page by the project menu, without a reload. */
async function backToSpawners(page: Page): Promise<void> {
  await projectNav(page)
    .getByRole('link', { name: /^Spawners/ })
    .click();
  await expect(page.getByRole('heading', { name: 'Spawners', level: 1 })).toBeVisible();
}

test.describe('BR-3: an upgraded project has spawners on Project default', () => {
  test('BR-3: TC-3.4: with the one migrated Default runner no row has a runner chip and every Where has Project default', async ({
    page,
  }) => {
    await page.addInitScript(() => {
      sessionStorage.setItem('agentdesk.mock.runners', 'runners-migrated');
    });
    await open(page);
    await expect(rows(page).first()).toBeVisible();
    await expect(page.getByText('Runner', { exact: true })).toHaveCount(0);

    const count = await rows(page).count();
    for (let i = 0; i < count; i += 1) {
      await rows(page).nth(i).click();
      const p = pane(page);
      await expect(page.getByRole('heading', { name: 'Edit spawner' })).toBeVisible();
      await expect(runnerCard(p, /^Project default/)).toBeChecked();
      await expect(whereOf(p)).toContainText('Follows whichever runner is the default. Now: Default.');
    }
  });
});

test.describe('BR-29: the Where section of the spawner form', () => {
  test('BR-29: TC-29.1: the form reads When, What, Who, Where in that order, and Where has its line', async ({
    page,
  }) => {
    await open(page);
    const p = await openSpawner(page, R1);
    const ys: number[] = [];
    for (const name of ['When', 'What', 'Who', 'Where']) {
      const box = await p.getByRole('heading', { name, exact: true }).boundingBox();
      if (!box) throw new Error(`the ${name} heading has no box`);
      ys.push(box.y);
    }
    expect([...ys].sort((a, b) => a - b)).toEqual(ys);
    expect(new Set(ys).size).toBe(ys.length);
    await expect(p.getByText('The runner each run starts on', { exact: true })).toBeVisible();
  });

  test('BR-29: TC-29.2: Project default comes first, then one card per runner with its size', async ({ page }) => {
    await open(page);
    const p = await openSpawner(page, R1);
    const cards = whereOf(p).getByRole('radio');
    await expect(cards.first()).toHaveAccessibleName(/^Project default/);
    await expect(whereOf(p)).toContainText('Follows whichever runner is the default. Now: Default.');
    await expect(runnerCardBox(p, /^Large build/)).toContainText('4 cores · 8 GB');
    await expect(runnerCardBox(p, /^GPU experiments/)).toContainText('Above maximum');
    await expect(cards).toHaveCount(7);
  });

  test('BR-29: TC-29.3: the New spawner form has Where after Who, with Project default first', async ({ page }) => {
    const p = await openNew(page);
    const who = await p.getByRole('heading', { name: 'Who', exact: true }).boundingBox();
    const where = await p.getByRole('heading', { name: 'Where', exact: true }).boundingBox();
    if (!who || !where) throw new Error('a heading has no box');
    expect(where.y).toBeGreaterThan(who.y);
    await expect(whereOf(p).getByRole('radio').first()).toHaveAccessibleName(/^Project default/);
  });
});

test.describe('BR-30: the picked runner summary and its link', () => {
  test('BR-30: TC-30.1: r1 shows "What a run gets" equal to Large build on Runners, and the link to it', async ({
    page,
  }) => {
    await open(page);
    const p = await openSpawner(page, R1);
    const summary = whereOf(p).getByRole('region', { name: 'What a run gets' });
    await expect(summary).toContainText('4 cores · 8 GB');
    const chips = (await summary.locator('[class*="chips"] > *').allTextContents()).map((t) => t.trim());
    expect(chips).toHaveLength(4);
    await expect(summary.getByRole('link', { name: 'Open Large build on Runners' })).toBeVisible();

    await summary.getByRole('link', { name: 'Open Large build on Runners' }).click();
    const row = page.getByRole('navigation', { name: 'Runners list' }).getByRole('link', { name: /^Large build/ });
    for (const chip of chips.slice(1)) await expect(row).toContainText(chip);
  });

  test('BR-30: TC-30.2: the link opens the Runners page with Large build open', async ({ page }) => {
    await open(page);
    const p = await openSpawner(page, R1);
    await whereOf(p).getByRole('link', { name: 'Open Large build on Runners' }).click();
    await expect(page.getByRole('heading', { level: 2, name: 'Large build', exact: true })).toBeVisible();
  });

  test('BR-30: TC-30.3: picking Triage shows its size, counts, "no setup script" and its link', async ({ page }) => {
    await open(page);
    const p = await openSpawner(page, R1);
    await runnerCard(p, /^Triage/).check();
    const summary = whereOf(p).getByRole('region', { name: 'What a run gets' });
    await expect(summary).toContainText('no setup script');
    await expect(summary).toContainText(/\d+ variables?/);
    await expect(summary).toContainText(/\d+ secrets?/);
    await expect(summary).toContainText(/\d+(\.\d+)? cores? · /);
    await expect(summary.getByRole('link', { name: 'Open Triage on Runners' })).toBeVisible();
  });

  test('BR-30: TC-30.4: a spawner on Project default has no summary and no link', async ({ page }) => {
    await open(page);
    const p = await openSpawner(page, ON_PROJECT_DEFAULT);
    await expect(runnerCard(p, /^Project default/)).toBeChecked();
    await expect(whereOf(p).getByRole('region', { name: 'What a run gets' })).toHaveCount(0);
    await expect(whereOf(p).getByRole('link', { name: /^Open .* on Runners$/ })).toHaveCount(0);
  });
});

test.describe('BR-31: the summary sentence names the runner', () => {
  test('BR-31: TC-31.1: r1 reads "on runner Large build."', async ({ page }) => {
    await open(page);
    const p = await openSpawner(page, R1);
    await expect(sentence(p)).toContainText(/on runner Large build\.$/);
  });

  test('BR-31: TC-31.2: picking Project default reads "on the project default runner."', async ({ page }) => {
    await open(page);
    const p = await openSpawner(page, R1);
    await runnerCard(p, /^Project default/).check();
    await expect(sentence(p)).toContainText(/on the project default runner\.$/);
  });

  test('BR-31: TC-31.3: picking Triage reads "on runner Triage."', async ({ page }) => {
    await open(page);
    const p = await openSpawner(page, R1);
    await runnerCard(p, /^Triage/).check();
    await expect(sentence(p)).toContainText(/on runner Triage\.$/);
  });
});

test.describe('BR-32: a runner above the project maximum under Where', () => {
  const ABOVE =
    'GPU experiments is above the project maximum. Runs from this spawner will fail until it is made smaller.';

  test('BR-32: TC-32.1: picking GPU experiments warns that runs will fail', async ({ page }) => {
    await open(page);
    const p = await openSpawner(page, R1);
    await runnerCard(p, /^GPU experiments/).check();
    await expect(whereOf(p).getByText(ABOVE, { exact: true })).toBeVisible();
  });

  test('BR-32: TC-32.2: the save succeeds and r1 shows the chip "GPU experiments"', async ({ page }) => {
    await open(page);
    const p = await openSpawner(page, R1);
    await runnerCard(p, /^GPU experiments/).check();
    await saveButton(p).click();
    await expect(pane(page)).toHaveCount(0);
    await expect(chipOf(page, R1, 'GPU experiments')).toBeVisible();
  });

  test('BR-32: TC-32.3: picking Large build shows no above-maximum warning', async ({ page }) => {
    await open(page);
    const p = await openSpawner(page, R1);
    await runnerCard(p, /^GPU experiments/).check();
    await runnerCard(p, /^Large build/).check();
    await expect(whereOf(p).getByText(/is above the project maximum/)).toHaveCount(0);
  });
});

test.describe('BR-33: the runner chip on the spawner row', () => {
  test('BR-33: TC-33.1: r1 shows the chip "Large build"', async ({ page }) => {
    await open(page);
    await expect(chipOf(page, R1, 'Large build')).toBeVisible();
  });

  test('BR-33: TC-33.2: r2 shows the chip "Default", also while Default is the current default', async ({ page }) => {
    await open(page);
    await expect(chipOf(page, R2, 'Default')).toBeVisible();
  });

  test('BR-33: TC-33.3: a spawner on Project default shows no runner chip', async ({ page }) => {
    await open(page);
    await expect(rowButton(page, ON_PROJECT_DEFAULT)).toBeVisible();
    await expect(noChip(page, ON_PROJECT_DEFAULT)).toHaveCount(0);
  });

  test('BR-33: TC-33.4: moving r1 to Project default and saving removes its chip', async ({ page }) => {
    await open(page);
    const p = await openSpawner(page, R1);
    await runnerCard(p, /^Project default/).check();
    await saveButton(p).click();
    await expect(pane(page)).toHaveCount(0);
    await expect(rowButton(page, R1)).toBeVisible();
    await expect(noChip(page, R1)).toHaveCount(0);
  });
});

test.describe('BR-35: Where is locked without runner read', () => {
  const ACME_SPAWNERS = `/o/acme/p/${ids.project.invoicerApi}/desk/spawners`;
  const LOCKED = 'You can’t see the runner list. This spawner keeps its runner.';

  /** Signed in as the fixture role with rule:update and without setup:read. */
  async function openLocked(page: Page): Promise<void> {
    await seedOnboarding(page, 'ruleEditorNoSetupRead');
    await seedLists(page, { skills: SKILLS });
    await page.goto(ACME_SPAWNERS);
    await expect(page.getByRole('heading', { name: 'Spawners', level: 1 })).toBeVisible();
  }

  test('BR-35: TC-35.1: r1 shows "Large build" and the locked line, with no runner cards', async ({ page }) => {
    await openLocked(page);
    const p = await openSpawner(page, R1);
    await expect(whereOf(p)).toContainText('Large build');
    await expect(whereOf(p)).toContainText(LOCKED);
    await expect(whereOf(p).getByRole('radio')).toHaveCount(0);
  });

  test('BR-35: TC-35.2: changing the Name saves, and r1 still names Large build in Where and on its row', async ({
    page,
  }) => {
    await openLocked(page);
    const p = await openSpawner(page, R1);
    await nameField(p).fill('Builder');
    await saveButton(p).click();
    await expect(pane(page)).toHaveCount(0);
    await expect(chipOf(page, 'Builder', 'Large build')).toBeVisible();
    const again = await openSpawner(page, 'Builder');
    await expect(whereOf(again)).toContainText('Large build');
  });

  test('BR-35: TC-35.3: a spawner on Project default shows "Project default" and the locked line', async ({ page }) => {
    await openLocked(page);
    const p = await openSpawner(page, ON_PROJECT_DEFAULT);
    await expect(whereOf(p)).toContainText('Project default');
    await expect(whereOf(p)).toContainText(LOCKED);
  });
});

test.describe('BR-44: Where error for a runner deleted since the form opened', () => {
  /**
   * A rule save that names runner `gone` is refused as the API refuses it (422 with the `/runnerId` pointer), and with
   * `hide` that runner is also left out of the runners list. Call before the first goto.
   */
  async function runnerGone(page: Page, gone: string, hide: boolean): Promise<void> {
    await page.addInitScript(
      ([id, hidden]) => {
        const original = window.fetch.bind(window);
        window.fetch = async (input, init) => {
          const req = input instanceof Request ? input : undefined;
          const method = (init?.method ?? req?.method ?? 'GET').toUpperCase();
          const url = new URL(req ? req.url : String(input), window.location.href);
          if (method === 'PATCH' && /^\/api\/rules\//.test(url.pathname)) {
            const sent = typeof init?.body === 'string' ? init.body : req ? await req.clone().text() : '';
            if (sent.includes(id)) {
              return new Response(
                JSON.stringify({
                  type: 'validation',
                  title: 'Validation failed',
                  status: 422,
                  errors: [{ pointer: '/runnerId', detail: 'That runner does not exist.' }],
                }),
                { status: 422, headers: { 'content-type': 'application/problem+json' } },
              );
            }
          }
          const res = await original(input, init);
          if (hidden && method === 'GET' && /^\/api\/projects\/[^/]+\/runners$/.test(url.pathname) && res.ok) {
            const body: unknown = await res.json();
            if (typeof body === 'object' && body !== null && 'items' in body && Array.isArray(body.items)) {
              const items = body.items.filter((r: { id?: string }) => r.id !== id);
              return new Response(JSON.stringify({ ...body, items }), { status: res.status, headers: res.headers });
            }
          }
          return res;
        };
      },
      [gone, hide] as const,
    );
  }

  test('BR-44: TC-44.1: a 422 for a runner deleted meanwhile shows the Where error, keeps the pane, and r1 keeps Large build', async ({
    page,
  }) => {
    await runnerGone(page, runnerIds.triage, false);
    await open(page);
    const p = await openSpawner(page, R1);
    await runnerCard(p, /^Triage/).check();
    await saveButton(p).click();
    await expect(whereOf(p).getByText(NO_LONGER, { exact: true })).toBeVisible();
    await expect(pane(page)).toBeVisible();

    await p.getByRole('button', { name: 'Cancel' }).click();
    await expect(pane(page)).toHaveCount(0);
    const again = await openSpawner(page, R1);
    await expect(runnerCard(again, /^Large build/)).toBeChecked();
  });

  test('BR-44: TC-44.2: a spawner whose runner is gone shows "(unavailable)" and the error, and pressing Save saves nothing', async ({
    page,
  }) => {
    await runnerGone(page, runnerIds.largeBuild, true);
    await open(page);
    const p = await openSpawner(page, R1);
    const gone = whereOf(p).getByRole('radio', { name: /^Large build \(unavailable\)/ });
    await expect(gone).toBeChecked();
    await expect(runnerCardBox(p, /^Large build \(unavailable\)/)).toContainText(
      'Deleted since this spawner was saved.',
    );
    await saveButton(p).click();
    await expect(whereOf(p).getByText(NO_LONGER, { exact: true })).toBeVisible();
    await expect(pane(page)).toBeVisible();
  });

  test('BR-44: TC-44.3: picking Project default after that saves and the row shows no chip', async ({ page }) => {
    await runnerGone(page, runnerIds.largeBuild, true);
    await open(page);
    const p = await openSpawner(page, R1);
    await runnerCard(p, /^Project default/).check();
    await saveButton(p).click();
    await expect(pane(page)).toHaveCount(0);
    await expect(noChip(page, R1)).toHaveCount(0);
  });
});

test.describe('BR-49 and BR-53: a new default runner and the spawner rows', () => {
  test('BR-49: TC-49.1: after Large build becomes the default, Project default reads "Now: Large build."', async ({
    page,
  }) => {
    await open(page);
    await makeLargeBuildDefault(page);
    await backToSpawners(page);
    const p = await openSpawner(page, ON_PROJECT_DEFAULT);
    await expect(runnerCardBox(p, /^Project default/)).toContainText(
      'Follows whichever runner is the default. Now: Large build.',
    );
  });

  test('BR-49: TC-49.2: Large build reads "Used by 5 spawners" and Default "Used by 1 spawner"', async ({ page }) => {
    await open(page);
    await makeLargeBuildDefault(page);
    const list = page.getByRole('navigation', { name: 'Runners list' });
    await expect(list.getByRole('link', { name: /^Large build/ })).toContainText('Used by 5 spawners');
    await expect(list.getByRole('link', { name: /^Default/ })).toContainText('Used by 1 spawner');
  });

  test('BR-53: TC-53.1: after the default moves, r1 still shows the chip "Large build"', async ({ page }) => {
    await open(page);
    await makeLargeBuildDefault(page);
    await backToSpawners(page);
    await expect(chipOf(page, R1, 'Large build')).toBeVisible();
  });

  test('BR-53: TC-53.2: after the default moves, a spawner on Project default still shows no chip', async ({
    page,
  }) => {
    await open(page);
    await makeLargeBuildDefault(page);
    await backToSpawners(page);
    await expect(rowButton(page, ON_PROJECT_DEFAULT)).toBeVisible();
    await expect(noChip(page, ON_PROJECT_DEFAULT)).toHaveCount(0);
  });
});

test('a scheduled spawner previews the schedule lines, not the saved ticket template', async ({ page }) => {
  await seedPromptTemplates(page, 'customized');
  const p = await openNew(page);
  await scheduled(p, 'Weekly sweep');
  await p.getByRole('radio', { name: 'Custom prompt' }).click();

  const added = p.getByRole('group', { name: "Added by Agent Desk (can't be edited)" });
  await expect(added).toContainText(filledSchedulePrompt(REPOSITORY));
  await expect(added).not.toContainText('RULE: RAM');
  await expect(added).not.toContainText('agentdesk-status');
  await expect(added).not.toContainText('Ticket:');
  await expect(added).not.toContainText(customTemplateText.split('\n')[0] ?? '');
});

// ---------------------------------------------------------------------------------------------------------------------
// #750 (spec 2026-12-29-trigger-type-prompts-design): the read-only part of the form follows the trigger type.

const REPOSITORY = 'harbor-labs/invoicer-api';
const TICKET_LINE = `Ticket: <issue or PR #number> in ${REPOSITORY}.`;
const ARGUMENTS_LINE = 'Arguments from the user: <text after /command>';
const LOAD_ERROR = 'Could not load the lines Agent Desk adds';

const addedPart = (p: Locator): Locator => p.getByRole('group', { name: "Added by Agent Desk (can't be edited)" });
const retryButton = (p: Locator): Locator => addedPart(p).getByRole('button', { name: 'Retry' });
const chooseTrigger = (p: Locator, name: 'By command' | 'On a schedule'): Promise<void> =>
  p.getByRole('radio', { name }).check();
const chooseCustomPrompt = (p: Locator): Promise<void> => p.getByRole('radio', { name: 'Custom prompt' }).check();

async function expectTicketLines(p: Locator): Promise<void> {
  const added = addedPart(p);
  await expect(added).toContainText(TICKET_LINE);
  await expect(added).toContainText(ARGUMENTS_LINE);
  await expect(added).not.toContainText('started by a schedule');
  await expect(added).toContainText(
    'Your prompt comes first. These lines always follow it on runs started by a command.',
  );
}

/** The error shows after the load and its two retries, which back off for a few seconds. */
async function expectLoadError(p: Locator): Promise<void> {
  await expect(addedPart(p).getByRole('alert')).toContainText(LOAD_ERROR, { timeout: 15_000 });
  await expect(retryButton(p)).toBeVisible();
}

test.describe('#750 BR-11: the form follows the trigger', () => {
  test('#750 TC-11.1: switching to On a schedule shows the scheduled line and keeps the typed prompt', async ({
    page,
  }) => {
    const p = await openNew(page);
    await chooseCustomPrompt(p);
    await promptField(p).fill('Keep this.');
    await expectTicketLines(p);

    await chooseTrigger(p, 'On a schedule');

    const added = addedPart(p);
    await expect(added.locator('p')).toHaveText(filledSchedulePrompt(REPOSITORY));
    await expect(added).toContainText('Your prompt comes first. These lines always follow it on scheduled runs.');
    await expect(promptField(p)).toHaveValue('Keep this.');
  });

  test('#750 TC-11.2: switching to By command shows the ticket and arguments lines', async ({ page }) => {
    const p = await openNew(page);
    await chooseCustomPrompt(p);
    await chooseTrigger(p, 'On a schedule');
    await expect(addedPart(p)).toContainText(filledSchedulePrompt(REPOSITORY));

    await chooseTrigger(p, 'By command');

    await expectTicketLines(p);
  });

  test('#750 TC-11.3: a Skill spawner shows no read-only prompt part for either trigger', async ({ page }) => {
    const p = await openNew(page);
    await p.getByRole('radio', { name: 'Skill', exact: true }).check();

    await chooseTrigger(p, 'On a schedule');
    await expect(repeatsField(p)).toBeVisible();
    await expect(addedPart(p)).toHaveCount(0);

    await chooseTrigger(p, 'By command');
    await expect(commandField(p)).toBeVisible();
    await expect(addedPart(p)).toHaveCount(0);
  });
});

/**
 * Makes the prompt load fail from the moment the test sets the flag, without a reload (a reload would reseed the mock
 * store). The API client binds `fetch` when the app loads, so the wrapper has to be in place before the first goto.
 */
async function wrapPromptPreviewFetch(page: Page): Promise<() => Promise<void>> {
  await page.addInitScript(() => {
    const original = window.fetch.bind(window);
    window.fetch = async (input, init) => {
      const url = input instanceof Request ? input.url : String(input);
      const path = new URL(url, window.location.href).pathname;
      if (document.documentElement.dataset.failPromptPreview && /\/rules\/prompt-preview$/.test(path)) {
        return new Response(JSON.stringify({ type: 'internal', title: 'Internal server error', status: 500 }), {
          status: 500,
          headers: { 'content-type': 'application/problem+json' },
        });
      }
      return original(input, init);
    };
  });
  return () =>
    page.evaluate(() => {
      document.documentElement.dataset.failPromptPreview = 'yes';
    });
}

test.describe('#750 BR-17: the prompt cannot be loaded', () => {
  const ALWAYS_FAILS: MockLists = { fail: [{ route: 'rules.promptPreview' }] };

  test('#750 TC-17.1: a scheduled spawner shows the error with Retry and no schedule text', async ({ page }) => {
    const p = await openNew(page, ALWAYS_FAILS);
    await chooseTrigger(p, 'On a schedule');
    await chooseCustomPrompt(p);

    await expectLoadError(p);
    await expect(addedPart(p)).not.toContainText('started by a schedule');
  });

  test('#750 TC-17.2: a command spawner shows the error with Retry and no ticket lines', async ({ page }) => {
    const p = await openNew(page, ALWAYS_FAILS);
    await chooseCustomPrompt(p);

    await expectLoadError(p);
    await expect(addedPart(p)).not.toContainText('Ticket:');
    await expect(addedPart(p)).not.toContainText('Arguments from the user');
  });

  test('#750 TC-17.3: Retry after a failed load shows the prompt for the chosen trigger', async ({ page }) => {
    // Three failures: the load and its two retries.
    const p = await openNew(page, { fail: [{ route: 'rules.promptPreview', times: 3 }] });
    await chooseCustomPrompt(p);
    await expectLoadError(p);

    await retryButton(p).click();

    await expectTicketLines(p);
    await expect(addedPart(p).getByRole('alert')).toHaveCount(0);
  });

  test('#750 TC-17.4: a reopened form shows the error, not the lines seen earlier', async ({ page }) => {
    const startFailing = await wrapPromptPreviewFetch(page);
    const first = await openNew(page);
    await chooseTrigger(first, 'On a schedule');
    await chooseCustomPrompt(first);
    await expect(addedPart(first)).toContainText(filledSchedulePrompt(REPOSITORY));
    await first.getByRole('button', { name: 'Cancel' }).click();
    await expect(first).toHaveCount(0);

    await startFailing();
    await page.getByRole('button', { name: 'New spawner' }).click();
    const p = pane(page);
    await chooseTrigger(p, 'On a schedule');
    await chooseCustomPrompt(p);

    await expectLoadError(p);
    await expect(addedPart(p)).not.toContainText('started by a schedule');
  });
});
