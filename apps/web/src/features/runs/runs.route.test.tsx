import type { ProjectDto, RunDto, RunStatsDto } from '@agentdesk/contracts';
import { focusManager } from '@tanstack/react-query';
import { act, cleanup, screen, waitFor, within } from '@testing-library/react';
import { http, HttpResponse } from 'msw';
import { beforeEach, afterEach, describe, expect, it, vi } from 'vitest';
import { ids } from '@/mocks/dto/ids';
import { applyMockLists } from '@/mocks/msw/e2eLists';
import { runFixtures } from '@/mocks/dto/runs';
import { mockDb } from '@/mocks/msw/db';
import { server } from '@/mocks/msw/node';
import { applyProjectSpace } from '@/mocks/msw/projectSpaceScenarios';
import { scenarios } from '@/mocks/msw/scenarios';
import { FakeEventSource } from '@/test/fakeEventSource';
import { idleDeadlinesAhead } from '@/test/idleDeadline';
import { renderRoute } from '@/test/renderRoute';
import { expectShellOwnedPage } from '@/test/shellAssert';

const projectId = ids.project.invoicerApi;
const base = `/o/alice/p/${projectId}`;
const runsApi = `/api/projects/${projectId}/runs`;
const ticket12Ref = '12';

/** Records the query strings of GET /runs requests. */
function captureRunListQueries() {
  const queries: string[] = [];
  const listener = ({ request }: { request: Request }) => {
    const url = new URL(request.url);
    if (request.method === 'GET' && url.pathname === runsApi) queries.push(url.search);
  };
  server.events.on('request:start', listener);
  stopCapture = () => server.events.removeListener('request:start', listener);
  return queries;
}
let stopCapture: (() => void) | undefined;
beforeEach(idleDeadlinesAhead);

afterEach(() => {
  stopCapture?.();
  stopCapture = undefined;
  localStorage.clear();
});

const runNumbers = () =>
  screen.queryAllByRole('link', { name: /^Run \d+$/ }).map((a) => Number((a.textContent ?? '').replace('Run ', '')));
const chips = () => screen.getByRole('group', { name: 'Filter by status' });

describe('runs route', () => {
  it('lists every run grouped by ticket, newest group first, with counts on the chips', async () => {
    await renderRoute(`${base}/runs`);
    expect(await screen.findByRole('heading', { level: 1, name: 'Runs' })).toBeInTheDocument();
    expect(runNumbers().sort((a, b) => a - b)).toEqual([52, 54, 55, 56, 57, 60, 61, 62, 63, 64, 65, 66, 175, 176]);
    // Groups by newest run: the two spawners' ticketless runs (176, 175), #152 (66), #151 (65), #150 (64), #151 (63),
    // #142 with its PR #148 (60, 62), #139 (61), ...
    expect(runNumbers().slice(0, 8)).toEqual([176, 175, 66, 65, 64, 63, 60, 62]);
    expect(screen.getByRole('link', { name: 'Run 62' })).toHaveAttribute('href', `${base}/runs/62`);
    expect(within(chips()).getByRole('link', { name: /^All/ })).toHaveTextContent('14');
    expect(within(chips()).getByRole('link', { name: /^All/ })).toHaveAttribute('aria-current', 'page');
    expect(within(chips()).getByRole('link', { name: /^Needs you/ })).toHaveAttribute(
      'href',
      `${base}/runs?filter=needs_you`,
    );
    expect(screen.getByRole('link', { name: /^Ignored/ })).toHaveTextContent('5');
    expect(screen.getByText('Run 62 needs you.')).toBeInTheDocument();
    expect(screen.getByText('Waiting for a slot')).toBeInTheDocument();
    expect(screen.getByText(/^CPU \d+ \/ 64 cores · RAM \d+ \/ 256 GiB$/)).toBeInTheDocument();
  });

  it('BR-24, BR-39: a schedule run shows "Spawned by <name>" in place of a ticket and "Schedule · <owner>"; a Run now run shows the person', async () => {
    await renderRoute(`${base}/runs`);
    await screen.findByRole('heading', { level: 1, name: 'Runs' });
    const rowOf = (n: number) => {
      const row = screen.getByRole('link', { name: `Run ${n}` }).closest('tr');
      if (!row) throw new Error(`no row for run ${n}`);
      return row;
    };
    const scheduled = rowOf(175);
    expect(scheduled).toHaveTextContent('Spawned by Weekly report');
    expect(scheduled).toHaveTextContent('Schedule · kim-hale');
    expect(within(scheduled).queryByRole('link', { name: /^Open in / })).not.toBeInTheDocument();
    const manual = rowOf(176);
    expect(manual).toHaveTextContent('Spawned by Monday report');
    expect(manual).toHaveTextContent('kim-hale');
    expect(manual).not.toHaveTextContent('Schedule ·');
  });

  it('BR-24: the run page of a schedule run is headed "Spawned by <name>", with no ticket link and no chain', async () => {
    await renderRoute(`${base}/runs/175`);
    expect((await screen.findAllByText(/Spawned by.*Weekly report/)).length).toBeGreaterThan(0);
    expect(screen.getAllByText(/Schedule · kim-hale/).length).toBeGreaterThan(0);
    expect(screen.queryByRole('link', { name: 'View issue' })).not.toBeInTheDocument();
    expect(screen.queryByRole('link', { name: 'View PR' })).not.toBeInTheDocument();
  });

  it('BR-24: cancelling a ticketless run says nothing about a ticket comment', async () => {
    mockDb.state.runs = mockDb.state.runs.map((r) =>
      r.number === 175 ? { ...r, status: 'running', startedAt: r.queuedAt, finishedAt: null } : r,
    );
    const { user } = await renderRoute(`${base}/runs/175`);
    await user.click(await screen.findByRole('button', { name: 'Cancel run' }));
    const dialog = screen.getByRole('dialog', { name: 'Cancel run 175?' });
    expect(dialog).toHaveTextContent('Work the agent has not pushed is lost.');
    expect(dialog).not.toHaveTextContent('comment');
  });

  describe('numbers served by runs.stats', () => {
    const idle62 = runFixtures.find((r) => r.projectId === projectId && r.number === 62);
    if (!idle62) throw new Error('run 62 fixture missing');
    // Numbers that the nine listed runs cannot add up to, and an idle run that is not on the list.
    const stats: RunStatsDto = {
      counts: { needs_you: 1, active: 2, queued: 1, ended: 59, all: 63, ignored: 3 },
      today: { total: 9, failed: 1 },
      idleRun: { ...idle62, number: 70, ticketRunCount: 1, linkedTickets: [] },
      nextQueuedNumber: 63,
      capacity: { cpuMillicores: { used: 1000, total: 4000 }, memoryMiB: { used: 2048, total: 8192 }, free: [] },
    };

    it('feeds the chips, the Today line and the banner, whatever the list holds', async () => {
      mockDb.state.runs = mockDb.state.runs.filter((r) => ![64, 65, 66, 175, 176].includes(r.number));
      server.use(http.get(`*${runsApi}/stats`, () => HttpResponse.json(stats)));
      await renderRoute(`${base}/runs`);
      await screen.findByRole('heading', { level: 1, name: 'Runs' });
      expect(runNumbers()).toHaveLength(9);
      const chip = (name: RegExp) => within(chips()).getByRole('link', { name });
      expect(chip(/^Needs you/)).toHaveTextContent('1');
      expect(chip(/^Active/)).toHaveTextContent('2');
      expect(chip(/^Queued/)).toHaveTextContent('1');
      expect(chip(/^Ended/)).toHaveTextContent('59');
      expect(chip(/^All/)).toHaveTextContent('63');
      expect(screen.getByRole('link', { name: /^Ignored/ })).toHaveTextContent('3');
      expect(screen.getByText('Today: 9 runs, 1 failed')).toBeInTheDocument();
      expect(screen.getByText('Run 70 needs you.')).toBeInTheDocument();
      expect(screen.getByText(/so Run 63 is waiting/)).toBeInTheDocument();
    });

    it('queued runs but no idle run: the banner says the next queued run is waiting and names no idle run', async () => {
      server.use(
        http.get(`*${runsApi}/stats`, () => HttpResponse.json({ ...stats, idleRun: null, nextQueuedNumber: 63 })),
      );
      await renderRoute(`${base}/runs`);
      await screen.findByRole('heading', { level: 1, name: 'Runs' });
      expect(await screen.findByText('Run 63 is waiting for a free slot.')).toBeInTheDocument();
      expect(screen.queryByText(/needs you\./)).not.toBeInTheDocument();
      expect(screen.queryByRole('link', { name: 'Answer in terminal' })).not.toBeInTheDocument();
    });

    it('no idle run and no queued run: no banner', async () => {
      server.use(
        http.get(`*${runsApi}/stats`, () => HttpResponse.json({ ...stats, idleRun: null, nextQueuedNumber: null })),
      );
      await renderRoute(`${base}/runs`);
      await screen.findByRole('heading', { level: 1, name: 'Runs' });
      expect(screen.queryByText(/is waiting for a free slot/)).not.toBeInTheDocument();
      expect(screen.queryByText(/needs you\./)).not.toBeInTheDocument();
    });

    it('asks for the stats of the local day and for no unfiltered list or ignored events on another chip', async () => {
      const queries = captureRunListQueries();
      const statsQueries: string[] = [];
      const listener = ({ request }: { request: Request }) => {
        const url = new URL(request.url);
        if (url.pathname === `${runsApi}/stats`) statsQueries.push(url.search);
      };
      server.events.on('request:start', listener);
      try {
        await renderRoute(`${base}/runs?filter=queued`);
        await screen.findByRole('heading', { level: 1, name: 'Runs' });
      } finally {
        server.events.removeListener('request:start', listener);
      }
      const since = new URLSearchParams(statsQueries[0]).get('since');
      expect(since).toBe(new Date(new Date().getFullYear(), new Date().getMonth(), new Date().getDate()).toISOString());
      expect(queries.map((q) => new URLSearchParams(q).get('filter'))).toEqual(['queued']);
      expect(mockDb.requests('GET', `/api/projects/${projectId}/ignored`)).toBe(0);
    });

    it('loads the ignored events, and no run list, only on the Ignored chip', async () => {
      const queries = captureRunListQueries();
      await renderRoute(`${base}/runs?filter=ignored`);
      expect(await screen.findByRole('heading', { level: 2, name: 'Ignored commands' })).toBeInTheDocument();
      expect(mockDb.requests('GET', `/api/projects/${projectId}/ignored`)).toBe(1);
      expect(queries).toEqual([]);
    });
  });

  it('remembers the Grouped by ticket choice after the page is reloaded', async () => {
    const first = await renderRoute(`${base}/runs`);
    const toggle = () => screen.findByRole('button', { name: 'Grouped by ticket' });
    expect(await toggle()).toHaveAttribute('aria-pressed', 'true');
    await first.user.click(await toggle());
    expect(await toggle()).toHaveAttribute('aria-pressed', 'false');

    // A reload: a fresh app on the same browser storage.
    cleanup();
    await renderRoute(`${base}/runs`);
    expect(await toggle()).toHaveAttribute('aria-pressed', 'false');
    await screen.findAllByRole('link', { name: /^Run \d+$/ });
    expect(screen.queryByText(/ of \d+ runs$/)).not.toBeInTheDocument();
  });

  it('shows the list grouped when the stored Grouped by ticket value is unreadable', async () => {
    localStorage.setItem('agentdesk.runs.grouped', 'bogus');
    await renderRoute(`${base}/runs`);
    expect(await screen.findByRole('button', { name: 'Grouped by ticket' })).toHaveAttribute('aria-pressed', 'true');
  });

  describe('remembered filter and search', () => {
    const searchBox = () => screen.getByRole('searchbox', { name: 'Search runs' });
    const viewKey = `agentdesk.runs.view:alice:${projectId}`;

    it('restores the chosen chip and search when the person comes back from another page', async () => {
      const { user, router } = await renderRoute(`${base}/runs`);
      await screen.findByRole('heading', { level: 1, name: 'Runs' });
      await user.click(within(chips()).getByRole('link', { name: /^Needs you/ }));
      await waitFor(() => expect(router.state.location.search).toEqual({ filter: 'needs_you' }));
      await user.type(searchBox(), '62');
      await waitFor(() => expect(router.state.location.search).toEqual({ filter: 'needs_you', q: '62' }));

      await router.navigate({ to: `${base}/runs/62` });
      await waitFor(() => expect(router.state.location.pathname).toBe(`${base}/runs/62`));
      await router.navigate({ to: `${base}/runs` });

      await waitFor(() => expect(router.state.location.search).toEqual({ filter: 'needs_you', q: '62' }));
      await waitFor(() => expect(runNumbers()).toEqual([62]));
      expect(searchBox()).toHaveValue('62');
      expect(within(chips()).getByRole('link', { name: /^Needs you/ })).toHaveAttribute('aria-current', 'page');
    });

    it('restores them after the page is reloaded on the bare runs URL', async () => {
      const first = await renderRoute(`${base}/runs`);
      await screen.findByRole('heading', { level: 1, name: 'Runs' });
      await first.user.click(within(chips()).getByRole('link', { name: /^Ended/ }));
      await waitFor(() => expect(first.router.state.location.search).toEqual({ filter: 'ended' }));

      cleanup();
      const again = await renderRoute(`${base}/runs`);
      await screen.findByRole('heading', { level: 1, name: 'Runs' });
      expect(again.router.state.location.search).toEqual({ filter: 'ended' });
      expect(within(chips()).getByRole('link', { name: /^Ended/ })).toHaveAttribute('aria-current', 'page');
    });

    it('forgets them once the person clears the search and picks All', async () => {
      const first = await renderRoute(`${base}/runs?filter=ended&q=12`);
      await screen.findByRole('heading', { level: 1, name: 'Runs' });
      await first.user.click(screen.getAllByRole('button', { name: 'Clear search' })[0] as HTMLElement);
      await waitFor(() => expect(first.router.state.location.search).toEqual({ filter: 'ended' }));
      await first.user.click(within(chips()).getByRole('link', { name: /^All/ }));
      await waitFor(() => expect(first.router.state.location.search).toEqual({}));

      cleanup();
      const again = await renderRoute(`${base}/runs`);
      await screen.findByRole('heading', { level: 1, name: 'Runs' });
      expect(again.router.state.location.search).toEqual({});
      expect(runNumbers()).toHaveLength(14);
    });

    it('keeps another project out of the remembered view', async () => {
      const first = await renderRoute(`${base}/runs?filter=ended`);
      await screen.findByRole('heading', { level: 1, name: 'Runs' });
      expect(first.router.state.location.search).toEqual({ filter: 'ended' });
      cleanup();
      const other = await renderRoute(`/o/alice/p/${ids.project.invoicerWeb}/runs`);
      await screen.findByRole('heading', { level: 1, name: 'Runs' });
      expect(other.router.state.location.search).toEqual({});
    });

    it('leaves a link that carries its own filter alone', async () => {
      localStorage.setItem(viewKey, JSON.stringify({ filter: 'ended', q: '12' }));
      const { router } = await renderRoute(`${base}/runs?filter=queued`);
      await screen.findByRole('heading', { level: 1, name: 'Runs' });
      expect(router.state.location.search).toEqual({ filter: 'queued' });
    });

    it('keeps the saved view when a link opens a bare page of the list', async () => {
      localStorage.setItem(viewKey, JSON.stringify({ filter: 'ended', q: '12' }));
      await renderRoute(`${base}/runs?page=2`);
      await screen.findByRole('heading', { level: 1, name: 'Runs' });
      expect(JSON.parse(localStorage.getItem(viewKey) ?? 'null')).toEqual({ filter: 'ended', q: '12' });
    });

    it('ignores a stored value it cannot read', async () => {
      localStorage.setItem(viewKey, '{not json');
      const { router } = await renderRoute(`${base}/runs`);
      await screen.findByRole('heading', { level: 1, name: 'Runs' });
      expect(router.state.location.search).toEqual({});
    });
  });

  it('?filter=needs_you requests filter=needs_you and shows the idle and paused runs', async () => {
    const queries = captureRunListQueries();
    await renderRoute(`${base}/runs?filter=needs_you`);
    await screen.findByRole('heading', { level: 1, name: 'Runs' });
    expect(queries.some((q) => new URLSearchParams(q).get('filter') === 'needs_you')).toBe(true);
    expect(runNumbers()).toEqual([64, 62]);
    expect(within(chips()).getByRole('link', { name: /^Needs you/ })).toHaveAttribute('aria-current', 'page');
  });

  it('?filter=bogus falls back to all', async () => {
    const { router } = await renderRoute(`${base}/runs?filter=bogus`);
    await screen.findByRole('heading', { level: 1, name: 'Runs' });
    expect(runNumbers()).toHaveLength(14);
    expect(within(chips()).getByRole('link', { name: /^All/ })).toHaveAttribute('aria-current', 'page');
    expect(router.state.location.search).toEqual({});
  });

  it('?filter=ignored shows the ignored commands with their reasons and the connection warning', async () => {
    // The webhook fixtures are dated 12 Nov; pin the clock near them so "silent for too long" does not depend on today.
    vi.useFakeTimers({ shouldAdvanceTime: true, toFake: ['Date'], now: new Date('2026-11-12T15:00:00.000Z') });
    try {
      await renderRoute(`${base}/runs?filter=ignored`);
      expect(await screen.findByRole('heading', { level: 2, name: 'Ignored commands' })).toBeInTheDocument();
      const rows = within(screen.getByRole('table')).getAllByRole('row').slice(1);
      expect(rows).toHaveLength(5);
      expect(within(rows[0] as HTMLElement).getByText('Not a collaborator')).toBeInTheDocument();
      expect(within(rows[0] as HTMLElement).getByText('/code-build')).toBeInTheDocument();
      expect(screen.getByText('Ticket reached its run limit')).toBeInTheDocument();
      expect(screen.getByText('Same skill already running')).toBeInTheDocument();
      expect(screen.getByText("Ticket labels don't match")).toBeInTheDocument();
      expect(screen.getByText('No rule for this command')).toBeInTheDocument();
      expect(screen.getByRole('link', { name: /^Ignored/ })).toHaveAttribute('aria-current', 'page');
      // invoicer-api's webhook is healthy: no banner.
      expect(screen.queryByText(/No webhooks from GitHub/)).not.toBeInTheDocument();
    } finally {
      vi.useRealTimers();
    }
  });

  it('BR-14: the problems view of a silent project says nothing the page would not', async () => {
    const docs = ids.project.docsSite;
    await renderRoute(`/o/alice/p/${docs}/runs?filter=ignored`);
    await screen.findByRole('heading', { level: 1, name: 'Runs' });
    expect(screen.queryByText(/No webhooks from GitHub/)).toBeNull();
  });

  it('BR-14: the problems view shows the status line of Repository and board', async () => {
    await renderRoute(`${base}/runs?filter=ignored`, {
      scenario: () => {
        const row = mockDb.state.projects.find((p) => p.id === projectId);
        if (row) row.codeHealth = 'needs_reconnect';
      },
    });
    await screen.findByRole('heading', { level: 1, name: 'Runs' });
    expect(
      await within(screen.getByRole('main')).findByText("Runs can't start. Reconnect GitHub."),
    ).toBeInTheDocument();
    expect(screen.getByRole('link', { name: 'Open Repository and board' })).toHaveAttribute(
      'href',
      `/o/alice/p/${projectId}/desk/agent?tab=github`,
    );
  });

  it('TC-43.4, TC-48.1: the bar shows the org and project switchers, the Project menu has Runs current, and the logo goes to the org projects', async () => {
    const { router, user } = await renderRoute(`${base}/runs`);
    await screen.findByRole('heading', { level: 1, name: 'Runs' });
    const bar = screen.getAllByRole('banner').filter((b) => !b.closest('main'))[0]!;
    expect(within(bar).getByRole('button', { name: /^Switch scope/ })).toBeVisible();
    expect(within(bar).getByRole('button', { name: /^Switch project, currently/ })).toBeVisible();
    const menu = screen.getByRole('navigation', { name: 'Project menu' });
    expect(within(menu).getByRole('link', { name: /^Runs/ })).toHaveAttribute('aria-current', 'page');
    expect(within(bar).queryByRole('link', { name: 'Project settings' })).not.toBeInTheDocument();
    await user.click(within(bar).getAllByRole('link', { name: /Agent Desk/ })[0]!);
    await waitFor(() => expect(router.state.location.pathname).toBe('/o/alice/projects'));
  });

  it('the Project menu opens Configure with Connections and keeps Spawners after Skills (dependency order)', async () => {
    await renderRoute(`${base}/runs`);
    await screen.findByRole('heading', { level: 1, name: 'Runs' });
    const menu = screen.getByRole('navigation', { name: 'Project menu' });
    const labels = within(menu)
      .getAllByRole('link')
      .map((a) => a.textContent?.trim());
    expect(labels.indexOf('Connections')).toBe(labels.indexOf('Runs2 needs you') + 1);
    expect(labels.indexOf('Spawners')).toBe(labels.indexOf('Skills') + 1);
    expect(within(menu).getByRole('link', { name: 'Spawners' })).toHaveAttribute('href', `${base}/desk/spawners`);
  });

  it('clicking a filter chip gives a clean URL that the route reads back', async () => {
    const { router, user } = await renderRoute(`${base}/runs`);
    await screen.findByRole('heading', { level: 1, name: 'Runs' });
    await user.click(within(chips()).getByRole('link', { name: /^Queued/ }));
    await waitFor(() => expect(router.state.location.searchStr).toBe('?filter=queued'));
    expect(router.state.location.search).toEqual({ filter: 'queued' });
    await waitFor(() => expect(runNumbers()).toEqual([63]));
  });

  it('?q=12 stays a plain number-like string in hrefs and URL, and narrows the list', async () => {
    mockDb.state.runs = mockDb.state.runs.map((r) =>
      r.number === 55 || r.number === 57 ? { ...r, ticket: r.ticket && { ...r.ticket, ref: ticket12Ref } } : r,
    );
    const { router, user } = await renderRoute(`${base}/runs?q=12`);
    await screen.findByRole('heading', { level: 1, name: 'Runs' });
    expect(router.state.location.search).toEqual({ q: '12' });
    expect(runNumbers().sort((a, b) => a - b)).toEqual([55, 57]);
    const ended = within(chips()).getByRole('link', { name: /^Ended/ });
    expect(ended).toHaveAttribute('href', `${base}/runs?filter=ended&q=12`);
    await user.click(ended);
    await waitFor(() => expect(router.state.location.searchStr).toBe('?filter=ended&q=12'));
    expect(router.state.location.search).toEqual({ filter: 'ended', q: '12' });
    expect(router.state.location.href).not.toContain('%22');
  });

  it('?filter=ignored&q=139 keeps the search on every filter chip link', async () => {
    await renderRoute(`${base}/runs?filter=ignored&q=139`);
    await screen.findByRole('heading', { level: 2, name: 'Ignored commands' });
    expect(within(chips()).getByRole('link', { name: /^Ended/ })).toHaveAttribute(
      'href',
      `${base}/runs?filter=ended&q=139`,
    );
    expect(screen.getByRole('link', { name: /^Ignored/ })).toHaveAttribute('href', `${base}/runs?filter=ignored&q=139`);
  });

  it('?filter=active lists every active run, idle included, matching its chip count', async () => {
    await renderRoute(`${base}/runs?filter=active`);
    await screen.findByRole('heading', { level: 1, name: 'Runs' });
    expect(runNumbers().sort((a, b) => a - b)).toEqual([61, 62]);
    expect(within(chips()).getByRole('link', { name: /^Active/ })).toHaveTextContent('2');
  });

  it('runs used per ticket count every run of the ticket, not only the filtered ones', async () => {
    const issue131 = mockDb.state.runs.find((r) => r.number === 55)?.ticket;
    if (!issue131) throw new Error('run 55 fixture missing');
    mockDb.state.runs = mockDb.state.runs.map((r) => (r.number === 63 ? { ...r, ticket: issue131 } : r));
    await renderRoute(`${base}/runs?filter=queued`);
    await screen.findByRole('heading', { level: 1, name: 'Runs' });
    expect(runNumbers()).toEqual([63]);
    expect(screen.getByText('Issue #131 (2 of 10 runs) → PR #133 (2 of 10 runs)')).toBeInTheDocument();
  });

  it('refetches the rows and the chip counts together on window focus', async () => {
    vi.useFakeTimers({ shouldAdvanceTime: true, toFake: ['Date'] });
    try {
      await renderRoute(`${base}/runs`);
      await screen.findByRole('heading', { level: 1, name: 'Runs' });
      expect(within(chips()).getByRole('link', { name: /^Needs you/ })).toHaveTextContent('2');
      // Run 61 goes idle while the tab is in the background; the cached data is now past its 30 s stale time.
      const run61 = mockDb.state.runs.find((r) => r.number === 61);
      if (!run61) throw new Error('run 61 fixture missing');
      run61.status = 'idle';
      run61.idleSince = new Date().toISOString();
      vi.setSystemTime(Date.now() + 60_000);
      act(() => {
        focusManager.setFocused(false);
        focusManager.setFocused(true);
      });
      await waitFor(() => expect(within(chips()).getByRole('link', { name: /^Needs you/ })).toHaveTextContent('3'));
      const row61 = screen.getByRole('link', { name: 'Run 61' }).closest('tr');
      if (!row61) throw new Error('row 61 missing');
      expect(within(row61).getByText(/Waiting \dm/)).toBeInTheDocument();
      expect(within(chips()).getByRole('link', { name: /^Active/ })).toHaveTextContent('2');
    } finally {
      focusManager.setFocused(undefined);
      vi.useRealTimers();
    }
  });

  describe('issue and linked PR runs', () => {
    /** Ticket header rows: the table rows with no Run link. */
    const headers = () =>
      screen.getAllByRole('row').filter((r) => within(r).queryByRole('link', { name: /^Run \d+$/ }) === null);
    const headerOf = (name: string | RegExp) => {
      const row = headers().find((r) => within(r).queryByRole('link', { name }) !== null);
      if (!row) throw new Error('no header row for ' + name);
      return row;
    };

    it('shows issue #142 and PR #148 under one ticket header', async () => {
      await renderRoute(`${base}/runs`);
      await screen.findByRole('heading', { level: 1, name: 'Runs' });
      const header = headerOf('Ticket 142');
      expect(header).toHaveTextContent('Issue #142 (1 of 10 runs) → PR #148 (1 of 10 runs)');
      expect(headers().some((r) => within(r).queryByRole('link', { name: /Pull request 148$/ }))).toBe(false);
      const rows: HTMLElement[] = [];
      for (
        let el = header.nextElementSibling;
        el && el.querySelector('a[href*="/runs/"]');
        el = el.nextElementSibling
      ) {
        rows.push(el as HTMLElement);
      }
      expect(rows.map((r) => within(r).getByRole('link', { name: /^Run \d+$/ }).textContent)).toEqual([
        'Run 60',
        'Run 62',
      ]);
    });

    it("a PR's old unlinked run and its new linked run show two headers", async () => {
      const template = mockDb.state.runs.find((r) => r.number === 62);
      if (!template) throw new Error('run 62 fixture missing');
      mockDb.state.runs = [
        ...mockDb.state.runs,
        {
          ...template,
          id: ids.run(1, 40),
          number: 40,
          queuedAt: '2026-01-01T00:00:00.000Z',
          linkedIssueRefs: undefined,
        },
      ];
      await renderRoute(`${base}/runs`);
      await screen.findByRole('heading', { level: 1, name: 'Runs' });
      expect(screen.getByRole('link', { name: 'Ticket 142' })).toBeInTheDocument();
      const pr = headerOf(/Pull request 148$/);
      expect(pr).toHaveTextContent('2 of 10 runs');
    });

    it("grouped, a page holding only the PR's linked runs is led by the issue", async () => {
      applyMockLists({
        runs: { total: 19 },
        ticketRuns: [
          { kind: 'issue', number: 12 },
          { kind: 'pr', number: 13, linked: [12] },
        ],
      });
      await renderRoute(`${base}/runs`);
      await screen.findByRole('navigation', { name: 'Pagination' });
      expect(runNumbers()).toContain(2);
      expect(runNumbers()).not.toContain(1);
      expect(screen.getByRole('link', { name: 'Issue #12' })).toBeInTheDocument();
      expect(screen.getByText('Issue #12 (1 of 10 runs) → PR #13 (1 of 10 runs)')).toBeInTheDocument();
    });
  });

  describe('with more runs than one API page', () => {
    // 120 newer runs on their own tickets, and ticket 12's two runs as the oldest (numbers 1 and 2).
    function seedMany() {
      const template = mockDb.state.runs.find((r) => r.number === 60);
      if (!template) throw new Error('run 60 fixture missing');
      const extra = Array.from({ length: 120 }, (_, i) => ({
        ...template,
        id: ids.run(1, 100 + i),
        number: 100 + i,
        ticket: template.ticket && { ...template.ticket, ref: String(500 + i) },
      }));
      const old = [1, 2].map((n) => ({
        ...template,
        id: ids.run(1, n),
        number: n,
        ticket: template.ticket && { ...template.ticket, ref: ticket12Ref },
      }));
      mockDb.state.runs = [...mockDb.state.runs, ...extra, ...old];
    }

    it('"All" shows 20 rows of a page and counts every run from the server', async () => {
      seedMany();
      const queries = captureRunListQueries();
      await renderRoute(`${base}/runs`);
      await screen.findByRole('heading', { level: 1, name: 'Runs' });
      expect(runNumbers()).toHaveLength(20);
      expect(within(chips()).getByRole('link', { name: /^All/ })).toHaveTextContent('136');
      expect(within(chips()).getByRole('link', { name: /^Ended/ })).toHaveTextContent(String(10 + 122));
      expect(queries.map((q) => new URLSearchParams(q).get('pageSize'))).toEqual(['20']);
    });

    it('?q= asks the server for the search and finds its oldest runs', async () => {
      seedMany();
      const queries = captureRunListQueries();
      await renderRoute(`${base}/runs?q=12`);
      await screen.findByRole('heading', { level: 1, name: 'Runs' });
      expect(runNumbers()).toEqual([1, 2]);
      expect(queries.some((q) => new URLSearchParams(q).get('q') === '12')).toBe(true);
      expect(screen.getByText('2 of 10 runs')).toBeInTheDocument();
    });
  });

  describe('search', () => {
    const searchBox = () => screen.getByRole('searchbox', { name: 'Search runs' });
    const qsOf = (queries: string[]) => queries.map((q) => new URLSearchParams(q).get('q'));

    it('shows the ?q= text in the box and asks the server for it', async () => {
      const queries = captureRunListQueries();
      const { router } = await renderRoute(`${base}/runs?q=${encodeURIComponent('kim-hale')}`);
      await screen.findByRole('heading', { level: 1, name: 'Runs' });
      expect(searchBox()).toHaveValue('kim-hale');
      expect(qsOf(queries)).toContain('kim-hale');
      expect(router.state.location.search).toEqual({ q: 'kim-hale' });
    });

    it('typing updates the list once after a pause, puts q in the URL and resets the page', async () => {
      mockDb.state.runs = mockDb.state.runs.map((r) =>
        r.number === 64 ? { ...r, ticket: r.ticket && { ...r.ticket, title: 'Zebra crossing fix' } } : r,
      );
      const queries = captureRunListQueries();
      const { user, router } = await renderRoute(`${base}/runs?page=2`);
      await screen.findByRole('heading', { level: 1, name: 'Runs' });
      const before = queries.length;
      await user.type(searchBox(), 'zebra');
      await waitFor(() => expect(runNumbers()).toEqual([64]));
      // Keystrokes inside the pause are not sent one by one: only the final text reaches the server.
      expect(qsOf(queries.slice(before)).filter((q) => q !== null)).toEqual(['zebra']);
      expect(router.state.location.search).toEqual({ q: 'zebra' });
    });

    it('keeps the query across a status chip and a page change', async () => {
      const { user, router } = await renderRoute(`${base}/runs?q=kim`);
      await screen.findByRole('heading', { level: 1, name: 'Runs' });
      const ended = within(chips()).getByRole('link', { name: /^Ended/ });
      expect(ended).toHaveAttribute('href', `${base}/runs?filter=ended&q=kim`);
      await user.click(ended);
      await waitFor(() => expect(router.state.location.search).toEqual({ filter: 'ended', q: 'kim' }));
    });

    it('the clear button empties the box and the URL and shows the full list again', async () => {
      const { user, router } = await renderRoute(`${base}/runs?q=nomatchatall`);
      expect(
        await screen.findByRole('heading', { level: 2, name: 'No runs match “nomatchatall”' }),
      ).toBeInTheDocument();
      await user.click(screen.getAllByRole('button', { name: 'Clear search' })[0] as HTMLElement);
      await waitFor(() => expect(router.state.location.search).toEqual({}));
      expect(searchBox()).toHaveValue('');
      await waitFor(() => expect(runNumbers()).toHaveLength(14));
    });

    it('an empty search result shows the query, apart from the status-filter empty state', async () => {
      await renderRoute(`${base}/runs?q=nomatchatall`);
      expect(
        await screen.findByRole('heading', { level: 2, name: 'No runs match “nomatchatall”' }),
      ).toBeInTheDocument();
      expect(screen.queryByRole('heading', { name: 'No runs match this filter' })).not.toBeInTheDocument();
    });

    it('the Ignored view has no search box (there is nothing there to search)', async () => {
      await renderRoute(`${base}/runs?filter=ignored&q=abc`);
      await screen.findByRole('heading', { level: 2, name: 'Ignored commands' });
      expect(screen.queryByRole('searchbox')).not.toBeInTheDocument();
    });
  });

  describe('paging', () => {
    /** Replaces the project's runs with `total` runs numbered 1..total, each on its own ticket unless `ticketOf` says. */
    function seedRuns(
      total: number,
      opts: { from?: number; status?: RunDto['status']; ticketOf?: (n: number) => string } = {},
    ) {
      const template = mockDb.state.runs.find((r) => r.number === (opts.from ?? 60));
      if (!template) throw new Error('template run missing');
      const ticketOf = opts.ticketOf ?? String;
      mockDb.state.runs = [
        ...mockDb.state.runs.filter((r) => r.projectId !== projectId),
        ...Array.from({ length: total }, (_, i) => {
          const n = i + 1;
          const ref = ticketOf(n);
          return {
            ...template,
            id: ids.run(1, n),
            number: n,
            status: opts.status ?? 'succeeded',
            queuedAt: new Date(Date.UTC(2026, 0, 1, 0, 0, n)).toISOString(),
            ticket: template.ticket && { ...template.ticket, ref },
          };
        }),
      ];
    }
    const nav = () => screen.getByRole('navigation', { name: 'Pagination' });
    /** The wide page list comes first; jsdom shows both lists, the CSS container query picks one. */
    const pageButton = (n: number) => {
      const [button] = screen.getAllByRole('button', { name: `Page ${n}` });
      if (!button) throw new Error(`no Page ${n} button`);
      return button;
    };

    it('63 runs: 20 rows and "Showing 1–20 of 63"; Page 4 shows 3 rows and ?page=4', async () => {
      seedRuns(63);
      const { user, router } = await renderRoute(`${base}/runs`);
      await screen.findByRole('navigation', { name: 'Pagination' });
      expect(runNumbers()).toHaveLength(20);
      expect(nav()).toHaveTextContent('Showing 1–20 of 63');
      await user.click(pageButton(4));
      await waitFor(() => expect(runNumbers()).toHaveLength(3));
      expect(router.state.location.search).toEqual({ page: '4' });
      expect(nav()).toHaveTextContent('Showing 61–63 of 63');
    });

    it('?page=99 is replaced by the last page; ?page=abc shows page 1', async () => {
      seedRuns(63);
      const { router } = await renderRoute(`${base}/runs?page=99`);
      await waitFor(() => expect(router.state.location.search).toEqual({ page: '4' }));
      await waitFor(() => expect(runNumbers()).toHaveLength(3));
      cleanup();
      const again = await renderRoute(`${base}/runs?page=abc`);
      await screen.findByRole('navigation', { name: 'Pagination' });
      expect(runNumbers()).toHaveLength(20);
      expect(nav()).toHaveTextContent('Showing 1–20 of 63');
      expect(again.router.state.location.search).toEqual({});
    });

    it('TC-15.3: from ?page=3 every chip and the grouped toggle land on page 1, and no filter or search href carries page', async () => {
      seedRuns(63);
      const { user, router } = await renderRoute(`${base}/runs?page=3&q=12`);
      await screen.findByRole('heading', { level: 1, name: 'Runs' });
      const links = [...within(chips()).getAllByRole('link'), screen.getByRole('link', { name: /^Ignored/ })];
      expect(links.length).toBeGreaterThanOrEqual(6);
      for (const l of links) {
        const href = l.getAttribute('href') ?? '';
        expect(href, href).not.toContain('page');
        expect(href, href).toContain('q=12');
      }
      await user.click(screen.getByRole('button', { name: 'Grouped by ticket' }));
      await waitFor(() => expect(router.state.location.search).not.toHaveProperty('page'));
    });

    it('TC-15.3: changing the search from ?page=3 shows page 1 of the filtered result', async () => {
      // 25 runs on ticket 12 and 38 on their own tickets; the search is ?q=.
      seedRuns(63, { ticketOf: (n) => (n <= 25 ? '12' : String(n)) });
      const { router } = await renderRoute(`${base}/runs?page=3`);
      await screen.findByRole('navigation', { name: 'Pagination' });
      expect(nav()).toHaveTextContent('Showing 41–60 of 63');
      await router.navigate({
        to: '/o/$org/p/$project/runs',
        params: { org: 'alice', project: projectId },
        search: { q: '12' },
      });
      await waitFor(() => expect(nav()).toHaveTextContent('Showing 1–20 of 25'));
      expect(runNumbers()).toHaveLength(20);
      expect(router.state.location.search).toEqual({ q: '12' });
    });

    it('grouped: a ticket split across pages shows its header on both with the same "N of max runs"', async () => {
      // Newest first: numbers 63..44 are page 1; runs 45, 44 and 43 (positions 19, 20, 21) share one ticket.
      seedRuns(63, { ticketOf: (n) => (n >= 43 && n <= 45 ? '9000' : String(n)) });
      const { user } = await renderRoute(`${base}/runs`);
      await screen.findByRole('navigation', { name: 'Pagination' });
      expect(screen.getAllByText('3 of 10 runs')).toHaveLength(1);
      expect(
        runNumbers()
          .slice(-2)
          .sort((a, b) => a - b),
      ).toEqual([44, 45]);
      await user.click(pageButton(2));
      await waitFor(() => expect(runNumbers()).toContain(43));
      expect(runNumbers()).toHaveLength(20);
      expect(screen.getAllByText('3 of 10 runs')).toHaveLength(1);
    });

    it('"Rows per page" 50 shows 50 rows on page 1', async () => {
      seedRuns(63);
      const { user } = await renderRoute(`${base}/runs?page=2`);
      await screen.findByRole('navigation', { name: 'Pagination' });
      await user.selectOptions(screen.getByLabelText('Rows per page'), '50');
      await waitFor(() => expect(runNumbers()).toHaveLength(50));
      expect(nav()).toHaveTextContent('Showing 1–50 of 63');
    });

    it('while page 2 is held, page 1 stays with the table and nav busy and every control disabled', async () => {
      seedRuns(63);
      const page2 = await (await fetch(`http://localhost:3000${runsApi}?filter=all&page=2&pageSize=20`)).json();
      const { user } = await renderRoute(`${base}/runs`);
      await screen.findByRole('navigation', { name: 'Pagination' });
      let release: () => void = () => undefined;
      const held = new Promise<void>((resolve) => {
        release = resolve;
      });
      server.use(
        http.get(`*${runsApi}`, async () => {
          await held;
          return HttpResponse.json(page2);
        }),
      );
      await user.click(pageButton(2));
      await waitFor(() => expect(nav()).toHaveAttribute('aria-busy', 'true'));
      expect(screen.getByRole('table')).toHaveAttribute('aria-busy', 'true');
      expect(runNumbers()).toHaveLength(20);
      expect(runNumbers()).toContain(63);
      // The control still describes the page on screen, not the one being loaded.
      expect(nav()).toHaveTextContent('Showing 1–20 of 63');
      expect(pageButton(1)).toHaveAttribute('aria-current', 'page');
      expect(pageButton(2)).not.toHaveAttribute('aria-current');
      for (const control of [...within(nav()).getAllByRole('button'), screen.getByLabelText('Rows per page')]) {
        expect(control).toBeDisabled();
      }
      release();
      await waitFor(() => expect(nav()).toHaveAttribute('aria-busy', 'false'));
      expect(runNumbers()).not.toContain(63);
      expect(nav()).toHaveTextContent('Showing 21–40 of 63');
      expect(pageButton(2)).toHaveAttribute('aria-current', 'page');
    });

    it('while the 50-row page is held, the 20 rows stay and the control still reads "Showing 1–20"', async () => {
      seedRuns(63);
      const page50 = await (await fetch(`http://localhost:3000${runsApi}?filter=all&page=1&pageSize=50`)).json();
      const { user } = await renderRoute(`${base}/runs`);
      await screen.findByRole('navigation', { name: 'Pagination' });
      let release: () => void = () => undefined;
      const held = new Promise<void>((resolve) => {
        release = resolve;
      });
      server.use(
        http.get(`*${runsApi}`, async () => {
          await held;
          return HttpResponse.json(page50);
        }),
      );
      await user.selectOptions(screen.getByLabelText('Rows per page'), '50');
      await waitFor(() => expect(nav()).toHaveAttribute('aria-busy', 'true'));
      expect(runNumbers()).toHaveLength(20);
      expect(nav()).toHaveTextContent('Showing 1–20 of 63');
      expect(screen.getByLabelText('Rows per page')).toHaveValue('20');
      release();
      await waitFor(() => expect(runNumbers()).toHaveLength(50));
      expect(nav()).toHaveTextContent('Showing 1–50 of 63');
      expect(screen.getByLabelText('Rows per page')).toHaveValue('50');
    });

    it('Runs needs-you filter: while page 2 is held, the control still reads "Showing 1–20" with Page 1 current; then the new range', async () => {
      seedRuns(21, { from: 62, status: 'idle' });
      const { user } = await renderRoute(`${base}/runs?filter=needs_you`);
      await screen.findByRole('navigation', { name: 'Pagination' });
      const page2Body = await (
        await fetch(`http://localhost:3000${runsApi}?filter=needs_you&page=2&pageSize=20`)
      ).json();
      let release: () => void = () => undefined;
      const held = new Promise<void>((resolve) => {
        release = resolve;
      });
      server.use(
        http.get(`*${runsApi}`, async ({ request }) => {
          if (new URL(request.url).searchParams.get('page') !== '2') return undefined;
          await held;
          return HttpResponse.json(page2Body);
        }),
      );
      await user.click(pageButton(2));
      await waitFor(() => expect(nav()).toHaveAttribute('aria-busy', 'true'));
      expect(runNumbers()).toHaveLength(20);
      expect(nav()).toHaveTextContent('Showing 1–20 of 21');
      expect(pageButton(1)).toHaveAttribute('aria-current', 'page');
      release();
      await waitFor(() => expect(nav()).toHaveAttribute('aria-busy', 'false'));
      expect(nav()).toHaveTextContent('Showing 21–21 of 21');
      expect(pageButton(2)).toHaveAttribute('aria-current', 'page');
    });

    it('Runs needs-you filter: 21 runs show 20 rows; Page 2 shows 1 row and "Showing 21–21 of 21"', async () => {
      seedRuns(21, { from: 62, status: 'idle' });
      const { user } = await renderRoute(`${base}/runs?filter=needs_you`);
      await screen.findByRole('navigation', { name: 'Pagination' });
      expect(runNumbers()).toHaveLength(20);
      await user.click(pageButton(2));
      await waitFor(() => expect(runNumbers()).toHaveLength(1));
      expect(nav()).toHaveTextContent('Showing 21–21 of 21');
    });
  });

  describe('paged ignored list', () => {
    const nav = () => screen.getByRole('navigation', { name: 'Pagination' });
    const ignoredRows = () => within(screen.getByRole('table')).getAllByRole('row').slice(1);
    /** Ignored events, newest first, as the server holds them. */
    function seedIgnored(count: number) {
      mockDb.state.ignored[projectId] = Array.from({ length: count }, (_, i) => ({
        id: ids.ignored(1000 + i),
        receivedAt: new Date(Date.UTC(2026, 0, 1, 0, 0, count - i)).toISOString(),
        ticketRef: String(500 + i),
        ticketKind: null,
        command: 'code-build',
        author: 'mallory',
        outcome: 'ignored_unauthorized',
        detail: 'not allowed',
        pendingTriggerId: null,
      }));
    }

    it('27 ignored: 20 rows; Page 2 shows 7 rows and "Showing 21–27 of 27"; the chip count stays 27', async () => {
      seedIgnored(27);
      const { user } = await renderRoute(`${base}/runs?filter=ignored`);
      await screen.findByRole('navigation', { name: 'Pagination' });
      expect(ignoredRows()).toHaveLength(20);
      expect(screen.getByRole('link', { name: /^Ignored/ })).toHaveTextContent('27');
      await user.click(screen.getAllByRole('button', { name: 'Page 2' })[0] as HTMLElement);
      await waitFor(() => expect(ignoredRows()).toHaveLength(7));
      expect(nav()).toHaveTextContent('Showing 21–27 of 27');
      expect(screen.getByRole('link', { name: /^Ignored/ })).toHaveTextContent('27');
    });

    it('while page 2 is held, the control still reads "Showing 1–20" with Page 1 current; then the new range', async () => {
      seedIgnored(27);
      const { user } = await renderRoute(`${base}/runs?filter=ignored`);
      await screen.findByRole('navigation', { name: 'Pagination' });
      const ignoredApi = `/api/projects/${projectId}/ignored`;
      const page2Body = await (await fetch(`http://localhost:3000${ignoredApi}?page=2&pageSize=20`)).json();
      let release: () => void = () => undefined;
      const held = new Promise<void>((resolve) => {
        release = resolve;
      });
      server.use(
        http.get(`*${ignoredApi}`, async ({ request }) => {
          if (new URL(request.url).searchParams.get('page') !== '2') return undefined;
          await held;
          return HttpResponse.json(page2Body);
        }),
      );
      await user.click(screen.getAllByRole('button', { name: 'Page 2' })[0] as HTMLElement);
      await waitFor(() => expect(nav()).toHaveAttribute('aria-busy', 'true'));
      expect(ignoredRows()).toHaveLength(20);
      expect(nav()).toHaveTextContent('Showing 1–20 of 27');
      expect(within(nav()).getAllByRole('button', { name: 'Page 1' })[0]).toHaveAttribute('aria-current', 'page');
      release();
      await waitFor(() => expect(nav()).toHaveAttribute('aria-busy', 'false'));
      expect(nav()).toHaveTextContent('Showing 21–27 of 27');
      expect(within(nav()).getAllByRole('button', { name: 'Page 2' })[0]).toHaveAttribute('aria-current', 'page');
    });

    it('from page 3 of All, the Ignored chip lands on page 1 of the ignored list', async () => {
      seedIgnored(27);
      const { user, router } = await renderRoute(`${base}/runs?page=3`);
      await screen.findByRole('heading', { level: 1, name: 'Runs' });
      await user.click(screen.getByRole('link', { name: /^Ignored/ }));
      await screen.findByRole('heading', { level: 2, name: 'Ignored commands' });
      expect(router.state.location.search).toEqual({ filter: 'ignored' });
      expect(await screen.findByRole('navigation', { name: 'Pagination' })).toHaveTextContent('Showing 1–20 of 27');
    });

    it('20 ignored: no pagination control', async () => {
      seedIgnored(20);
      await renderRoute(`${base}/runs?filter=ignored`);
      await screen.findByRole('heading', { level: 2, name: 'Ignored commands' });
      expect(ignoredRows()).toHaveLength(20);
      expect(screen.queryByRole('navigation', { name: 'Pagination' })).not.toBeInTheDocument();
    });
  });

  it('shows the empty state when no run matches', async () => {
    mockDb.state.runs = mockDb.state.runs.filter((r) => r.projectId !== projectId);
    await renderRoute(`${base}/runs?filter=queued`);
    expect(await screen.findByRole('heading', { name: 'No runs match this filter' })).toBeInTheDocument();
    expect(screen.getByRole('link', { name: 'Show all runs' })).toHaveAttribute('href', `${base}/runs`);
  });

  it('shows an error with retry when the list fails', async () => {
    scenarios.serverError('runs.list');
    await renderRoute(`${base}/runs`);
    expect(await screen.findByRole('button', { name: /retry/i })).toBeInTheDocument();
  });
});

describe('old needs-you address', () => {
  it('TC-30.1: shows "Page not found" with the project menu, no redirect and no needs-you list', async () => {
    const { router } = await renderRoute(`${base}/needs-you`);
    expect(await screen.findByRole('heading', { name: 'Page not found' })).toBeInTheDocument();
    expect(router.state.location.pathname).toBe(`${base}/needs-you`);
    expect(screen.getByRole('navigation', { name: 'Project menu' })).toBeInTheDocument();
    expect(screen.queryByRole('link', { name: /^Open run \d+ in Agent Desk$/ })).not.toBeInTheDocument();
    expect(screen.queryByText('No runs need you right now.')).not.toBeInTheDocument();
  });
});

describe('runs route, PR states', () => {
  const prStatesPath = `/api/projects/${projectId}/tickets/pr-states`;
  const stateWords = /^(Open|Draft|Merged|Closed)$/;

  /** The refs of every GET pr-states request, one array per request. */
  function captureAskedRefs() {
    const asked: string[][] = [];
    const listener = ({ request }: { request: Request }) => {
      const url = new URL(request.url);
      if (url.pathname === prStatesPath) asked.push(url.searchParams.getAll('ref'));
    };
    server.events.on('request:start', listener);
    stopCapture = () => server.events.removeListener('request:start', listener);
    return asked;
  }
  const askedSet = (asked: string[][]) => [...new Set(asked.flat())].sort((a, b) => Number(a) - Number(b));

  /** The table row (header or run) that holds the link `name`. */
  const rowOf = (name: string | RegExp) => {
    const row = screen.getAllByRole('row').find((r) => within(r).queryByRole('link', { name }) !== null);
    if (!row) throw new Error(`no row for ${String(name)}`);
    return row;
  };
  /** The banner: the nearest ancestor of its title that holds a PR ticket. */
  const bannerOf = (title: string) => {
    let el: HTMLElement | null = screen.getByText(title);
    while (el && within(el).queryByText(/^PR #\d+$/) === null) el = el.parentElement;
    if (!el) throw new Error('no banner');
    return el;
  };

  it('rows and the banner show their PR state', async () => {
    await renderRoute(`${base}/runs`);
    await screen.findByRole('heading', { level: 1, name: 'Runs' });
    await waitFor(() => expect(within(rowOf('Run 62')).getByLabelText('Merged')).toBeInTheDocument());
    expect(within(bannerOf('Run 62 needs you.')).getByLabelText('Merged')).toBeInTheDocument();
    expect(within(rowOf('Run 56')).getByLabelText('Open')).toBeInTheDocument();
    expect(within(rowOf('Run 57')).getByLabelText('Open')).toBeInTheDocument();
  });

  it('a PR run whose ticket ref is pr-102 is asked as ref=102 and coloured', async () => {
    const asked = captureAskedRefs();
    applyMockLists({ ticketRuns: [{ kind: 'pr', number: 102 }] });
    await renderRoute(`${base}/runs`);
    await screen.findByRole('heading', { level: 1, name: 'Runs' });
    await waitFor(() => expect(within(rowOf(/Pull request pr-102$/)).getByLabelText('Open')).toBeInTheDocument());
    expect(askedSet(asked)).toContain('102');
    expect(askedSet(asked)).not.toContain('pr-102');
    expect(within(rowOf('Run 1')).getByLabelText('Open')).toBeInTheDocument();
  });

  it("asks for an off-page idle run's PR", async () => {
    const asked = captureAskedRefs();
    applyMockLists({ runs: { total: 25 }, ticketRuns: [{ kind: 'pr', number: 106, status: 'idle' }] });
    await renderRoute(`${base}/runs`);
    await screen.findByRole('navigation', { name: 'Pagination' });
    await waitFor(() => expect(askedSet(asked)).toContain('106'));
    await waitFor(() => expect(within(bannerOf('Run 1 needs you.')).getByLabelText('Merged')).toBeInTheDocument());
  });

  it('an issue-only page sends no PR-state request', async () => {
    applyMockLists({ ticketRuns: [{ kind: 'issue', number: 120 }] });
    await renderRoute(`${base}/runs`);
    await screen.findByRole('link', { name: 'Run 1' });
    expect(mockDb.requests('GET', prStatesPath)).toBe(0);
  });

  it('page 2 asks for its own refs and keeps known states meanwhile', async () => {
    const asked = captureAskedRefs();
    applyMockLists({
      runs: { total: 25 },
      ticketRuns: [
        { kind: 'pr', number: 102 },
        { kind: 'pr', number: 104 },
      ],
    });
    const { user } = await renderRoute(`${base}/runs`);
    await screen.findByRole('navigation', { name: 'Pagination' });
    await user.click(screen.getAllByRole('button', { name: 'Page 2' })[0] as HTMLElement);
    await waitFor(() => expect(askedSet(asked)).toEqual(expect.arrayContaining(['102', '104'])));
    await waitFor(() => expect(screen.getAllByLabelText(stateWords).length).toBeGreaterThan(0));
  });

  it('the Ignored view colours PR rows and leaves issue rows alone', async () => {
    const asked = captureAskedRefs();
    applyMockLists({ ignored: 10 });
    await renderRoute(`${base}/runs?filter=ignored`);
    await screen.findByRole('table');
    await waitFor(() => expect(screen.getAllByLabelText(stateWords)).toHaveLength(4));
    expect(askedSet(asked)).toEqual(['102', '104', '106', '108', '110']);
    for (const w of ['Open', 'Draft', 'Merged', 'Closed']) expect(screen.getAllByLabelText(w)).toHaveLength(1);
  });

  it.each(['partial', 'error'] as const)('%s leaves icons neutral with no banner or toast', async (scenario) => {
    scenarios.prStates(scenario);
    applyMockLists({ ignored: 10 });
    await renderRoute(`${base}/runs?filter=ignored`);
    await screen.findByRole('table');
    await waitFor(() => expect(mockDb.requests('GET', prStatesPath)).toBeGreaterThanOrEqual(1));
    // partial still answers #102 and #106; error answers nothing.
    await waitFor(() => expect(screen.queryAllByLabelText(stateWords)).toHaveLength(scenario === 'partial' ? 2 : 0));
    expect(screen.queryByLabelText('Draft')).not.toBeInTheDocument();
    expect(screen.queryByLabelText('Closed')).not.toBeInTheDocument();
    expect(screen.queryByRole('alert')).not.toBeInTheDocument();
  });
});

describe('runs route, usage', () => {
  it('shows the Usage cell from the list payload', async () => {
    const target = mockDb.state.runs.find((r) => r.projectId === projectId && r.number === 60);
    if (!target) throw new Error('run 60 missing');
    target.usage = {
      inputTokens: 6120,
      cacheReadTokens: 38400,
      cacheWriteTokens: 2100,
      outputTokens: 1593,
      reasoningTokens: null,
      totalInputTokens: 46620,
      totalTokens: 48213,
      modelCount: 1,
      estimatedCostUsd: 0.42,
      partial: false,
      models: [],
      priceAsOfEarliest: null,
      priceAsOfLatest: null,
      priceSource: null,
    };
    await renderRoute(`${base}/runs`);
    const link = await screen.findByRole('link', { name: 'Run 60' });
    const row = link.closest('tr');
    if (!row) throw new Error('no row');
    const cell = within(row).getByText(/48\.2k · ~\$0\.42/);
    expect(cell.closest('td')).toHaveAttribute('title', '48,213 tokens in total, estimated cost $0.42, 1 model');
  });
});

describe('runs route, repository and board health', () => {
  const sicken = (over: Partial<ProjectDto>) => () => {
    const row = mockDb.state.projects.find((p) => p.id === projectId);
    if (!row) throw new Error('project missing');
    Object.assign(row, over);
  };
  const reconnect = (provider: string) =>
    `${provider} no longer accepts this connection. Reconnect it to keep runs starting.`;
  /** The board on its own connection: a shared connection's problem is the repository's. */
  const jiraBoard = { boardProvider: 'jira', boardConnectionId: ids.connection.dev } as const;
  const boardReconnect = (provider: string) =>
    `Tickets aren't picked up. Reconnect ${provider}. Comments in the repository still work.`;
  const menu = () => screen.getByRole('navigation', { name: 'Project menu' });
  const pageLink = () => screen.getByRole('link', { name: 'Open Repository and board' });
  const pageHref = `/o/alice/p/${projectId}/desk/agent?tab=github`;

  it('BR-14: shows the status of Repository and board for a revoked board connection, with a link to the page', async () => {
    await renderRoute(`${base}/runs`, {
      scenario: sicken({ ...jiraBoard, boardHealth: 'needs_reconnect', boardPath: 'OPS' }),
    });
    await screen.findByRole('heading', { level: 1, name: 'Runs' });
    expect(await within(screen.getByRole('main')).findByText(boardReconnect('Jira'))).toBeInTheDocument();
    expect(pageLink()).toHaveAttribute('href', pageHref);
    const board = await within(menu()).findByRole('region', { name: 'Board' });
    expect(within(board).getByText('Needs reconnect')).toBeInTheDocument();
  });

  it.each(['member', 'viewer'] as const)(
    'BR-57: a %s sees the banner, "Ask an admin of this project to fix it." and no link',
    async (role) => {
      await renderRoute(`${base}/runs`, {
        scenario: () => {
          applyProjectSpace(mockDb, { role });
          sicken({ ...jiraBoard, boardHealth: 'needs_reconnect' })();
        },
      });
      await screen.findByRole('heading', { level: 1, name: 'Runs' });
      expect(await within(screen.getByRole('main')).findByText(boardReconnect('Jira'))).toBeInTheDocument();
      expect(screen.getByText(/Ask an admin of this project to fix it\./)).toBeInTheDocument();
      expect(screen.queryByRole('link', { name: 'Open Repository and board' })).toBeNull();
    },
  );

  it('BR-57: a project admin gets the link to Repository and board', async () => {
    await renderRoute(`${base}/runs`, {
      scenario: () => {
        applyProjectSpace(mockDb, { role: 'projectAdmin' });
        sicken({ ...jiraBoard, boardHealth: 'needs_reconnect' })();
      },
    });
    await screen.findByRole('heading', { level: 1, name: 'Runs' });
    expect(await within(screen.getByRole('main')).findByText(boardReconnect('Jira'))).toBeInTheDocument();
    expect(pageLink()).toHaveAttribute('href', pageHref);
  });

  it('BR-43: a project with no repository says to choose one', async () => {
    await renderRoute(`${base}/runs`, {
      scenario: sicken({ codeConnectionId: null, codeProvider: null, repoPath: null }),
    });
    await screen.findByRole('heading', { level: 1, name: 'Runs' });
    expect(
      await within(screen.getByRole('main')).findByText("Runs can't start. Choose a repository."),
    ).toBeInTheDocument();
    expect(pageLink()).toHaveAttribute('href', pageHref);
  });

  it('BR-42: a project with no board shows no warning', async () => {
    await renderRoute(`${base}/runs`, {
      scenario: sicken({ boardConnectionId: null, boardProvider: null, boardPath: null }),
    });
    await screen.findByRole('heading', { level: 1, name: 'Runs' });
    expect(screen.queryByText(/No board/)).toBeNull();
    expect(screen.queryByRole('link', { name: 'Open Repository and board' })).toBeNull();
  });

  it('shows "{Provider} is unavailable" for a board whose plugin is no longer installed', async () => {
    await renderRoute(`${base}/runs`, {
      scenario: () => {
        scenarios.connectionsUninstalledProvider();
        sicken({ boardProvider: 'trello', boardConnectionId: ids.connection.dev, boardHealth: 'unavailable' })();
      },
    });
    await screen.findByRole('heading', { level: 1, name: 'Runs' });
    expect(
      await within(screen.getByRole('main')).findByText(
        "Tickets aren't picked up. Trello is unavailable. Comments in the repository still work.",
      ),
    ).toBeInTheDocument();
    const board = await within(menu()).findByRole('region', { name: 'Board' });
    expect(within(board).getByText('Unavailable')).toBeInTheDocument();
  });

  it('shows no banner while both sides work', async () => {
    await renderRoute(`${base}/runs`);
    await screen.findByRole('heading', { level: 1, name: 'Runs' });
    expect(screen.queryByText('Needs reconnect')).toBeNull();
    expect(screen.queryByText(/is unavailable$/)).toBeNull();
  });

  it('shows the connection state on a live run that can no longer report back', async () => {
    await renderRoute(`${base}/runs/62`, {
      scenario: sicken({ ...jiraBoard, boardHealth: 'needs_reconnect' }),
    });
    expect(await screen.findByText(reconnect('Jira'))).toBeInTheDocument();
    expect(screen.getByText('The agent is waiting for your answer')).toBeInTheDocument();
  });
});

describe('runs route, removed connections and no link banner', () => {
  const flag = (over: Partial<ProjectDto>) => () => {
    const row = mockDb.state.projects.find((p) => p.id === projectId);
    if (!row) throw new Error('project missing');
    Object.assign(row, over);
  };
  const removed = (provider: string, kind: 'board' | 'repository') =>
    `This project's ${kind} connection was removed. Runs cannot start from it until an admin connects ${provider} again.`;

  it('shows no "Link your {Provider} account" banner for a project on another board provider (BR-23, TC-23.2)', async () => {
    await renderRoute(`${base}/runs`, {
      scenario: flag({ boardProvider: 'jira', codeProvider: 'github' }),
    });
    await screen.findByRole('heading', { level: 1, name: 'Runs' });
    expect(screen.queryByText(/^Link your /)).toBeNull();
    expect(screen.queryByRole('link', { name: 'Link' })).toBeNull();
  });

  it('an admin with connection:create sees the not-connected notice with Open Connections (TC-27.1)', async () => {
    await renderRoute(`${base}/runs`, {
      scenario: () => {
        flag({ boardProvider: 'jira', codeProvider: 'github' })();
        scenarios.projectConnectionMissing('board');
      },
    });
    expect(await screen.findByText('Jira is not connected')).toBeInTheDocument();
    expect(screen.getByText(removed('Jira', 'board'))).toBeInTheDocument();
    expect(screen.getByRole('link', { name: 'Open Connections' })).toHaveAttribute(
      'href',
      `/o/alice/p/${projectId}/desk/connections`,
    );
  });

  it('a member without connection:create sees the same notice and no Open Connections (TC-27.2)', async () => {
    await renderRoute(`${base}/runs`, {
      scenario: () => {
        applyProjectSpace(mockDb, { role: 'member' });
        flag({ boardProvider: 'jira', codeProvider: 'github' })();
        scenarios.projectConnectionMissing('code');
      },
    });
    expect(await screen.findByText('GitHub is not connected')).toBeInTheDocument();
    expect(screen.getByText(removed('GitHub', 'repository'))).toBeInTheDocument();
    expect(screen.queryByRole('link', { name: 'Open Connections' })).toBeNull();
  });

  it('names both removed sides', async () => {
    await renderRoute(`${base}/runs`, {
      scenario: () => {
        flag({ boardProvider: 'jira', codeProvider: 'github' })();
        scenarios.projectConnectionMissing('both');
      },
    });
    expect(await screen.findByText('Jira is not connected')).toBeInTheDocument();
    expect(screen.getByText('GitHub is not connected')).toBeInTheDocument();
  });

  it('shows no not-connected notice for a project whose connections are token or app based (TC-27.4)', async () => {
    await renderRoute(`${base}/runs`);
    await screen.findByRole('heading', { level: 1, name: 'Runs' });
    expect(screen.queryByText(/is not connected$/)).toBeNull();
  });
});

describe('runs route, in the app shell', () => {
  const menu = () => screen.getByRole('navigation', { name: 'Project menu' });
  const runsLink = () => within(menu()).getByRole('link', { name: /^Runs/ });

  it('has one Project menu, one main and the Runs item current', async () => {
    await renderRoute(`${base}/runs`);
    await screen.findByRole('heading', { level: 1, name: 'Runs' });
    expectShellOwnedPage('Runs', { menu: 'Project menu' });
    expect(runsLink()).toHaveAttribute('aria-current', 'page');
    expect(within(menu()).getByRole('link', { name: 'All projects' })).toHaveAttribute('href', '/o/alice/projects');
  });

  it('the repository block shows the repository, its branch and a repository link', async () => {
    const trigger = mockDb.state.triggers[projectId];
    if (!trigger) throw new Error('trigger missing');
    trigger.webhook = { lastEventAt: new Date().toISOString(), lastEventAction: null };
    await renderRoute(`${base}/runs`);
    const block = await within(menu()).findByRole('region', { name: 'Repository' });
    expect(block).toHaveTextContent('branch main');
    expect(await within(block).findByRole('img', { name: 'Connected' })).toBeInTheDocument();
    expect(within(block).getByRole('link', { name: 'harbor-labs / invoicer-api' })).toHaveAttribute('target', '_blank');
  });

  it('the repository block omits the branch when the project has none', async () => {
    const row = mockDb.state.projects.find((p) => p.id === projectId);
    if (!row) throw new Error('project missing');
    row.defaultBranch = null;
    await renderRoute(`${base}/runs`);
    const block = await within(menu()).findByRole('region', { name: 'Repository' });
    expect(block).not.toHaveTextContent('main');
  });

  it('the repository block shows the warning of a silent webhook', async () => {
    const trigger = mockDb.state.triggers[projectId];
    if (!trigger) throw new Error('trigger missing');
    trigger.webhook = { lastEventAt: '2020-01-01T00:00:00.000Z', lastEventAction: null };
    await renderRoute(`${base}/runs`);
    const block = await within(menu()).findByRole('region', { name: 'Repository' });
    expect(await within(block).findByText('Board: No webhooks for 2 days')).toBeInTheDocument();
  });

  it('the repository block shows the error of a failing poll', async () => {
    const row = mockDb.state.projects.find((p) => p.id === projectId);
    const trigger = mockDb.state.triggers[projectId];
    if (!row || !trigger) throw new Error('project missing');
    row.triggerMode = 'polling';
    trigger.polling = { ...trigger.polling, lastError: 'rate limited' };
    await renderRoute(`${base}/runs`);
    const block = await within(menu()).findByRole('region', { name: 'Repository' });
    expect(await within(block).findByText('Board: Polling failed: rate limited')).toBeInTheDocument();
  });

  it('the needs you badge follows the project stream and hides at zero', async () => {
    await renderRoute(`${base}/runs`);
    await screen.findByRole('heading', { level: 1, name: 'Runs' });
    expect(await within(runsLink()).findByText(/^2/)).toBeInTheDocument();
    const source = FakeEventSource.matching(`/api/projects/${projectId}/events`).at(-1);
    if (!source) throw new Error('no project stream');
    act(() => source.open());
    act(() =>
      source.emit('run', {
        runId: ids.run(1, 62),
        number: 62,
        status: 'succeeded',
        seq: 90,
        agentNote: null,
        activity: null,
        activityRev: 0,
      }),
    );
    await waitFor(() => expect(within(runsLink()).getByText(/^1/)).toBeInTheDocument());
    act(() =>
      source.emit('run', {
        runId: ids.run(1, 64),
        number: 64,
        status: 'succeeded',
        seq: 91,
        agentNote: null,
        activity: null,
        activityRev: 0,
      }),
    );
    await waitFor(() => expect(within(runsLink()).queryByText(/^\d+$/)).not.toBeInTheDocument());
  });

  it('keeps the Ignored view: no search box, the Ignored chip current', async () => {
    await renderRoute(`${base}/runs?filter=ignored`);
    expect(await screen.findByRole('heading', { level: 1, name: 'Runs' })).toBeInTheDocument();
    expect(screen.getByRole('link', { name: /^Ignored/ })).toHaveAttribute('aria-current', 'page');
    expect(screen.queryByRole('textbox', { name: 'Search runs' })).not.toBeInTheDocument();
  });
});
