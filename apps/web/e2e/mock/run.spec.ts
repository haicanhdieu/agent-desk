import { inflateSync } from 'node:zlib';
import { expect, test, type Locator, type Page } from '@playwright/test';
import { runnerIds } from '../../src/mocks/dto/runners';
import {
  CRASHED_RUN,
  ENDING_RUN,
  EXPIRED_RUN,
  IDLE_RUN,
  INVOICER_API,
  KILLED_RUN,
  ORG,
  PAUSED_RUN,
  RESUME_FAILED_RUN,
  RESUMED_RUN,
  SCRIPTED_RUN,
  USAGE_RUNS,
  runHeader,
  seedLists,
} from './mock';

// The scripted run takes about 16 s from queued to idle (mock.ts).
test.describe.configure({ timeout: 60_000 });

test('a live run starts, goes idle, echoes the terminal and finishes as succeeded', async ({ page }) => {
  await page.goto(`/o/${ORG}/p/${INVOICER_API}/runs/${SCRIPTED_RUN}`);
  const header = runHeader(page);
  const status = (label: string) => header.getByText(label, { exact: true });

  await expect(status('Starting')).toBeVisible({ timeout: 10_000 });
  await expect(page.getByRole('heading', { name: 'Starting the agent' })).toBeVisible();
  await expect(status('Running')).toBeVisible({ timeout: 15_000 });
  await expect(status('Needs you')).toBeVisible({ timeout: 15_000 });

  const terminal = page.getByRole('group', { name: 'Claude Code terminal' });
  await expect(terminal).toContainText('agent-desk fake terminal');
  await expect(terminal).toContainText(`run ${SCRIPTED_RUN}`);

  await terminal.click();
  await page.keyboard.type('hello e2e');
  await page.keyboard.press('Enter');
  await expect(terminal).toContainText('> hello e2e');

  await page.getByRole('region', { name: 'Terminal' }).getByRole('button', { name: 'Finish run' }).click();
  await expect(status('Succeeded')).toBeVisible();
  // The session is kept as read-only scrollback.
  const view = page.getByRole('region', { name: 'Terminal' });
  await expect(view.getByRole('tab', { name: 'Final scrollback', selected: true })).toBeVisible();
  await expect(view.getByText(/^Ended, read-only/)).toBeVisible();
  await expect(terminal).toContainText('> hello e2e');
});

test('a paused run is resumed: Queued, then Running with the terminal', async ({ page }) => {
  await page.goto(`/o/${ORG}/p/${INVOICER_API}/runs/${PAUSED_RUN}`);
  const header = runHeader(page);
  await expect(header.getByText('Paused', { exact: true })).toBeVisible();
  await expect(page.getByText(/^Paused: waiting for your answer\. Can be resumed for /)).toBeVisible();

  await page.getByRole('button', { name: 'Resume' }).click();
  await expect(header.getByText('Queued', { exact: true })).toBeVisible();
  // The earlier start's steps do not show as done: the resumed run is still waiting for a slot.
  const steps = page.getByRole('list').filter({ hasText: 'Terminal attaches' });
  await expect(steps.getByText('Waiting for a slot')).toBeVisible();
  await expect(steps.getByRole('img', { name: 'succeeded' })).toHaveCount(0);
  await expect(header.getByText('Running', { exact: true })).toBeVisible({ timeout: 15_000 });
  const terminal = page.getByRole('group', { name: 'Claude Code terminal' });
  await expect(terminal).toContainText('agent-desk fake terminal');
  await expect(terminal).toContainText(`run ${PAUSED_RUN}`);
});

/*
 * The run terminal lifecycle states (ADR-0108). Runs 67 to 70 are seeded into the browser mock only
 * (src/mocks/dto/lifecycleRuns.ts). The mock has no real socket, so "no terminal socket" is checked by counting the
 * WebSocket objects the page makes (a positive control, the idle run, makes one).
 */
const runUrl = (number: number) => `/o/${ORG}/p/${INVOICER_API}/runs/${number}`;

/** Counts `new WebSocket(...)` calls from the first script on, whatever replaces the constructor later (MSW does). */
async function countWebSockets(page: Page): Promise<() => Promise<number>> {
  await page.addInitScript(() => {
    const w = window as unknown as { __sockets: number };
    w.__sockets = 0;
    let impl: typeof WebSocket = window.WebSocket;
    const wrap = (ctor: typeof WebSocket): typeof WebSocket =>
      new Proxy(ctor, {
        construct(target, args, newTarget) {
          w.__sockets += 1;
          return Reflect.construct(target, args, newTarget);
        },
      });
    impl = wrap(impl);
    Object.defineProperty(window, 'WebSocket', {
      configurable: true,
      get: () => impl,
      set: (v: typeof WebSocket) => {
        impl = wrap(v);
      },
    });
  });
  return () => page.evaluate(() => (window as unknown as { __sockets: number }).__sockets);
}

test('a live idle run opens a terminal socket (control for the pausing run)', async ({ page }) => {
  const sockets = await countWebSockets(page);
  await page.goto(runUrl(IDLE_RUN));
  await expect(page.getByRole('group', { name: 'OpenCode terminal' })).toBeVisible();
  await expect.poll(sockets).toBeGreaterThan(0);
});

/** Records the binary frames the page sends on its terminal socket, as strings, whatever replaces the constructor later. */
async function recordTerminalFrames(page: Page): Promise<() => Promise<string[]>> {
  await page.addInitScript(() => {
    const w = window as unknown as { __frames: string[]; __sockets: WebSocket[] };
    w.__frames = [];
    w.__sockets = [];
    let impl: typeof WebSocket = window.WebSocket;
    const wrap = (ctor: typeof WebSocket): typeof WebSocket =>
      new Proxy(ctor, {
        construct(target, args, newTarget) {
          const socket: WebSocket = Reflect.construct(target, args, newTarget);
          w.__sockets.push(socket);
          const send = socket.send.bind(socket);
          socket.send = (data) => {
            if (typeof data !== 'string' && !(data instanceof Blob)) {
              const bytes = ArrayBuffer.isView(data)
                ? new Uint8Array(data.buffer, data.byteOffset, data.byteLength)
                : new Uint8Array(data);
              w.__frames.push(new TextDecoder().decode(bytes));
            }
            send(data);
          };
          return socket;
        },
      });
    Object.defineProperty(window, 'WebSocket', {
      configurable: true,
      get: () => impl,
      set: (v: typeof WebSocket) => {
        impl = wrap(v);
      },
    });
  });
  return () => page.evaluate(() => (window as unknown as { __frames: string[] }).__frames);
}

test('in a live run terminal Enter sends a CR and Shift+Enter sends ESC CR (a newline), not a CR', async ({ page }) => {
  const frames = await recordTerminalFrames(page);
  await page.goto(runUrl(IDLE_RUN));
  const terminal = page.getByRole('group', { name: 'OpenCode terminal' });
  await expect(terminal).toContainText('agent-desk fake terminal');
  await terminal.click();

  await page.keyboard.press('Enter');
  await expect.poll(frames).toEqual(['\r']);

  await page.keyboard.press('Shift+Enter');
  // Exactly one more frame, and it is ESC CR: xterm's own CR for the same key is swallowed.
  await expect.poll(frames).toEqual(['\r', '\x1b\r']);

  // The frame stream stays in step with typing afterwards.
  await page.keyboard.type('a');
  await expect.poll(frames).toEqual(['\r', '\x1b\r', 'a']);
});

test('the run terminal prints Claude Code glyphs and uses a font stack that covers them, apart from the UI font', async ({
  page,
}) => {
  await page.goto(runUrl(IDLE_RUN));
  const terminal = page.getByRole('group', { name: 'OpenCode terminal' });
  await expect(terminal).toContainText('agent-desk fake terminal');

  // Smoke check only: screen reader mode puts the text in the page whatever the renderer draws, so this does not
  // prove the pixels. The stack check below is what fails without the fix.
  // The terminal runs in screen reader mode, where xterm drops `insertText` input (keyboard.insertText); a paste is
  // sent whatever the mode, so the glyphs go in as a paste event on its input.
  const glyphs = '● ⎿ ▐▛███▜▌ ╭─╮';
  await terminal.click();
  await terminal.locator('textarea').evaluate((el, text) => {
    const data = new DataTransfer();
    data.setData('text/plain', text);
    el.dispatchEvent(new ClipboardEvent('paste', { clipboardData: data, bubbles: true, cancelable: true }));
  }, glyphs);
  await expect(terminal).toContainText(glyphs);

  // The terminal gets its own stack (--term-mono, with glyph-covering fallbacks); the UI's --mono is unchanged.
  const stacks = await terminal.evaluate((el) => {
    const styles = getComputedStyle(el);
    return { term: styles.getPropertyValue('--term-mono'), ui: styles.getPropertyValue('--mono') };
  });
  expect(stacks.term).toContain('DejaVu Sans Mono');
  expect(stacks.term).toContain('Apple Symbols');
  expect(stacks.ui).not.toContain('DejaVu Sans Mono');
});

/*
 * Spawner runs on the Runs page and the run page (spec 2026-12-17-spawners-design, ## E2E requirements: BR-6 TC-6.4,
 * BR-20 TC-20.2 and 20.3, BR-24, BR-39). The fixtures of src/mocks/dto/runs.ts stand for the spec's Givens:
 *   run 175 = the schedule run, frozen name "Weekly report" (a name no spawner has now, so it is also BR-39's "Nightly docs");
 *   run 176 = the Run now run, frozen name "Monday report" (the spawner of the fixtures, = the spec's "Nightly docs");
 *   run 60 = a comment run on an issue; its command code-build is the nameless command spawner "/code-build" (= the
 *   spec's nameless command spawner, see spawners.spec.ts); its commenter is kim-hale.
 * The owner of the schedule run is the fixture's kim-hale, where the spec's Given says "Alex Admin".
 * The browser mock also holds the lifecycle runs 67 and 68 (ENDING_RUN, CRASHED_RUN); the spawner runs have numbers
 * no other fixture uses. The mock keeps its store in the page, so a case that changes a spawner
 * goes on to the Runs page through the nav and never reloads.
 */
test.describe('spawner runs', () => {
  test.use({ timezoneId: 'Asia/Saigon', locale: 'en-US' });

  const PROJECT = `/o/${ORG}/p/${INVOICER_API}`;
  const OWNER = 'kim-hale';
  const SKILLS = ['update-wiki', 'code-build', 'code-e2e'];
  /** 2026-12-17 08:00 in Asia/Saigon. */
  const NOW = new Date('2026-12-17T01:00:00.000Z');

  /** The run row whose Run cell and text match: the group header of a spawner has no Run cell. */
  const runRow = (page: Page, run: number, text?: string): Locator => {
    const row = page.getByRole('row').filter({ hasText: `Run ${run}` });
    return text === undefined ? row : row.filter({ hasText: text });
  };
  const cell = (row: Locator, label: string): Locator => row.locator(`td[data-label="${label}"]`);
  /** The clock icon: it has no text of its own (decorative), so it is told by its drawing (the circle and the hands). */
  const CLOCK = 'svg:has(path[d="M12 7v5l3 2"])';
  const AVATAR = '[class*="avatar"]';

  async function openRuns(page: Page): Promise<void> {
    await page.clock.setFixedTime(NOW);
    await seedLists(page, { skills: SKILLS });
    await page.goto(`${PROJECT}/runs`);
    await expect(page.getByRole('heading', { name: 'Runs', level: 1 })).toBeVisible();
  }

  /** Narrows the list to the runs with this number: the fixtures hold far more runs than one page. */
  async function searchRun(page: Page, number: number): Promise<void> {
    await page.getByRole('searchbox', { name: 'Search runs' }).fill(`#${number}`);
  }

  async function openSpawners(page: Page): Promise<void> {
    await page.clock.setFixedTime(NOW);
    await seedLists(page, { skills: SKILLS });
    await page.goto(`${PROJECT}/desk/spawners`);
    await expect(page.getByRole('heading', { name: 'Spawners', level: 1 })).toBeVisible();
  }

  /** In the app, not by a reload: the mock store lives in the page. */
  async function goToRuns(page: Page): Promise<void> {
    // The nav link's name carries the needs-you count ("Runs 26 needs you"), so it is matched by its start.
    await page
      .getByRole('navigation', { name: 'Project menu' })
      .getByRole('link', { name: /^Runs\b/ })
      .click();
    await expect(page.getByRole('heading', { name: 'Runs', level: 1 })).toBeVisible();
  }

  async function deleteSpawner(page: Page, name: string): Promise<void> {
    await page.getByRole('button', { name: `More actions for ${name}` }).click();
    await page
      .getByRole('dialog', { name: `Actions for ${name}` })
      .getByRole('button', { name: 'Delete' })
      .click();
    await page
      .getByRole('dialog', { name: `Delete the spawner ${name}?` })
      .getByRole('button', { name: 'Delete spawner' })
      .click();
    await expect(page.getByRole('button', { name: `Edit spawner ${name}` })).toHaveCount(0);
  }

  test('TC-6.4: the run of a command spawner with no name shows its command in the Spawner column', async ({
    page,
  }) => {
    await openRuns(page);
    await searchRun(page, 60);
    const row = runRow(page, 60);
    await expect(row).toBeVisible();
    await expect(cell(row, 'Spawner')).toContainText('code-build');
  });

  test('TC-20.2: the runs of a deleted scheduled spawner stay listed with "Spawned by <name>"', async ({ page }) => {
    await openSpawners(page);
    await deleteSpawner(page, 'Monday report');
    await goToRuns(page);

    await searchRun(page, 175);
    await expect(runRow(page, 175, 'Spawned by Weekly report')).toBeVisible();
    await searchRun(page, 176);
    await expect(runRow(page, 176, 'Spawned by Monday report')).toBeVisible();
  });

  test('TC-20.3: the run of a deleted command spawner stays listed with its command', async ({ page }) => {
    await openSpawners(page);
    await deleteSpawner(page, '/code-build');
    await goToRuns(page);

    await searchRun(page, 60);
    const row = runRow(page, 60);
    await expect(row).toBeVisible();
    await expect(cell(row, 'Spawner')).toContainText('code-build');
  });

  test('TC-24.1: a schedule run shows the clock and "Spawned by <name>" where a ticket would be, with no provider link', async ({
    page,
  }) => {
    await openRuns(page);
    await searchRun(page, 175);
    const row = runRow(page, 175, 'Spawned by Weekly report');
    await expect(row).toBeVisible();
    await expect(cell(row, 'Ticket').locator(CLOCK)).toBeVisible();
    // Neither the run's row nor its spawner's group header has a link out to the provider.
    const spawned = page.getByRole('row').filter({ hasText: 'Spawned by Weekly report' });
    await expect(spawned.getByRole('link', { name: /^Open in / })).toHaveCount(0);
  });

  test('TC-24.2: a schedule run shows the clock and "Schedule · <owner>" in Triggered by', async ({ page }) => {
    await openRuns(page);
    await searchRun(page, 175);
    const triggered = cell(runRow(page, 175, 'Spawned by Weekly report'), 'Triggered by');
    await expect(triggered).toContainText(`Schedule · ${OWNER}`);
    await expect(triggered.locator(CLOCK)).toBeVisible();
  });

  test('TC-24.3: the run page shows the spawner in place of the ticket and Schedule · <owner>, with no chain', async ({
    page,
  }) => {
    await page.goto(`${PROJECT}/runs/175`);
    const main = page.getByRole('main');
    await expect(main.getByText('Spawned by', { exact: true }).first()).toBeVisible();
    await expect(main.getByText('Weekly report').first()).toBeVisible();
    const triggered = main.getByText(`Schedule · ${OWNER}`);
    await expect(triggered).toBeVisible();
    await expect(triggered.locator(CLOCK)).toBeVisible();
    await expect(main.getByText('Chain on this ticket')).toHaveCount(0);
  });

  test('TC-24.4: a comment run shows its ticket and command, and the commenter, not Schedule', async ({ page }) => {
    await openRuns(page);
    await searchRun(page, 60);
    const row = runRow(page, 60);
    await expect(cell(row, 'Spawner')).toContainText('code-build');
    await expect(cell(row, 'Triggered by')).toContainText(OWNER);
    await expect(cell(row, 'Triggered by')).not.toContainText('Schedule');
    await expect(cell(row, 'Triggered by').locator(AVATAR)).toBeVisible();
    await expect(cell(row, 'Triggered by').locator(CLOCK)).toHaveCount(0);
    await expect(page.getByText('Export invoices as CSV from the billing page').first()).toBeVisible();

    await page.goto(`${PROJECT}/runs/60`);
    const main = page.getByRole('main');
    await expect(main.getByText('Export invoices as CSV from the billing page').first()).toBeVisible();
    await expect(main.getByText(OWNER).first()).toBeVisible();
    await expect(main.getByText('Schedule ·')).toHaveCount(0);
  });

  test('TC-39.1: a run keeps the name its spawner had when it started, in the list', async ({ page }) => {
    await openRuns(page);
    await searchRun(page, 175);
    await expect(runRow(page, 175, 'Spawned by Weekly report')).toBeVisible();
  });

  test('TC-39.2: a run keeps that name on its page', async ({ page }) => {
    await page.goto(`${PROJECT}/runs/175`);
    const main = page.getByRole('main');
    await expect(main.getByText('Spawned by', { exact: true }).first()).toBeVisible();
    await expect(main.getByText('Weekly report').first()).toBeVisible();
  });

  test('TC-39.3: renaming a spawner changes its row, not the name its past runs were spawned with', async ({
    page,
  }) => {
    await openSpawners(page);
    await page.getByRole('button', { name: 'Edit spawner Monday report' }).click();
    const pane = page.getByRole('complementary', { name: 'Edit spawner' });
    await pane.getByLabel('Name', { exact: true }).fill('Docs nightly');
    await pane.getByRole('button', { name: 'Save changes' }).click();
    await expect(page.getByRole('button', { name: 'Edit spawner Docs nightly' })).toBeVisible();
    await expect(page.getByRole('button', { name: 'Edit spawner Monday report' })).toHaveCount(0);

    await goToRuns(page);
    await searchRun(page, 176);
    await expect(runRow(page, 176, 'Spawned by Monday report')).toBeVisible();
    await expect(page.getByText('Spawned by Docs nightly')).toHaveCount(0);
  });
});

test('a run whose session is ending says so, shows the loading Transcript and opens no socket', async ({ page }) => {
  const sockets = await countWebSockets(page);
  await page.goto(runUrl(ENDING_RUN));

  // BR-30: the ending session shows the Transcript area (the end flush lands with the park), not the greyed scrollback.
  const area = page.getByRole('region', { name: 'Transcript' });
  await expect(area.getByText('Session ending…')).toBeVisible();
  await expect(
    area.getByText('The session is being saved. This page updates by itself when the session has ended.'),
  ).toBeVisible();
  await expect(area.getByText('Ending…', { exact: true })).toBeVisible();
  // The old copy promised a pause, which a Finish never does.
  await expect(page.getByText(/Pausing the run/)).toHaveCount(0);

  // There is no live terminal and no live-run actions.
  await expect(page.getByRole('group', { name: 'Claude Code terminal' })).toHaveCount(0);
  await expect(area.getByRole('button', { name: 'Resume' })).toHaveCount(0);
  await expect(area.getByRole('button', { name: 'Finish run' })).toHaveCount(0);
  expect(await sockets()).toBe(0);
});

test('a run whose agent crashed is paused with the reason and its exit code, and can be resumed', async ({ page }) => {
  await page.goto(runUrl(CRASHED_RUN));
  const header = runHeader(page);
  await expect(header.getByText('Paused', { exact: true })).toBeVisible();
  await expect(page.getByText('Paused: agent crashed (exit code 3)')).toBeVisible();
  await expect(page.getByText(/^Paused .*, the agent crashed\. Can be resumed for /)).toBeVisible();
  // The saved scrollback of the crashed session is shown read-only.
  await expect(page.getByRole('group', { name: 'Claude Code terminal' })).toContainText('Wrote 142 rows to export.csv');
  await expect(page.getByRole('button', { name: 'Finish', exact: true })).toBeVisible();

  await page.getByRole('button', { name: 'Resume' }).click();
  await expect(header.getByText('Queued', { exact: true })).toBeVisible();
  await expect(header.getByText('Running', { exact: true })).toBeVisible({ timeout: 15_000 });
});

test('a run whose pod was killed for memory is paused with that reason, not "waiting for your answer", and can be resumed', async ({
  page,
}) => {
  await page.goto(runUrl(KILLED_RUN));
  const header = runHeader(page);
  await expect(header.getByText('Paused', { exact: true })).toBeVisible();
  await expect(page.getByText('Paused: the pod was killed, most likely out of memory (exit code 137)')).toBeVisible();
  await expect(page.getByText(/^Paused .*, the pod stopped unexpectedly .*\. Can be resumed for /)).toBeVisible();
  await expect(page.getByText(/waiting for your answer/)).toHaveCount(0);
  await expect(page.getByRole('group', { name: 'Claude Code terminal' })).toContainText('Wrote 142 rows to export.csv');

  await page.getByRole('button', { name: 'Resume' }).click();
  await expect(header.getByText('Queued', { exact: true })).toBeVisible();
  await expect(header.getByText('Running', { exact: true })).toBeVisible({ timeout: 15_000 });
});

test('a Resume that found nothing kept shows why and leaves the run succeeded', async ({ page }) => {
  await page.goto(runUrl(RESUME_FAILED_RUN));
  await expect(runHeader(page).getByText('Succeeded', { exact: true })).toBeVisible();
  await expect(page.getByText('Resume failed: nothing was kept to resume from')).toBeVisible();
  // Nothing is kept, so Reopen session is disabled.
  await expect(page.getByRole('button', { name: 'Reopen session' })).toBeDisabled();
  await expect(page.getByRole('button', { name: 'Resume' })).toHaveCount(0);
});

test('a resumed run shows what the agent asked and what was lost, above a live terminal', async ({ page }) => {
  await page.goto(runUrl(RESUMED_RUN));
  await expect(
    page.getByText(
      'Resumed. The agent asked: Should quotes inside a field be doubled?. Background tasks and sub-agents that were running when it paused were stopped.',
    ),
  ).toBeVisible();
  await expect(page.getByRole('group', { name: 'Claude Code terminal' })).toBeVisible();
  await expect(
    page.getByRole('region', { name: 'Terminal' }).getByRole('button', { name: 'Finish run' }),
  ).toBeVisible();
});

test('a paused run says it paused after 5 min without activity; a live idle run warns of it', async ({ page }) => {
  await page.goto(runUrl(PAUSED_RUN));
  await expect(page.getByText(/^Paused .*, after 5 min without activity/)).toBeVisible();
  // The idle run's deadline is 14:16:00 on 2026-11-12 (src/mocks/dto): open it before the last-minute countdown.
  await page.clock.install({ time: new Date('2026-11-12T14:12:00.000Z') });
  await page.goto(runUrl(IDLE_RUN));
  await expect(page.getByText(/Pauses after 5 min without activity\./)).toBeVisible();
});

test('TC-13.1: the Needs you banner says a /reply comment on the ticket answers the agent', async ({ page }) => {
  await page.goto(runUrl(IDLE_RUN));
  await expect(page.getByText('Or comment /reply <your answer> on the issue or pull request.')).toBeVisible();
});

test('TC-13.2: the paused notice carries the /reply line and says it also resumes the run', async ({ page }) => {
  await page.goto(runUrl(PAUSED_RUN));
  await expect(
    page.getByText('Or comment /reply <your answer> on the issue or pull request: that also resumes the run.'),
  ).toBeVisible();
});

test('a run nobody resumed in time shows that its saved session was deleted, with no actions', async ({ page }) => {
  await page.goto(runUrl(EXPIRED_RUN));
  await expect(
    page.getByText(/^Nobody resumed this run within \d+ days?\. The saved session was deleted\./),
  ).toBeVisible();
  await expect(page.getByRole('button', { name: 'Resume' })).toHaveCount(0);
});

test('in a live run terminal Ctrl+C copies the selected text and sends nothing; with no selection it sends ETX', async ({
  context,
  page,
}) => {
  await context.grantPermissions(['clipboard-read', 'clipboard-write']);
  const frames = await recordTerminalFrames(page);
  await page.goto(runUrl(IDLE_RUN));
  const terminal = page.getByRole('group', { name: 'OpenCode terminal' });
  await expect(terminal).toContainText('agent-desk fake terminal');
  await terminal.click();

  // No selection: Ctrl+C is the interrupt, as before.
  await page.keyboard.press('Control+C');
  await expect.poll(frames).toEqual(['\x03']);

  // With a selection it copies and does not interrupt.
  await page.evaluate(() => navigator.clipboard.writeText('stale'));
  await terminal.locator('.xterm-screen').dblclick({ position: { x: 20, y: 8 } });
  await page.keyboard.press('Control+C');
  await expect.poll(() => page.evaluate(() => navigator.clipboard.readText())).not.toBe('stale');
  const copied = await page.evaluate(() => navigator.clipboard.readText());
  expect(copied.trim()).not.toBe('');
  await expect(terminal).toContainText(copied.trim());
  expect(await frames()).toEqual(['\x03']);
});

/** Makes the page's newest terminal socket deliver `text` as terminal output (needs recordTerminalFrames first). */
async function printInTerminal(page: Page, text: string): Promise<void> {
  await page.evaluate((t) => {
    const sockets = (window as unknown as { __sockets: WebSocket[] }).__sockets;
    const socket = sockets.at(-1);
    if (!socket) throw new Error('no terminal socket');
    const data = new TextEncoder().encode(t).buffer;
    socket.dispatchEvent(new MessageEvent('message', { data }));
  }, text);
}

// Claude Code turns on mouse reporting and copies a mouse selection itself by printing OSC 52 (set clipboard), which
// xterm ignores unless handled. The sequence is the one tmux forwards: ESC ] 52 ; <selection> ; <base64> BEL. Pod output is
// untrusted, so it only writes the clipboard within a moment of a mouse release that ended a press inside the terminal.
test('in a live run terminal an OSC 52 sequence sets the clipboard, decoded as UTF-8; the read query changes nothing', async ({
  context,
  page,
}) => {
  await context.grantPermissions(['clipboard-read', 'clipboard-write']);
  await recordTerminalFrames(page);
  await page.goto(runUrl(IDLE_RUN));
  const terminal = page.getByRole('group', { name: 'OpenCode terminal' });
  await expect(terminal).toContainText('agent-desk fake terminal');
  await page.evaluate(() => navigator.clipboard.writeText('stale'));

  const osc52 = (selection: string, payload: string) => `\x1b]52;${selection};${payload}\x07`;
  const base64 = (text: string) => Buffer.from(text, 'utf8').toString('base64');
  const readClipboard = () => page.evaluate(() => navigator.clipboard.readText());

  // The query is not answered and does not touch the clipboard.
  await printInTerminal(page, osc52('c', '?'));
  await printInTerminal(page, 'after the query');
  await expect(terminal).toContainText('after the query');
  expect(await readClipboard()).toBe('stale');

  // A real mouse press and release over the terminal (the end of a selection) is the gesture.
  const box = await terminal.boundingBox();
  if (!box) throw new Error('terminal has no box');
  await page.mouse.move(box.x + 30, box.y + 20);
  await page.mouse.down();
  await page.mouse.up();
  await printInTerminal(page, osc52('c', base64('copied by claude ✻ héllo')));
  await expect.poll(readClipboard).toBe('copied by claude ✻ héllo');
  // The sequence is consumed: it is not drawn on the screen.
  await expect(terminal).not.toContainText(']52');
});

test('in a live run terminal an OSC 52 sequence with no user gesture leaves the clipboard unchanged', async ({
  context,
  page,
}) => {
  await context.grantPermissions(['clipboard-read', 'clipboard-write']);
  await recordTerminalFrames(page);
  await page.goto(runUrl(IDLE_RUN));
  const terminal = page.getByRole('group', { name: 'OpenCode terminal' });
  await expect(terminal).toContainText('agent-desk fake terminal');
  await page.evaluate(() => navigator.clipboard.writeText('stale'));

  const payload = Buffer.from('injected by the pod', 'utf8').toString('base64');
  await printInTerminal(page, `\x1b]52;c;${payload}\x07`);
  await printInTerminal(page, 'after the sequence');
  await expect(terminal).toContainText('after the sequence');
  expect(await page.evaluate(() => navigator.clipboard.readText())).toBe('stale');
});

// OpenCode (an agent in the run terminal) draws a full-screen app on the alternate screen: it turns on every mouse
// reporting mode (?1000h ?1002h ?1003h ?1006h) and paints every cell with its own near-black background. The bytes are
// what tmux sends a client for it (captured from the real agent): the background arrives as palette colour 232.
const OPENCODE_SCREEN =
  '\x1b[?1049h\x1b[?1000h\x1b[?1002h\x1b[?1003h\x1b[?1006h\x1b[38;5;231m\x1b[48;5;232m\x1b[H\x1b[2J\x1b[Hselectable opencode text here';

/** Opens the idle run's terminal and makes it show OpenCode's screen. */
async function showOpenCodeScreen(page: Page) {
  const frames = await recordTerminalFrames(page);
  await page.goto(runUrl(IDLE_RUN));
  const terminal = page.getByRole('group', { name: 'OpenCode terminal' });
  await expect(terminal).toContainText('agent-desk fake terminal');
  await printInTerminal(page, OPENCODE_SCREEN);
  await expect(terminal).toContainText('selectable opencode text here');
  const box = await terminal.locator('.xterm-screen').boundingBox();
  if (!box) throw new Error('terminal has no screen');
  return { frames, terminal, box };
}

/** Drags across the first row of the terminal screen with `modifier` held (the gesture that selects while a program owns the mouse). */
async function dragAcrossFirstRow(page: Page, box: { x: number; y: number }, modifier: 'Alt' | 'Shift'): Promise<void> {
  await page.keyboard.down(modifier);
  await page.mouse.move(box.x + 2, box.y + 6);
  await page.mouse.down();
  await page.mouse.move(box.x + 150, box.y + 6, { steps: 5 });
  await page.mouse.up();
  await page.keyboard.up(modifier);
}

test('OpenCode owns the mouse: Shift-drag selects the screen text and Ctrl+C copies it instead of interrupting', async ({
  context,
  page,
}) => {
  await context.grantPermissions(['clipboard-read', 'clipboard-write']);
  const { frames, box } = await showOpenCodeScreen(page);
  await page.evaluate(() => navigator.clipboard.writeText('stale'));

  await dragAcrossFirstRow(page, box, 'Shift');
  await page.keyboard.press('Control+C');
  await expect.poll(() => page.evaluate(() => navigator.clipboard.readText())).toContain('selectable');
  expect(await frames()).not.toContain('\x03');
});

// On macOS xterm only lets Option-drag select while the program owns the mouse when macOptionClickForcesSelection is on;
// Shift-drag is not the gesture there. The mac platform is emulated, as xterm reads navigator.platform when it loads.
test('OpenCode owns the mouse on a Mac: Option-drag selects the screen text and Cmd+C copies it instead of sending it to the program', async ({
  context,
  page,
}) => {
  await context.grantPermissions(['clipboard-read', 'clipboard-write']);
  await page.addInitScript(() => Object.defineProperty(navigator, 'platform', { get: () => 'MacIntel' }));
  const { frames, box } = await showOpenCodeScreen(page);
  await page.evaluate(() => navigator.clipboard.writeText('stale'));

  await dragAcrossFirstRow(page, box, 'Alt');
  await page.keyboard.press('Meta+C');
  await expect.poll(() => page.evaluate(() => navigator.clipboard.readText())).toContain('selectable');
  // The drag was a selection, not mouse input for the program: it saw no press with Alt held.
  expect((await frames()).filter((f) => f.startsWith('\x1b[<8;'))).toEqual([]);
});

/** The RGB of the page pixel at (x, y): a 1x1 screenshot, decoded (one pixel's scanline is always its raw bytes). */
async function pixelAt(page: Page, x: number, y: number): Promise<string> {
  const png = await page.screenshot({ clip: { x, y, width: 1, height: 1 } });
  const idat: Buffer[] = [];
  for (let at = 8; at < png.length;) {
    const length = png.readUInt32BE(at);
    if (png.toString('latin1', at + 4, at + 8) === 'IDAT') idat.push(png.subarray(at + 8, at + 8 + length));
    at += 12 + length;
  }
  const raw = inflateSync(Buffer.concat(idat));
  return `rgb(${raw[1]}, ${raw[2]}, ${raw[3]})`;
}

test('OpenCode paints its own background: its cells show the terminal background of the dark theme, like the area around them', async ({
  page,
}) => {
  const { terminal, box } = await showOpenCodeScreen(page);
  const hostBackground = await terminal.evaluate((el) => getComputedStyle(el).backgroundColor);
  // The padding around the screen is the host's own background.
  expect(await pixelAt(page, box.x - 6, box.y + 60)).toBe(hostBackground);
  // A cell OpenCode painted (palette colour 232) is the same colour, so the screen has no darker box inside the pane.
  expect(await pixelAt(page, box.x + box.width / 2, box.y + 60)).toBe(hostBackground);

  // Only that colour changes: OpenCode's panel colour (palette 235, #262626) keeps xterm's own value. The whole screen is erased
  // with the colour (ESC[2J paints with the current background), so the sampled pixel does not depend on the row height of the font.
  await printInTerminal(page, '\x1b[48;5;235m\x1b[2J');
  await expect.poll(() => pixelAt(page, box.x + 6, box.y + 26)).toBe('rgb(38, 38, 38)');
  // The entries before it stay empty too, so they keep xterm's own colours rather than drawing black (231 is white).
  await printInTerminal(page, '\x1b[48;5;231m\x1b[2J');
  await expect.poll(() => pixelAt(page, box.x + 6, box.y + 26)).toBe('rgb(255, 255, 255)');
});

/** The run detail Usage section (ADR-0111, BR-2 to BR-6, BR-11, BR-15, BR-17). */
const panel = (page: Page) => page.getByRole('complementary', { name: 'Run context' });

const openDetail = async (page: Page, run: number): Promise<void> => {
  await page.goto(`/o/${ORG}/p/${INVOICER_API}/runs/${run}`);
  // At phone width the run context sits behind the Details view of the Terminal / Details switch.
  const details = page.getByRole('radiogroup', { name: 'Run view switch' }).getByRole('radio', { name: 'Details' });
  await expect(panel(page).or(details)).toBeVisible();
  if (await details.isVisible()) await details.click();
  await expect(panel(page)).toBeVisible();
};

const usageSection = (page: Page) =>
  panel(page)
    .locator('section')
    .filter({ has: page.getByText('Usage', { exact: true }) });
/** The Usage header's own toggle and the Models sub-header's. */
const usageToggle = (page: Page, name: 'Hide' | 'Show') =>
  usageSection(page).getByRole('button', { name: `${name} Usage`, exact: true });
const modelsToggle = (page: Page, name: 'Hide' | 'Show') =>
  usageSection(page).getByRole('button', { name: `${name} Models`, exact: true });
const modelsTable = (page: Page) => usageSection(page).getByRole('table', { name: 'Usage by model' });

/** The value shown next to a label in the split list. */
async function rowValue(page: Page, label: string): Promise<string> {
  const row = usageSection(page)
    .locator('dl > div')
    .filter({ has: page.getByText(label, { exact: true }) });
  return ((await row.locator('dd').first().textContent()) ?? '').trim();
}
const count = (text: string): number => Number(text.replace(/,/g, ''));
const SPLIT = ['Input (uncached)', 'Cache read', 'Cache write', 'Output'];

async function expectSplitAddsUp(page: Page): Promise<void> {
  const parts = await Promise.all(SPLIT.map((l) => rowValue(page, l)));
  for (const p of parts) expect(p).toMatch(/^\d{1,3}(,\d{3})*$/);
  const head = usageSection(page).locator('dl > div').first();
  const total = count(((await head.locator('dd').first().textContent()) ?? '').trim());
  expect(parts.map(count).reduce((a, b) => a + b, 0)).toBe(total);
}

/** The info icon beside Est. cost, and the tooltip it opens. */
const costInfo = (page: Page) => usageSection(page).getByRole('button', { name: 'About estimated cost' });
const costTip = (page: Page) => usageSection(page).getByRole('tooltip');

const NOTE =
  'Estimate at public API rates, whatever credential the run used. Costs are fixed when recorded, so later price changes do not change them.';
const PARTIAL = 'Some usage is missing or had no price when recorded, so tokens or cost may be low.';

/** Collapsed Usage section: the header and a "Show" button stay, every other part of the body is hidden. */
async function expectOnlyHeaderStays(page: Page): Promise<void> {
  const section = usageSection(page);
  await expect(section.getByText('Usage', { exact: true })).toBeVisible();
  await expect(usageToggle(page, 'Show')).toBeVisible();
  const parts = [
    'Total tokens',
    'all tokens processed',
    ...SPLIT,
    'of which reasoning',
    'Est. cost',
    'Models',
    NOTE,
    PARTIAL,
  ];
  for (const text of parts) {
    await expect(section.getByText(text).filter({ visible: true }), text).toHaveCount(0);
  }
  await expect(section.locator('dl')).toBeHidden();
  await expect(modelsTable(page)).toBeHidden();
}

test.describe('run detail Usage section', () => {
  test('TC-2.1: the Usage section shows the headline, four exact split rows adding up to the total, and Est. cost', async ({
    page,
  }) => {
    await openDetail(page, USAGE_RUNS.oneModel);
    const section = usageSection(page);
    await expect(section.getByText('Total tokens')).toBeVisible();
    await expect(section.getByText('all tokens processed')).toBeVisible();
    for (const label of [...SPLIT, 'Est. cost'])
      await expect(section.getByText(label, { exact: true }).first()).toBeVisible();
    expect(await rowValue(page, 'Input (uncached)')).toBe('12,000');
    expect(await rowValue(page, 'Cache read')).toBe('30,000');
    expect(await rowValue(page, 'Cache write')).toBe('1,213');
    expect(await rowValue(page, 'Output')).toBe('5,000');
    await expectSplitAddsUp(page);
    expect(await rowValue(page, 'Est. cost')).toBe('~$0.42');
  });

  test('TC-2.2: of which reasoning shows under Output only when reported and is not added to the split', async ({
    page,
  }) => {
    await openDetail(page, USAGE_RUNS.reasoning);
    const output = usageSection(page)
      .locator('dl > div')
      .filter({ has: page.getByText('Output', { exact: true }) });
    await expect(output.getByText('of which reasoning')).toBeVisible();
    await expect(output.getByText('300', { exact: true })).toBeVisible();
    await expectSplitAddsUp(page);
    await openDetail(page, USAGE_RUNS.oneModel);
    await expect(usageSection(page).getByText('Total tokens')).toBeVisible();
    await expect(usageSection(page).getByText('of which reasoning')).toHaveCount(0);
  });

  test('TC-2.3: Hide and Show collapse the Usage section, and a reload starts open', async ({ page }) => {
    await openDetail(page, USAGE_RUNS.oneModel);
    const section = usageSection(page);
    await expect(usageToggle(page, 'Hide')).toHaveAttribute('aria-expanded', 'true');
    await expect(section.getByText('Total tokens')).toBeVisible();

    await usageToggle(page, 'Hide').click();
    const show = usageToggle(page, 'Show');
    await expect(show).toHaveAttribute('aria-expanded', 'false');
    await expect(section.getByText('Usage', { exact: true })).toBeVisible();
    for (const text of ['Total tokens', 'Est. cost', 'Models']) {
      await expect(section.getByText(text).first()).toBeHidden();
    }
    await expect(modelsTable(page)).toBeHidden();
    await expectOnlyHeaderStays(page);

    await show.click();
    await expect(usageToggle(page, 'Hide')).toHaveAttribute('aria-expanded', 'true');
    await expect(section.getByText('Total tokens')).toBeVisible();

    await usageToggle(page, 'Hide').click();
    await expect(usageToggle(page, 'Show')).toBeVisible();
    await page.reload();
    await expect(usageToggle(page, 'Hide')).toHaveAttribute('aria-expanded', 'true');
    await expect(usageSection(page).getByText('Total tokens')).toBeVisible();

    // The same holds for the parts the first run does not have: the partial note, an unpriced model row, reasoning.
    for (const number of [USAGE_RUNS.unpriced, USAGE_RUNS.reasoning]) {
      await openDetail(page, number);
      await expect(usageSection(page).getByText('Total tokens')).toBeVisible();
      await usageToggle(page, 'Hide').click();
      await expect(usageToggle(page, 'Show')).toHaveAttribute('aria-expanded', 'false');
      await expectOnlyHeaderStays(page);
    }
  });

  // #730: every side panel section collapses, the Usage section of a run with no usage included.
  test('TC-2.4: the Usage section of a run with no usage collapses and expands like the others', async ({ page }) => {
    await openDetail(page, USAGE_RUNS.noUsage);
    const note = usageSection(page).getByText('No usage data for this run.');
    await expect(note).toBeVisible();
    await usageToggle(page, 'Hide').click();
    await expect(note).toBeHidden();
    await usageToggle(page, 'Show').click();
    await expect(note).toBeVisible();
  });

  test('TC-3.1: a one-model run has a Models table with one row of name, tokens and cost', async ({ page }) => {
    await openDetail(page, USAGE_RUNS.oneModel);
    const table = modelsTable(page);
    await expect(table.getByRole('columnheader')).toHaveText(['Model', 'Tokens', 'Est. cost']);
    await expect(usageSection(page).getByText('Models', { exact: true })).toBeVisible();
    const rows = table.locator('tbody tr');
    await expect(rows).toHaveCount(1);
    await expect(rows.first().locator('th, td')).toHaveText(['model-a', '48,213', '~$0.42']);
  });

  test('TC-3.2: a two-model run has two rows, the one with more tokens first', async ({ page }) => {
    await openDetail(page, USAGE_RUNS.twoModel);
    const rows = modelsTable(page).locator('tbody tr');
    await expect(rows).toHaveCount(2);
    await expect(rows.nth(0).locator('th, td')).toHaveText(['model-a', '40,000', '~$0.30']);
    await expect(rows.nth(1).locator('th, td')).toHaveText(['model-b', '14,500', '~$0.10']);
  });

  test('TC-3.3: Hide and Show on the Models sub-header only touch the table, and a reload shows it', async ({
    page,
  }) => {
    await openDetail(page, USAGE_RUNS.twoModel);
    const section = usageSection(page);
    await modelsToggle(page, 'Hide').click();
    await expect(modelsTable(page)).toBeHidden();
    await expect(modelsToggle(page, 'Show')).toHaveAttribute('aria-expanded', 'false');
    await expect(modelsToggle(page, 'Show')).toHaveText('Show');
    for (const text of ['Total tokens', 'Input (uncached)', 'Est. cost']) {
      await expect(section.getByText(text).first()).toBeVisible();
    }

    await modelsToggle(page, 'Show').click();
    await expect(modelsTable(page)).toBeVisible();
    await expect(modelsToggle(page, 'Hide')).toHaveAttribute('aria-expanded', 'true');

    await modelsToggle(page, 'Hide').click();
    await expect(modelsTable(page)).toBeHidden();
    await page.reload();
    await expect(modelsTable(page)).toBeVisible();
  });

  test('TC-4.2: costs start with ~ and one note shows once, ending with the provider bill sentence', async ({
    page,
  }) => {
    await openDetail(page, USAGE_RUNS.twoModel);
    const section = usageSection(page);
    expect(await rowValue(page, 'Est. cost')).toBe('~$0.40');
    await expect(modelsTable(page).locator('tbody tr td:last-child')).toHaveText(['~$0.30', '~$0.10']);
    await expect(section.getByText(/Prices as of/)).toHaveCount(0);
    await costInfo(page).hover();
    const full = `${NOTE} Prices as of 21 Nov 2026. Your provider bill may differ.`;
    await expect(section.getByRole('tooltip')).toHaveText(full);
    await expect(section.getByText(full, { exact: true })).toHaveCount(1);
    await expect(section.getByText('Your provider bill may differ.')).toHaveCount(1);
    await expect(section.getByText(/Prices as of/)).toHaveCount(1);
  });

  test('cost tooltip: hidden by default, opens on hover and on keyboard focus, and Escape closes it', async ({
    page,
  }) => {
    await openDetail(page, USAGE_RUNS.oneModel);
    await expect(costInfo(page)).toBeVisible();
    await expect(costTip(page)).toHaveCount(0);

    await costInfo(page).hover();
    await expect(costTip(page)).toContainText('Estimate at public API rates');
    await page.mouse.move(0, 0);
    await expect(costTip(page)).toHaveCount(0);

    await costInfo(page).focus();
    await expect(costTip(page)).toBeVisible();
    await expect(costInfo(page)).toHaveAttribute('aria-describedby', (await costTip(page).getAttribute('id')) ?? '');
    await page.keyboard.press('Escape');
    await expect(costTip(page)).toHaveCount(0);
  });

  test('cost tooltip: the info trigger has a touch target of at least 24px', async ({ page }) => {
    await openDetail(page, USAGE_RUNS.oneModel);
    const box = await costInfo(page).boundingBox();
    expect(box).not.toBeNull();
    if (!box) return;
    expect(box.width).toBeGreaterThanOrEqual(24);
    expect(box.height).toBeGreaterThanOrEqual(24);
  });

  for (const [name, width] of [
    ['desktop panel width', 1024],
    ['390px phone width', 390],
  ] as const) {
    test(`cost tooltip: stays inside the Usage panel at ${name}`, async ({ page }) => {
      await page.setViewportSize({ width, height: 800 });
      await openDetail(page, USAGE_RUNS.mixedPriceDates);
      await costInfo(page).hover();
      await expect(costTip(page)).toBeVisible();
      const tip = await costTip(page).boundingBox();
      const box = await panel(page).boundingBox();
      expect(tip).not.toBeNull();
      expect(box).not.toBeNull();
      if (!tip || !box) return;
      expect(tip.x).toBeGreaterThanOrEqual(box.x);
      expect(tip.x + tip.width).toBeLessThanOrEqual(box.x + box.width);
      expect(tip.y).toBeGreaterThanOrEqual(box.y);
    });
  }

  test('cost tooltip: is not cut off at the top when the scrolled panel puts the row near its top edge', async ({
    page,
  }) => {
    await page.setViewportSize({ width: 1024, height: 420 });
    await openDetail(page, USAGE_RUNS.mixedPriceDates);
    const info = costInfo(page);
    await info.scrollIntoViewIfNeeded();
    // Scroll the panel so the icon sits as close to the top edge as the content allows.
    await info.evaluate((icon) => {
      let scroller: HTMLElement | null = icon.parentElement;
      while (scroller && scroller.scrollHeight <= scroller.clientHeight) scroller = scroller.parentElement;
      if (!scroller) return;
      scroller.scrollTop += icon.getBoundingClientRect().top - scroller.getBoundingClientRect().top - 4;
    });
    await info.hover();
    await expect(costTip(page)).toBeVisible();
    const tip = await costTip(page).boundingBox();
    const box = await panel(page).boundingBox();
    const icon = await info.boundingBox();
    expect(tip).not.toBeNull();
    expect(box).not.toBeNull();
    expect(icon).not.toBeNull();
    if (!tip || !box || !icon) return;
    expect(tip.y).toBeGreaterThanOrEqual(box.y);
    expect(tip.y).toBeGreaterThanOrEqual(icon.y + icon.height);
  });

  test.describe('touch', () => {
    test.use({ hasTouch: true });

    test('cost tooltip: a tap opens it, a tap outside closes it, and a second tap on the icon closes it', async ({
      page,
    }) => {
      await openDetail(page, USAGE_RUNS.oneModel);
      await costInfo(page).tap();
      await expect(costTip(page)).toBeVisible();
      await usageSection(page).getByText('Total tokens').tap();
      await expect(costTip(page)).toHaveCount(0);

      await costInfo(page).tap();
      await expect(costTip(page)).toBeVisible();
      await costInfo(page).tap();
      await expect(costTip(page)).toHaveCount(0);
    });

    test('cost tooltip: a tap-opened tooltip stays open when the mouse pointer leaves, and a tap outside still closes it', async ({
      page,
    }) => {
      await openDetail(page, USAGE_RUNS.oneModel);
      await costInfo(page).tap();
      await expect(costTip(page)).toBeVisible();

      await costInfo(page).hover();
      await page.mouse.move(0, 0);
      await expect(costTip(page)).toBeVisible();

      await usageSection(page).getByText('Total tokens').tap();
      await expect(costTip(page)).toHaveCount(0);
    });
  });

  test('TC-5.2: a run with no recorded usage reads No usage data and shows no numbers, cost, note or Models', async ({
    page,
  }) => {
    await openDetail(page, USAGE_RUNS.noUsage);
    const section = usageSection(page);
    await expect(section.getByText('No usage data for this run.')).toBeVisible();
    await expect(section).not.toContainText(/\$|\b0\b|Models|Estimate at public API|Total tokens/);
    await expect(section.getByRole('table')).toHaveCount(0);
  });

  test('TC-5.3: an all-zero priced run shows 0 with ~$0.00 in the list and zeros with the price date in the detail', async ({
    page,
  }) => {
    await page.goto(`/o/${ORG}/p/${INVOICER_API}/runs`);
    // The list holds more runs than one page of 20, and this run is on the second.
    await page.getByRole('navigation', { name: 'Pagination' }).getByRole('button', { name: 'Next' }).click();
    const link = page.getByRole('link', { name: new RegExp(`^Run ${USAGE_RUNS.zeroUsage}\\b`) });
    await expect(link).toBeVisible();
    const heads = await page.getByRole('columnheader').allTextContents();
    const col = heads.findIndex((h) => h.trim() === 'Usage');
    expect(col).toBeGreaterThanOrEqual(0);
    const row = page.getByRole('row').filter({ has: link });
    const cell = row.getByRole('cell').nth(col);
    await expect(cell).toBeVisible();
    expect(await cell.evaluate((el) => el.firstChild?.textContent ?? '')).toBe('0 · ~$0.00');

    await link.click();
    await expect(panel(page)).toBeVisible();
    for (const l of SPLIT) expect(await rowValue(page, l)).toBe('0');
    expect(await rowValue(page, 'Est. cost')).toBe('~$0.00');
    // The price date is part of the estimated-cost tooltip, which opens on hover.
    await costInfo(page).hover();
    await expect(costTip(page)).toContainText(/Prices as of 21 Nov 2026\./);
  });

  test('TC-6.1: an unpriced model shows a dash and a hover title, the total reads at least, and the partial note shows', async ({
    page,
  }) => {
    await openDetail(page, USAGE_RUNS.unpriced);
    const section = usageSection(page);
    const rows = modelsTable(page).locator('tbody tr');
    await expect(rows).toHaveCount(2);
    const unpriced = rows.filter({ hasText: 'model-b' });
    await expect(unpriced.locator('td').first()).toHaveText('12,960');
    const cost = unpriced.locator('td').last();
    await expect(cost).toHaveText('—');
    await cost.getByText('—').hover();
    await expect(cost.getByTitle('No price when this was recorded')).toBeVisible();
    expect(await rowValue(page, 'Est. cost')).toMatch(/^at least\s*~\$0\.42$/);
    await expect(section.getByText(PARTIAL)).toBeVisible();
    // The partial warning is not part of the tooltip: it shows with the tooltip closed and open.
    await expect(section.getByRole('tooltip')).toHaveCount(0);
    await costInfo(page).hover();
    await expect(section.getByRole('tooltip')).toContainText('Estimate at public API rates');
    await expect(section.getByRole('tooltip')).not.toContainText(PARTIAL);
    await expect(section.getByText(PARTIAL)).toBeVisible();
  });

  test('TC-6.2: when no model is priced the cost is a dash, tokens still show, the partial note shows and no price date', async ({
    page,
  }) => {
    await openDetail(page, USAGE_RUNS.nonePriced);
    const section = usageSection(page);
    expect(await rowValue(page, 'Est. cost')).toBe('—');
    await expectSplitAddsUp(page);
    const modelRows = modelsTable(page).locator('tbody tr');
    const modelCount = await modelRows.count();
    expect(modelCount).toBeGreaterThan(0);
    for (let i = 0; i < modelCount; i++) {
      await expect(modelRows.nth(i).locator('td').last()).toHaveText('—');
    }
    await expect(modelRows.first().locator('td').first()).toHaveText('12,840');
    await expect(section.getByText(PARTIAL)).toBeVisible();
    await expect(section.getByText(/Prices as of/)).toHaveCount(0);
  });

  test('TC-11.1: a run with no cache tokens shows 0 for Cache read and Cache write and a ~ cost', async ({ page }) => {
    await openDetail(page, USAGE_RUNS.noCache);
    expect(await rowValue(page, 'Cache read')).toBe('0');
    expect(await rowValue(page, 'Cache write')).toBe('0');
    expect(await rowValue(page, 'Est. cost')).toBe('~$0.06');
  });

  test('TC-11.2: with tokens in all four buckets the split rows add up to the total', async ({ page }) => {
    await openDetail(page, USAGE_RUNS.oneModel);
    for (const l of SPLIT) expect(count(await rowValue(page, l))).toBeGreaterThan(0);
    await expectSplitAddsUp(page);
  });

  test('TC-15.1: a run that hit the call cap reads at least with the cost and shows the partial note', async ({
    page,
  }) => {
    await openDetail(page, USAGE_RUNS.capPartial);
    expect(await rowValue(page, 'Est. cost')).toMatch(/^at least\s*~\$0\.42$/);
    await expect(usageSection(page).getByText(PARTIAL)).toBeVisible();
  });

  test('TC-17.1: a 128-character model name is one ellipsised line with the full name in its title', async ({
    page,
  }) => {
    await openDetail(page, USAGE_RUNS.longModelName);
    const name = 'Ab0._:/@-'.repeat(15).slice(0, 128);
    expect(name).toHaveLength(128);
    const head = modelsTable(page).locator('tbody th').first();
    await head.hover();
    await expect(head).toHaveAttribute('title', name);
    await expect(head).toHaveText(name);
    await expect(head).toHaveCSS('text-overflow', 'ellipsis');
    expect(await head.evaluate((el) => el.scrollWidth > el.clientWidth)).toBe(true);
    expect(await head.evaluate((el) => el.clientHeight < 40)).toBe(true);
  });

  test('TC-17.2: the side panel has no horizontal overflow with the long name, and the toggles work', async ({
    page,
  }) => {
    await openDetail(page, USAGE_RUNS.longModelName);
    const noOverflow = () => panel(page).evaluate((el) => el.scrollWidth <= el.clientWidth);
    expect(await noOverflow()).toBe(true);
    const cells = modelsTable(page).locator('tbody tr').first().locator('td');
    await expect(cells).toHaveText(['48,213', '~$0.42']);
    await modelsToggle(page, 'Hide').click();
    await expect(modelsTable(page)).toBeHidden();
    await modelsToggle(page, 'Show').click();
    await expect(modelsTable(page)).toBeVisible();
    await expect(cells).toHaveText(['48,213', '~$0.42']);
    expect(await noOverflow()).toBe(true);
  });
});

/*
 * The Runner fact and the setup-failed end note (runners spec BR-37, BR-46 and BR-50). The mock API serves no run that
 * names a runner, so each case patches the one run it opens, as it comes back from the mock API: the runner (linked,
 * deleted since, or none for a run from before the upgrade), the setup version, and for BR-50 a setup failure on a PR.
 * A run's fields are read from the mock as they are; only the ones named here change.
 */
const LINKED_RUNNER = { id: runnerIds.largeBuild, name: 'Large build', size: null };
const DELETED_RUNNER = { id: null, name: 'Old build box', size: null };
const PR_TICKET = {
  ref: '148',
  kind: 'pr',
  title: 'Export invoices as CSV',
  url: 'https://github.com/harbor-labs/invoicer-api/pull/148',
  labels: [],
};
/** A run that failed in its setup script, on a PR, before the agent started. */
const SETUP_FAILED = {
  status: 'failed',
  exitCode: 1,
  failureStage: 'setup',
  failureReason: 'The setup script exited with code 1',
  startedAt: null,
  costUsd: null,
  ticket: PR_TICKET,
};

/** Answers the detail of run `number` with the mock's own answer plus `patch`. Call before the first `page.goto`. */
async function patchRun(page: Page, number: number, patch: Record<string, unknown>): Promise<void> {
  await page.addInitScript(
    ([n, extra]) => {
      const original = window.fetch.bind(window);
      window.fetch = async (input, init) => {
        const res = await original(input, init);
        const req = input instanceof Request ? input : undefined;
        const method = (init?.method ?? req?.method ?? 'GET').toUpperCase();
        const url = new URL(req ? req.url : String(input), window.location.href);
        if (method !== 'GET' || !res.ok || !new RegExp(`^/api/projects/[^/]+/runs/${n}$`).test(url.pathname))
          return res;
        const body: unknown = await res.json();
        if (typeof body !== 'object' || body === null) return res;
        return new Response(JSON.stringify({ ...body, ...extra }), { status: res.status, headers: res.headers });
      };
    },
    [number, patch] as const,
  );
}

/** The value of a fact of the run's side panel ("Runner", "Setup"). */
const fact = (page: Page, term: string): Locator =>
  page.locator('dt', { hasText: new RegExp(`^${term}$`) }).locator('xpath=following-sibling::dd[1]');
const noFact = (page: Page, term: string): Locator => page.locator('dt', { hasText: new RegExp(`^${term}$`) });

/** A client-side navigation: the page and the mock store stay loaded. */
async function goClient(page: Page, path: string): Promise<void> {
  await page.evaluate((to) => {
    window.history.pushState({}, '', to);
    window.dispatchEvent(new PopStateEvent('popstate'));
  }, path);
  await expect(page).toHaveURL(new RegExp(`${path.replace(/[?.]/g, '\\$&')}$`));
}

const FINISHED_PR_RUN = 60;
const RUNNERS = `/o/${ORG}/p/${INVOICER_API}/desk/runners`;
const largeBuildScript = new RegExp(`/desk/runners\\?runner=${runnerIds.largeBuild}&tab=script$`);

test.describe('BR-37: the Runner fact on run detail', () => {
  test('BR-37: TC-37.1: the side panel shows "Large build, setup v2" as the Runner fact, with no Setup fact and no size', async ({
    page,
  }) => {
    await patchRun(page, FINISHED_PR_RUN, { runner: LINKED_RUNNER, setupScriptVersion: 2 });
    await page.goto(runUrl(FINISHED_PR_RUN));
    await expect(fact(page, 'Runner')).toHaveText(/^Large build, setup v2/);
    await expect(noFact(page, 'Setup')).toHaveCount(0);
    await expect(noFact(page, 'Size')).toHaveCount(0);
    await expect(page.getByText(/\d+ cores? · \d+ GB/)).toHaveCount(0);
  });

  test('BR-37: TC-37.2: clicking Large build in the Runner fact opens its Setup script tab', async ({ page }) => {
    await patchRun(page, FINISHED_PR_RUN, { runner: LINKED_RUNNER, setupScriptVersion: 2 });
    await page.goto(runUrl(FINISHED_PR_RUN));
    await fact(page, 'Runner').getByRole('link', { name: 'Large build' }).click();
    await expect(page).toHaveURL(largeBuildScript);
    await expect(page.getByRole('heading', { level: 2, name: 'Large build', exact: true })).toBeVisible();
    await expect(page.getByRole('tab', { name: 'Setup script' })).toHaveAttribute('aria-selected', 'true');
  });

  test('BR-37: TC-37.3: a run from before the upgrade has no Runner fact and its Setup fact reads "Version N"', async ({
    page,
  }) => {
    await patchRun(page, FINISHED_PR_RUN, { runner: null, setupScriptVersion: 3 });
    await page.goto(runUrl(FINISHED_PR_RUN));
    await expect(fact(page, 'Setup')).toHaveText(/^Version 3/);
    await expect(noFact(page, 'Runner')).toHaveCount(0);
  });
});

test.describe('BR-46: slot texts use the run own runner size, else the project count (runners spec)', () => {
  const idleNote = (slots: number) => `It holds one of your ${slots} slots. It pauses after 5 min without activity.`;

  /** Makes Large build the default through its General tab, in the app. */
  async function makeLargeBuildDefault(page: Page): Promise<void> {
    await goClient(page, `${RUNNERS}?runner=${runnerIds.largeBuild}`);
    await expect(page.getByRole('heading', { level: 2, name: 'Large build', exact: true })).toBeVisible();
    await page.getByRole('checkbox', { name: 'Use as the project default' }).check();
    await page.getByRole('button', { name: 'Save changes', exact: true }).click();
    await expect(page.getByText('Large build is now the default runner')).toBeVisible();
  }

  test('BR-46: TC-46.1: a run from before runners (no runner, no count) reads the project count, 4 slots', async ({
    page,
  }) => {
    await patchRun(page, IDLE_RUN, { runner: null });
    await page.goto(runUrl(IDLE_RUN));
    await expect(page.getByText(idleNote(4), { exact: true })).toBeVisible();
  });

  test('BR-46: TC-46.2: a run from before runners reads the project count, which follows the new default (2 slots)', async ({
    page,
  }) => {
    await patchRun(page, IDLE_RUN, { runner: null });
    await page.goto(runUrl(IDLE_RUN));
    await expect(page.getByText(idleNote(4), { exact: true })).toBeVisible();
    await makeLargeBuildDefault(page);
    await goClient(page, runUrl(IDLE_RUN));
    await expect(page.getByText(idleNote(2), { exact: true })).toBeVisible();
  });

  test('BR-46: TC-46.3: the idle run reads the Runs at once of its own runner (3), not the project default (4)', async ({
    page,
  }) => {
    await patchRun(page, IDLE_RUN, { runner: LINKED_RUNNER, runnerMaxConcurrentRuns: 3 });
    await page.goto(runUrl(IDLE_RUN));
    await expect(page.getByText(idleNote(3), { exact: true })).toBeVisible();
    await expect(page.getByText(idleNote(4), { exact: true })).toHaveCount(0);
  });
});

test.describe('BR-50: the setup-failed end note (runners spec)', () => {
  test('BR-50: TC-50.1: the note offers "Open runner Large build" and "Open PR #148", and the press opens the Setup script tab', async ({
    page,
  }) => {
    await patchRun(page, FINISHED_PR_RUN, { ...SETUP_FAILED, runner: LINKED_RUNNER, setupScriptVersion: 2 });
    await page.goto(runUrl(FINISHED_PR_RUN));
    await expect(page.getByText('Open PR #148')).toBeVisible();
    await page.getByText('Open runner Large build', { exact: true }).click();
    await expect(page).toHaveURL(largeBuildScript);
    await expect(page.getByRole('heading', { level: 2, name: 'Large build', exact: true })).toBeVisible();
    await expect(page.getByRole('tab', { name: 'Setup script' })).toHaveAttribute('aria-selected', 'true');
  });

  test('BR-50: TC-50.2: with the runner deleted the note keeps its text, offers only "Open PR #148", and the fact is plain text', async ({
    page,
  }) => {
    await patchRun(page, FINISHED_PR_RUN, { ...SETUP_FAILED, runner: DELETED_RUNNER, setupScriptVersion: 1 });
    await page.goto(runUrl(FINISHED_PR_RUN));
    await expect(page.getByText(/Setup failed after .*: the setup script exited with code 1/)).toBeVisible();
    await expect(page.getByText('Open PR #148')).toBeVisible();
    await expect(page.getByText(/Open runner/)).toHaveCount(0);
    await expect(page.getByText('Open Runners', { exact: true })).toHaveCount(0);
    await expect(fact(page, 'Runner')).toContainText('Old build box');
    await expect(fact(page, 'Runner').getByRole('link')).toHaveCount(0);
  });

  test('BR-50: TC-50.3: a run from before the upgrade offers "Open Runners", which opens Default on its Setup script tab', async ({
    page,
  }) => {
    await patchRun(page, FINISHED_PR_RUN, { ...SETUP_FAILED, runner: null, setupScriptVersion: 1 });
    await page.goto(runUrl(FINISHED_PR_RUN));
    await expect(page.getByText('Open PR #148')).toBeVisible();
    await page.getByText('Open Runners', { exact: true }).click();
    await expect(page).toHaveURL(new RegExp(`/desk/runners\\?tab=script$`));
    await expect(page.getByRole('heading', { level: 2, name: 'Default', exact: true })).toBeVisible();
    await expect(page.getByRole('tab', { name: 'Setup script' })).toHaveAttribute('aria-selected', 'true');
  });
});
