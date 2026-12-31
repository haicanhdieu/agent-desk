import { PACKAGE_MANAGER_SITES } from '@agentdesk/contracts';
import { expect, test, type Locator, type Page } from '@playwright/test';
import { ids } from '../../src/mocks/dto/ids';
import { networkRunners, profileRunnerFixtures, runnerFixtures } from '../../src/mocks/dto/runners';
import { RUNNERS_SCENARIO_KEY } from '../../src/mocks/msw/handlers';
import { INVOICER_API, ORG, seedOnboarding } from './mock';

/*
 * A runner's "Network access" tab (run network access spec, ## E2E requirements): the level picker, the rules and
 * checkbox, the package manager list, rule validation, the role fixtures and the notes. Mock env. The mock store is
 * seeded on every page load, so a Given that is not a fixture is saved in the app and "after a reload" is going to
 * another runner and back (the form is keyed by the runner and takes what the server holds).
 *
 * The "#733" cases are those of the network phase profiles spec: one setting per profile, "Setup" (the one a tab opens
 * on, and the one the other cases run on) and "Agent run". The runners whose profiles differ exist only in the mock
 * scenario `network-profiles`.
 */
test.describe.configure({ timeout: 60_000 });
test.use({ viewport: { width: 1440, height: 900 } });

const RUNNERS = `/o/${ORG}/p/${INVOICER_API}/desk/runners`;
const ACME_RUNNERS = `/o/acme/p/${ids.project.invoicerApi}/desk/runners`;

const nameOf = (id: string): string => [...runnerFixtures, ...profileRunnerFixtures].find((r) => r.id === id)!.name;
/** Limited, no rules, package managers on. */
const LIMITED = nameOf(networkRunners.limited);
const NONE = nameOf(networkRunners.none);
/** A runner from before the release: stored as Full. */
const FULL = nameOf(networkRunners.full);
/** Limited, `example.com` and `api.example.com/repos/*\/issues`, package managers off. */
const WITH_PATHS = nameOf(networkRunners.withPaths);

/** Setup at Limited with `setup.example.com`, package managers on; Agent run at Limited with `agent.example.com`, off. */
const DIFFERS = nameOf(networkRunners.differs);
/** Setup at Full, Agent run at None. */
const FULL_NONE = nameOf(networkRunners.fullNone);
/** Setup at Full; Agent run at Limited with `agent.example.com`, package managers off. */
const FULL_LIMITED = nameOf(networkRunners.fullLimited);
/** From before the release: both Limited with `old.example.com`, package managers off. */
const OLD_LIMITED = nameOf(networkRunners.oldLimited);

type Level = 'None' | 'Limited' | 'Full';
type Profile = 'Setup' | 'Agent run';

const NONE_TEXT = "Sessions can't reach the internet.";
const LIMITED_TEXT = 'Sessions reach only what you allow below.';
const FULL_TEXT = 'Sessions can reach any domain.';
const PROFILE_DESCRIPTIONS: Record<Profile, string> = {
  Setup:
    'Runs the setup script and setup tests. Installs packages, tools and plugins. With Setup only secrets or OpenCode, a run installs plugins under Agent run.',
  'Agent run': 'Runs the agent and its tools.',
};
/** When a saved change applies. */
const APPLIES: Record<Profile, string> = {
  Setup:
    'Runs and setup tests that start after you save use the new setting for their setup script. A resumed run does not run its setup script again: it uses only the Agent run setting.',
  'Agent run':
    'Runs that start after you save use the new setting. So do runs that come back from a pause, a stop or the queue. A running run keeps its old one: stop its session to cut it off, and resume it to pick up the change. A resumed run does not run setup again, so only this profile applies to it.',
};
/** The heading of the always-reachable list and its ticket line. */
const REACH: Record<Profile, { heading: string; ticket: string }> = {
  Setup: {
    heading: 'At every level, the setup script can reach:',
    ticket: "The run's ticket on the ticket source (a setup test has none)",
  },
  'Agent run': { heading: 'At every level, the agent can reach:', ticket: "The run's ticket on the ticket source" },
};
const GRAPHQL =
  "If the code host token can open other repositories, a run can still reach them through the code host's GraphQL API. A token limited to one repository prevents this.";
const ADD_UP =
  'Rules only add up. A path rule does not narrow a site that another rule or the package manager list already allows.';

// Locators.
const list = (page: Page): Locator => page.getByRole('navigation', { name: 'Runners list' });
const rowLink = (page: Page, name: string): Locator =>
  list(page)
    .getByRole('listitem')
    .filter({ has: page.locator(`b[title=${JSON.stringify(name)}]`) })
    .getByRole('link');
const paneTitle = (page: Page): Locator => page.locator('h2[tabindex="-1"]');
const tabOf = (page: Page, name: string): Locator => page.getByRole('tab', { name, exact: true });
const levelButton = (page: Page): Locator => page.getByRole('button', { name: /^Network access/ });
const levelList = (page: Page): Locator => page.getByRole('dialog', { name: 'Network access' });
const levelRadio = (page: Page, level: string): Locator =>
  levelList(page).getByRole('radio', { name: new RegExp(`^${level}`) });
const rulesBox = (page: Page): Locator => page.getByRole('textbox', { name: 'Allowed sites' });
const packagesBox = (page: Page): Locator => page.getByRole('checkbox', { name: 'Allow package managers' });
const saveChanges = (page: Page): Locator => page.getByRole('button', { name: 'Save changes', exact: true });
const savedToast = (page: Page, profile: Profile = 'Setup'): Locator =>
  page.getByText(`${profile} network access saved`, { exact: true });
const anySavedToast = (page: Page): Locator => page.getByText(/network access saved$/i);
const profileButton = (page: Page): Locator => page.getByRole('button', { name: /^Profile/ });
const profileList = (page: Page): Locator => page.getByRole('dialog', { name: 'Profile' });
const text = (page: Page, value: string): Locator => page.getByText(value, { exact: true });
const packageDialog = (page: Page): Locator => page.getByRole('dialog', { name: 'Package manager list' });

/** The PUTs of either profile sent from now on. */
function watchPuts(page: Page): string[] {
  const puts: string[] = [];
  page.on('request', (r) => {
    if (
      r.method() === 'PUT' &&
      /\/api\/runners\/[^/]+\/network-profiles\/(setup|agent)$/.test(new URL(r.url()).pathname)
    )
      puts.push(r.url());
  });
  return puts;
}

/** Opens a runner's "Network access" tab by its row (Configure > Runners > the runner). */
async function openTab(page: Page, runner: string): Promise<void> {
  await rowLink(page, runner).click();
  await expect(paneTitle(page)).toHaveText(runner);
  await tabOf(page, 'Network access').click();
  await expect(levelButton(page)).toBeVisible();
}

async function open(page: Page, runner: string, path = RUNNERS): Promise<void> {
  await page.goto(path);
  await expect(page.getByRole('heading', { name: 'Runners', level: 1 })).toBeVisible();
  await openTab(page, runner);
}

/** Goes to another runner and back, so the tab shows what the server holds ("after a reload"). */
async function reopen(page: Page, runner: string): Promise<void> {
  const away = runner === FULL ? NONE : FULL;
  await rowLink(page, away).click();
  await expect(paneTitle(page)).toHaveText(away);
  await openTab(page, runner);
}

/** Opens the dropdown and presses a level. */
async function pickLevel(page: Page, level: Level): Promise<void> {
  await levelButton(page).click();
  await levelRadio(page, level).click();
  await expect(levelList(page)).toHaveCount(0);
}

async function save(page: Page, profile: Profile = 'Setup'): Promise<void> {
  await saveChanges(page).click();
  await expect(savedToast(page, profile).first()).toBeVisible();
  // The form restarts from the saved values: nothing left to save.
  await expect(saveChanges(page)).toBeDisabled();
}

/** The closed "Profile" dropdown shows this profile. */
async function expectPicked(page: Page, profile: Profile): Promise<void> {
  await expect(profileButton(page)).toHaveAccessibleName(`Profile ${profile} ${PROFILE_DESCRIPTIONS[profile]}`);
}

/** Opens the "Profile" dropdown and presses a profile. */
async function pickProfile(page: Page, profile: Profile): Promise<void> {
  await profileButton(page).click();
  await profileList(page)
    .getByRole('radio', { name: new RegExp(`^${profile}`) })
    .click();
  await expect(profileList(page)).toHaveCount(0);
  await expectPicked(page, profile);
}

/** Only this level shows, and the other levels' descriptions do not. */
async function expectOnlyLevel(page: Page, level: Level): Promise<void> {
  const texts = { None: NONE_TEXT, Limited: LIMITED_TEXT, Full: FULL_TEXT };
  await expect(levelList(page)).toHaveCount(0);
  await expect(levelButton(page)).toHaveAccessibleName(`Network access ${level} ${texts[level]}`);
  for (const [name, description] of Object.entries(texts))
    await expect(text(page, description)).toHaveCount(name === level ? 1 : 0);
}

async function expectAlwaysReachable(page: Page, profile: Profile): Promise<void> {
  await expect(text(page, REACH[profile].heading)).toBeVisible();
  for (const item of [
    "The agent's model API",
    'Its repository on the code host',
    REACH[profile].ticket,
    "The sites of this runner's Gateway secrets",
  ])
    await expect(page.getByRole('listitem').and(text(page, item))).toBeVisible();
}

async function expectNoLimitedFields(page: Page): Promise<void> {
  await expect(rulesBox(page)).toHaveCount(0);
  await expect(packagesBox(page)).toHaveCount(0);
}

/** The picked profile shows this level and, at Limited, these rules and this checkbox. */
async function expectProfile(
  page: Page,
  profile: Profile,
  { level, rules = '', packages = true }: { level: Level; rules?: string; packages?: boolean },
): Promise<void> {
  await expectPicked(page, profile);
  await expectOnlyLevel(page, level);
  if (level !== 'Limited') return expectNoLimitedFields(page);
  await expect(rulesBox(page)).toHaveValue(rules);
  await expect(packagesBox(page)).toBeChecked({ checked: packages });
}

/** Adds the runners whose two profiles differ. Call before the first `page.goto`. */
async function seedProfiles(page: Page): Promise<void> {
  await page.addInitScript((key) => sessionStorage.setItem(key, 'network-profiles'), RUNNERS_SCENARIO_KEY);
}

test.describe('BR-1: picker and descriptions', () => {
  test('BR-1: TC-1.1: a Limited runner shows only Limited and what is always reachable', async ({ page }) => {
    await open(page, LIMITED);
    await expectOnlyLevel(page, 'Limited');
    await expectAlwaysReachable(page, 'Setup');
  });

  test('BR-1: TC-1.2: the dropdown lists the three levels, Limited picked and focused', async ({ page }) => {
    await open(page, LIMITED);
    await levelButton(page).click();
    await expect(levelList(page).getByRole('radio')).toHaveCount(3);
    for (const [level, description] of [
      ['None', NONE_TEXT],
      ['Limited', LIMITED_TEXT],
      ['Full', FULL_TEXT],
    ] as const) {
      await expect(levelRadio(page, level)).toBeVisible();
      await expect(levelList(page).getByText(description, { exact: true })).toBeVisible();
    }
    await expect(levelRadio(page, 'Limited')).toBeChecked();
    await expect(levelRadio(page, 'Limited')).toBeFocused();
  });

  test('BR-1: TC-1.3: picking None closes the list and shows only None', async ({ page }) => {
    await open(page, LIMITED);
    await pickLevel(page, 'None');
    await expectOnlyLevel(page, 'None');
    await expectAlwaysReachable(page, 'Setup');
  });

  test('BR-1: TC-1.4: pressing the picked level only closes the list', async ({ page }) => {
    await open(page, LIMITED);
    await pickLevel(page, 'Limited');
    await expectOnlyLevel(page, 'Limited');
  });
});

test.describe('#783: the level list on a phone screen', () => {
  test.use({ viewport: { width: 390, height: 844 } });

  test('#783: the Network access list opens fully on screen', async ({ page }) => {
    await open(page, LIMITED);
    await openTab(page, LIMITED);

    await levelButton(page).click();

    await expect(levelRadio(page, 'Limited')).toBeFocused();
    await expect(levelList(page)).toBeInViewport({ ratio: 1 });
  });
});

test.describe('BR-2: Limited-only fields', () => {
  test('BR-2: TC-2.1: picking Limited on a Full runner shows the sites box and the checkbox', async ({ page }) => {
    await open(page, FULL);
    await pickLevel(page, 'Limited');
    await expect(rulesBox(page)).toBeVisible();
    await expect(packagesBox(page)).toBeVisible();
  });

  test('BR-2: TC-2.2: picking None hides the sites box and the checkbox', async ({ page }) => {
    await open(page, LIMITED);
    await pickLevel(page, 'None');
    await expectNoLimitedFields(page);
  });

  test('BR-2: TC-2.3: picking Full hides the sites box and the checkbox', async ({ page }) => {
    await open(page, LIMITED);
    await pickLevel(page, 'Full');
    await expectNoLimitedFields(page);
  });

  test('BR-2: TC-2.4: with the keyboard, picking Limited on a None runner shows the fields', async ({ page }) => {
    await open(page, NONE);
    await levelButton(page).focus();
    await page.keyboard.press('Enter');
    await expect(levelRadio(page, 'None')).toBeFocused();
    await page.keyboard.press('ArrowDown');
    await expect(levelRadio(page, 'Limited')).toBeChecked();
    await page.keyboard.press('Enter');
    await expectOnlyLevel(page, 'Limited');
    await expect(rulesBox(page)).toBeVisible();
    await expect(packagesBox(page)).toBeVisible();
  });
});

test.describe('BR-3: saved values survive reload', () => {
  test('BR-3: TC-3.1: saved rules and the cleared checkbox are still there after a reload', async ({ page }) => {
    await open(page, LIMITED);
    await rulesBox(page).fill('example.com\n*.docs.example.com');
    await packagesBox(page).uncheck();
    await save(page);
    await reopen(page, LIMITED);
    await expectOnlyLevel(page, 'Limited');
    await expect(rulesBox(page)).toHaveValue('example.com\n*.docs.example.com');
    await expect(packagesBox(page)).not.toBeChecked();
  });

  test('BR-3: TC-3.3: an unsaved line is gone after leaving the tab', async ({ page }) => {
    await open(page, LIMITED);
    await rulesBox(page).fill('example.com');
    await tabOf(page, 'General').click();
    await tabOf(page, 'Network access').click();
    await expect(rulesBox(page)).toHaveValue('');
  });
});

/** Given: a Limited runner with rule `example.com` and the box unchecked. */
async function givenExampleWithoutPackages(page: Page): Promise<void> {
  await open(page, LIMITED);
  await rulesBox(page).fill('example.com');
  await packagesBox(page).uncheck();
  await save(page);
}

test.describe('BR-4: switching level and back', () => {
  test('BR-4: TC-4.1: Full and back to Limited keeps the rules and the checkbox', async ({ page }) => {
    await givenExampleWithoutPackages(page);
    await pickLevel(page, 'Full');
    await pickLevel(page, 'Limited');
    await expect(rulesBox(page)).toHaveValue('example.com');
    await expect(packagesBox(page)).not.toBeChecked();
  });

  test('BR-4: TC-4.2: a save at None keeps the rules and the checkbox', async ({ page }) => {
    await givenExampleWithoutPackages(page);
    await pickLevel(page, 'None');
    await save(page);
    await reopen(page, LIMITED);
    await expectOnlyLevel(page, 'None');
    await pickLevel(page, 'Limited');
    await expect(rulesBox(page)).toHaveValue('example.com');
    await expect(packagesBox(page)).not.toBeChecked();
  });
});

test.describe('BR-5: new runner defaults', () => {
  test('BR-5: TC-5.1: a new runner is Limited with package managers and no sites', async ({ page }) => {
    await page.goto(RUNNERS);
    await page.getByRole('button', { name: 'New runner' }).click();
    const dialog = page.getByRole('dialog', { name: 'New runner' });
    await dialog.getByLabel('Name', { exact: true }).fill('Fresh');
    await dialog.getByRole('button', { name: 'Create runner' }).click();
    await expect(paneTitle(page)).toHaveText('Fresh');
    await tabOf(page, 'Network access').click();
    await expectOnlyLevel(page, 'Limited');
    await expect(packagesBox(page)).toBeChecked();
    await expect(rulesBox(page)).toHaveValue('');
    await pickProfile(page, 'Agent run');
    await expectOnlyLevel(page, 'Limited');
    await expect(packagesBox(page)).toBeChecked();
    await expect(rulesBox(page)).toHaveValue('');
  });
});

test.describe('BR-6: runners from before the release', () => {
  test('BR-6: TC-6.1, #733 BR-7: TC-7.1: a runner from before the release shows Full in both profiles', async ({
    page,
  }) => {
    await open(page, FULL);
    await expectProfile(page, 'Setup', { level: 'Full' });
    await pickProfile(page, 'Agent run');
    await expectProfile(page, 'Agent run', { level: 'Full' });
  });
});

/** Duplicates the open runner, checking the dialog's note, and opens the copy's "Network access" tab. */
async function duplicate(page: Page, source: string, copy: string): Promise<void> {
  await page.getByRole('button', { name: 'Duplicate', exact: true }).click();
  const dialog = page.getByRole('dialog', { name: `Duplicate ${source}` });
  await expect(dialog).toContainText(
    'Copies its size, network access, variables, secrets and setup script (as version 1). Secret values are copied on the server and never shown.',
  );
  await dialog.getByLabel('Name', { exact: true }).fill(copy);
  await dialog.getByRole('button', { name: 'Duplicate runner' }).click();
  await expect(paneTitle(page)).toHaveText(copy);
  await tabOf(page, 'Network access').click();
}

test.describe('BR-7: duplicate', () => {
  test('BR-7: TC-7.1: the copy of a Limited runner has its rules and checkbox', async ({ page }) => {
    await open(page, WITH_PATHS);
    await duplicate(page, WITH_PATHS, 'Paths copy');
    await expectOnlyLevel(page, 'Limited');
    await expect(rulesBox(page)).toHaveValue('example.com\napi.example.com/repos/*/issues');
    await expect(packagesBox(page)).not.toBeChecked();
    await pickProfile(page, 'Agent run');
    await expectOnlyLevel(page, 'Limited');
    await expect(rulesBox(page)).toHaveValue('example.com\napi.example.com/repos/*/issues');
    await expect(packagesBox(page)).not.toBeChecked();
  });

  test('BR-7: TC-7.2: the copy of a None runner is None, not the new-runner default', async ({ page }) => {
    await open(page, NONE);
    await duplicate(page, NONE, 'None copy');
    await expectOnlyLevel(page, 'None');
    await pickProfile(page, 'Agent run');
    await expectOnlyLevel(page, 'None');
  });
});

test.describe('BR-8: package manager list', () => {
  test('BR-8: TC-8.1: the list shows every site in named groups in a scrolling box', async ({ page }) => {
    await open(page, LIMITED);
    await page.getByRole('button', { name: 'View the list' }).click();
    const box = packageDialog(page).getByRole('group', { name: 'Package manager list sites' });
    await expect(box).toBeVisible();
    const groups = box.locator('section');
    await expect(groups.first().getByRole('heading')).toHaveText('Anthropic');
    await expect(groups.last().getByRole('heading')).toHaveText('Model Context Protocol');
    for (const group of await groups.all()) await expect(group.getByRole('heading')).not.toBeEmpty();
    const shown = (await box.locator('section p').allTextContents()).flatMap((line) => line.split(', '));
    expect(shown).toEqual([...PACKAGE_MANAGER_SITES]);
    expect(shown).toContain('*.amazonaws.com');
    expect(shown.at(-1)).toBe('*.modelcontextprotocol.io');
    expect(await box.evaluate((el) => el.scrollHeight > el.clientHeight)).toBe(true);
    await groups.last().scrollIntoViewIfNeeded();
    await expect(groups.last().getByText('*.modelcontextprotocol.io')).toBeInViewport();
  });

  test('BR-8: TC-8.2: Close and Escape close the list and return focus to "View the list"', async ({ page }) => {
    await open(page, LIMITED);
    const view = page.getByRole('button', { name: 'View the list' });
    for (const close of [
      () => packageDialog(page).getByRole('button', { name: 'Close', exact: true }).last().click(),
      () => page.keyboard.press('Escape'),
    ]) {
      await view.click();
      await expect(packageDialog(page)).toBeVisible();
      await close();
      await expect(packageDialog(page)).toHaveCount(0);
      await expect(view).toBeFocused();
      await expectOnlyLevel(page, 'Limited');
      await expect(rulesBox(page)).toHaveValue('');
      await expect(packagesBox(page)).toBeChecked();
    }
  });
});

test.describe('BR-9: GraphQL note', () => {
  for (const [tc, level] of [
    ['TC-9.1', 'None'],
    ['TC-9.2', 'Limited'],
  ] as const) {
    test(`BR-9: ${tc}: picking ${level} shows the GraphQL note`, async ({ page }) => {
      await open(page, FULL);
      await pickLevel(page, level);
      await expect(text(page, GRAPHQL)).toBeVisible();
    });
  }

  test('BR-9: TC-9.3: picking Full hides the GraphQL note', async ({ page }) => {
    await open(page, LIMITED);
    await expect(text(page, GRAPHQL)).toBeVisible();
    await pickLevel(page, 'Full');
    await expect(text(page, GRAPHQL)).toHaveCount(0);
  });
});

test.describe('BR-10: rules-only-add-up note', () => {
  test('BR-10: TC-10.1: picking Limited shows that rules only add up', async ({ page }) => {
    await open(page, FULL);
    await pickLevel(page, 'Limited');
    await expect(text(page, ADD_UP)).toBeVisible();
  });

  test('BR-10: TC-10.2: the note shows at neither None nor Full', async ({ page }) => {
    await open(page, LIMITED);
    await expect(text(page, ADD_UP)).toBeVisible();
    await pickLevel(page, 'None');
    await expect(text(page, ADD_UP)).toHaveCount(0);
    await pickLevel(page, 'Full');
    await expect(text(page, ADD_UP)).toHaveCount(0);
  });
});

/** Given: a Limited runner whose saved "Allowed sites" is `example.com`. */
async function givenSavedExample(page: Page): Promise<void> {
  await open(page, LIMITED);
  await rulesBox(page).fill('example.com');
  await save(page);
  await expect(savedToast(page)).toHaveCount(0, { timeout: 15_000 });
}

/** A save refused with `error` at the field: no toast, nothing sent, the text stays, the saved rules are unchanged. */
async function expectRefused(page: Page, typed: string, error: string): Promise<void> {
  const puts = watchPuts(page);
  await rulesBox(page).fill(typed);
  await saveChanges(page).click();
  await expect(text(page, error)).toBeVisible();
  await expect(rulesBox(page)).toHaveAttribute('aria-invalid', 'true');
  // The error is tied to the field: it ends the textarea's description, after the help.
  const escaped = error.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  await expect(rulesBox(page)).toHaveAccessibleDescription(new RegExp(`${escaped}$`));
  await expect(savedToast(page)).toHaveCount(0);
  await expect(rulesBox(page)).toHaveValue(typed);
  await reopen(page, LIMITED);
  await expect(rulesBox(page)).toHaveValue('example.com');
  expect(puts).toEqual([]);
}

const WILDCARD = 'Use * only as the first part of a domain or as a whole part of a path.';
const QUERY = 'Leave out everything from ? or #.';
const OTHER = 'Use a domain, with an optional path.';

test.describe('BR-11: bad rule lines', () => {
  const cases: [string, string, string][] = [
    ['TC-11.1', '*', 'Name a site, or choose Full.'],
    ['TC-11.2', 'api.*.example.com', WILDCARD],
    ['TC-11.3', 'api-*.example.com', WILDCARD],
    ['TC-11.4', 'example.com/my-*', WILDCARD],
    ['TC-11.5', 'https://example.com', 'Leave out https://.'],
    ['TC-11.6', 'example.com:8443', 'Leave out the port.'],
    ['TC-11.7', '10.0.0.1', 'Use a domain name, not an IP address.'],
    ['TC-11.8', 'example.com/a?x=1', QUERY],
    ['TC-11.9', 'example.com/a#top', QUERY],
    ['TC-11.10', 'localhost', OTHER],
    ['TC-11.11', 'example.123', OTHER],
    ['TC-11.12', 'bücher.example', OTHER],
    ['TC-11.13', 'example.com/a/../b', OTHER],
    ['TC-11.14', 'example.com//a', OTHER],
    ['TC-11.15', 'example.com/%zz', OTHER],
  ];
  for (const [tc, line, ending] of cases) {
    test(`BR-11: ${tc}: line 3 "${line}" is refused and nothing is saved`, async ({ page }) => {
      await givenSavedExample(page);
      await expectRefused(
        page,
        `example.com\ndocs.example.com\n${line}`,
        `Line 3: "${line}" is not a valid rule. ${ending}`,
      );
    });
  }

  test('BR-11: TC-11.16: every accepted rule form is saved', async ({ page }) => {
    await givenSavedExample(page);
    const rules = [
      'example.com',
      '*.example.com',
      'xn--bcher-kva.example',
      'example.com/status',
      'example.com/my-team/*',
      'api.example.com/repos/*/issues',
      '*.example.com/docs/*',
    ].join('\n');
    const puts = watchPuts(page);
    await rulesBox(page).fill(rules);
    await save(page);
    await expect(rulesBox(page)).not.toHaveAttribute('aria-invalid', 'true');
    await reopen(page, LIMITED);
    await expect(rulesBox(page)).toHaveValue(rules);
    expect(puts).toHaveLength(1);
  });
});

test.describe('BR-12: blank lines and duplicates', () => {
  test('BR-12: TC-12.1: blank lines and duplicates are dropped, host case ignored', async ({ page }) => {
    await open(page, LIMITED);
    await rulesBox(page).fill('example.com\n\nEXAMPLE.com\ndocs.example.com\nexample.com\n   ');
    await save(page);
    // Which spelling is kept is not stated (spec Q4).
    await expect(rulesBox(page)).toHaveValue(/^example\.com\ndocs\.example\.com$/i);
  });

  test('BR-12: TC-12.2: paths that differ only in case both stay', async ({ page }) => {
    await open(page, LIMITED);
    await rulesBox(page).fill('example.com/Docs\nexample.com/docs');
    await save(page);
    await reopen(page, LIMITED);
    await expect(rulesBox(page)).toHaveValue('example.com/Docs\nexample.com/docs');
  });
});

const hosts = (count: number): string => Array.from({ length: count }, (_, i) => `s${i + 1}.example.com`).join('\n');
/** A rule of exactly `length` characters. */
const longRule = (length: number): string => `example.com/${'a'.repeat(length - 'example.com/'.length)}`;

test.describe('BR-13: rule limits', () => {
  test('BR-13: TC-13.1: 500 rules are saved', async ({ page }) => {
    await givenSavedExample(page);
    await rulesBox(page).fill(hosts(500));
    await save(page);
    await reopen(page, LIMITED);
    await expect(rulesBox(page)).toHaveValue(hosts(500));
  });

  test('BR-13: TC-13.2: 501 rules are refused and nothing is saved', async ({ page }) => {
    await givenSavedExample(page);
    await expectRefused(page, hosts(501), 'Use 500 rules or fewer.');
  });

  test('BR-13: TC-13.3: a line of 1,000 characters is saved', async ({ page }) => {
    await givenSavedExample(page);
    const typed = `example.com\n${longRule(1000)}`;
    await rulesBox(page).fill(typed);
    await save(page);
    await reopen(page, LIMITED);
    await expect(rulesBox(page)).toHaveValue(typed);
  });

  test('BR-13: TC-13.4: a line of 1,001 characters is refused and nothing is saved', async ({ page }) => {
    await givenSavedExample(page);
    await expectRefused(
      page,
      `example.com\ndocs.example.com\n${longRule(1001)}`,
      'Line 3 is longer than 1,000 characters.',
    );
  });
});

test.describe('BR-41: member and viewer', () => {
  for (const [tc, phaseTc, role] of [
    ['TC-41.1', 'TC-24.1', 'member'],
    ['TC-41.2', 'TC-24.2', 'viewer'],
  ] as const) {
    test(`BR-41: ${tc}, #733 BR-24: ${phaseTc}: a ${role} opening the tab's URL gets Forbidden`, async ({ page }) => {
      await seedOnboarding(page, role);
      await page.goto(`${ACME_RUNNERS}?runner=${networkRunners.limited}&tab=network`);
      await expect(page.getByRole('heading', { name: "You don't have access" })).toBeVisible();
      await expect(profileButton(page)).toHaveCount(0);
      await expect(levelButton(page)).toHaveCount(0);
      await expect(text(page, LIMITED_TEXT)).toHaveCount(0);
      await expectNoLimitedFields(page);
    });
  }
});

/** Given: a role holding `setup:read` without `setup:update`, on a Limited runner's tab. */
async function openReadOnly(page: Page): Promise<void> {
  await seedOnboarding(page, 'setupReader');
  await open(page, LIMITED, ACME_RUNNERS);
}

/** Tries to change the level, the rules and the checkbox of the shown Limited profile: nothing changes. */
async function expectReadOnly(page: Page, rules: string, packages: boolean): Promise<void> {
  await expectOnlyLevel(page, 'Limited');
  await expect(levelButton(page)).toBeDisabled();
  await levelButton(page).click({ force: true });
  await expectOnlyLevel(page, 'Limited');
  await expect(rulesBox(page)).toHaveValue(rules);
  await expect(rulesBox(page)).not.toBeEditable();
  await rulesBox(page).focus();
  await page.keyboard.type('typed.example.com');
  await expect(rulesBox(page)).toHaveValue(rules);
  await expect(packagesBox(page)).toBeDisabled();
  await packagesBox(page).click({ force: true });
  await expect(packagesBox(page)).toBeChecked({ checked: packages });
  await expect(text(page, 'You can see these but not change them.')).toBeVisible();
  await expect(page.getByRole('button', { name: 'Cancel', exact: true })).toHaveCount(0);
  await expect(saveChanges(page)).toHaveCount(0);
}

test.describe('BR-43: read-only', () => {
  test('BR-43: TC-43.1: without setup:update the setting cannot be changed', async ({ page }) => {
    await openReadOnly(page);
    await expectReadOnly(page, '', true);
  });

  test('BR-43: TC-43.2: without setup:update the package manager list still opens', async ({ page }) => {
    await openReadOnly(page);
    await page.getByRole('button', { name: 'View the list' }).click();
    await expect(packageDialog(page)).toBeVisible();
  });
});

test.describe('BR-45: when a change applies', () => {
  for (const [tc, level, runner] of [
    ['TC-45.1', 'None', NONE],
    ['TC-45.2', 'Limited', LIMITED],
    ['TC-45.3', 'Full', FULL],
  ] as const) {
    test(`BR-45: ${tc}: a ${level} runner says when a change applies`, async ({ page }) => {
      await open(page, runner);
      await expect(text(page, APPLIES.Setup)).toBeVisible();
    });
  }
});

/* Network phase profiles (#733). */

test.describe('#733 BR-1: profile dropdown', () => {
  test('#733: TC-1.1: the dropdown shows Setup and lists Setup and Agent run', async ({ page }) => {
    await open(page, LIMITED);
    await expectPicked(page, 'Setup');
    await profileButton(page).click();
    const radios = profileList(page).getByRole('radio');
    await expect(radios).toHaveCount(2);
    await expect(radios.nth(0)).toHaveAccessibleName(/^Setup/);
    await expect(radios.nth(1)).toHaveAccessibleName(/^Agent run/);
    await expect(radios.nth(0)).toHaveAccessibleDescription(PROFILE_DESCRIPTIONS.Setup);
    await expect(radios.nth(1)).toHaveAccessibleDescription(PROFILE_DESCRIPTIONS['Agent run']);
    for (const description of Object.values(PROFILE_DESCRIPTIONS))
      await expect(profileList(page).getByText(description, { exact: true })).toBeVisible();
  });
});

test.describe('#733 BR-2: the form follows the picked profile', () => {
  test('#733: TC-2.1: each profile shows its own rules and checkbox', async ({ page }) => {
    await seedProfiles(page);
    await open(page, DIFFERS);
    await expectProfile(page, 'Setup', { level: 'Limited', rules: 'setup.example.com', packages: true });
    await pickProfile(page, 'Agent run');
    await expectProfile(page, 'Agent run', { level: 'Limited', rules: 'agent.example.com', packages: false });
  });

  test('#733: TC-2.2: each profile shows its own level', async ({ page }) => {
    await seedProfiles(page);
    await open(page, FULL_NONE);
    await expectProfile(page, 'Setup', { level: 'Full' });
    await pickProfile(page, 'Agent run');
    await expectProfile(page, 'Agent run', { level: 'None' });
    await pickProfile(page, 'Setup');
    await expectProfile(page, 'Setup', { level: 'Full' });
  });
});

test.describe('#733 BR-3: one profile is saved, the other is unchanged', () => {
  test('#733: TC-3.1: a save on Setup leaves Agent run as it was', async ({ page }) => {
    await open(page, LIMITED);
    await rulesBox(page).fill('pkg.example.com');
    await save(page, 'Setup');
    await reopen(page, LIMITED);
    await expectProfile(page, 'Setup', { level: 'Limited', rules: 'pkg.example.com' });
    await pickProfile(page, 'Agent run');
    await expectProfile(page, 'Agent run', { level: 'Limited', rules: '' });
  });
});

test.describe('#733 BR-4: unsaved edits are dropped on a switch', () => {
  test('#733: TC-4.1: unsaved rules and checkbox are gone after switching profiles', async ({ page }) => {
    await open(page, LIMITED);
    await rulesBox(page).fill('saved.example.com');
    await save(page);
    await expect(anySavedToast(page)).toHaveCount(0, { timeout: 15_000 });
    const saved = { level: 'Limited', rules: 'saved.example.com', packages: true } as const;

    await rulesBox(page).fill('unsaved.example.com');
    await packagesBox(page).uncheck();
    await pickProfile(page, 'Agent run');
    await expectProfile(page, 'Agent run', { level: 'Limited', rules: '' });
    await pickProfile(page, 'Setup');
    await expectProfile(page, 'Setup', saved);
    await reopen(page, LIMITED);
    await expectProfile(page, 'Setup', saved);
    await pickProfile(page, 'Agent run');
    await expectProfile(page, 'Agent run', { level: 'Limited', rules: '' });
    await expect(anySavedToast(page)).toHaveCount(0);
  });

  test('#733: TC-4.2: an unsaved level is gone after switching profiles', async ({ page }) => {
    await open(page, LIMITED);
    await pickProfile(page, 'Agent run');
    await pickLevel(page, 'Full');
    await pickProfile(page, 'Setup');
    await pickProfile(page, 'Agent run');
    await expectProfile(page, 'Agent run', { level: 'Limited' });
  });
});

/** Given: a runner with Setup rule `a.example.com` and Agent run rule `b.example.com`, both Limited; tab on Setup. */
async function givenRuleInEach(page: Page): Promise<void> {
  await open(page, LIMITED);
  await rulesBox(page).fill('a.example.com');
  await save(page, 'Setup');
  await pickProfile(page, 'Agent run');
  await rulesBox(page).fill('b.example.com');
  await save(page, 'Agent run');
  await pickProfile(page, 'Setup');
  await expect(anySavedToast(page)).toHaveCount(0, { timeout: 15_000 });
}

test.describe('#733 BR-5: a bad or over-limit line changes neither profile', () => {
  const cases: { tc: string; profile: Profile; title: string; typed: string; error?: string }[] = [
    {
      tc: 'TC-5.1',
      profile: 'Setup',
      title: 'a line with https:// is refused',
      typed: 'a.example.com\nhttps://example.com',
      error: 'Line 2: "https://example.com" is not a valid rule. Leave out https://.',
    },
    {
      tc: 'TC-5.2',
      profile: 'Agent run',
      title: 'a line with a port is refused',
      typed: 'b.example.com\nexample.com:8080',
      error: 'Line 2: "example.com:8080" is not a valid rule. Leave out the port.',
    },
    { tc: 'TC-5.3', profile: 'Setup', title: '500 rules are saved', typed: hosts(500) },
    {
      tc: 'TC-5.4',
      profile: 'Setup',
      title: '501 rules are refused',
      typed: hosts(501),
      error: 'Use 500 rules or fewer.',
    },
    {
      tc: 'TC-5.5',
      profile: 'Agent run',
      title: 'a line of 1,000 characters is saved',
      typed: `b.example.com\n${longRule(1000)}`,
    },
    {
      tc: 'TC-5.6',
      profile: 'Agent run',
      title: 'a line of 1,001 characters is refused',
      typed: `b.example.com\n${longRule(1001)}`,
      error: 'Line 2 is longer than 1,000 characters.',
    },
  ];
  for (const { tc, profile, title, typed, error } of cases) {
    test(`#733: ${tc}: ${title}`, async ({ page }) => {
      await givenRuleInEach(page);
      if (profile !== 'Setup') await pickProfile(page, profile);
      await rulesBox(page).fill(typed);
      if (error === undefined) await save(page, profile);
      else {
        await saveChanges(page).click();
        await expect(text(page, error)).toBeVisible();
        await expect(anySavedToast(page)).toHaveCount(0);
      }
      await reopen(page, LIMITED);
      const after = (of: Profile, before: string): string => (error === undefined && of === profile ? typed : before);
      await expectProfile(page, 'Setup', { level: 'Limited', rules: after('Setup', 'a.example.com') });
      await pickProfile(page, 'Agent run');
      await expectProfile(page, 'Agent run', { level: 'Limited', rules: after('Agent run', 'b.example.com') });
    });
  }
});

test.describe('#733 BR-6: a new runner', () => {
  test('#733: TC-6.1: both profiles are Limited with package managers and no sites', async ({ page }) => {
    await page.goto(RUNNERS);
    await page.getByRole('button', { name: 'New runner' }).click();
    const dialog = page.getByRole('dialog', { name: 'New runner' });
    await dialog.getByLabel('Name', { exact: true }).fill('Fresh');
    await dialog.getByRole('button', { name: 'Create runner' }).click();
    await expect(paneTitle(page)).toHaveText('Fresh');
    await tabOf(page, 'Network access').click();
    await expectProfile(page, 'Setup', { level: 'Limited', rules: '', packages: true });
    await pickProfile(page, 'Agent run');
    await expectProfile(page, 'Agent run', { level: 'Limited', rules: '', packages: true });
  });
});

test.describe('#733 BR-7: a runner from before the release', () => {
  test('#733: TC-7.2: a Limited runner shows its values in both profiles', async ({ page }) => {
    await seedProfiles(page);
    await open(page, OLD_LIMITED);
    const stored = { level: 'Limited', rules: 'old.example.com', packages: false } as const;
    await expectProfile(page, 'Setup', stored);
    await pickProfile(page, 'Agent run');
    await expectProfile(page, 'Agent run', stored);
  });
});

test.describe('#733 BR-8: duplicate', () => {
  test('#733: TC-8.1: the copy has both profiles', async ({ page }) => {
    await seedProfiles(page);
    await open(page, FULL_LIMITED);
    await duplicate(page, FULL_LIMITED, 'Online copy');
    await expectProfile(page, 'Setup', { level: 'Full' });
    await pickProfile(page, 'Agent run');
    await expectProfile(page, 'Agent run', { level: 'Limited', rules: 'agent.example.com', packages: false });
  });
});

test.describe('#733 BR-26: read-only with profile switching', () => {
  test('#733: TC-26.1: without setup:update both profiles can be read and neither changed', async ({ page }) => {
    await seedProfiles(page);
    await seedOnboarding(page, 'setupReader');
    await open(page, DIFFERS, ACME_RUNNERS);
    await expectPicked(page, 'Setup');
    await expectReadOnly(page, 'setup.example.com', true);
    await pickProfile(page, 'Agent run');
    await expectReadOnly(page, 'agent.example.com', false);
  });
});

test.describe('#733 BR-28: when a change applies', () => {
  for (const [tc, profile, level, runner] of [
    ['TC-28.1', 'Setup', 'Limited', LIMITED],
    ['TC-28.2', 'Agent run', 'Limited', LIMITED],
    ['TC-28.3', 'Setup', 'Full', FULL],
    ['TC-28.4', 'Agent run', 'None', NONE],
  ] as const) {
    test(`#733: ${tc}: ${profile} at ${level} says when a change applies`, async ({ page }) => {
      await open(page, runner);
      await pickProfile(page, profile);
      await expectOnlyLevel(page, level);
      await expect(text(page, APPLIES[profile])).toBeVisible();
      await expectAlwaysReachable(page, profile);
    });
  }
});

test.describe('#733: the profile in the URL and a refused save', () => {
  for (const junk of ['junk', 'post-run']) {
    test(`#733: ?profile=${junk} shows Setup`, async ({ page }) => {
      await seedProfiles(page);
      await page.goto(`${RUNNERS}?runner=${networkRunners.differs}&tab=network&profile=${junk}`);
      await expect(paneTitle(page)).toHaveText(DIFFERS);
      await expectProfile(page, 'Setup', { level: 'Limited', rules: 'setup.example.com' });
    });
  }

  test('#733: a refused save is dropped when the profile changes', async ({ page }) => {
    const error = 'Line 1: "https://example.com" is not a valid rule. Leave out https://.';
    await open(page, LIMITED);
    await rulesBox(page).fill('saved.example.com');
    await save(page);
    await rulesBox(page).fill('https://example.com');
    await saveChanges(page).click();
    await expect(text(page, error)).toBeVisible();

    await pickProfile(page, 'Agent run');
    await expectProfile(page, 'Agent run', { level: 'Limited', rules: '' });
    await expect(text(page, error)).toHaveCount(0);
    await expect(rulesBox(page)).not.toHaveAttribute('aria-invalid', 'true');

    await pickProfile(page, 'Setup');
    await expectProfile(page, 'Setup', { level: 'Limited', rules: 'saved.example.com' });
    await expect(text(page, error)).toHaveCount(0);
  });
});
