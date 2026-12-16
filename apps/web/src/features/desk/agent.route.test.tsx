import { RUNS_IN_PROGRESS_PROBLEM_TYPE } from '@agentdesk/contracts';
import { act, fireEvent, screen, waitFor, within } from '@testing-library/react';
import { http, HttpResponse } from 'msw';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { tenantAccessFixtures } from '@/mocks/dto/access';
import { projectConnectionItems } from '@/mocks/dto/connections';
import { ids } from '@/mocks/dto/ids';
import { clearProjectSide } from '@/mocks/msw/connections';
import { routeHandler } from '@/mocks/msw/http';
import { resourcesScenarioHandlers } from '@/mocks/msw/resourcesScenarios';
import { defaultTriggerState, mockDb } from '@/mocks/msw/db';
import { applyProjectSpace, type ProjectSpaceRole } from '@/mocks/msw/projectSpaceScenarios';
import { server } from '@/mocks/msw/node';
import { scenarios } from '@/mocks/msw/scenarios';
import { renderRoute } from '@/test/renderRoute';

const projectId = ids.project.invoicerApi;
const agentPage = `/o/alice/p/${projectId}/desk/agent`;
const projectPath = `/api/projects/${projectId}`;

/** The Board section's trigger: a shared connection also repeats the switch under Repository. */
const boardTrigger = () => {
  // The mode fieldset sits in a span beside the (i); the interval fieldset is its sibling in the same trigger block.
  const found = screen.getByRole('radiogroup', { name: 'Board trigger mode' }).closest('fieldset')
    ?.parentElement?.parentElement;
  if (!found) throw new Error('no board trigger controls');
  return within(found);
};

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

const TAB_OF = { Limits: 'limits', 'Repository and board': 'github', 'Danger zone': 'danger' } as const;

/** Opens the named destination by its address (`?tab=`); the page marks it in the menu once it is shown. */
async function openPage(destination: 'Limits' | 'Repository and board' | 'Danger zone' = 'Limits') {
  const linkName = destination === 'Danger zone' ? 'Delete project' : destination;
  const rendered = await renderRoute(`${agentPage}?tab=${TAB_OF[destination]}`);
  expect(await screen.findByRole('heading', { level: 1, name: destination })).toBeInTheDocument();
  await waitFor(() => expect(menuLink(linkName)).toHaveAttribute('aria-current', 'page'));
  return rendered;
}

const field = (label: string) => screen.getByLabelText(label);
const unitSelect = () => screen.getByLabelText('Run time limit unit');
const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

describe('desk agent route', () => {
  it('shows the limits and the connection from the API', async () => {
    const { user } = await openPage();
    expect(field('Run time limit')).toHaveValue('24');
    expect(unitSelect()).toHaveValue('hours');
    // Runs at once is derived (4 cores and 16 GB each against 8 cores and 32 GB): shown, never a field.
    expect(screen.queryByLabelText('Concurrent runs')).toBeNull();
    expect(await screen.findByRole('status', { name: 'Runs at once' })).toHaveTextContent('2');
    expect(field('Runs per ticket')).toHaveValue('10');
    await user.click(menuLink('Repository and board'));
    // The project reads its tickets from its own repository, so the Repository and the Board block both name it.
    const panel = screen.getByRole('region', { name: 'Repository and board' });
    expect(within(panel).getAllByText('harbor-labs/invoicer-api', { selector: '.mono' })).toHaveLength(2);
    expect(boardTrigger().getByRole('radio', { name: 'Webhook' })).toHaveAttribute('aria-checked', 'true');
  });

  it('shows a 24 h limit as 24 hours', async () => {
    projectRow().timeoutSeconds = 86400;
    await openPage();
    expect(field('Run time limit')).toHaveValue('24');
    expect(unitSelect()).toHaveValue('hours');
  });

  it('shows a 7 day limit as 7 days', async () => {
    projectRow().timeoutSeconds = 604800;
    await openPage();
    expect(field('Run time limit')).toHaveValue('7');
    expect(unitSelect()).toHaveValue('days');
  });

  it('saving 2 days sends 172800 seconds; saving 30 hours sends 108000', async () => {
    const sent = captureWrites();
    const { user } = await openPage();
    const timeout = field('Run time limit');
    await user.selectOptions(unitSelect(), 'days');
    await user.clear(timeout);
    await user.type(timeout, '2');
    await user.click(screen.getByRole('button', { name: 'Save limits' }));
    expect(await screen.findByText('Limits saved')).toBeInTheDocument();
    await waitFor(() => expect(sent.every((s) => s.body !== undefined)).toBe(true));
    expect(sent).toEqual([{ method: 'PATCH', path: projectPath, body: { timeoutSeconds: 172800 } }]);
    expect(projectRow().timeoutSeconds).toBe(172800);

    sent.length = 0;
    await user.selectOptions(unitSelect(), 'hours');
    await user.clear(timeout);
    await user.type(timeout, '30');
    await user.click(screen.getByRole('button', { name: 'Save limits' }));
    await waitFor(() => expect(projectRow().timeoutSeconds).toBe(108000));
  });

  it('a limit above 7 days is refused: the /timeoutSeconds message shows on Run time limit and the form stays filled', async () => {
    const sent = captureWrites();
    const { user } = await openPage();
    const timeout = field('Run time limit');
    await user.selectOptions(unitSelect(), 'days');
    await user.clear(timeout);
    await user.type(timeout, '8');
    await user.click(screen.getByRole('button', { name: 'Save limits' }));

    await waitFor(() => expect(timeout).toHaveAttribute('aria-invalid', 'true'));
    const describedBy = timeout.getAttribute('aria-describedby') ?? '';
    const messages = describedBy
      .split(' ')
      .map((id) => document.getElementById(id)?.textContent ?? '')
      .join(' ');
    expect(messages).toMatch(/7 days/);
    expect(timeout).toHaveValue('8');
    expect(unitSelect()).toHaveValue('days');
    expect(sent.filter((s) => s.method === 'PATCH' && s.path === projectPath)).toHaveLength(1);
    expect(sent[0]?.body).toMatchObject({ timeoutSeconds: 691200 });
    expect(projectRow().timeoutSeconds).toBe(86400);
  });

  it('shows the keep times from the project: 7 days and 24 hours', async () => {
    await openPage();
    expect(field('Keep a paused run for')).toHaveValue('7');
    expect(screen.getByLabelText('Keep a paused run for unit')).toHaveValue('days');
    expect(field("Keep a finished run's session for")).toHaveValue('24');
    expect(screen.getByLabelText("Keep a finished run's session for unit")).toHaveValue('hours');
    expect(screen.getByText('After this, a paused run expires and its saved session is deleted.')).toBeInTheDocument();
    expect(screen.getByText('How long a finished run can be reopened. 0 turns this off.')).toBeInTheDocument();
  });

  it('saving 3 days for a paused run sends pausedKeepSeconds 259200', async () => {
    const sent = captureWrites();
    const { user } = await openPage();
    const paused = field('Keep a paused run for');
    await user.clear(paused);
    await user.type(paused, '3');
    await user.click(screen.getByRole('button', { name: 'Save limits' }));
    expect(await screen.findByText('Limits saved')).toBeInTheDocument();
    await waitFor(() => expect(sent.every((s) => s.body !== undefined)).toBe(true));
    expect(sent).toEqual([{ method: 'PATCH', path: projectPath, body: { pausedKeepSeconds: 259200 } }]);
    expect(projectRow().pausedKeepSeconds).toBe(259200);
  });

  it('shows the idle end from the agent as an editable field', async () => {
    await openPage();
    const idle = field('End idle runs after');
    expect(idle).toHaveValue('30');
    expect(idle).not.toHaveAttribute('readonly');
  });

  it('saving 90 minutes for idle runs sends idleEndSeconds 5400 and shows it after a reload', async () => {
    const sent = captureWrites();
    const { user } = await openPage();
    const idle = field('End idle runs after');
    await user.clear(idle);
    await user.type(idle, '90');
    await user.click(screen.getByRole('button', { name: 'Save limits' }));
    expect(await screen.findByText('Limits saved')).toBeInTheDocument();
    await waitFor(() => expect(sent.every((s) => s.body !== undefined)).toBe(true));
    expect(sent).toEqual([{ method: 'PATCH', path: projectPath, body: { idleEndSeconds: 5400 } }]);
    expect(projectRow().idleEndSeconds).toBe(5400);
    expect(field('End idle runs after')).toHaveValue('90');
  });

  it('2 minutes for idle runs shows the contract message and saves nothing', async () => {
    const { user } = await openPage();
    const idle = field('End idle runs after');
    await user.clear(idle);
    await user.type(idle, '2');
    await user.click(screen.getByRole('button', { name: 'Save limits' }));
    expect(await screen.findByText('Idle runs must end after between 5 minutes and 7 days')).toBeInTheDocument();
    expect(idle).toHaveAttribute('aria-invalid', 'true');
    expect(idle).toHaveValue('2');
    expect(screen.queryByText('Limits saved')).toBeNull();
    expect(projectRow().idleEndSeconds).toBe(1800);
  });

  it('saving 2 automatic resumes sends autoResumeMax 2 and shows it after a reload', async () => {
    const sent = captureWrites();
    const { user } = await openPage();
    const resumes = field('Automatic resumes after a crash');
    expect(resumes).toHaveValue('5');
    await user.clear(resumes);
    await user.type(resumes, '2');
    await user.click(screen.getByRole('button', { name: 'Save limits' }));
    expect(await screen.findByText('Limits saved')).toBeInTheDocument();
    await waitFor(() => expect(sent.every((s) => s.body !== undefined)).toBe(true));
    expect(sent).toEqual([{ method: 'PATCH', path: projectPath, body: { autoResumeMax: 2 } }]);
    expect(projectRow().autoResumeMax).toBe(2);
    expect(field('Automatic resumes after a crash')).toHaveValue('2');
  });

  it('12 automatic resumes shows "Automatic resumes must be between 0 and 10" on the field and saves nothing', async () => {
    const { user } = await openPage();
    const resumes = field('Automatic resumes after a crash');
    await user.clear(resumes);
    await user.type(resumes, '12');
    await user.click(screen.getByRole('button', { name: 'Save limits' }));
    expect(await screen.findByText('Automatic resumes must be between 0 and 10')).toBeInTheDocument();
    expect(resumes).toHaveAttribute('aria-invalid', 'true');
    expect(resumes).toHaveValue('12');
    expect(screen.queryByText('Limits saved')).toBeNull();
    expect(projectRow().autoResumeMax).toBe(5);
  });

  it('0 for a finished run sends doneKeepSeconds 0', async () => {
    const sent = captureWrites();
    const { user } = await openPage();
    const done = field("Keep a finished run's session for");
    await user.clear(done);
    await user.type(done, '0');
    await user.click(screen.getByRole('button', { name: 'Save limits' }));
    expect(await screen.findByText('Limits saved')).toBeInTheDocument();
    await waitFor(() => expect(sent.every((s) => s.body !== undefined)).toBe(true));
    expect(sent).toEqual([{ method: 'PATCH', path: projectPath, body: { doneKeepSeconds: 0 } }]);
    expect(projectRow().doneKeepSeconds).toBe(0);
  });

  it('31 days for a paused run shows the contract message and saves nothing', async () => {
    const { user } = await openPage();
    const paused = field('Keep a paused run for');
    await user.selectOptions(screen.getByLabelText('Keep a paused run for unit'), 'days');
    await user.clear(paused);
    await user.type(paused, '31');
    await user.click(screen.getByRole('button', { name: 'Save limits' }));
    expect(await screen.findByText('A paused run must be kept between 1 hour and 30 days')).toBeInTheDocument();
    expect(paused).toHaveAttribute('aria-invalid', 'true');
    expect(paused).toHaveValue('31');
    expect(screen.queryByText('Limits saved')).toBeNull();
    expect(projectRow().pausedKeepSeconds).toBe(604800);
  });

  it('saving limits sends only the changed fields in one project request, never a stale value', async () => {
    const sent = captureWrites();
    const { user } = await openPage();
    // Someone changes the runs-per-ticket limit after the page loaded.
    projectRow().maxRunsPerTicket = 20;
    const timeout = field('Run time limit');
    await user.clear(timeout);
    await user.type(timeout, '45');
    await user.selectOptions(unitSelect(), 'minutes');
    await user.click(screen.getByRole('button', { name: 'Save limits' }));

    expect(await screen.findByText('Limits saved')).toBeInTheDocument();
    await waitFor(() => expect(sent.every((s) => s.body !== undefined)).toBe(true));
    // Runs at once is derived: no maxConcurrentRuns, and an untouched runner size sends nothing.
    expect(sent).toEqual([{ method: 'PATCH', path: projectPath, body: { timeoutSeconds: 2700 } }]);
    expect(projectRow()).toMatchObject({ maxRunsPerTicket: 20, timeoutSeconds: 2700 });
  });

  it('nothing changed: Save limits sends nothing and shows no toast', async () => {
    const sent = captureWrites();
    const { user } = await openPage();
    await user.click(screen.getByRole('button', { name: 'Save limits' }));
    await sleep(50);
    expect(sent).toHaveLength(0);
    expect(screen.queryByText('Limits saved')).toBeNull();
  });

  it('a refused limit saves nothing; the retry sends the changed fields once they are valid', async () => {
    const sent = captureWrites();
    const { user } = await openPage();
    const perTicket = field('Runs per ticket');
    await user.clear(perTicket);
    await user.type(perTicket, '3');
    const timeout = field('Run time limit');
    await user.selectOptions(unitSelect(), 'days');
    await user.clear(timeout);
    await user.type(timeout, '8');
    await user.click(screen.getByRole('button', { name: 'Save limits' }));

    await waitFor(() => expect(timeout).toHaveAttribute('aria-invalid', 'true'));
    expect(perTicket).not.toHaveAttribute('aria-invalid');
    expect(projectRow().maxRunsPerTicket).not.toBe(3);
    expect(screen.queryByText('Limits saved')).toBeNull();

    sent.length = 0;
    await user.selectOptions(unitSelect(), 'minutes');
    await user.clear(timeout);
    await user.type(timeout, '45');
    await user.click(screen.getByRole('button', { name: 'Save limits' }));
    expect(await screen.findByText('Limits saved')).toBeInTheDocument();
    await waitFor(() => expect(sent.every((x) => x.body !== undefined)).toBe(true));
    expect(sent).toEqual([{ method: 'PATCH', path: projectPath, body: { maxRunsPerTicket: 3, timeoutSeconds: 2700 } }]);
    expect(timeout).not.toHaveAttribute('aria-invalid');
  });

  it('a double click on Save limits sends one save', async () => {
    const sent = captureWrites();
    const { user } = await openPage();
    const perTicket = field('Runs per ticket');
    await user.clear(perTicket);
    await user.type(perTicket, '4');
    const save = screen.getByRole('button', { name: 'Save limits' });
    fireEvent.click(save);
    fireEvent.click(save);
    expect(await screen.findByText('Limits saved')).toBeInTheDocument();
    expect(sent.filter((s) => s.method === 'PATCH')).toHaveLength(1);
  });

  it('switching to polling every 30 min sends pollIntervalSeconds 1800 and the connection status refetches', async () => {
    const sent = captureWrites();
    const { user } = await openPage('Repository and board');
    const connectionBefore = mockDb.requests('GET', `${projectPath}/connection`);
    await user.click(boardTrigger().getByRole('radio', { name: 'Polling' }));
    const interval = boardTrigger().getByRole('radiogroup', { name: 'Check every' });
    await user.click(within(interval).getByRole('radio', { name: '30 min' }));

    await waitFor(() => expect(projectRow()).toMatchObject({ triggerMode: 'polling', pollIntervalSeconds: 1800 }));
    await waitFor(() => expect(sent.at(-1)?.body).toBeDefined());
    expect(sent.at(-1)).toMatchObject({
      method: 'PATCH',
      path: projectPath,
      body: { triggerMode: 'polling', pollIntervalSeconds: 1800 },
    });
    await waitFor(() => expect(mockDb.requests('GET', `${projectPath}/connection`)).toBeGreaterThan(connectionBefore));
    expect(await screen.findByText('Polling every 30 min')).toBeInTheDocument();
    expect(within(interval).getByRole('radio', { name: '30 min' })).toHaveAttribute('aria-checked', 'true');
  });

  it('a failed trigger mode change goes back to the saved mode and shows the problem title', async () => {
    const { user } = await openPage('Repository and board');
    scenarios.problem('projects.update', {
      status: 409,
      title: 'Polling unavailable',
      detail: 'The poller is restarting; try again in a minute.',
    });
    await user.click(boardTrigger().getByRole('radio', { name: 'Polling' }));
    // The shared setting's error shows under both switches.
    expect(await screen.findAllByText('Polling unavailable')).toHaveLength(2);
    expect(screen.queryByText(/The poller is restarting/)).toBeNull();
    await waitFor(() =>
      expect(boardTrigger().getByRole('radio', { name: 'Webhook' })).toHaveAttribute('aria-checked', 'true'),
    );
    expect(projectRow().triggerMode).toBe('webhook');
  });

  it('a trigger mode change failing with a server error shows the generic save failure (TC-27.8)', async () => {
    const { user } = await openPage('Repository and board');
    scenarios.problem('projects.update', {
      status: 503,
      title: 'Polling unavailable',
      detail: 'The poller is restarting; try again in a minute.',
    });
    await user.click(boardTrigger().getByRole('radio', { name: 'Polling' }));
    expect(await screen.findAllByText('Something went wrong. Try again.')).toHaveLength(2);
    expect(screen.queryByText('Polling unavailable')).toBeNull();
    await waitFor(() =>
      expect(boardTrigger().getByRole('radio', { name: 'Webhook' })).toHaveAttribute('aria-checked', 'true'),
    );
    expect(projectRow().triggerMode).toBe('webhook');
  });

  it('an older trigger save failing late does not undo a newer pick', async () => {
    let call = 0;
    server.use(
      http.patch(`*${projectPath}`, async () => {
        call += 1;
        if (call !== 1) return undefined;
        await sleep(80);
        return HttpResponse.json(
          { type: 'urn:agentdesk:problem:internal', title: 'Internal server error', status: 500 },
          { status: 500, headers: { 'content-type': 'application/problem+json' } },
        );
      }),
    );
    const { user } = await openPage('Repository and board');
    await user.click(boardTrigger().getByRole('radio', { name: 'Polling' }));
    const interval = boardTrigger().getByRole('radiogroup', { name: 'Check every' });
    await user.click(within(interval).getByRole('radio', { name: '30 min' }));

    await waitFor(() => expect(projectRow()).toMatchObject({ triggerMode: 'polling', pollIntervalSeconds: 1800 }));
    expect(await screen.findByText('Polling every 30 min')).toBeInTheDocument();
    expect(call).toBe(2);
    expect(screen.queryByText('Internal server error')).toBeNull();
    expect(boardTrigger().getByRole('radio', { name: 'Polling' })).toHaveAttribute('aria-checked', 'true');
    expect(within(interval).getByRole('radio', { name: '30 min' })).toHaveAttribute('aria-checked', 'true');
  });

  it('delete asks to confirm, removes the project and goes to the projects list', async () => {
    const { user, router } = await openPage('Danger zone');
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
    const { user, router, queryClient } = await openPage('Danger zone');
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
  /** The project polls every 5 min and was last checked 3 hours ago; `polling` overrides the cursor. */
  function pollingProject(polling: Partial<ReturnType<typeof defaultTriggerState>['polling']> = {}) {
    Object.assign(projectRow(), { triggerMode: 'polling', pollIntervalSeconds: 300 });
    const state = defaultTriggerState();
    mockDb.state.triggers[projectId] = {
      ...state,
      polling: { ...state.polling, lastCheckedAt: hoursAgo(3), ...polling },
    };
  }

  it('a double click sends one poll request, shows Checking while it runs, then shows the new Last checked time', async () => {
    pollingProject();
    // A held poll, so the in-flight state can be seen; the test releases it, and it then moves Last checked.
    let sent = 0;
    let release: () => void = () => undefined;
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    server.use(
      http.post(pollPath, async () => {
        sent += 1;
        await gate;
        const polling = mockDb.state.triggers[projectId]?.polling;
        if (polling) polling.lastCheckedAt = new Date().toISOString();
        return new HttpResponse(null, { status: 202 });
      }),
    );
    await openPage('Repository and board');
    expect(screen.getByText('3 hours ago (polling)')).toBeInTheDocument();
    const button = checkNow();
    fireEvent.click(button);
    fireEvent.click(button);
    // The query library publishes the pending state on the next timer tick; both clicks above landed before it.
    await act(() => sleep(0));
    expect(screen.getByRole('button', { name: 'Checking…' })).toBeDisabled();
    release();
    expect(await screen.findByText('just now (polling)')).toBeInTheDocument();
    await waitFor(() => expect(checkNow()).toBeEnabled());
    expect(checkNow()).toHaveTextContent('Check now');
    expect(sent).toBe(1);
  });

  const tick = () => act(() => vi.advanceTimersByTimeAsync(10));

  it('keeps Checking until the poll it started lands, even when the page shows an older Last checked than the server', async () => {
    let stopReads: (() => void) | undefined;
    try {
      pollingProject();
      await openPage('Repository and board');
      vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
      expect(screen.getByText('3 hours ago (polling)')).toBeInTheDocument();
      // A scheduled poll ran after the page loaded: the server is ahead of the page's cache.
      const state = mockDb.state.triggers[projectId];
      if (state) state.polling.lastCheckedAt = hoursAgo(1);
      let sent = 0;
      let statusReads = 0;
      const onRequest = ({ request }: { request: Request }) => {
        if (request.method === 'GET' && new URL(request.url).pathname === `${projectPath}/connection`) statusReads += 1;
      };
      server.events.on('request:start', onRequest);
      stopReads = () => server.events.removeListener('request:start', onRequest);
      // The poll is accepted at once; its result lands only when the test says so.
      server.use(
        http.post(pollPath, () => {
          sent += 1;
          return new HttpResponse(null, { status: 202 });
        }),
      );
      fireEvent.click(checkNow());
      // Fake time stands still, so step it in small slices while the mocked requests settle.
      for (let i = 0; i < 100 && (sent < 1 || statusReads < 1); i += 1) await tick();
      expect(sent).toBe(1);
      expect(statusReads).toBeGreaterThan(0);
      await tick();
      // Only the older poll has finished so far: that is not this poll's result.
      expect(screen.getByRole('button', { name: 'Checking…' })).toBeDisabled();
      const polling = mockDb.state.triggers[projectId]?.polling;
      if (polling) polling.lastCheckedAt = new Date().toISOString();
      for (let i = 0; i < 300 && checkNow().hasAttribute('disabled'); i += 1) await tick();
      expect(screen.getByText('just now (polling)')).toBeInTheDocument();
      expect(checkNow()).toBeEnabled();
    } finally {
      stopReads?.();
      vi.useRealTimers();
    }
  });

  it('while polling is paused it shows the reason, sends no successful poll and leaves Last checked alone', async () => {
    pollingProject({ pausedReason: 'token_revoked', lastError: 'rejected' });
    const { user } = await openPage('Repository and board');
    await user.click(checkNow());
    expect(await screen.findByRole('alert')).toHaveTextContent('Polling is paused: token_revoked');
    expect(screen.getByText('3 hours ago (polling)')).toBeInTheDocument();
    expect(checkNow()).toBeEnabled();
  });

  const minutesAhead = (m: number) => new Date(Date.now() + m * 60_000 + 5_000).toISOString();

  it('TC-11.1: shows the Next check row beside Last checked on a polling side', async () => {
    pollingProject({ nextPollAt: minutesAhead(5) });
    await openPage('Repository and board');
    expect(screen.getByText('Last checked')).toBeInTheDocument();
    expect(screen.getByText('Next check')).toBeInTheDocument();
    expect(screen.getByText('in 5 min')).toBeInTheDocument();
  });

  it('TC-11.1: shows no Next check row while polling is paused', async () => {
    pollingProject({ nextPollAt: minutesAhead(5), pausedReason: 'token_revoked', lastError: 'rejected' });
    await openPage('Repository and board');
    expect(screen.getByText('Last checked')).toBeInTheDocument();
    expect(screen.queryByText('Next check')).not.toBeInTheDocument();
  });

  it('TC-11.1: shows no Next check row when no poll is scheduled', async () => {
    pollingProject({ nextPollAt: null });
    await openPage('Repository and board');
    expect(screen.getByText('Last checked')).toBeInTheDocument();
    expect(screen.queryByText('Next check')).not.toBeInTheDocument();
  });

  it('a server error shows a message and the button is usable again', async () => {
    pollingProject();
    const { user } = await openPage('Repository and board');
    scenarios.serverError('projects.pollNow');
    await user.click(checkNow());
    expect(await screen.findByRole('alert')).toHaveTextContent('Could not start the check');
    expect(checkNow()).toBeEnabled();
  });
});

describe('desk agent route: Delete project gate (BR-21)', () => {
  const openAs = async (role: ProjectSpaceRole) => {
    const rendered = await renderRoute(`${agentPage}?tab=limits`, {
      scenario: () => applyProjectSpace(mockDb, { role }),
    });
    expect(await screen.findByRole('heading', { level: 1, name: 'Limits' })).toBeInTheDocument();
    return rendered;
  };

  it('shows no Delete project control to an admin of this project only', async () => {
    await openAs('projectAdmin');
    expect(
      within(screen.getByRole('navigation', { name: 'Project menu' })).queryByRole('link', { name: 'Delete project' }),
    ).not.toBeInTheDocument();
    expect(screen.queryByRole('button', { name: 'Delete project' })).not.toBeInTheDocument();
    expect(screen.queryByText('Danger zone')).not.toBeInTheDocument();
  });

  it.each(['owner', 'admin'] as const)('still shows Delete project to the %s', async (role) => {
    const { user } = await openAs(role);
    await user.click(menuLink('Delete project'));
    expect(screen.getByRole('heading', { level: 1, name: 'Danger zone' })).toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'Delete project' })).toBeInTheDocument();
  });
});

describe('desk agent route: runner size and derived concurrency (#367)', () => {
  const runsAtOnce = () => screen.getByRole('status', { name: 'Runs at once' });
  const cpu = () => screen.getByLabelText('CPU (cores)');
  const memory = () => screen.getByLabelText('Memory (GB)');

  const withoutProjectUpdate = () => {
    const access = tenantAccessFixtures.admin;
    server.use(
      routeHandler('me.access', async () =>
        Response.json({
          ...access,
          assignments: access.assignments.map((a) => ({
            ...a,
            permissions: a.permissions.filter((l) => l.permission !== 'project:update'),
          })),
        }),
      ),
    );
  };

  it('Runs at once recalculates live from the typed size and cannot be typed (TC-9.1 to 9.3)', async () => {
    const { user } = await openPage();
    // The project maximum is 8 cores and 32 GB; the saved runner is 4 cores and 16 GB: both fit twice.
    await waitFor(() => expect(runsAtOnce()).toHaveTextContent('2'));
    expect(screen.queryByRole('textbox', { name: 'Runs at once' })).toBeNull();

    await user.clear(cpu());
    await user.type(cpu(), '1');
    // CPU would fit 8, memory fits 2: the lower wins.
    expect(runsAtOnce()).toHaveTextContent('2');

    await user.clear(memory());
    await user.type(memory(), '5');
    // floor(8 / 1) = 8 and floor(32 / 5) = 6.
    expect(runsAtOnce()).toHaveTextContent('6');

    await user.clear(cpu());
    await user.type(cpu(), '4');
    // floor(8 / 4) = 2 and floor(32 / 5) = 6.
    expect(runsAtOnce()).toHaveTextContent('2');
  });

  it('a project with no saved runner size shows the platform default, not a fixed 1 core and 2 GB (#499)', async () => {
    const row = projectRow();
    row.runnerSize = null;
    row.defaultRunnerSize = { cpuMillicores: 2000, memoryMiB: 4096 };
    await openPage();
    await waitFor(() => expect(cpu()).toHaveValue('2'));
    expect(memory()).toHaveValue('4');
  });

  it('saving a runner size sends runnerSize only, and no maxConcurrentRuns (TC-3.1)', async () => {
    const sent = captureWrites();
    const { user } = await openPage();
    await user.clear(cpu());
    await user.type(cpu(), '2');
    await user.clear(memory());
    await user.type(memory(), '4');
    await user.click(screen.getByRole('button', { name: 'Save limits' }));

    expect(await screen.findByText('Limits saved')).toBeInTheDocument();
    await waitFor(() => expect(sent.every((s) => s.body !== undefined)).toBe(true));
    expect(sent).toEqual([
      { method: 'PATCH', path: projectPath, body: { runnerSize: { cpuMillicores: 2000, memoryMiB: 4096 } } },
    ]);
    expect(projectRow().runnerSize).toEqual({ cpuMillicores: 2000, memoryMiB: 4096 });
  });

  it('a runner size above the maximum shows the inline error, keeps the entry and saves nothing (TC-8.1)', async () => {
    const { user } = await openPage();
    await user.clear(cpu());
    await user.type(cpu(), '9');
    await user.click(screen.getByRole('button', { name: 'Save limits' }));

    expect(await screen.findByText("Runner size is larger than this project's maximum")).toBeInTheDocument();
    expect(cpu()).toHaveValue('9');
    expect(cpu()).toHaveAttribute('aria-invalid', 'true');
    expect(screen.queryByText('Limits saved')).toBeNull();
    expect(projectRow().runnerSize).toEqual({ cpuMillicores: 4000, memoryMiB: 16384 });
  });

  it('a size of 0 is refused inline and nothing is sent (TC-8.4)', async () => {
    const sent = captureWrites();
    const { user } = await openPage();
    await user.clear(cpu());
    await user.type(cpu(), '0');
    await user.click(screen.getByRole('button', { name: 'Save limits' }));

    await waitFor(() => expect(cpu()).toHaveAttribute('aria-invalid', 'true'));
    expect(sent).toEqual([]);
  });

  it('a member or viewer without the project update permission sees read-only size fields and no save (TC-5.1)', async () => {
    withoutProjectUpdate();
    await openPage();
    await waitFor(() => expect(runsAtOnce()).toBeInTheDocument());
    expect(cpu()).toHaveAttribute('readonly');
    expect(memory()).toHaveAttribute('readonly');
    expect(screen.queryByRole('button', { name: 'Save limits' })).toBeNull();
  });

  it('platform total unset: the banner shows (TC-28.1)', async () => {
    server.use(...resourcesScenarioHandlers('resourcesUnsetTotal'));
    await openPage();
    expect(
      await screen.findByText('Platform capacity is not set. Runs wait until the operator sets it.'),
    ).toBeInTheDocument();
  });

  it('a project without limits shows Runs at once 0 with the hint (TC-9.4)', async () => {
    server.use(...resourcesScenarioHandlers('resourcesEmpty'));
    await openPage();
    await waitFor(() => expect(runsAtOnce()).toHaveTextContent('0'));
    expect(screen.getByText('No limits set yet.')).toBeInTheDocument();
  });
});

describe('desk agent route: Limits is for project admins and owners only (#444)', () => {
  const limitsPage = `${agentPage}?tab=limits`;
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
    ['member', `${agentPage}?tab=github`],
    ['member', `${agentPage}?tab=danger`],
    ['viewer', agentPage],
    ['viewer', `${agentPage}?tab=github`],
    ['viewer', `${agentPage}?tab=danger`],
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
    await screen.findByText('Based on reserved size, not live usage.');
    expect(gets.filter((p) => p.endsWith('/resources') && p.startsWith('/api/projects/'))).toEqual([usagePath]);
  });

  it('a project admin of one project gets nothing for another project', async () => {
    const gets = logGets();
    const other = ids.project.invoicerWeb;
    await openAs('projectAdmin', `/o/alice/p/${other}/desk/agent?tab=limits`);
    await waitFor(() => expect(screen.queryByRole('heading', { level: 1, name: 'Limits' })).toBeNull());
    expect(screen.queryByText('Based on reserved size, not live usage.')).toBeNull();
    expect(gets).not.toContain(`/api/projects/${other}/resources`);
  });

  it('an admin keeps the full page: editable runner size, save and the other tabs', async () => {
    await openAs('admin', limitsPage);
    expect(await screen.findByRole('heading', { level: 1, name: 'Limits' })).toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'Save limits' })).toBeInTheDocument();
    expect(screen.getByLabelText('CPU (cores)')).not.toHaveAttribute('readonly');
    expect(
      within(screen.getByRole('navigation', { name: 'Project menu' })).queryByRole('link', { name: 'Agents' }),
    ).toBeNull();
    expect(menuLink('Repository and board')).toBeInTheDocument();
  });
});

describe('Repository and board sections (BR-20, BR-48, BR-51 to BR-54)', () => {
  const github = projectConnectionItems.githubRepositoryOnly;
  const jira = projectConnectionItems.jiraBoardOnly;
  const boardPage = `${agentPage}?tab=github`;

  /** Both connections on the project; `clear` empties the named sides first. */
  const seeded =
    (...clear: ('code' | 'board')[]) =>
    () => {
      scenarios.projectConnections('github-and-jira');
      for (const side of clear) clearProjectSide(projectRow(), side);
    };
  const noRunsInProgress = () => {
    mockDb.state.runs = mockDb.state.runs.filter((r) => r.projectId !== projectId);
  };
  const openPanel = async (scenario: () => void) => {
    const rendered = await renderRoute(boardPage, { scenario });
    expect(await screen.findByRole('heading', { level: 1, name: 'Repository and board' })).toBeInTheDocument();
    const panel = await screen.findByRole('region', { name: 'Repository and board' });
    return { ...rendered, panel };
  };
  const refusal = (runsInProgress: number) =>
    routeHandler('projects.update', async () =>
      Response.json(
        {
          type: RUNS_IN_PROGRESS_PROBLEM_TYPE,
          title: 'Runs in progress',
          status: 409,
          runsInProgress,
        },
        { status: 409, headers: { 'content-type': 'application/problem+json' } },
      ),
    );

  it('BR-51: pick the plugin, pick the repository, save, and the summary shows it', async () => {
    const sent = captureWrites();
    const { user, panel } = await openPanel(seeded('code'));
    expect(within(panel).getByText('No repository set. Runs cannot start.')).toBeInTheDocument();
    await user.selectOptions(within(panel).getByLabelText('Connected plugin'), github.id);
    await user.click(await within(panel).findByRole('radio', { name: 'harbor-labs/invoicer-web' }));
    await user.click(within(panel).getByRole('button', { name: 'Save repository' }));
    await waitFor(() => expect(within(panel).queryByRole('button', { name: 'Save repository' })).toBeNull());
    expect(within(panel).getByText('harbor-labs/invoicer-web', { selector: '.mono' })).toBeInTheDocument();
    expect(sent).toHaveLength(1);
    expect(sent[0]).toMatchObject({
      method: 'PATCH',
      path: projectPath,
      body: { repository: { connectionId: github.id, path: 'harbor-labs/invoicer-web' } },
    });
  });

  it('BR-52: pick the plugin, pick the board, save, and the summary shows it', async () => {
    const sent = captureWrites();
    const { user, panel } = await openPanel(seeded('board'));
    expect(within(panel).getByText('No board set. No tickets will be picked up.')).toBeInTheDocument();
    await user.selectOptions(within(panel).getByLabelText('Connected plugin'), jira.id);
    await user.click(await within(panel).findByRole('radio', { name: 'Billing' }));
    await user.click(within(panel).getByRole('button', { name: 'Save board' }));
    await waitFor(() => expect(within(panel).queryByRole('button', { name: 'Save board' })).toBeNull());
    expect(within(panel).getByText('Billing', { exact: true })).toBeInTheDocument();
    expect(sent[0]?.body).toEqual({ board: { connectionId: jira.id, path: 'BILL' } });
  });

  it('BR-53: Save stays off until a pick, and a plugin change empties the choice', async () => {
    const { user, panel } = await openPanel(seeded('board'));
    const save = () => within(panel).getByRole('button', { name: 'Save board' });
    expect(save()).toBeDisabled();
    await user.selectOptions(within(panel).getByLabelText('Connected plugin'), jira.id);
    expect(save()).toBeDisabled();
    await user.click(await within(panel).findByRole('radio', { name: 'Acme product board' }));
    expect(save()).toBeEnabled();
    await user.selectOptions(within(panel).getByLabelText('Connected plugin'), github.id);
    expect(save()).toBeDisabled();
    expect(within(panel).queryByRole('radio', { name: 'Acme product board' })).toBeNull();
  });

  it('BR-20: a 409 shows the Banner in the section, keeps the picker open and Save enabled', async () => {
    const { user, panel } = await openPanel(seeded());
    server.use(refusal(2));
    await user.click(within(panel).getAllByRole('button', { name: 'Change' })[0] as HTMLElement);
    await user.click(await within(panel).findByRole('radio', { name: 'harbor-labs/invoicer-web' }));
    await user.click(within(panel).getByRole('button', { name: 'Save repository' }));
    expect(
      await within(panel).findByText(
        '2 runs are still in progress. Wait for them to finish or stop them, then try again.',
      ),
    ).toBeInTheDocument();
    expect(within(panel).getByRole('link', { name: 'View runs in progress' })).toHaveAttribute(
      'href',
      `/o/alice/p/${projectId}/runs`,
    );
    expect(within(panel).getByRole('radio', { name: 'harbor-labs/invoicer-web' })).toBeChecked();
    expect(within(panel).getByRole('button', { name: 'Save repository' })).toBeEnabled();
  });

  it('BR-48: Clear asks to confirm, then the section is not set and the other stays', async () => {
    const sent = captureWrites();
    const { user, panel } = await openPanel(() => {
      seeded()();
      noRunsInProgress();
    });
    await user.click(within(panel).getAllByRole('button', { name: 'Clear' })[1] as HTMLElement);
    const dialog = await screen.findByRole('dialog', { name: 'Clear the board?' });
    expect(within(dialog).getByText('The connection stays on Connections.')).toBeInTheDocument();
    await user.click(within(dialog).getByRole('button', { name: 'Clear' }));
    expect(await within(panel).findByText('No board set. No tickets will be picked up.')).toBeInTheDocument();
    expect(within(panel).getByText('harbor-labs/invoicer-api', { selector: '.mono' })).toBeInTheDocument();
    expect(sent[0]?.body).toEqual({ board: null });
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
