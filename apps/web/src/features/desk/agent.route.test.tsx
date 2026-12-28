import { RUNS_IN_PROGRESS_PROBLEM_TYPE } from '@agentdesk/contracts';
import { act, fireEvent, screen, waitFor, within } from '@testing-library/react';
import { http, HttpResponse } from 'msw';
import { afterEach, describe, expect, it } from 'vitest';
import { tenantAccessFixtures } from '@/mocks/dto/access';
import { projectConnectionItems } from '@/mocks/dto/connections';
import { ids } from '@/mocks/dto/ids';
import { clearProjectSide } from '@/mocks/msw/connections';
import { problemResponse, routeHandler } from '@/mocks/msw/http';
import { resourcesScenarioHandlers } from '@/mocks/msw/resourcesScenarios';
import { defaultTriggerState, mockDb } from '@/mocks/msw/db';
import { applyProjectSpace, type ProjectSpaceRole } from '@/mocks/msw/projectSpaceScenarios';
import { server } from '@/mocks/msw/node';
import { scenarios } from '@/mocks/msw/scenarios';
import { renderRoute } from '@/test/renderRoute';

const projectId = ids.project.invoicerApi;
const agentPage = `/o/alice/p/${projectId}/desk/agent`;
const deskPage = `/o/alice/p/${projectId}/desk`;
const projectPath = `/api/projects/${projectId}`;

interface Sent {
  method: string;
  path: string;
  body: unknown;
}

let stopCapture: (() => void) | undefined;
afterEach(() => {
  stopCapture?.();
  stopCapture = undefined;
});

/** Records the writes (method, pathname, JSON body) the app sends, in order. */
function captureWrites() {
  const sent: Sent[] = [];
  const listener = ({ request }: { request: Request }) => {
    if (request.method === 'GET') return;
    const path = new URL(request.url).pathname;
    const entry: Sent = { method: request.method, path, body: undefined };
    sent.push(entry);
    void request
      .clone()
      .text()
      .then((t) => {
        entry.body = t === '' ? undefined : (JSON.parse(t) as unknown);
      });
  };
  server.events.on('request:start', listener);
  stopCapture = () => server.events.removeListener('request:start', listener);
  return sent;
}

const projectRow = () => {
  const row = mockDb.state.projects.find((p) => p.id === projectId);
  if (!row) throw new Error('project not in the mock store');
  return row;
};

const menuLink = (name: string) =>
  within(screen.getByRole('navigation', { name: 'Project menu' })).getByRole('link', { name });

const PATH_OF = { Limits: 'limits', Sources: 'sources', Advance: 'advance' } as const;

/** Opens the named destination by its address; the page marks it in the menu once it is shown. */
async function openPage(destination: 'Limits' | 'Sources' | 'Advance' = 'Limits') {
  const rendered = await renderRoute(`${deskPage}/${PATH_OF[destination]}`);
  expect(await screen.findByRole('heading', { level: 1, name: destination })).toBeInTheDocument();
  await waitFor(() => expect(menuLink(destination)).toHaveAttribute('aria-current', 'page'));
  return rendered;
}

type User = Awaited<ReturnType<typeof openPage>>['user'];
const card = (name: 'New runs' | 'Live runs' | 'Saved sessions' | 'Capacity') => screen.getByRole('region', { name });
const editCard = async (user: User, name: 'new runs' | 'live runs' | 'saved sessions') => {
  await user.click(screen.getByRole('button', { name: `Edit ${name}` }));
  return within(screen.getByRole('complementary', { name: `Edit ${name}` }));
};
const save = () => screen.getByRole('button', { name: 'Save limits' });
/** The save was one PATCH with exactly this body. */
const saved = async (sent: Sent[], body: Record<string, unknown>) => {
  await waitFor(() => expect(sent.length).toBeGreaterThan(0));
  expect((await screen.findAllByText('Limits saved')).length).toBeGreaterThan(0);
  await waitFor(() => expect(screen.queryByRole('complementary')).toBeNull());
  await waitFor(() => expect(sent.every((s) => s.body !== undefined)).toBe(true));
  expect(sent).toEqual([{ method: 'PATCH', path: projectPath, body }]);
};
const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

describe('desk agent route', () => {
  it('shows the limits and the connection from the API', async () => {
    const { user } = await openPage();
    expect(card('New runs')).toHaveTextContent('At most 10');
    // Runs at once is derived from a runner's size, so it lives on that runner's General tab, never on Limits.
    expect(screen.queryByLabelText('Concurrent runs')).toBeNull();
    expect(screen.queryByRole('status', { name: 'Runs at once' })).toBeNull();
    await user.click(menuLink('Sources'));
    // The project reads its tickets from its own repository, so the Repository and the Board block both name it.
    const panel = await screen.findByRole('region', { name: 'Sources' });
    expect(await within(panel).findAllByText('harbor-labs/invoicer-api', { selector: '.mono' })).toHaveLength(2);
    expect(within(panel).getAllByText('Webhook')).toHaveLength(2);
  });

  it('shows the saved values on four cards, in words', async () => {
    await openPage();
    expect(screen.getAllByRole('heading', { level: 2 }).map((h) => h.textContent)).toEqual([
      'New runs',
      'Live runs',
      'Saved sessions',
      'Capacity',
    ]);
    expect(card('New runs')).toHaveTextContent('At most 10');
    expect(card('Live runs')).toHaveTextContent('24 hours, then the run is paused');
    expect(card('Live runs')).toHaveTextContent('5 minutes');
    expect(card('Live runs')).toHaveTextContent('Up to 5 times in a row');
    expect(card('Saved sessions')).toHaveTextContent('7 days');
    expect(card('Saved sessions')).toHaveTextContent('24 hours, at most 10 sessions');
    expect(screen.queryByRole('textbox')).toBeNull();
    expect(screen.queryByRole('button', { name: 'Save limits' })).toBeNull();
  });

  it('New runs: No limit sends 0 and reads back as words', async () => {
    const sent = captureWrites();
    const { user } = await openPage();
    const pane = await editCard(user, 'new runs');
    expect(save()).toBeDisabled();
    await user.click(pane.getByRole('radio', { name: 'No limit' }));
    await user.click(save());
    await saved(sent, { maxRunsPerTicket: 0 });
    expect(card('New runs')).toHaveTextContent('No limit');
    expect(screen.queryByRole('complementary')).toBeNull();
    expect(screen.getByRole('button', { name: 'Edit new runs' })).toHaveFocus();
  });

  it('Live runs: sends only the changed fields in one PATCH, in seconds', async () => {
    const sent = captureWrites();
    const { user } = await openPage();
    const pane = await editCard(user, 'live runs');
    const timeout = pane.getByLabelText('Run time limit');
    await user.clear(timeout);
    await user.type(timeout, '1.5');
    await user.click(pane.getByRole('radio', { name: /Keep going/ }));
    await user.click(pane.getByRole('switch', { name: 'Automatic resumes after a crash' }));
    await user.click(save());
    await saved(sent, { timeoutSeconds: 5400, autoRequeue: true, autoResumeMax: 0 });
    expect(card('Live runs')).toHaveTextContent('90 minutes, then a working run keeps going');
    expect(card('Live runs')).toHaveTextContent('A crashed run stays Paused until someone resumes it.');
  });

  it('Saved sessions: Off sends 0, and turning it on again fills the defaults', async () => {
    const sent = captureWrites();
    const { user } = await openPage();
    let pane = await editCard(user, 'saved sessions');
    await user.click(pane.getByRole('switch', { name: 'Keep succeeded sessions' }));
    await user.click(save());
    await saved(sent, { doneKeepSeconds: 0 });
    expect(card('Saved sessions')).toHaveTextContent("New succeeded runs can't be reopened.");

    sent.length = 0;
    pane = await editCard(user, 'saved sessions');
    await user.click(pane.getByRole('switch', { name: 'Keep succeeded sessions' }));
    expect(pane.getByLabelText('Keep for')).toHaveValue('24');
    expect(pane.getByLabelText('Keep for unit')).toHaveValue('hours');
    await user.click(save());
    await saved(sent, { doneKeepSeconds: 86400 });
  });

  it('two people editing different fields of a pane do not undo each other', async () => {
    const sent = captureWrites();
    const { user } = await openPage();
    const pane = await editCard(user, 'live runs');
    // Someone else changes the idle time while the pane is open.
    projectRow().idleEndSeconds = 90;
    const timeout = pane.getByLabelText('Run time limit');
    await user.clear(timeout);
    await user.type(timeout, '2');
    await user.click(save());
    await saved(sent, { timeoutSeconds: 7200 });
    expect(projectRow()).toMatchObject({ idleEndSeconds: 90, timeoutSeconds: 7200 });
    expect(card('Live runs')).toHaveTextContent('90 seconds');
  });

  it('a message shows at a wrong field after a short pause and goes away once the value is right', async () => {
    const { user } = await openPage();
    const pane = await editCard(user, 'live runs');
    const idle = pane.getByLabelText('Pause after no activity');
    await user.clear(idle);
    expect(save()).toBeDisabled();
    expect(await pane.findByText('Enter a time from 30 seconds to 10 minutes.', {}, { timeout: 3000 })).toBeVisible();
    expect(idle).toHaveAttribute('aria-invalid', 'true');
    await user.type(idle, '2');
    expect(pane.queryByText('Enter a time from 30 seconds to 10 minutes.')).toBeNull();
    expect(save()).toBeEnabled();
  });

  it('a message shows as soon as the person leaves a wrong field', async () => {
    const { user } = await openPage();
    const pane = await editCard(user, 'live runs');
    const timeout = pane.getByLabelText('Run time limit');
    await user.clear(timeout);
    await user.tab();
    expect(pane.getByText('Enter a time from 1 minute to 7 days.')).toBeInTheDocument();
  });

  it('typing the old value back turns Save limits off again', async () => {
    const { user } = await openPage();
    const pane = await editCard(user, 'live runs');
    const timeout = pane.getByLabelText('Run time limit');
    await user.clear(timeout);
    await user.type(timeout, '25');
    expect(save()).toBeEnabled();
    await user.clear(timeout);
    await user.type(timeout, '24');
    expect(save()).toBeDisabled();
  });

  it('a server refusal shows its message at the field and keeps what was typed', async () => {
    const { user } = await openPage();
    server.use(
      routeHandler('projects.update', async () =>
        problemResponse({
          status: 400,
          title: 'Validation failed',
          type: 'validation',
          errors: [{ pointer: '/timeoutSeconds', detail: 'The run time limit can be at most 7 days' }],
        }),
      ),
    );
    const pane = await editCard(user, 'live runs');
    const timeout = pane.getByLabelText('Run time limit');
    await user.clear(timeout);
    await user.type(timeout, '30');
    await user.click(save());
    expect(await pane.findByText('The run time limit can be at most 7 days')).toBeInTheDocument();
    expect(timeout).toHaveAttribute('aria-invalid', 'true');
    expect(timeout).toHaveValue('30');
    expect(pane.queryByRole('alert', { name: /Not saved/ })).toBeNull();
    expect(screen.queryByText('Not saved. Something went wrong. Try again.')).toBeNull();
    expect(screen.queryByText('Limits saved')).toBeNull();
  });

  it('any other failure shows the Not saved banner and keeps what was typed', async () => {
    const { user } = await openPage();
    scenarios.serverError('projects.update');
    const pane = await editCard(user, 'live runs');
    const timeout = pane.getByLabelText('Run time limit');
    await user.clear(timeout);
    await user.type(timeout, '30');
    await user.click(save());
    expect(await pane.findByText('Not saved. Something went wrong. Try again.')).toBeInTheDocument();
    expect(timeout).toHaveValue('30');
    expect(projectRow().timeoutSeconds).toBe(86400);
  });

  it('says Saving, turns the fields off and saves once on a double click', async () => {
    const sent = captureWrites();
    let release: () => void = () => undefined;
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    const { user } = await openPage();
    server.use(
      http.patch(projectPath, async () => {
        await gate;
        return undefined;
      }),
    );
    const pane = await editCard(user, 'new runs');
    const perTicket = pane.getByLabelText('Runs per ticket, number');
    await user.clear(perTicket);
    await user.type(perTicket, '4');
    const button = save();
    fireEvent.click(button);
    fireEvent.click(button);
    expect(await pane.findByRole('button', { name: 'Saving…' })).toHaveAttribute('aria-busy', 'true');
    expect(pane.getByLabelText('Runs per ticket, number')).toBeDisabled();
    release();
    expect(await screen.findByText('Limits saved')).toBeInTheDocument();
    expect(sent.filter((s) => s.method === 'PATCH')).toHaveLength(1);
  });

  /** Opens Live runs and changes the time limit, unsaved. */
  const dirtyLiveRuns = async (user: User) => {
    const pane = await editCard(user, 'live runs');
    const timeout = pane.getByLabelText('Run time limit');
    await user.clear(timeout);
    await user.type(timeout, '36');
  };

  it.each([
    ['Cancel', (user: User) => user.click(screen.getByRole('button', { name: 'Cancel' }))],
    ['x', (user: User) => user.click(screen.getByRole('button', { name: 'Close' }))],
    ['Escape', (user: User) => user.keyboard('{Escape}')],
    ["another card's Edit", (user: User) => user.click(screen.getByRole('button', { name: 'Edit new runs' }))],
    ['a menu item', (user: User) => user.click(menuLink('Runners'))],
    ['Sources', (user: User) => user.click(menuLink('Sources'))],
  ])('asks before dropping changes on %s', async (_, leave) => {
    const { user } = await openPage();
    await dirtyLiveRuns(user);
    await leave(user);
    const dialog = await screen.findByRole('dialog', { name: 'Discard changes?' });
    expect(dialog).toHaveTextContent('What you changed is not saved.');
    await user.click(within(dialog).getByRole('button', { name: 'Keep editing' }));
    expect(screen.queryByRole('dialog')).toBeNull();
    expect(screen.getByLabelText('Run time limit')).toHaveValue('36');

    await leave(user);
    await user.click(
      within(await screen.findByRole('dialog', { name: 'Discard changes?' })).getByRole('button', { name: 'Discard' }),
    );
    await waitFor(() => expect(screen.queryByRole('complementary', { name: 'Edit live runs' })).toBeNull());
    expect(projectRow().timeoutSeconds).toBe(86400);
  });

  it('a question answered through browser Back does not come back at the next change', async () => {
    const { user, router } = await openPage('Sources');
    await user.click(menuLink('Limits'));
    await screen.findByRole('heading', { level: 1, name: 'Limits' });
    await dirtyLiveRuns(user);
    await user.click(screen.getByRole('button', { name: 'Close' }));
    await screen.findByRole('dialog', { name: 'Discard changes?' });
    // Browser Back arrives while the question is open. The memory history of tests never blocks Back, so the same
    // navigation is pushed: it goes through the same blocker.
    await act(async () => router.history.push(`${deskPage}/sources`));
    await user.click(
      within(screen.getByRole('dialog', { name: 'Discard changes?' })).getByRole('button', { name: 'Discard' }),
    );
    expect(await screen.findByRole('heading', { level: 1, name: 'Sources' })).toBeInTheDocument();

    await user.click(menuLink('Limits'));
    await screen.findByRole('heading', { level: 1, name: 'Limits' });
    await dirtyLiveRuns(user);
    expect(screen.queryByRole('dialog')).toBeNull();
    expect(screen.getByLabelText('Run time limit')).toHaveValue('36');
  });

  it('Keep editing after browser Back answers the question that was already open too', async () => {
    const { user, router } = await openPage('Sources');
    await user.click(menuLink('Limits'));
    await screen.findByRole('heading', { level: 1, name: 'Limits' });
    await dirtyLiveRuns(user);
    await user.click(screen.getByRole('button', { name: 'Close' }));
    await screen.findByRole('dialog', { name: 'Discard changes?' });
    // Browser Back while the question is open, pushed as in the case above.
    await act(async () => router.history.push(`${deskPage}/sources`));
    await user.click(
      within(screen.getByRole('dialog', { name: 'Discard changes?' })).getByRole('button', { name: 'Keep editing' }),
    );
    expect(screen.queryByRole('dialog')).toBeNull();
    expect(screen.getByLabelText('Run time limit')).toHaveValue('36');
  });

  it('a saved value below the field range shows its message when the pane opens, until it is right', async () => {
    projectRow().doneKeepSeconds = 30;
    const { user } = await openPage();
    const pane = await editCard(user, 'saved sessions');
    expect(pane.getByText('Enter a time from 1 minute to 7 days.')).toBeInTheDocument();
    expect(pane.getByLabelText('Keep for')).toHaveAttribute('aria-invalid', 'true');
    expect(save()).toBeDisabled();
    await user.clear(pane.getByLabelText('Keep for'));
    await user.type(pane.getByLabelText('Keep for'), '2');
    expect(pane.queryByText('Enter a time from 1 minute to 7 days.')).toBeNull();
    expect(save()).toBeEnabled();
  });

  it('closes without asking when nothing changed, and the pane does not follow to another destination', async () => {
    const { user } = await openPage();
    await editCard(user, 'live runs');
    await user.click(menuLink('Sources'));
    expect(screen.queryByRole('dialog')).toBeNull();
    await user.click(menuLink('Limits'));
    expect(screen.queryByRole('complementary', { name: 'Edit live runs' })).toBeNull();
  });

  it.each([
    ['paused', 'Resume gives this run its old time limit again'],
    ['timed_out', "This run timed out before its agent started, so it can't be resumed"],
  ])('arriving from a %s run shows the note on Live runs and opens no pane', async (from, title) => {
    await renderRoute(`${deskPage}/limits?run=424&from=${from}`);
    expect(await screen.findByRole('heading', { level: 1, name: 'Limits' })).toBeInTheDocument();
    expect(card('Live runs')).toHaveTextContent(title);
    expect(screen.getByRole('link', { name: 'Back to the run' })).toHaveAttribute(
      'href',
      `/o/alice/p/${projectId}/runs/424`,
    );
    expect(screen.queryByRole('complementary')).toBeNull();
  });

  it.each(['run=424&from=other', 'run=abc&from=paused', 'run=0&from=paused', 'from=paused', 'run=424'])(
    'ignores bad arrival values (%s)',
    async (query) => {
      await renderRoute(`${deskPage}/limits?${query}`);
      expect(await screen.findByRole('heading', { level: 1, name: 'Limits' })).toBeInTheDocument();
      expect(screen.queryByRole('link', { name: 'Back to the run' })).toBeNull();
    },
  );

  it('platform total unset: the banner shows (TC-28.1)', async () => {
    server.use(...resourcesScenarioHandlers('resourcesUnsetTotal'));
    await openPage();
    expect(
      await screen.findByText('Platform capacity is not set. Runs wait until the operator sets it.'),
    ).toBeInTheDocument();
  });

  it('delete asks to confirm, removes the project and goes to the projects list', async () => {
    const { user, router } = await openPage('Advance');
    await user.click(screen.getByRole('button', { name: 'Delete project' }));
    const dialog = screen.getByRole('dialog', { name: 'Delete project' });
    // Cancel keeps the project.
    await user.click(within(dialog).getByRole('button', { name: 'Cancel' }));
    expect(screen.queryByRole('dialog')).toBeNull();
    expect(mockDb.state.projects.some((p) => p.id === projectId)).toBe(true);

    await user.click(screen.getByRole('button', { name: 'Delete project' }));
    await user.click(
      within(screen.getByRole('dialog', { name: 'Delete project' })).getByRole('button', { name: 'Delete project' }),
    );
    await waitFor(() => expect(router.state.location.pathname).toBe('/o/alice/projects'));
    expect(await screen.findByRole('heading', { level: 1, name: 'Projects' })).toBeInTheDocument();
    expect(mockDb.state.projects.some((p) => p.id === projectId)).toBe(false);
    expect(screen.queryByRole('link', { name: 'invoicer-api' })).toBeNull();
  });
});

describe('desk agent route: a delete that races a refetch', () => {
  it('never shows Not found when the project read answers 404 while the delete is landing', async () => {
    const { user, router, queryClient } = await openPage('Advance');
    let sawNotFound = false;
    const watch = new MutationObserver(() => {
      if (screen.queryByRole('heading', { name: 'Page not found' })) sawNotFound = true;
    });
    watch.observe(document.body, { childList: true, subtree: true });
    // The project is gone once the DELETE is answered. The delete then refreshes the list, and a refetch of the
    // project's detail starting in that gap (after the delete cancelled its own reads, before the page has left) answers 404.
    let deleted = false;
    const onResponse = ({ request }: { request: Request }) => {
      if (request.method === 'DELETE') deleted = true;
      else if (deleted && new URL(request.url).pathname === '/api/projects') {
        deleted = false;
        void queryClient.refetchQueries({ queryKey: ['org', 'alice', 'projects', projectId], exact: true });
      }
    };
    server.events.on('response:mocked', onResponse);
    stopCapture = () => {
      server.events.removeListener('response:mocked', onResponse);
      watch.disconnect();
    };

    await user.click(screen.getByRole('button', { name: 'Delete project' }));
    await user.click(
      within(screen.getByRole('dialog', { name: 'Delete project' })).getByRole('button', { name: 'Delete project' }),
    );
    await waitFor(() => expect(router.state.location.pathname).toBe('/o/alice/projects'));
    await screen.findByRole('heading', { level: 1, name: 'Projects' });
    expect(sawNotFound).toBe(false);
  });
});

describe('desk agent route: Check now', () => {
  const pollPath = `${projectPath}/connection/poll`;
  const checkNow = () => screen.getByRole('button', { name: /^Check(ing)?( now|…)?$/ });
  const hoursAgo = (h: number) => new Date(Date.now() - h * 3_600_000).toISOString();
  /** The board polls every 5 min and was last checked 3 hours ago; `polling` overrides the cursor. */
  function pollingProject(polling: Partial<ReturnType<typeof defaultTriggerState>['polling']> = {}) {
    Object.assign(projectRow(), { triggerMode: 'polling', pollIntervalSeconds: 300 });
    const state = defaultTriggerState();
    mockDb.state.triggers[projectId] = {
      ...state,
      polling: { ...state.polling, lastCheckedAt: hoursAgo(3), ...polling },
    };
  }

  it('a double click sends one poll of that side, shows Checking while it runs, then the new time', async () => {
    pollingProject();
    // A held poll, so the in-flight state can be seen; the test releases it, and it then moves Last checked.
    const asked: string[] = [];
    let release: () => void = () => undefined;
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    server.use(
      http.post(pollPath, async ({ request }) => {
        asked.push(new URL(request.url).search);
        await gate;
        const polling = mockDb.state.triggers[projectId]?.polling;
        if (polling) polling.lastCheckedAt = new Date().toISOString();
        return new HttpResponse(null, { status: 202 });
      }),
    );
    await openPage('Sources');
    expect(await screen.findByText('Last checked 3 hours ago')).toBeInTheDocument();
    const button = checkNow();
    fireEvent.click(button);
    fireEvent.click(button);
    // The query library publishes the pending state on the next timer tick; both clicks above landed before it.
    await act(() => sleep(0));
    expect(screen.getByRole('button', { name: 'Checking…' })).toBeDisabled();
    release();
    expect(await screen.findByText('Last checked just now')).toBeInTheDocument();
    await waitFor(() => expect(checkNow()).toBeEnabled());
    expect(asked).toEqual(['?side=board']);
  });

  it('Check now on the board sends its poll while the repository check is still running', async () => {
    pollingProject();
    Object.assign(projectRow(), { codeTriggerMode: 'polling' });
    const asked: string[] = [];
    let release: () => void = () => undefined;
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    server.use(
      http.post(pollPath, async ({ request }) => {
        asked.push(new URL(request.url).search);
        await gate;
        const polling = mockDb.state.triggers[projectId]?.polling;
        if (polling) polling.lastCheckedAt = new Date().toISOString();
        return new HttpResponse(null, { status: 202 });
      }),
    );
    const { user } = await openPage('Sources');
    // Repository comes first on the page, then Board.
    const [repository, board] = await screen.findAllByRole('button', { name: 'Check now' });
    if (!repository || !board) throw new Error('both sides poll, so both have Check now');
    await user.click(repository);
    await waitFor(() => expect(asked).toEqual(['?side=code']));
    await user.click(board);
    await waitFor(() => expect(asked).toEqual(['?side=code', '?side=board']));
    // Each side shows its own check running.
    expect(screen.getAllByRole('button', { name: 'Checking…' })).toHaveLength(2);
    release();
    await waitFor(() => expect(screen.getAllByRole('button', { name: 'Check now' })).toHaveLength(2));
  });

  it('a refused check shows the reason on the block and the button is usable again', async () => {
    pollingProject({ pausedReason: 'rate_limited' });
    const { user } = await openPage('Sources');
    await user.click(await screen.findByRole('button', { name: 'Check now' }));
    expect(await screen.findByRole('alert')).toHaveTextContent('Polling is paused: rate_limited');
    expect(checkNow()).toBeEnabled();
  });

  it('a server error shows a message and the button is usable again', async () => {
    pollingProject();
    const { user } = await openPage('Sources');
    scenarios.serverError('projects.pollNow');
    await user.click(await screen.findByRole('button', { name: 'Check now' }));
    expect(await screen.findByRole('alert')).toHaveTextContent('Could not start the check');
    expect(checkNow()).toBeEnabled();
  });
});

describe('desk agent route: Delete project gate (BR-21)', () => {
  const openAs = async (role: ProjectSpaceRole) => {
    const rendered = await renderRoute(`${deskPage}/limits`, {
      scenario: () => applyProjectSpace(mockDb, { role }),
    });
    expect(await screen.findByRole('heading', { level: 1, name: 'Limits' })).toBeInTheDocument();
    return rendered;
  };

  it('shows no Delete project control to an admin of this project only', async () => {
    await openAs('projectAdmin');
    expect(
      within(screen.getByRole('navigation', { name: 'Project menu' })).queryByRole('link', { name: 'Advance' }),
    ).not.toBeInTheDocument();
    expect(screen.queryByRole('button', { name: 'Delete project' })).not.toBeInTheDocument();
    expect(screen.queryByText('Advance')).not.toBeInTheDocument();
  });

  it.each(['owner', 'admin'] as const)('still shows Delete project to the %s', async (role) => {
    const { user } = await openAs(role);
    await user.click(menuLink('Advance'));
    expect(screen.getByRole('heading', { level: 1, name: 'Advance' })).toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'Delete project' })).toBeInTheDocument();
  });
});

describe('desk agent route: Limits is for project admins and owners only (#444)', () => {
  const COUNTS_RESERVED = /Counts what runs reserve, not what they use\./;
  const limitsPage = `${deskPage}/limits`;
  const usagePath = `/api/projects/${projectId}/resources`;

  const logGets = () => {
    const paths: string[] = [];
    const listener = ({ request }: { request: Request }) => {
      if (request.method === 'GET') paths.push(new URL(request.url).pathname);
    };
    server.events.on('request:start', listener);
    stopCapture = () => server.events.removeListener('request:start', listener);
    return paths;
  };

  const openAs = (role: ProjectSpaceRole, path = limitsPage) =>
    renderRoute(path, { scenario: () => applyProjectSpace(mockDb, { role }) });

  const asNoRole = () => server.use(routeHandler('me.access', async () => Response.json(tenantAccessFixtures.noRole)));

  it.each(['member', 'viewer'] as const)(
    '%s cannot open the Limits page by its address and no usage is requested (#444)',
    async (role) => {
      const gets = logGets();
      await openAs(role);
      expect(await screen.findByRole('heading', { name: "You don't have access" })).toBeInTheDocument();
      expect(screen.queryByRole('heading', { level: 1, name: 'Limits' })).toBeNull();
      expect(gets).not.toContain(usagePath);
    },
  );

  it.each(['member', 'viewer'] as const)('%s has no Limits link in the project menu (#444)', async (role) => {
    await openAs(role, `/o/alice/p/${projectId}/desk/runs`);
    const menu = await screen.findByRole('navigation', { name: 'Project menu' });
    expect(within(menu).queryByRole('link', { name: 'Limits' })).toBeNull();
  });

  it.each([
    ['member', agentPage],
    ['member', `${deskPage}/sources`],
    ['member', `${deskPage}/advance`],
    ['viewer', agentPage],
    ['viewer', `${deskPage}/sources`],
    ['viewer', `${deskPage}/advance`],
  ] as const)('%s cannot open %s', async (role, path) => {
    const gets = logGets();
    await openAs(role, path);
    expect(await screen.findByRole('heading', { name: "You don't have access" })).toBeInTheDocument();
    expect(screen.queryByRole('heading', { level: 1, name: 'Limits' })).toBeNull();
    expect(gets.filter((p) => p.includes('/agents'))).toEqual([]);
  });

  it('a user without project read gets the no-access state and no usage is requested', async () => {
    const gets = logGets();
    await renderRoute(limitsPage, { scenario: asNoRole });
    expect(await screen.findByRole('heading', { name: "You don't have access" })).toBeInTheDocument();
    expect(gets).not.toContain(usagePath);
  });

  it('usage is read for the project in the address only, and another project is not found', async () => {
    const gets = logGets();
    await openAs('admin');
    await screen.findByText(COUNTS_RESERVED);
    expect(gets.filter((p) => p.endsWith('/resources') && p.startsWith('/api/projects/'))).toEqual([usagePath]);
  });

  it('a project admin of one project gets nothing for another project', async () => {
    const gets = logGets();
    const other = ids.project.invoicerWeb;
    await openAs('projectAdmin', `/o/alice/p/${other}/desk/limits`);
    await waitFor(() => expect(screen.queryByRole('heading', { level: 1, name: 'Limits' })).toBeNull());
    expect(screen.queryByText(COUNTS_RESERVED)).toBeNull();
    expect(gets).not.toContain(`/api/projects/${other}/resources`);
  });

  it.each(['sources', 'limits', 'advance'])(
    'a project admin of one project gets Page not found on /desk/%s of another project',
    async (page) => {
      await openAs('projectAdmin', `/o/alice/p/${ids.project.invoicerWeb}/desk/${page}`);
      expect(await screen.findByText('Page not found')).toBeInTheDocument();
      expect(screen.queryByRole('button', { name: 'Delete project' })).toBeNull();
    },
  );

  it('an admin keeps the full page: Capacity, Edit and the other tabs', async () => {
    await openAs('admin', limitsPage);
    expect(await screen.findByRole('heading', { level: 1, name: 'Limits' })).toBeInTheDocument();
    expect(screen.getAllByRole('button', { name: /^Edit / })).toHaveLength(3);
    expect(screen.queryByLabelText('CPU (cores)')).toBeNull();
    expect(await screen.findByText(COUNTS_RESERVED)).toBeInTheDocument();
    expect(
      within(screen.getByRole('navigation', { name: 'Project menu' })).queryByRole('link', { name: 'Agents' }),
    ).toBeNull();
    expect(menuLink('Sources')).toBeInTheDocument();
  });

  it('an organization admin gets the link to the organization Resources on Capacity', async () => {
    await openAs('admin', limitsPage);
    expect(await screen.findByRole('link', { name: 'Change in organization Resources' })).toHaveAttribute(
      'href',
      '/o/alice/settings/resources',
    );
    expect(screen.queryByText('Ask an organization admin to change it.')).toBeNull();
  });

  it('a project admin gets no Resources link on Capacity, only whom to ask', async () => {
    await openAs('projectAdmin', limitsPage);
    expect(await screen.findByText('Ask an organization admin to change it.')).toBeInTheDocument();
    expect(screen.queryByRole('link', { name: 'Change in organization Resources' })).toBeNull();
  });
});

describe('Sources: one block per side and one Edit pane', () => {
  const github = projectConnectionItems.githubRepositoryOnly;
  const jira = projectConnectionItems.jiraBoardOnly;
  const boardPage = `${deskPage}/sources`;

  /** Both connections on the project; `clear` empties the named sides first. */
  const seeded =
    (...clear: ('code' | 'board')[]) =>
    () => {
      scenarios.projectConnections('github-and-jira');
      for (const side of clear) clearProjectSide(projectRow(), side);
    };
  const open = async (scenario: () => void = seeded()) => {
    const rendered = await renderRoute(boardPage, { scenario });
    expect(await screen.findByRole('heading', { level: 1, name: 'Sources' })).toBeInTheDocument();
    await screen.findByRole('region', { name: 'Board settings' });
    return rendered;
  };
  const noRunsInProgress = () => {
    mockDb.state.runs = mockDb.state.runs.filter((r) => r.projectId !== projectId);
  };
  /** Jira's webhook is not set up on this connection. */
  const jiraWithoutWebhook = () => {
    const row = mockDb.state.connections.find((c) => c.id === jira.id);
    if (!row) throw new Error('no jira connection');
    row.webhook = { available: true, configured: false, configuredAt: null };
  };
  const block = (side: 'Repository' | 'Board') => within(screen.getByRole('region', { name: `${side} settings` }));
  const pane = (name: 'Edit repository' | 'Edit board') => screen.getByRole('complementary', { name });
  const edit = async (user: Awaited<ReturnType<typeof open>>['user'], side: 'repository' | 'board') => {
    await user.click(await screen.findByRole('button', { name: `Edit ${side}` }));
    return within(pane(`Edit ${side}`));
  };
  type Form = Awaited<ReturnType<typeof edit>>;
  type Selector = 'Repository' | 'Board' | 'Trigger mode';
  /** The closed dropdown of the pane: it names only what is picked. */
  const dropdown = (form: Form, label: Selector) => form.getByRole('button', { name: new RegExp(`^${label}`) });
  const choose = async (
    user: Awaited<ReturnType<typeof open>>['user'],
    form: Form,
    label: Selector,
    option: string | RegExp,
  ) => {
    await user.click(await form.findByRole('button', { name: new RegExp(`^${label}`) }));
    await user.click(await form.findByRole('radio', { name: option }));
  };
  const refusal = (runsInProgress: number) =>
    routeHandler('projects.update', async () =>
      Response.json(
        { type: RUNS_IN_PROGRESS_PROBLEM_TYPE, title: 'Runs in progress', status: 409, runsInProgress },
        { status: 409, headers: { 'content-type': 'application/problem+json' } },
      ),
    );

  it('BR-15: one Save sends one PATCH with the choice and the trigger mode, and focus returns to Edit', async () => {
    const sent = captureWrites();
    const { user } = await open(() => {
      seeded()();
      noRunsInProgress();
    });
    const form = await edit(user, 'repository');
    expect(pane('Edit repository')).toHaveFocus();
    await choose(user, form, 'Repository', 'harbor-labs/invoicer-web');
    await choose(user, form, 'Trigger mode', /^Polling/);
    await user.click(form.getByRole('button', { name: 'Save repository' }));
    await waitFor(() => expect(screen.queryByRole('complementary')).toBeNull());
    expect(sent).toHaveLength(1);
    expect(sent[0]?.body).toEqual({
      repository: { connectionId: github.id, path: 'harbor-labs/invoicer-web' },
      codeTriggerMode: 'polling',
      codePollIntervalSeconds: 300,
    });
    expect(block('Repository').getByText('harbor-labs/invoicer-web')).toBeInTheDocument();
    await waitFor(() => expect(screen.getByRole('button', { name: 'Edit repository' })).toHaveFocus());
  });

  it('BR-16: a new connection empties the choice, picks Polling and says why next to Webhook', async () => {
    const { user } = await open(() => {
      seeded('board')();
      jiraWithoutWebhook();
    });
    await user.click(await screen.findByRole('button', { name: 'Choose board' }));
    const form = within(pane('Edit board'));
    expect(form.getByRole('button', { name: 'Save board' })).toBeDisabled();
    await user.selectOptions(form.getByLabelText('Connection'), jira.id);
    expect(dropdown(form, 'Trigger mode')).toHaveTextContent('Polling');
    expect(form.getByText('Not set up for Jira yet.')).toBeInTheDocument();
    expect(form.getByRole('button', { name: 'Save board' })).toBeDisabled();
    await choose(user, form, 'Board', 'Billing');
    expect(form.getByRole('button', { name: 'Save board' })).toBeEnabled();
  });

  it('Set up webhook opens the dialog and keeps what was picked in the pane', async () => {
    const { user } = await open(() => {
      seeded('board')();
      jiraWithoutWebhook();
    });
    await user.click(await screen.findByRole('button', { name: 'Choose board' }));
    const form = within(pane('Edit board'));
    await user.selectOptions(form.getByLabelText('Connection'), jira.id);
    await choose(user, form, 'Board', 'Billing');
    await user.click(form.getByRole('button', { name: 'Set up webhook' }));
    const dialog = await screen.findByRole('dialog', { name: 'Configure webhook' });
    await user.click(await within(dialog).findByRole('button', { name: 'Cancel' }));
    expect(dropdown(form, 'Board')).toHaveTextContent('Billing');
  });

  it('BR-19: a refused save shows the count and View runs in progress, and keeps the picks', async () => {
    const { user } = await open();
    server.use(refusal(2));
    const form = await edit(user, 'repository');
    await choose(user, form, 'Repository', 'harbor-labs/invoicer-web');
    await user.click(form.getByRole('button', { name: 'Save repository' }));
    expect(
      await form.findByText('2 runs are still in progress. Wait for them to finish or stop them, then try again.'),
    ).toBeInTheDocument();
    expect(form.getByRole('link', { name: 'View runs in progress' })).toHaveAttribute(
      'href',
      `/o/alice/p/${projectId}/runs`,
    );
    expect(dropdown(form, 'Repository')).toHaveTextContent('harbor-labs/invoicer-web');
  });

  it('a failed save says so in the pane and keeps what was picked', async () => {
    const { user } = await open();
    scenarios.serverError('projects.update');
    const form = await edit(user, 'repository');
    await choose(user, form, 'Repository', 'harbor-labs/invoicer-web');
    await user.click(form.getByRole('button', { name: 'Save repository' }));
    expect(await form.findByText('Could not save. Your choice is kept; try again.')).toBeInTheDocument();
    expect(dropdown(form, 'Repository')).toHaveTextContent('harbor-labs/invoicer-web');
  });

  it('BR-18: Remove from project asks to confirm, then only that side is removed', async () => {
    const sent = captureWrites();
    const { user } = await open(() => {
      seeded()();
      noRunsInProgress();
    });
    const form = await edit(user, 'board');
    await user.click(form.getByRole('button', { name: 'Remove from project' }));
    const dialog = await screen.findByRole('dialog', { name: 'Remove the board from this project?' });
    expect(within(dialog).getByText(/The connection stays on Connections\./)).toBeInTheDocument();
    await user.click(within(dialog).getByRole('button', { name: 'Remove' }));
    expect(
      await screen.findByText('Optional. Choose one if jobs are described somewhere else, like Jira or Trello.'),
    ).toBeInTheDocument();
    expect(block('Repository').getByText('harbor-labs/invoicer-api')).toBeInTheDocument();
    expect(sent[0]?.body).toEqual({ board: null });
  });

  it('BR-19: a refused removal shows the count in the confirm', async () => {
    const { user } = await open();
    server.use(refusal(3));
    const form = await edit(user, 'board');
    await user.click(form.getByRole('button', { name: 'Remove from project' }));
    const dialog = await screen.findByRole('dialog', { name: 'Remove the board from this project?' });
    await user.click(within(dialog).getByRole('button', { name: 'Remove' }));
    expect(await within(dialog).findByRole('link', { name: 'View runs in progress' })).toBeInTheDocument();
    // Cancelling the confirm leaves no refusal behind in the pane: nothing there was refused.
    await user.click(within(dialog).getByRole('button', { name: 'Cancel' }));
    expect(form.queryByRole('link', { name: 'View runs in progress' })).toBeNull();
  });

  it('Escape closes the pane, and unsaved changes ask before they are dropped', async () => {
    const sent = captureWrites();
    const { user } = await open();
    await edit(user, 'board');
    await user.keyboard('{Escape}');
    expect(screen.queryByRole('complementary')).toBeNull();
    const form = await edit(user, 'repository');
    await choose(user, form, 'Repository', 'harbor-labs/invoicer-web');
    await user.keyboard('{Escape}');
    const dialog = await screen.findByRole('dialog', { name: 'Discard changes?' });
    await user.click(within(dialog).getByRole('button', { name: 'Keep editing' }));
    expect(pane('Edit repository')).toBeInTheDocument();
    await user.click(form.getByRole('button', { name: 'Cancel' }));
    await user.click(
      within(await screen.findByRole('dialog', { name: 'Discard changes?' })).getByRole('button', { name: 'Discard' }),
    );
    expect(screen.queryByRole('complementary')).toBeNull();
    expect(sent).toEqual([]);
  });

  it('leaving the page with unsaved picks asks first: Keep editing stays, Discard leaves', async () => {
    const sent = captureWrites();
    const { user, router } = await open();
    const form = await edit(user, 'repository');
    await choose(user, form, 'Repository', 'harbor-labs/invoicer-web');
    await user.click(form.getByRole('link', { name: 'Open Connections' }));
    const dialog = await screen.findByRole('dialog', { name: 'Discard changes?' });
    await user.click(within(dialog).getByRole('button', { name: 'Keep editing' }));
    expect(router.state.location.pathname).toBe(`${deskPage}/sources`);
    expect(dropdown(form, 'Repository')).toHaveTextContent('harbor-labs/invoicer-web');

    await user.click(form.getByRole('link', { name: 'Open Connections' }));
    await user.click(
      within(await screen.findByRole('dialog', { name: 'Discard changes?' })).getByRole('button', { name: 'Discard' }),
    );
    await waitFor(() => expect(router.state.location.pathname).toBe(`/o/alice/p/${projectId}/desk/connections`));
    expect(sent).toEqual([]);
  });

  it('a session that ends with unsaved picks goes to sign-in without asking', async () => {
    const { user, router } = await open();
    const form = await edit(user, 'repository');
    await choose(user, form, 'Repository', 'harbor-labs/invoicer-web');
    server.use(http.patch(`*${projectPath}`, () => new HttpResponse(null, { status: 401 })));
    await user.click(form.getByRole('button', { name: 'Save repository' }));
    await waitFor(() => expect(router.state.location.pathname).toBe('/sign-in'));
    expect(screen.queryByRole('dialog', { name: 'Discard changes?' })).toBeNull();
  });

  it('leaving Sources for Limits with unsaved picks asks first', async () => {
    const { user, router } = await open();
    const form = await edit(user, 'repository');
    await choose(user, form, 'Repository', 'harbor-labs/invoicer-web');
    await user.click(menuLink('Limits'));
    const dialog = await screen.findByRole('dialog', { name: 'Discard changes?' });
    expect(router.state.location.pathname).toBe(`${deskPage}/sources`);
    await user.click(within(dialog).getByRole('button', { name: 'Discard' }));
    await waitFor(() => expect(router.state.location.pathname).toBe(`${deskPage}/limits`));
  });

  it('deleting the project after dropping picks asks nothing more', async () => {
    const { user, router } = await open(() => {
      seeded()();
      noRunsInProgress();
    });
    const form = await edit(user, 'repository');
    await choose(user, form, 'Repository', 'harbor-labs/invoicer-web');
    await user.click(menuLink('Advance'));
    await user.click(
      within(await screen.findByRole('dialog', { name: 'Discard changes?' })).getByRole('button', { name: 'Discard' }),
    );
    await user.click(await screen.findByRole('button', { name: 'Delete project' }));
    await user.click(
      within(screen.getByRole('dialog', { name: 'Delete project' })).getByRole('button', { name: 'Delete project' }),
    );
    await waitFor(() => expect(router.state.location.pathname).toBe('/o/alice/projects'));
    expect(screen.queryByRole('dialog')).toBeNull();
  });

  it('BR-14: the side menu mark names the problem and the Board block shows it with its fix', async () => {
    await open(() => {
      seeded()();
      projectRow().boardHealth = 'needs_reconnect';
    });
    const text = "Tickets aren't picked up. Reconnect Jira. Comments in the repository still work.";
    const menuNav = within(screen.getByRole('navigation', { name: 'Project menu' }));
    const item = menuNav.getByRole('link', { name: 'Sources' });
    await waitFor(() => expect(item).toHaveAccessibleDescription(text));
    expect(block('Board').getByText('Jira no longer accepts this connection.')).toBeInTheDocument();
    expect(block('Board').getByRole('link', { name: 'Reconnect' })).toHaveAttribute(
      'href',
      `/o/alice/p/${projectId}/desk/connections?reconnect=${jira.id}`,
    );
  });

  it.each([
    ['healthy', 'working'],
    ['warning', 'needs_reconnect'],
  ] as const)('has no status banner and no See ignored commands link: %s', async (_name, health) => {
    await open(() => {
      seeded()();
      projectRow().boardHealth = health;
    });
    const page = within(screen.getByRole('region', { name: 'Sources' }));
    expect(page.queryByText('Working. New comments reach Agent Desk.')).toBeNull();
    expect(page.queryByText(/^Tickets aren't picked up/)).toBeNull();
    expect(page.queryByRole('link', { name: 'See ignored commands' })).toBeNull();
  });

  it('#672: the board block keeps the stored board name when the board list fails', async () => {
    const boardId = '5f1a2b3c4d5e6f7a8b9c0d1e';
    server.use(
      http.get('*/api/projects/:projectId/connections/:connectionId/boards', () =>
        HttpResponse.json({ title: 'Bad gateway' }, { status: 502 }),
      ),
    );
    await open(() => {
      seeded()();
      Object.assign(projectRow(), { boardPath: boardId, boardName: 'Delivery board' });
    });
    expect(block('Board').getByText('Delivery board')).toBeInTheDocument();
  });

  it('BR-54: a 403 on the connections list shows the no-access view', async () => {
    server.use(
      routeHandler('projectConnections.list', async () =>
        Response.json({ title: 'Forbidden', status: 403 }, { status: 403 }),
      ),
    );
    await renderRoute(boardPage, { scenario: seeded() });
    expect(await screen.findByRole('heading', { level: 1, name: "You don't have access" })).toBeInTheDocument();
  });
});
