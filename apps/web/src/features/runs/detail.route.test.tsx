import { focusManager } from '@tanstack/react-query';
import { act, cleanup, screen, waitFor, within } from '@testing-library/react';
import { beforeEach, afterEach, describe, expect, it, vi } from 'vitest';
import { scrollbackText } from '@/mocks/dto/events';
import { agentListId, ids } from '@/mocks/dto/ids';
import { blockedSitesRun } from '@/mocks/dto/runs';
import { runnerIds } from '@/mocks/dto/runners';
import {
  FINISHED_AFTER_PAUSE_RUN,
  NOTHING_ENDED_RUN,
  NOTHING_PAUSED_RUN,
  SCROLLBACK_ENDED_RUN,
  STOPPED_RUN,
  STOP_IDLE_RUN,
  STOP_RUNNING_RUN,
  TRANSCRIPT_CLAUDE_RUN,
  TRANSCRIPT_FLAKY_RUN,
  TRANSCRIPT_LONG_RUN,
  sessionEventFixtures,
  sessionRunFixtures,
  sessionTranscriptFixtures,
} from '@/mocks/dto/sessionRuns';
import { mockDb } from '@/mocks/msw/db';
import { setActivityScenario } from '@/mocks/msw/handlers';
import { jsonResponse, routeHandler } from '@/mocks/msw/http';
import { server } from '@/mocks/msw/node';
import { scenarios } from '@/mocks/msw/scenarios';
import { FakeEventSource } from '@/test/fakeEventSource';
import { FakeWebSocket } from '@/test/fakeWebSocket';
import { idleDeadlinesAhead } from '@/test/idleDeadline';
import { FakeXterm } from '@/test/fakeXterm';
import { renderRoute } from '@/test/renderRoute';
import { expectShellOwnedPage } from '@/test/shellAssert';

const projectId = ids.project.invoicerApi;
const base = `/o/alice/p/${projectId}`;
const runId = (n: number) => ids.run(1, n);
const dbRun = (n: number) => {
  const r = mockDb.state.runs.find((x) => x.projectId === projectId && x.number === n);
  if (!r) throw new Error(`run ${n} missing`);
  return r;
};

/** Holds the route's answer until `release()`; then answers 202. */
function holdAction(key: 'runs.finish' | 'runs.cancel') {
  let release = () => {};
  const gate = new Promise<void>((resolve) => {
    release = resolve;
  });
  server.use(
    routeHandler(key, async () => {
      await gate;
      return jsonResponse(null, 202);
    }),
  );
  return () => release();
}

/** The top bar (a header inside main is the page header, not a banner landmark). */
const banner = () => {
  const bar = screen.getAllByRole('banner').find((b) => !b.closest('main'));
  if (!bar) throw new Error('no top bar');
  return bar;
};
/** The run's page header: title, status, ticket and the run actions. */
const runHeader = () => {
  const h = within(screen.getByRole('main')).getByRole('heading', { level: 1 }).closest('header');
  if (!h) throw new Error('no page header');
  return h;
};

/** The server accepts the action (202) but the run stays as it is (the worker ends it later). */
function acceptWithoutEnding(key: 'runs.finish' | 'runs.cancel') {
  server.use(routeHandler(key, async () => jsonResponse(null, 202)));
}

beforeEach(idleDeadlinesAhead);

afterEach(() => {
  vi.useRealTimers();
});

describe('run detail route', () => {
  it('an idle run renders the idle state with Finish enabled', async () => {
    await renderRoute(`${base}/runs/62`);
    expect(await screen.findByText('The agent is waiting for your answer')).toBeInTheDocument();
    expect(screen.getByRole('navigation', { name: 'Breadcrumb' })).toHaveTextContent('Run 62');
    const finish = screen.getAllByRole('button', { name: 'Finish run' });
    expect(finish).toHaveLength(2);
    for (const b of finish) expect(b).toBeEnabled();
    expect(screen.getByRole('button', { name: 'Cancel run' })).toBeEnabled();
    expect(screen.getByText('Waiting for you')).toBeInTheDocument();
    // In-app links carry real hrefs.
    expect(
      within(screen.getByRole('navigation', { name: 'Breadcrumb' })).getByRole('link', { name: /^Runs/ }),
    ).toHaveAttribute('href', `${base}/runs`);
  });

  it('a queued run waiting for organization room shows the Waiting for capacity notice with its place (#367)', async () => {
    const queued = dbRun(62);
    queued.status = 'queued';
    queued.waitReason = 'org_full';
    queued.queuePosition = 2;
    await renderRoute(`${base}/runs/62`);
    const notice = await screen.findByRole('status', { name: 'Waiting for capacity' });
    expect(notice).toHaveTextContent('Waiting for capacity: organization is full. Queue position: 2');
  });

  describe('Pull request section', () => {
    const section = () => {
      const s = screen.getByText('Pull request').closest('section');
      if (!s) throw new Error('no Pull request section');
      return s;
    };

    it('an ended run whose ticket has a linked PR shows that PR with its title and link', async () => {
      await renderRoute(`${base}/runs/60`);
      await screen.findByRole('complementary', { name: 'Run context' });
      const pr = await waitFor(section);
      expect(within(pr).getByText('PR #148')).toBeInTheDocument();
      expect(within(pr).getByText(/^Export invoices as CSV/)).toBeInTheDocument();
      expect(within(pr).getByRole('link', { name: /Open in GitHub/ })).toHaveAttribute(
        'href',
        'https://github.com/harbor-labs/invoicer-api/pull/148',
      );
    });

    it('a ticket with no linked PR shows no Pull request section', async () => {
      await renderRoute(`${base}/runs/61`);
      await screen.findByRole('complementary', { name: 'Run context' });
      expect(screen.queryByText('Pull request')).not.toBeInTheDocument();
      expect(screen.queryByText(/None yet/)).not.toBeInTheDocument();
    });
  });

  describe('mixed run refs (BR-17, TC-17.1, TC-17.2)', () => {
    const mixed = (changeRequest: boolean) => {
      const r = dbRun(62);
      r.ticketProvider = 'fake-board';
      r.ticket = r.ticket && { ...r.ticket, ref: 'FB-12', url: 'https://board.example.com/FB-12' };
      r.changeRequest = changeRequest ? { ref: '#7', url: 'https://fake.example.com/r/7', provider: 'fake' } : null;
    };

    it('mixed run shows an icon link per ref, "Open FB-12 in Fake Board" and "Open #7 in Fake"', async () => {
      mixed(true);
      await renderRoute(`${base}/runs/62`);
      const header = await waitFor(() => {
        const h = runHeader();
        within(h).getByRole('link', { name: 'Open #7 in Fake' });
        return h;
      });
      expect(within(header).getByText('FB-12')).toBeInTheDocument();
      expect(within(header).getByText('#7')).toBeInTheDocument();
      expect(within(header).getByRole('link', { name: 'Open FB-12 in Fake Board' })).toHaveAttribute(
        'href',
        'https://board.example.com/FB-12',
      );
      expect(within(header).getByRole('link', { name: 'Open #7 in Fake' })).toHaveAttribute(
        'href',
        'https://fake.example.com/r/7',
      );
    });

    it('no change request shows only the ticket ref', async () => {
      mixed(false);
      await renderRoute(`${base}/runs/62`);
      const header = await waitFor(() => {
        const h = runHeader();
        within(h).getByRole('link', { name: 'Open FB-12 in Fake Board' });
        return h;
      });
      expect(within(header).queryByRole('link', { name: /^Open .* in Fake$/ })).not.toBeInTheDocument();
      expect(within(header).getByText('No change request yet')).toBeInTheDocument();
    });
  });

  it('same-provider refs get one distinct icon link each, with a tooltip and a new-tab target (#748)', async () => {
    const r = dbRun(62);
    r.ticketProvider = 'github';
    r.ticket = r.ticket && { ...r.ticket, ref: '#41', url: 'https://github.com/a/b/issues/41' };
    const crs = [42, 43].map((n) => ({ ref: `#${n}`, url: `https://github.com/a/b/pull/${n}`, provider: 'github' }));
    r.changeRequest = crs[0] ?? null;
    r.changeRequests = crs;
    await renderRoute(`${base}/runs/62`);
    const links = await waitFor(() => {
      const found = within(runHeader()).getAllByRole('link', { name: /^Open / });
      expect(found).toHaveLength(3);
      return found;
    });
    const expected = [
      ['Open #41 in GitHub', 'https://github.com/a/b/issues/41'],
      ['Open #42 in GitHub', 'https://github.com/a/b/pull/42'],
      ['Open #43 in GitHub', 'https://github.com/a/b/pull/43'],
    ] as const;
    expected.forEach(([name, href], i) => {
      const link = links[i];
      expect(link).toHaveAccessibleName(name);
      expect(link).toHaveAttribute('title', name);
      expect(link).toHaveAttribute('href', href);
      expect(link).toHaveAttribute('target', '_blank');
      expect(link).toHaveAttribute('rel', 'noopener noreferrer');
      // Icon only: no visible text.
      expect(link).toHaveTextContent(/^$/);
      expect(link?.querySelector('svg')).not.toBeNull();
    });
  });

  describe('the run bar (BR-46, BR-47)', () => {
    it("TC-46.1, TC-43.5: has crumbs only, org / project / Runs / Run 62 (TC-46.2: Runs links to the project's list), with no tabs and the bell", async () => {
      await renderRoute(`${base}/runs/62`);
      await screen.findByText('The agent is waiting for your answer');
      const crumbs = within(banner()).getByRole('navigation', { name: 'Breadcrumb' });
      expect(within(crumbs).getByRole('button', { name: /^Switch scope/ })).toBeVisible();
      expect(within(crumbs).getByRole('button', { name: /^Switch project, currently/ })).toBeVisible();
      expect(within(crumbs).getByRole('link', { name: 'Runs' })).toHaveAttribute('href', `${base}/runs`);
      expect(within(crumbs).getByText('Run 62')).toHaveAttribute('aria-current', 'page');
      expect(within(banner()).queryByRole('navigation', { name: 'Organization sections' })).not.toBeInTheDocument();
      expect(within(banner()).queryByRole('navigation', { name: 'Project sections' })).not.toBeInTheDocument();
      expect(within(banner()).getByRole('button', { name: 'Notifications (coming soon)' })).toBeInTheDocument();
    });

    it('TC-46.3: the project crumb opens the switcher with the org projects', async () => {
      const { user } = await renderRoute(`${base}/runs/62`);
      await screen.findByText('The agent is waiting for your answer');
      await user.click(within(banner()).getByRole('button', { name: /^Switch project, currently/ }));
      const menu = await screen.findByRole('dialog', { name: 'Projects' });
      const other = await within(menu).findByRole('link', { name: /invoicer-web/ });
      expect(other).toHaveAttribute('href', `/o/alice/p/${ids.project.invoicerWeb}/runs`);
    });

    it('BR-17, TC-47.4: the owner expands the menu, presses All projects, and Members opens from the org menu', async () => {
      const { user, router } = await renderRoute(`${base}/runs/62`);
      await screen.findByText('The agent is waiting for your answer');
      await user.click(screen.getByRole('button', { name: 'Expand menu' }));
      await user.click(await screen.findByRole('link', { name: 'All projects' }));
      const side = await screen.findByRole('navigation', { name: 'Organization menu' });
      await user.click(within(side).getByRole('link', { name: 'Members' }));
      await waitFor(() => expect(router.state.location.pathname).toBe('/o/alice/settings/members'));
    });

    it("TC-48.2: the logo opens the org's Projects page", async () => {
      const { user, router } = await renderRoute(`${base}/runs/62`);
      await screen.findByText('The agent is waiting for your answer');
      await user.click(within(banner()).getByRole('link', { name: 'Agent Desk, all projects' }));
      await waitFor(() => expect(router.state.location.pathname).toBe('/o/alice/projects'));
    });

    it('BR-19, TC-47.2: a project admin reaches the org menu with Projects and Invitations only', async () => {
      const { user } = await renderRoute(`/o/acme/p/${projectId}/runs/62`, {
        scenario: () => {
          scenarios.onboarding('projectAdmin');
          idleDeadlinesAhead(); // the scenario reseeds the runs
        },
      });
      await screen.findByText('The agent is waiting for your answer');
      await user.click(screen.getByRole('button', { name: 'Expand menu' }));
      await user.click(await screen.findByRole('link', { name: 'All projects' }));
      const side = await screen.findByRole('navigation', { name: 'Organization menu' });
      expect(
        within(side)
          .getAllByRole('link')
          .map((a) => a.textContent),
      ).toEqual(['Projects', 'Invitations']);
    });

    it('BR-18: a viewer reaches the org menu with Projects only', async () => {
      const { user } = await renderRoute(`/o/acme/p/${projectId}/runs/62`, {
        scenario: () => {
          scenarios.onboarding('viewer');
          idleDeadlinesAhead(); // the scenario reseeds the runs
        },
      });
      await screen.findByText('The agent is waiting for your answer');
      await user.click(screen.getByRole('button', { name: 'Expand menu' }));
      await user.click(await screen.findByRole('link', { name: 'All projects' }));
      const side = await screen.findByRole('navigation', { name: 'Organization menu' });
      expect(within(side).getAllByRole('link')).toHaveLength(1);
      expect(within(side).getByRole('link', { name: 'Projects' })).toBeInTheDocument();
    });
  });

  it('shows the final prompt of a run behind Show, and Not recorded for an older run', async () => {
    const recorded = await renderRoute(`${base}/runs/60`);
    const show = await screen.findByRole('button', { name: 'Show Prompt' });
    expect(show).toHaveAttribute('aria-expanded', 'false');
    expect(screen.queryByRole('region', { name: 'Final prompt' })).not.toBeInTheDocument();
    await recorded.user.click(show);
    expect(await screen.findByRole('region', { name: 'Final prompt' })).toBeVisible();
    cleanup();
    await renderRoute(`${base}/runs/62`);
    expect(await screen.findByText('Not recorded')).toBeInTheDocument();
  });

  it("shows the signed-in user in the top bar and the project's run limit per ticket", async () => {
    const project = mockDb.state.projects.find((p) => p.id === projectId);
    if (!project) throw new Error('project missing');
    project.maxRunsPerTicket = 7;
    await renderRoute(`${base}/runs/62`);
    expect(await screen.findByText('max 7 runs')).toBeInTheDocument();
    expect(within(banner()).getByText('AL')).toBeInTheDocument();
    expect(within(banner()).queryByText('KH')).not.toBeInTheDocument();
  });

  it('hides the run cap in the chain header when the project limit is unlimited (0)', async () => {
    const project = mockDb.state.projects.find((p) => p.id === projectId);
    if (!project) throw new Error('project missing');
    project.maxRunsPerTicket = 0;
    await renderRoute(`${base}/runs/62`);
    expect(await screen.findByText('Chain on this ticket')).toBeInTheDocument();
    expect(screen.queryByText('max 0 runs')).not.toBeInTheDocument();
  });

  it('Finish posts and shows "Finishing…" on the run until the server answers', async () => {
    const release = holdAction('runs.finish');
    const { user } = await renderRoute(`${base}/runs/62`);
    const [topFinish] = await screen.findAllByRole('button', { name: 'Finish run' });
    if (!topFinish) throw new Error('no Finish button');
    await user.click(topFinish);
    expect(await within(runHeader()).findByText('Finishing…')).toBeInTheDocument();
    await waitFor(() => expect(mockDb.requests('POST', `/api/runs/${runId(62)}/finish`)).toBe(1));
    // A second click while it is in flight sends nothing.
    for (const b of screen.getAllByRole('button', { name: 'Finish run' })) expect(b).toBeDisabled();

    dbRun(62).status = 'succeeded';
    dbRun(62).finishedAt = new Date().toISOString();
    release();
    expect(await screen.findByText(/^Succeeded in /)).toBeInTheDocument();
    expect(within(runHeader()).queryByText('Finishing…')).not.toBeInTheDocument();
    expect(mockDb.requests('POST', `/api/runs/${runId(62)}/finish`)).toBe(1);
  });

  it('Finish marks the run in the cached runs lists too', async () => {
    const release = holdAction('runs.finish');
    const { user, router } = await renderRoute(`${base}/runs`);
    await screen.findByRole('heading', { level: 1, name: 'Runs' });
    await router.navigate({ to: `${base}/runs/62` });
    const [topFinish] = await screen.findAllByRole('button', { name: 'Finish run' });
    if (!topFinish) throw new Error('no Finish button');
    await user.click(topFinish);
    await within(runHeader()).findByText('Finishing…');
    await router.navigate({ to: `${base}/runs` });
    expect(await screen.findByText('Finishing…')).toBeInTheDocument();
    release();
  });

  it('cancel answered 409: the note goes away and the problem title is toasted', async () => {
    const { user } = await renderRoute(`${base}/runs/61`, {
      scenario: () => scenarios.problem('runs.cancel', { status: 409, title: 'Run already ended' }),
    });
    await user.click(await screen.findByRole('button', { name: 'Cancel run' }));
    // The refetch after the error is held back: the note must go by the rollback, not by fresh data.
    server.use(routeHandler('runs.byNumber', () => new Promise<Response>(() => {})));
    const dialog = screen.getByRole('dialog', { name: 'Cancel run 61?' });
    await user.click(within(dialog).getByRole('button', { name: 'Cancel run' }));
    expect(await screen.findByRole('alert')).toHaveTextContent('Run already ended');
    expect(within(runHeader()).queryByText('Cancelling…')).not.toBeInTheDocument();
    expect(screen.queryByRole('dialog')).not.toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'Cancel run' })).toBeEnabled();
  });

  it('cancel confirmed: posts, the run ends as cancelled after the refetch', async () => {
    const { user } = await renderRoute(`${base}/runs/61`);
    await user.click(await screen.findByRole('button', { name: 'Cancel run' }));
    await user.click(within(screen.getByRole('dialog')).getByRole('button', { name: 'Cancel run' }));
    expect(await screen.findByText(/^Cancelled at /)).toBeInTheDocument();
    expect(mockDb.requests('POST', `/api/runs/${runId(61)}/cancel`)).toBe(1);
  });

  it('Keep running closes the confirmation without posting', async () => {
    const { user } = await renderRoute(`${base}/runs/61`);
    await user.click(await screen.findByRole('button', { name: 'Cancel run' }));
    await user.click(screen.getByRole('button', { name: 'Keep running' }));
    expect(screen.queryByRole('dialog')).not.toBeInTheDocument();
    expect(mockDb.requests('POST', `/api/runs/${runId(61)}/cancel`)).toBe(0);
  });

  it('a succeeded run shows its stored scrollback from the run log, read-only', async () => {
    await renderRoute(`${base}/runs/60`);
    expect(await screen.findByText(/^Succeeded in /)).toBeInTheDocument();
    // The live terminal (xterm, faked in tests), read-only, with the stored scrollback written once.
    const terminal = await screen.findByRole('group', { name: 'Claude Code terminal' });
    const term = FakeXterm.latest();
    expect(terminal).toContainElement(term.element ?? null);
    expect(term.options.disableStdin).toBe(true);
    expect(term.writes).toEqual([scrollbackText(60)?.replace(/\n/g, '\r\n')]);
    expect(screen.getByRole('tab', { name: /Final scrollback/ })).toBeInTheDocument();
    expect(screen.queryByRole('button', { name: 'Cancel run' })).not.toBeInTheDocument();
    expect(mockDb.requests('GET', `/api/runs/${runId(60)}/log`)).toBe(1);
  });

  it('scrollback text stays text', async () => {
    const events = mockDb.state.runEvents[runId(60)] ?? [];
    for (const e of events) if (e.type === 'scrollback') e.payload = { text: '<img src=x onerror=alert(1)>' };
    await renderRoute(`${base}/runs/60`);
    expect(await screen.findByText('<img src=x onerror=alert(1)>')).toBeInTheDocument();
    expect(document.querySelector('img')).toBeNull();
  });

  it('an unknown run number is not found', async () => {
    await renderRoute(`${base}/runs/999`);
    expect(await screen.findByRole('heading', { name: 'Page not found' })).toBeInTheDocument();
  });

  it('a run number that is not a number is not found', async () => {
    await renderRoute(`${base}/runs/abc`);
    expect(await screen.findByRole('heading', { name: 'Page not found' })).toBeInTheDocument();
  });

  it("another org's run (the API answers 404) is not found", async () => {
    await renderRoute(`${base}/runs/62`, {
      scenario: () => scenarios.problem('runs.byNumber', { status: 404, title: 'Run not found' }),
    });
    expect(await screen.findByRole('heading', { name: 'Page not found' })).toBeInTheDocument();
  });

  describe('accepted (202) while the run is still active', () => {
    const finishPosts = () => mockDb.requests('POST', `/api/runs/${runId(62)}/finish`);
    const byNumberGets = () => mockDb.requests('GET', `/api/projects/${projectId}/runs/62`);

    async function finishAccepted() {
      acceptWithoutEnding('runs.finish');
      const rendered = await renderRoute(`${base}/runs/62`);
      const [topFinish] = await screen.findAllByRole('button', { name: 'Finish run' });
      if (!topFinish) throw new Error('no Finish button');
      const before = byNumberGets();
      await rendered.user.click(topFinish);
      // The settle refetch has landed: the run is still idle.
      await waitFor(() => expect(byNumberGets()).toBeGreaterThan(before));
      await waitFor(() => expect(rendered.queryClient.isFetching()).toBe(0));
      return rendered;
    }

    it('keeps "Finishing…" after the settle refetch, buttons held, no second POST', async () => {
      const { user } = await finishAccepted();
      expect(within(runHeader()).getByText('Finishing…')).toBeInTheDocument();
      expect(screen.getByText('The agent is waiting for your answer')).toBeInTheDocument();
      const buttons = screen.getAllByRole('button', { name: 'Finish run' });
      for (const b of buttons) expect(b).toBeDisabled();
      expect(screen.getByRole('button', { name: 'Cancel run' })).toBeDisabled();
      for (const b of buttons) await user.click(b);
      expect(finishPosts()).toBe(1);
    });

    it('drops the note once a refetch brings the final status', async () => {
      const { queryClient } = await finishAccepted();
      dbRun(62).status = 'succeeded';
      dbRun(62).finishedAt = new Date().toISOString();
      await act(() => queryClient.invalidateQueries());
      expect(await screen.findByText(/^Succeeded in /)).toBeInTheDocument();
      expect(within(runHeader()).queryByText('Finishing…')).not.toBeInTheDocument();
      // The log is refetched with the run, so the stored scrollback of the final run can load.
      expect(mockDb.requests('GET', `/api/runs/${runId(62)}/log`)).toBeGreaterThan(1);
    });

    it('keeps the note through a window-focus refetch', async () => {
      vi.useFakeTimers({ shouldAdvanceTime: true, toFake: ['Date'] });
      await finishAccepted();
      const before = byNumberGets();
      // Past the 30 s stale time, then the window regains focus.
      vi.setSystemTime(Date.now() + 60_000);
      act(() => {
        focusManager.setFocused(false);
        focusManager.setFocused(true);
      });
      await waitFor(() => expect(byNumberGets()).toBeGreaterThan(before));
      await waitFor(() => expect(within(runHeader()).getByText('Finishing…')).toBeInTheDocument());
      for (const b of screen.getAllByRole('button', { name: 'Finish run' })) expect(b).toBeDisabled();
      act(() => focusManager.setFocused(undefined));
    });
  });
});

describe('run detail route, failed in setup', () => {
  it('shows "Setup failed" and the setup version, with a null start time (no NaN)', async () => {
    // Started_at is set when the session starts, so the run has none.
    Object.assign(dbRun(60), {
      status: 'failed',
      startedAt: null,
      exitCode: 1,
      failureReason: 'setup failed (exit 1)',
      failureStage: 'setup',
      setupScriptVersion: 5,
    });
    await renderRoute(`${base}/runs/60`);
    expect(await screen.findAllByText('Setup failed')).not.toHaveLength(0);
    expect(screen.getByRole('link', { name: 'Version 5' })).toHaveAttribute('href', `${base}/desk/runners?tab=script`);
    expect(screen.getByText(/The agent did not start\. Setup version 5/)).toBeInTheDocument();
    expect(screen.getByRole('link', { name: 'Open Runners' })).toHaveAttribute(
      'href',
      `${base}/desk/runners?tab=script`,
    );
    expect(document.body.textContent).not.toMatch(/NaN|Invalid/);
  });

  it('on a run with a runner, links the runner own Setup script tab', async () => {
    Object.assign(dbRun(60), {
      status: 'failed',
      startedAt: null,
      exitCode: 1,
      failureReason: 'setup failed (exit 1)',
      failureStage: 'setup',
      setupScriptVersion: 2,
      runner: { id: runnerIds.largeBuild, name: 'Large build', size: null },
    });
    await renderRoute(`${base}/runs/60`);
    const href = `${base}/desk/runners?runner=${runnerIds.largeBuild}&tab=script`;
    expect(await screen.findByRole('link', { name: 'Large build' })).toHaveAttribute('href', href);
    expect(screen.getByRole('link', { name: 'Open runner Large build' })).toHaveAttribute('href', href);
    expect(screen.queryByRole('link', { name: 'Open Runners' })).not.toBeInTheDocument();
  });
});

describe('run detail route, paused runs and kept sessions', () => {
  const PAUSED = 64;
  const KEPT = 65;
  const EXPIRED = 66;
  const resumePosts = (n: number) => mockDb.requests('POST', `/api/runs/${runId(n)}/resume`);

  /** Holds the resume answer until `release()`, then 204. */
  function holdResume() {
    let release = () => {};
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    server.use(
      routeHandler('runs.resume', async () => {
        await gate;
        return jsonResponse(null, 204);
      }),
    );
    return () => release();
  }

  it('a paused run shows the note, how long it can be resumed, when it paused, Resume and Finish', async () => {
    await renderRoute(`${base}/runs/${PAUSED}`);
    expect(await within(runHeader()).findByText('Paused')).toBeInTheDocument();
    expect(screen.getByText(/^Paused: waiting for your answer\. Can be resumed for \d+ days?\.$/)).toBeInTheDocument();
    expect(screen.getByText('Should the export include voided invoices?')).toBeInTheDocument();
    expect(screen.getByText(/^Paused .*, after 5 min without activity$/)).toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'Resume' })).toBeEnabled();
    expect(screen.getByRole('button', { name: 'Finish' })).toBeEnabled();
    expect(screen.queryByRole('button', { name: 'Cancel run' })).not.toBeInTheDocument();
    expect(screen.queryByText('Reopen session')).not.toBeInTheDocument();
  });

  it('Resume posts once and the page then shows Queued', async () => {
    const { user } = await renderRoute(`${base}/runs/${PAUSED}`);
    await user.click(await screen.findByRole('button', { name: 'Resume' }));
    expect(await within(runHeader()).findByText('Queued')).toBeInTheDocument();
    expect(resumePosts(PAUSED)).toBe(1);
    expect(screen.queryByRole('button', { name: 'Resume' })).not.toBeInTheDocument();
    expect(screen.queryByText(/Can be resumed for/)).not.toBeInTheDocument();
  });

  it('while the resume request is in flight both buttons are disabled and nothing more is sent', async () => {
    const release = holdResume();
    const { user } = await renderRoute(`${base}/runs/${PAUSED}`);
    const resume = await screen.findByRole('button', { name: 'Resume' });
    await user.click(resume);
    await waitFor(() => expect(resume).toBeDisabled());
    expect(screen.getByRole('button', { name: 'Finish' })).toBeDisabled();
    await user.click(resume);
    expect(resumePosts(PAUSED)).toBe(1);
    release();
  });

  it('a 409 shows the server message in a toast and the button works again', async () => {
    const { user } = await renderRoute(`${base}/runs/${PAUSED}`, {
      scenario: () => scenarios.problem('runs.resume', { status: 409, title: 'This run is already being resumed' }),
    });
    const resume = await screen.findByRole('button', { name: 'Resume' });
    await user.click(resume);
    expect(await screen.findByRole('alert')).toHaveTextContent('This run is already being resumed');
    await waitFor(() => expect(resume).toBeEnabled());
    expect(screen.getByRole('button', { name: 'Finish' })).toBeEnabled();
  });

  it('Finish on a paused run posts to finish', async () => {
    const { user } = await renderRoute(`${base}/runs/${PAUSED}`);
    await user.click(await screen.findByRole('button', { name: 'Finish' }));
    await waitFor(() => expect(mockDb.requests('POST', `/api/runs/${runId(PAUSED)}/finish`)).toBe(1));
  });

  it('a succeeded run with a kept session shows when it is kept until and Reopen session', async () => {
    const { user } = await renderRoute(`${base}/runs/${KEPT}`);
    expect(await screen.findByText(/^Session kept until /)).toBeInTheDocument();
    expect(screen.getByText('Opened PR #148 with the CSV export and tests.')).toBeInTheDocument();
    expect(within(runHeader()).getByText('Succeeded')).toBeInTheDocument();
    await user.click(screen.getByRole('button', { name: 'Reopen session' }));
    // The result stays: the pill says Succeeded with the session open, and the only action is Close session.
    expect(await within(runHeader()).findByText('Succeeded · Session open')).toBeInTheDocument();
    expect(resumePosts(KEPT)).toBe(1);
    expect(screen.queryByRole('button', { name: 'Reopen session' })).not.toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'Close session' })).toBeInTheDocument();
    for (const name of ['Finish run', 'Stop session', 'Cancel run']) {
      expect(screen.queryByRole('button', { name })).not.toBeInTheDocument();
    }
  });

  /** The kept run as the worker leaves it after a Reopen: live (done), with the reopen flag set. */
  function reopenKept() {
    const run = dbRun(KEPT);
    run.status = 'done';
    run.reopenedAt = new Date(Date.now() - 5_000).toISOString();
    run.sessionExpiresAt = null;
    run.finishedAt = null;
  }

  it('Close session on a reopened run posts to close-session and the run returns to Succeeded', async () => {
    reopenKept();
    const { user } = await renderRoute(`${base}/runs/${KEPT}`);
    const close = await screen.findByRole('button', { name: 'Close session' });
    await user.click(close);
    await waitFor(() => expect(mockDb.requests('POST', `/api/runs/${runId(KEPT)}/close-session`)).toBe(1));
    await waitFor(() => expect(within(runHeader()).queryByText('Succeeded · Session open')).not.toBeInTheDocument());
  });

  it('a 409 on Close session shows the server message in a toast', async () => {
    reopenKept();
    const { user } = await renderRoute(`${base}/runs/${KEPT}`, {
      scenario: () => scenarios.problem('runs.closeSession', { status: 409, title: 'Run is no longer active' }),
    });
    await user.click(await screen.findByRole('button', { name: 'Close session' }));
    expect(await screen.findByRole('alert')).toHaveTextContent('Run is no longer active');
  });

  it('a succeeded run whose kept time has passed has a disabled Reopen session', async () => {
    dbRun(KEPT).sessionExpiresAt = new Date(Date.now() - 60_000).toISOString();
    await renderRoute(`${base}/runs/${KEPT}`);
    expect(await screen.findByText(/^Succeeded in /)).toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'Reopen session' })).toBeDisabled();
    expect(screen.queryByText(/^Session kept until /)).not.toBeInTheDocument();
  });

  it('the Reopen session button is disabled when the kept time passes while the page is open', async () => {
    vi.useFakeTimers({ shouldAdvanceTime: true, toFake: ['Date', 'setInterval', 'clearInterval'] });
    dbRun(KEPT).sessionExpiresAt = new Date(Date.now() + 10 * 60_000).toISOString();
    await renderRoute(`${base}/runs/${KEPT}`);
    expect(await screen.findByRole('button', { name: 'Reopen session' })).toBeInTheDocument();
    await act(async () => {
      vi.setSystemTime(Date.now() + 11 * 60_000);
      await vi.advanceTimersByTimeAsync(30_000);
    });
    expect(screen.getByRole('button', { name: 'Reopen session' })).toBeDisabled();
    expect(screen.queryByText(/^Session kept until /)).not.toBeInTheDocument();
  });

  it('an expired run shows the expired line and no action buttons', async () => {
    await renderRoute(`${base}/runs/${EXPIRED}`);
    expect(await within(runHeader()).findByText('Expired')).toBeInTheDocument();
    expect(
      screen.getByText('Nobody resumed this run within 7 days. The saved session was deleted.'),
    ).toBeInTheDocument();
    for (const name of ['Resume', 'Reopen session', 'Finish', 'Finish run', 'Cancel run']) {
      expect(screen.queryByRole('button', { name })).not.toBeInTheDocument();
    }
  });

  it('a resume_failed event (then the park comment) shows the error banner above the buttons', async () => {
    const events = mockDb.state.runEvents[runId(PAUSED)] ?? [];
    events.push({
      seq: (events.at(-1)?.seq ?? 0) + 1,
      ts: new Date().toISOString(),
      type: 'lifecycle',
      payload: { kind: 'resume_failed', reason: 'no saved session was found' },
    });
    // As on a real run, the park's ticket comment is the newest event.
    events.push({
      seq: (events.at(-1)?.seq ?? 0) + 1,
      ts: new Date().toISOString(),
      type: 'comment',
      payload: { kind: 'paused', commentId: 'c1' },
    });
    mockDb.state.runEvents[runId(PAUSED)] = events;
    await renderRoute(`${base}/runs/${PAUSED}`);
    const alert = await screen.findByText('Resume failed: no saved session was found');
    const resume = screen.getByRole('button', { name: 'Resume' });
    expect(alert.compareDocumentPosition(resume) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
    expect(resume).toBeEnabled();
  });

  it('shows the stored scrollback of a paused run, read-only', async () => {
    const events = mockDb.state.runEvents[runId(PAUSED)] ?? [];
    events.push({
      seq: (events.at(-1)?.seq ?? 0) + 1,
      ts: new Date().toISOString(),
      type: 'scrollback',
      payload: { text: 'paused scrollback' },
    });
    mockDb.state.runEvents[runId(PAUSED)] = events;
    await renderRoute(`${base}/runs/${PAUSED}`);
    await screen.findByRole('group', { name: 'Claude Code terminal' });
    const term = FakeXterm.latest();
    expect(term.options.disableStdin).toBe(true);
    expect(term.writes).toEqual(['paused scrollback']);
  });
});

describe('run detail route, pausing, pause reasons and resumed runs', () => {
  const IDLE = 62;
  const PAUSED = 64;
  const SUCCEEDED = 60;
  const QUEUED = 63;
  const iso = (offsetMs = 0) => new Date(Date.now() + offsetMs).toISOString();
  const pushEvent = (
    n: number,
    type: 'status' | 'lifecycle' | 'comment' | 'scrollback',
    payload: Record<string, unknown>,
  ) => {
    const r = dbRun(n);
    const events = mockDb.state.runEvents[r.id] ?? [];
    events.push({ seq: (events.at(-1)?.seq ?? 0) + 1, ts: iso(), type, payload });
    mockDb.state.runEvents[r.id] = events;
  };
  const runStream = (n: number) => {
    const source = FakeEventSource.matching(`/api/runs/${runId(n)}/events`).at(-1);
    if (!source) throw new Error(`no stream for run ${n}`);
    return source;
  };

  it('a run whose session is ending says it is pausing: no terminal, no terminal socket', async () => {
    dbRun(IDLE).sessionEndingAt = iso(-5_000);
    await renderRoute(`${base}/runs/${IDLE}`);
    expect(await screen.findByText('Session ending…')).toBeInTheDocument();
    expect(screen.getByText('Ending…')).toBeInTheDocument();
    expect(screen.queryByText('The agent is waiting for your answer')).not.toBeInTheDocument();
    expect(screen.queryByRole('group', { name: 'OpenCode terminal' })).not.toBeInTheDocument();
    expect(FakeWebSocket.instances).toHaveLength(0);
  });

  it('a pausing run shows the Transcript, not the last scrollback, and opens no socket', async () => {
    dbRun(IDLE).sessionEndingAt = iso(-5_000);
    pushEvent(IDLE, 'scrollback', { text: 'line one\n<b>line two</b>' });
    await renderRoute(`${base}/runs/${IDLE}`);
    await screen.findByText('Session ending…');
    expect(await screen.findByText('No conversation was saved for this run.')).toBeInTheDocument();
    expect(screen.queryByText('line one')).not.toBeInTheDocument();
    expect(FakeWebSocket.instances).toHaveLength(0);
  });

  it('pausing turns into paused from the run stream, with the reason, and still no socket', async () => {
    dbRun(IDLE).sessionEndingAt = iso(-5_000);
    await renderRoute(`${base}/runs/${IDLE}`);
    await screen.findByText('Session ending…');
    // The server has the run paused by the time it streams it (the status change refetches the run).
    Object.assign(dbRun(IDLE), {
      status: 'paused',
      pausedAt: iso(),
      sessionExpiresAt: iso(6 * 24 * 3_600_000 + 3_600_000),
      sessionEndingAt: null,
      pauseReason: 'pod_lost',
    });
    act(() =>
      runStream(IDLE).emit(
        'status',
        {
          runId: runId(IDLE),
          number: IDLE,
          status: 'paused',
          seq: 900,
          exitCode: null,
          failureReason: null,
          waitingOn: null,
          agentNote: 'Which database?',
          pausedAt: iso(),
          sessionExpiresAt: iso(6 * 24 * 3_600_000 + 3_600_000),
          sessionEndingAt: null,
          pauseReason: 'pod_lost',
          reopenedAt: null,
          idleEndsAt: null,
          sessionExtensionsLeft: 0,
          blockedSiteCount: 0,
        },
        900,
      ),
    );
    expect(await screen.findByText('Paused: the pod stopped unexpectedly')).toBeInTheDocument();
    expect(
      screen.getByText(/the pod stopped unexpectedly \(out of memory \/ evicted\)\. Can be resumed for 6 days\.$/),
    ).toBeInTheDocument();
    expect(screen.queryByText('Session ending…')).not.toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'Resume' })).toBeEnabled();
    expect(FakeWebSocket.instances).toHaveLength(0);
  });

  it('a 4410 on the open terminal shows pausing once the run is refetched, and the socket is not reopened', async () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'], shouldAdvanceTime: true });
    await renderRoute(`${base}/runs/${IDLE}`);
    await waitFor(() => expect(FakeWebSocket.instances.length).toBeGreaterThan(0));
    const ws = FakeWebSocket.latest();
    act(() => ws.open());
    dbRun(IDLE).sessionEndingAt = iso();
    act(() => ws.serverClose(4410));
    expect(await screen.findByText('Session ending…')).toBeInTheDocument();
    act(() => vi.advanceTimersByTime(60_000));
    expect(FakeWebSocket.instances).toHaveLength(1);
  });

  it('a paused run by a lost pod gives its reason and can be resumed', async () => {
    dbRun(PAUSED).pauseReason = 'pod_lost';
    await renderRoute(`${base}/runs/${PAUSED}`);
    expect(await screen.findByText('Paused: the pod stopped unexpectedly')).toBeInTheDocument();
    expect(
      screen.getByText(/^Paused .*, the pod stopped unexpectedly \(out of memory \/ evicted\)\. Can be resumed for /),
    ).toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'Resume' })).toBeEnabled();
  });

  it('a paused run whose pod was killed (exit code 137) says it most likely ran out of memory', async () => {
    dbRun(PAUSED).pauseReason = 'pod_lost';
    pushEvent(PAUSED, 'lifecycle', { line: 31, kind: 'pod_exit', code: 137 });
    await renderRoute(`${base}/runs/${PAUSED}`);
    expect(
      await screen.findByText('Paused: the pod was killed, most likely out of memory (exit code 137)'),
    ).toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'Resume' })).toBeEnabled();
  });

  it('a paused run whose agent crashed: the exit code from the stored end line, and Resume', async () => {
    dbRun(PAUSED).pauseReason = 'agent_crashed';
    pushEvent(PAUSED, 'lifecycle', { line: 31, kind: 'session_ended', reason: 'agent_exit', code: 2 });
    await renderRoute(`${base}/runs/${PAUSED}`);
    expect(await screen.findByText('Paused: agent crashed (exit code 2)')).toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'Resume' })).toBeEnabled();
    expect(screen.getByRole('button', { name: 'Finish' })).toBeEnabled();
  });

  it('a crashed run with a malformed end event: the text without a number, no page error', async () => {
    dbRun(PAUSED).pauseReason = 'agent_crashed';
    pushEvent(PAUSED, 'lifecycle', { line: 31, kind: 'session_ended', reason: 'agent_exit', code: '<b>9</b>' });
    await renderRoute(`${base}/runs/${PAUSED}`);
    expect(await screen.findByText('Paused: agent crashed')).toBeInTheDocument();
    expect(document.body.innerHTML).not.toContain('<b>9</b>');
  });

  it('a resumed idle run: the live terminal with the resumed banner and the agent note', async () => {
    const r = dbRun(IDLE);
    r.agentNote = 'Should the export include voided invoices?';
    pushEvent(IDLE, 'status', { status: 'paused' });
    pushEvent(IDLE, 'status', { status: 'queued' });
    await renderRoute(`${base}/runs/${IDLE}`);
    expect(
      await screen.findByText(
        'Resumed. The agent asked: Should the export include voided invoices?. Background tasks and sub-agents that were running when it paused were stopped.',
      ),
    ).toBeInTheDocument();
    await waitFor(() => expect(FakeWebSocket.instances.length).toBeGreaterThan(0));
    expect(screen.getAllByRole('button', { name: 'Finish run' }).length).toBeGreaterThan(0);
  });

  it('a run that was never parked has no resumed banner', async () => {
    await renderRoute(`${base}/runs/${IDLE}`);
    await screen.findByText('The agent is waiting for your answer');
    expect(screen.queryByText(/^Resumed\./)).not.toBeInTheDocument();
  });

  it('a queued run that was parked before says it is resuming', async () => {
    pushEvent(QUEUED, 'status', { status: 'paused' });
    pushEvent(QUEUED, 'status', { status: 'queued' });
    await renderRoute(`${base}/runs/${QUEUED}`);
    expect(await screen.findByText('Resuming the run')).toBeInTheDocument();
    expect(screen.queryByText('Starting the agent')).not.toBeInTheDocument();
  });

  it('a queued Resume that had nothing kept to resume from: the person sees the message on the succeeded run', async () => {
    pushEvent(SUCCEEDED, 'lifecycle', {
      kind: 'resume_failed',
      reason: 'nothing was kept to resume from',
      text: 'The resume could not run: nothing was kept to resume from.',
    });
    // The park then posts the finish comment: it is the newest event on a real run.
    pushEvent(SUCCEEDED, 'comment', { kind: 'finish', commentId: 'c1' });
    await renderRoute(`${base}/runs/${SUCCEEDED}`);
    expect(await screen.findByText('Resume failed: nothing was kept to resume from')).toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'Reopen session' })).toBeDisabled();
  });
});

describe('run detail route, stop session and the saved Transcript', () => {
  const seed = () => {
    mockDb.addRuns(sessionRunFixtures, sessionEventFixtures);
    mockDb.addTranscripts(sessionTranscriptFixtures);
  };
  const open = async (n: number, opts?: Parameters<typeof renderRoute>[1]) => {
    seed();
    return renderRoute(`${base}/runs/${n}`, opts);
  };
  const transcriptCalls = (n: number) => mockDb.requests('GET', `/api/runs/${runId(n)}/transcript`);
  const posts = (n: number, action: string) => mockDb.requests('POST', `/api/runs/${runId(n)}/${action}`);
  const topButton = (name: string) => within(runHeader()).getByRole('button', { name });

  it('a stopped run shows the Stopped notice and its Transcript, and never calls resume or opens a terminal socket', async () => {
    await open(STOPPED_RUN);
    expect(await screen.findByText(/^Stopped: can be resumed for /)).toBeInTheDocument();
    expect(screen.getByText(/^Stopped by you /)).toBeInTheDocument();
    const log = await screen.findByRole('log', { name: 'Transcript of the agent conversation' });
    expect(within(log).getByText('Prompt')).toBeInTheDocument();
    expect(within(log).getByText(/Add a refunds column to the weekly report/)).toBeInTheDocument();
    expect(within(log).getByText('… (cut)')).toBeInTheDocument();
    expect(screen.getByText('Paused, read-only')).toBeInTheDocument();
    expect(posts(STOPPED_RUN, 'resume')).toBe(0);
    expect(FakeWebSocket.instances).toHaveLength(0);
  });

  it("shows the run the way its agent's CLI does, and loads a subagent's transcript when it is opened", async () => {
    const { user } = await open(TRANSCRIPT_CLAUDE_RUN);
    const log = await screen.findByRole('log', { name: 'Transcript of the agent conversation' });
    // The call's mark and its parentheses come from the agent's manifest.
    await waitFor(() => expect(log).toHaveTextContent('●Agent(Find exporter callers)'));
    expect(log).not.toHaveTextContent('There is no docs folder.');
    expect(transcriptCalls(TRANSCRIPT_CLAUDE_RUN)).toBe(1);
    const [, docs] = within(log).getAllByRole('button', { name: /^Subagent transcript/ });
    await user.click(docs!);
    expect(await within(log).findByText('There is no docs folder.')).toBeInTheDocument();
    expect(transcriptCalls(TRANSCRIPT_CLAUDE_RUN)).toBe(2);
  });

  it('a paused run with no entries and stored scrollback falls back to Saved scrollback after the empty page', async () => {
    // Run 95 ended with scrollback and no transcript: the empty first page leaves today's read-only terminal.
    await open(SCROLLBACK_ENDED_RUN);
    expect(await screen.findByText('Final scrollback')).toBeInTheDocument();
    await waitFor(() => expect(transcriptCalls(SCROLLBACK_ENDED_RUN)).toBe(1));
    expect(screen.queryByRole('log', { name: 'Transcript of the agent conversation' })).not.toBeInTheDocument();
    expect(screen.queryByText('No conversation was saved for this run.')).not.toBeInTheDocument();
  });

  it('a run with neither shows No conversation was saved for this run. and the label Ended', async () => {
    await open(NOTHING_ENDED_RUN);
    expect(await screen.findByText('No conversation was saved for this run.')).toBeInTheDocument();
    // The bar's indicator says Ended (not Ended, read-only); the side panel's Ended row is another element.
    expect(screen.getAllByText('Ended').some((el) => el.tagName === 'SPAN' && el.querySelector('i'))).toBe(true);
  });

  it('a paused run with neither shows No conversation was saved for this run. and the label Paused', async () => {
    await open(NOTHING_PAUSED_RUN);
    expect(await screen.findByText('No conversation was saved for this run.')).toBeInTheDocument();
    // The bar's indicator says Paused (not Paused, read-only).
    expect(within(runHeader()).getByText('Paused')).toBeInTheDocument();
    expect(screen.queryByText('Paused, read-only')).not.toBeInTheDocument();
  });

  it('the tab reads Transcript while loading and after a failed load; Retry refetches', async () => {
    const { user } = await open(TRANSCRIPT_FLAKY_RUN);
    expect(await screen.findByText("Couldn't load the transcript")).toBeInTheDocument();
    expect(screen.getByText('Request ID req-123')).toBeInTheDocument();
    expect(screen.getByRole('tab', { name: 'Transcript' })).toBeInTheDocument();
    await user.click(screen.getByRole('button', { name: 'Retry' }));
    expect(await screen.findByRole('log', { name: 'Transcript of the agent conversation' })).toBeInTheDocument();
    expect(transcriptCalls(TRANSCRIPT_FLAKY_RUN)).toBe(2);
  });

  it('Show earlier messages loads the older page', async () => {
    const { user } = await open(TRANSCRIPT_LONG_RUN);
    const log = await screen.findByRole('log', { name: 'Transcript of the agent conversation' });
    expect(within(log).queryByText('Prompt')).not.toBeInTheDocument();
    // 1,000 entries in pages of 200: four more pages reach the prompt, and then there is nothing earlier.
    for (let page = 2; page <= 5; page += 1) {
      await user.click(within(log).getByRole('button', { name: 'Show earlier messages' }));
      await waitFor(() => expect(transcriptCalls(TRANSCRIPT_LONG_RUN)).toBe(page));
    }
    expect(await within(log).findByText('Prompt')).toBeInTheDocument();
    expect(within(log).queryByRole('button', { name: 'Show earlier messages' })).not.toBeInTheDocument();
  });

  it('Stop session on an idle run posts at once and the page shows Session ending… after the refetch', async () => {
    seed();
    server.use(
      routeHandler('runs.stop', async () => {
        const run = dbRun(STOP_IDLE_RUN);
        run.sessionEndingAt = new Date().toISOString();
        return jsonResponse(null, 202);
      }),
    );
    const { user } = await renderRoute(`${base}/runs/${STOP_IDLE_RUN}`);
    await user.click(await screen.findByRole('button', { name: 'Stop session' }));
    expect(screen.queryByRole('dialog', { name: 'Stop the session?' })).not.toBeInTheDocument();
    expect(await screen.findByText('Session ending…')).toBeInTheDocument();
    expect(posts(STOP_IDLE_RUN, 'stop')).toBe(1);
  });

  it('Stop session on a running run opens the confirm; Keep running posts nothing; Stop session posts', async () => {
    const { user } = await open(STOP_RUNNING_RUN);
    await user.click(await screen.findByRole('button', { name: 'Stop session' }));
    const dialog = screen.getByRole('dialog', { name: 'Stop the session?' });
    expect(dialog).toHaveTextContent('you can resume for 7 days.');
    await user.click(within(dialog).getByRole('button', { name: 'Keep running' }));
    expect(screen.queryByRole('dialog', { name: 'Stop the session?' })).not.toBeInTheDocument();
    expect(posts(STOP_RUNNING_RUN, 'stop')).toBe(0);
    await user.click(screen.getByRole('button', { name: 'Stop session' }));
    const again = screen.getByRole('dialog', { name: 'Stop the session?' });
    await user.click(within(again).getByRole('button', { name: 'Stop session' }));
    await waitFor(() => expect(posts(STOP_RUNNING_RUN, 'stop')).toBe(1));
    expect(screen.queryByRole('dialog', { name: 'Stop the session?' })).not.toBeInTheDocument();
  });

  it('an open Stop confirm does not reopen when the run pauses and is then running again', async () => {
    const { user } = await open(STOP_RUNNING_RUN);
    await user.click(await screen.findByRole('button', { name: 'Stop session' }));
    expect(screen.getByRole('dialog', { name: 'Stop the session?' })).toBeInTheDocument();
    const emit = (status: 'paused' | 'running', seq: number) => {
      // The server has the run in this status by the time it streams it (the status change refetches the run).
      Object.assign(dbRun(STOP_RUNNING_RUN), {
        status,
        pausedAt: status === 'paused' ? new Date().toISOString() : null,
        sessionExpiresAt: status === 'paused' ? new Date(Date.now() + 6 * 24 * 3_600_000).toISOString() : null,
        pauseReason: status === 'paused' ? 'pod_lost' : null,
      });
      act(() =>
        FakeEventSource.matching(`/api/runs/${runId(STOP_RUNNING_RUN)}/events`)
          .at(-1)
          ?.emit(
            'status',
            {
              runId: runId(STOP_RUNNING_RUN),
              number: STOP_RUNNING_RUN,
              status,
              seq,
              exitCode: null,
              failureReason: null,
              waitingOn: null,
              agentNote: null,
              pausedAt: status === 'paused' ? new Date().toISOString() : null,
              sessionExpiresAt: status === 'paused' ? new Date(Date.now() + 6 * 24 * 3_600_000).toISOString() : null,
              sessionEndingAt: null,
              pauseReason: status === 'paused' ? 'pod_lost' : null,
              reopenedAt: null,
              idleEndsAt: null,
              sessionExtensionsLeft: 0,
              blockedSiteCount: 0,
            },
            seq,
          ),
      );
    };
    emit('paused', 900);
    await waitFor(() => expect(screen.queryByRole('dialog', { name: 'Stop the session?' })).not.toBeInTheDocument());
    emit('running', 901);
    await within(runHeader()).findByRole('button', { name: 'Stop session' });
    expect(screen.queryByRole('dialog', { name: 'Stop the session?' })).not.toBeInTheDocument();
  });

  it('a 409 from stop toasts The agent has not started yet', async () => {
    const { user } = await open(STOP_IDLE_RUN, {
      scenario: () => scenarios.problem('runs.stop', { status: 409, title: 'The agent has not started yet' }),
    });
    await user.click(await screen.findByRole('button', { name: 'Stop session' }));
    expect(await screen.findByRole('alert')).toHaveTextContent('The agent has not started yet');
  });

  it('Stop session waits while a finish is in flight', async () => {
    const release = holdAction('runs.finish');
    const { user } = await open(STOP_IDLE_RUN);
    await user.click((await screen.findAllByRole('button', { name: 'Finish run' }))[0] as HTMLElement);
    await within(runHeader()).findByText('Finishing…');
    expect(topButton('Stop session')).toBeDisabled();
    release();
  });

  it('a pausing run becoming paused refetches the transcript', async () => {
    seed();
    dbRun(STOP_IDLE_RUN).sessionEndingAt = new Date(Date.now() - 5_000).toISOString();
    await renderRoute(`${base}/runs/${STOP_IDLE_RUN}`);
    await screen.findByText('Session ending…');
    await waitFor(() => expect(transcriptCalls(STOP_IDLE_RUN)).toBe(1));
    const source = FakeEventSource.matching(`/api/runs/${runId(STOP_IDLE_RUN)}/events`).at(-1);
    if (!source) throw new Error('no stream');
    // The server has the run paused by the time it streams it (the status change refetches the run).
    Object.assign(dbRun(STOP_IDLE_RUN), {
      status: 'paused',
      pausedAt: new Date().toISOString(),
      sessionExpiresAt: new Date(Date.now() + 7 * 86_400_000).toISOString(),
      sessionEndingAt: null,
      pauseReason: 'stopped',
    });
    act(() =>
      source.emit(
        'status',
        {
          runId: runId(STOP_IDLE_RUN),
          number: STOP_IDLE_RUN,
          status: 'paused',
          seq: 900,
          exitCode: null,
          failureReason: null,
          waitingOn: null,
          agentNote: null,
          pausedAt: new Date().toISOString(),
          sessionExpiresAt: new Date(Date.now() + 7 * 86_400_000).toISOString(),
          sessionEndingAt: null,
          pauseReason: 'stopped',
          reopenedAt: null,
          idleEndsAt: null,
          sessionExtensionsLeft: 0,
          blockedSiteCount: 0,
        },
        900,
      ),
    );
    expect(await screen.findByText(/^Stopped: can be resumed for /)).toBeInTheDocument();
    await waitFor(() => expect(transcriptCalls(STOP_IDLE_RUN)).toBe(2));
  });

  it('a run finished after a pause says the session cannot be resumed', async () => {
    await open(FINISHED_AFTER_PAUSE_RUN);
    expect(await screen.findByText('Finished. The session was deleted and cannot be resumed.')).toBeInTheDocument();
  });
});

describe('run detail, runs of the same ticket', () => {
  /** Gives `count` runs (the open run included) one ticket, so the chain holds all of them. */
  function seedChain(count: number) {
    const open = dbRun(61);
    const others = Array.from({ length: count - 1 }, (_, i) => ({
      ...open,
      id: ids.run(1, 200 + i),
      number: 200 + i,
      queuedAt: new Date(Date.UTC(2026, 10, 13, 0, 0, i)).toISOString(),
    }));
    mockDb.state.runs = [...mockDb.state.runs, ...others];
  }
  /** The query strings of the run-list requests (`GET /runs`, not stats or one run). */
  function captureListQueries() {
    const queries: string[] = [];
    const listener = ({ request }: { request: Request }) => {
      const url = new URL(request.url);
      if (request.method === 'GET' && url.pathname === `/api/projects/${projectId}/runs`) queries.push(url.search);
    };
    server.events.on('request:start', listener);
    return { queries, stop: () => server.events.removeListener('request:start', listener) };
  }

  it("BR-4: a repository issue's run with the same ref is no step of a board ticket's chain", async () => {
    const open = dbRun(61);
    const twin = (number: number, ticketSide: 'code' | 'board') => ({
      ...open,
      ticketSide,
      id: ids.run(1, number),
      number,
    });
    mockDb.state.runs = [...mockDb.state.runs, twin(200, 'board'), twin(201, 'code')];
    await renderRoute(`${base}/runs/61`);
    await screen.findByText('Chain on this ticket');
    const hrefs = screen.getAllByRole('link').map((a) => a.getAttribute('href') ?? '');
    expect(hrefs.some((h) => h.endsWith('/runs/200'))).toBe(true);
    expect(hrefs.some((h) => h.endsWith('/runs/201'))).toBe(false);
  });

  it.each([21, 50])('a ticket with %i runs lists all of them with one pageSize=100 request', async (count) => {
    seedChain(count);
    const capture = captureListQueries();
    try {
      await renderRoute(`${base}/runs/61`);
      await screen.findByText('Chain on this ticket');
      // Every other run of the ticket is a step of the chain with a link; the open run is "This run".
      const steps = screen.getAllByRole('link').filter((a) => /\/runs\/2\d\d$/.test(a.getAttribute('href') ?? ''));
      expect(steps).toHaveLength(count - 1);
    } finally {
      capture.stop();
    }
    expect(capture.queries).toHaveLength(1);
    const q = new URLSearchParams(capture.queries[0]);
    expect(q.get('pageSize')).toBe('100');
    expect(q.get('page')).toBe('1');
    expect(q.get('ticket')).toBe(dbRun(61).ticket?.ref);
  });
});

describe('run detail route, activity', () => {
  const seed = () => mockDb.addRuns(sessionRunFixtures, sessionEventFixtures);
  const activityCalls = (n: number) => mockDb.requests('GET', `/api/runs/${runId(n)}/activity`);

  it("the chip shows from the run's summary before the activity GET answers", async () => {
    setActivityScenario('loading');
    seed();
    dbRun(STOP_RUNNING_RUN).activity = {
      currentTask: { text: 'Add the CSV export endpoint', source: 'declared' },
      activeHelpers: 0,
    };
    await renderRoute(`${base}/runs/${STOP_RUNNING_RUN}`);
    expect(
      await within(runHeader()).findByRole('group', { name: 'Working on: Add the CSV export endpoint (Declared)' }),
    ).toBeInTheDocument();
    expect(screen.getByRole('status', { name: 'Loading activity' })).toBeInTheDocument();
  });

  it('an idle run whose current task is observed shows no chip', async () => {
    setActivityScenario('loading');
    seed();
    dbRun(STOP_IDLE_RUN).activity = {
      currentTask: { text: 'Editing billing.ts', source: 'observed' },
      activeHelpers: 1,
    };
    await renderRoute(`${base}/runs/${STOP_IDLE_RUN}`);
    await screen.findByRole('status', { name: 'Loading activity' });
    expect(within(runHeader()).queryByRole('group', { name: /^(Still on|Working on):/ })).not.toBeInTheDocument();
  });

  it('a failed activity GET shows the banner in the section only, and Retry refetches it', async () => {
    setActivityScenario('error');
    seed();
    const { user } = await renderRoute(`${base}/runs/${STOP_RUNNING_RUN}`);
    expect(await screen.findByText('Could not load activity')).toBeInTheDocument();
    // The query's own retries have run out when the banner shows; Retry is one more request.
    const before = activityCalls(STOP_RUNNING_RUN);
    setActivityScenario('ready');
    await user.click(screen.getByRole('button', { name: 'Retry' }));
    expect(await screen.findByText('Review the billing migration')).toBeInTheDocument();
    expect(activityCalls(STOP_RUNNING_RUN)).toBe(before + 1);
    expect(screen.queryByText('Could not load activity')).not.toBeInTheDocument();
  });
});

describe('run detail route, PR states', () => {
  const prStatesPath = `/api/projects/${projectId}/tickets/pr-states`;

  it('run 62 on PR #148 shows "Merged" on the top bar, Ticket card and chain after the states load', async () => {
    const asked: string[][] = [];
    const listener = ({ request }: { request: Request }) => {
      const url = new URL(request.url);
      if (url.pathname === prStatesPath) asked.push(url.searchParams.getAll('ref'));
    };
    server.events.on('request:start', listener);
    try {
      await renderRoute(`${base}/runs/62`);
      await screen.findByText('The agent is waiting for your answer');
      await waitFor(() => expect(screen.getAllByLabelText('Merged').length).toBeGreaterThanOrEqual(3));
    } finally {
      server.events.removeListener('request:start', listener);
    }
    expect(asked).toEqual([['148']]);
  });

  it('an issue run sends no PR-state request', async () => {
    await renderRoute(`${base}/runs/61`);
    await screen.findByText('Chain on this ticket');
    expect(mockDb.requests('GET', prStatesPath)).toBe(0);
  });

  it.each(['error', 'pending'] as const)('%s leaves the icons neutral with no banner or toast', async (scenario) => {
    scenarios.prStates(scenario);
    await renderRoute(`${base}/runs/62`);
    await screen.findByText('The agent is waiting for your answer');
    await waitFor(() => expect(mockDb.requests('GET', prStatesPath)).toBeGreaterThanOrEqual(1));
    expect(screen.queryByLabelText('Merged')).not.toBeInTheDocument();
    expect(screen.queryByRole('alert')).not.toBeInTheDocument();
    // The countdown's announcement region is always there; no status region may say anything.
    for (const region of screen.queryAllByRole('status')) expect(region.textContent).toBe('');
  });

  it('the colour fills in without a reload', async () => {
    let release = () => {};
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    server.use(
      routeHandler('tickets.prStates', async () => {
        await gate;
        return jsonResponse({ items: [{ ref: '148', prState: 'merged' }] });
      }),
    );
    await renderRoute(`${base}/runs/62`);
    await screen.findByText('The agent is waiting for your answer');
    expect(screen.queryByLabelText('Merged')).not.toBeInTheDocument();
    expect(within(runHeader()).getAllByText('148').length).toBeGreaterThan(0);
    release();
    await waitFor(() => expect(within(runHeader()).getByLabelText('Merged')).toBeInTheDocument());
  });
});

describe('run detail route, usage', () => {
  const usageOf = (totalTokens: number) => ({
    inputTokens: totalTokens,
    cacheReadTokens: 0,
    cacheWriteTokens: 0,
    outputTokens: 0,
    reasoningTokens: null,
    totalInputTokens: totalTokens,
    totalTokens,
    modelCount: 1,
    estimatedCostUsd: 0.1,
    partial: false,
    models: [
      {
        model: 'model-a',
        inputTokens: totalTokens,
        cacheReadTokens: 0,
        cacheWriteTokens: 0,
        outputTokens: 0,
        reasoningTokens: null,
        totalTokens,
        estimatedCostUsd: 0.1,
        costPartial: false,
      },
    ],
    priceAsOfEarliest: '2026-11-21T12:00:00Z',
    priceAsOfLatest: '2026-11-21T12:00:00Z',
    priceSource: null,
  });

  // The body is a region only while it scrolls, so the section is found through its own toggle.
  const usageToggle = { name: /^(Hide|Show) Usage$/ };
  const usageSection = (toggle: HTMLElement) => {
    const section = toggle.closest('section');
    if (!section) throw new Error('no Usage section');
    return section;
  };

  it('an active run shows a larger total after a refetch', async () => {
    vi.useFakeTimers({ shouldAdvanceTime: true, toFake: ['Date'] });
    dbRun(62).usage = usageOf(1234);
    await renderRoute(`${base}/runs/62`);
    const section = usageSection(await screen.findByRole('button', usageToggle));
    expect(within(section).getByText('Total tokens').closest('div')).toHaveTextContent('1,234');

    dbRun(62).usage = usageOf(5678);
    const before = mockDb.requests('GET', `/api/projects/${projectId}/runs/62`);
    // Past the 30 s stale time, then the window regains focus.
    vi.setSystemTime(Date.now() + 60_000);
    act(() => {
      focusManager.setFocused(false);
      focusManager.setFocused(true);
    });
    await waitFor(() => expect(mockDb.requests('GET', `/api/projects/${projectId}/runs/62`)).toBeGreaterThan(before));
    await waitFor(() =>
      expect(
        within(usageSection(screen.getByRole('button', usageToggle)))
          .getByText('Total tokens')
          .closest('div'),
      ).toHaveTextContent('5,678'),
    );
    act(() => focusManager.setFocused(undefined));
  });

  it('a failed run load shows the run error and no usage error or second Retry', async () => {
    await renderRoute(`${base}/runs/62`, {
      scenario: () => scenarios.problem('runs.byNumber', { status: 500, title: 'Boom' }),
    });
    await waitFor(() => expect(screen.queryByRole('heading', { level: 1, name: 'Run 62' })).not.toBeInTheDocument());
    expect(screen.queryByRole('button', usageToggle)).not.toBeInTheDocument();
    expect(screen.queryByText(/usage/i)).not.toBeInTheDocument();
    // The run's own error screen has the one Retry; usage adds none.
    expect(screen.getAllByRole('button', { name: 'Retry' })).toHaveLength(1);
  });
});

describe('run detail route, in the app shell', () => {
  const header = () => {
    const h = within(screen.getByRole('main')).getByRole('heading', { level: 1 }).closest('header');
    if (!h) throw new Error('no page header');
    return h;
  };
  const loaded = () => screen.findByText('The agent is waiting for your answer');

  it('BR-38: starts with the project menu collapsed to a strip with Expand menu', async () => {
    await renderRoute(`${base}/runs/62`);
    await loaded();
    expectShellOwnedPage('Run 62', { menu: 'Project menu' });
    expect(screen.getByRole('button', { name: 'Expand menu' })).toHaveAttribute('aria-expanded', 'false');
  });

  it('BR-39: expanding and collapsing keeps one terminal socket and the same terminal', async () => {
    const { user } = await renderRoute(`${base}/runs/62`);
    await waitFor(() => expect(FakeWebSocket.instances.length).toBeGreaterThan(0));
    act(() => FakeWebSocket.latest().open());
    const term = FakeXterm.instances.find((t) => !t.disposed && !t.options.disableStdin);
    expect(term).toBeDefined();
    await user.click(screen.getByRole('button', { name: 'Expand menu' }));
    await user.click(await screen.findByRole('button', { name: 'Collapse menu' }));
    await screen.findByRole('button', { name: 'Expand menu' });
    expect(FakeWebSocket.instances).toHaveLength(1);
    expect(FakeXterm.instances.filter((t) => !t.disposed && !t.options.disableStdin)).toEqual([term]);
  });

  it('TC-7.3: once expanded, Runs is current as the parent (aria-current true) and no other item is', async () => {
    const { user } = await renderRoute(`${base}/runs/62`);
    await loaded();
    await user.click(screen.getByRole('button', { name: 'Expand menu' }));
    const menu = await screen.findByRole('navigation', { name: 'Project menu' });
    expect(within(menu).getByRole('link', { name: /^Runs/ })).toHaveAttribute('aria-current', 'true');
    expect(
      within(menu)
        .getAllByRole('link')
        .filter((a) => a.hasAttribute('aria-current')),
    ).toHaveLength(1);
  });

  it('the title is "Run n · project · Agent Desk" and never holds ticket text', async () => {
    await renderRoute(`${base}/runs/62`);
    await loaded();
    await waitFor(() => expect(document.title).toBe('Run 62 · invoicer-api · Agent Desk'));
    const ticketTitle = dbRun(62).ticket?.title ?? '';
    expect(ticketTitle.length).toBeGreaterThan(0);
    expect(document.title).not.toContain(ticketTitle);
  });

  it('BR-41: status, ticket and actions are in the page header, not the top bar', async () => {
    await renderRoute(`${base}/runs/62`);
    await loaded();
    const bar = banner();
    expect(within(header()).getByText('Needs you')).toBeInTheDocument();
    expect(within(header()).getByText(/^\d+$/)).toBeInTheDocument();
    expect(within(header()).getByRole('button', { name: 'Finish run' })).toBeEnabled();
    expect(within(header()).getByRole('button', { name: 'Cancel run' })).toBeEnabled();
    expect(within(bar).queryByText('Needs you')).not.toBeInTheDocument();
    expect(within(bar).queryByRole('button', { name: /Finish|Cancel run|Stop session/ })).not.toBeInTheDocument();
    const crumbs = within(bar).getByRole('navigation', { name: 'Breadcrumb' });
    expect(within(crumbs).getByRole('link', { name: 'Runs' })).toHaveAttribute('href', `${base}/runs`);
    expect(within(crumbs).getByText('Run 62')).toHaveAttribute('aria-current', 'page');
  });

  it('BR-41: the page shows the name of the run agent', async () => {
    await renderRoute(`${base}/runs/62`);
    await loaded();
    const panel = await screen.findByRole('complementary', { name: 'Run context' });
    expect(within(panel).getByText(dbRun(62).agent.name)).toBeInTheDocument();
  });

  it('BR-41: "Change time limit" and "Replace credential" keep the multi-agent targets', async () => {
    mockDb.addRuns(sessionRunFixtures, sessionEventFixtures);
    await renderRoute(`${base}/runs/87`);
    expect(await screen.findByRole('link', { name: 'Change time limit' })).toHaveAttribute(
      'href',
      `${base}/desk/limits?run=87&from=timed_out`,
    );
    cleanup();
    await renderRoute(`${base}/runs/121`);
    expect(await screen.findByRole('link', { name: 'Replace credential' })).toHaveAttribute(
      'href',
      `${base}/desk/connections?edit=${agentListId(1)}`,
    );
  });

  it('BR-41: the Runs warning links to the Sources page', async () => {
    const docs = `/o/alice/p/${ids.project.docsSite}`;
    await renderRoute(`${docs}/runs?filter=ignored`, {
      scenario: () => {
        const row = mockDb.state.projects.find((p) => p.id === ids.project.docsSite);
        if (row) row.codeHealth = 'needs_reconnect';
      },
    });
    expect(await screen.findByRole('link', { name: 'Open Sources' })).toHaveAttribute('href', `${docs}/desk/sources`);
  });
});

describe('run detail route, blocked sites', () => {
  const panel = () => screen.findByRole('complementary', { name: 'Run context' });
  const listed = () =>
    within(screen.getByRole('list', { name: 'Blocked sites' }))
      .getAllByRole('listitem')
      .map((li) => li.textContent);

  it('shows no section and asks for nothing while there are none', async () => {
    await renderRoute(`${base}/runs/${blockedSitesRun.none}`);
    await panel();
    expect(screen.queryByText('Blocked sites')).not.toBeInTheDocument();
    expect(mockDb.requests('GET', `/api/runs/${runId(blockedSitesRun.none)}/blocked-sites`)).toBe(0);
  });

  it('?page=2 shows the second page, and the pages write the URL', async () => {
    const { user, router } = await renderRoute(`${base}/runs/${blockedSitesRun.many}?page=2`);
    expect(await screen.findByText('s21.example.com')).toBeInTheDocument();
    expect(listed()).toHaveLength(20);
    expect(screen.getByText('150 sites')).toBeInTheDocument();
    const pages = screen.getByRole('navigation', { name: 'Blocked sites pages' });
    const [third] = within(pages).getAllByRole('button', { name: 'Page 3' });
    if (!third) throw new Error('no page 3');
    await user.click(third);
    expect(await screen.findByText('s41.example.com')).toBeInTheDocument();
    expect(router.state.location.search).toEqual({ page: '3' });
  });

  it('?page=99 ends on the last page, with its sites', async () => {
    const { router } = await renderRoute(`${base}/runs/${blockedSitesRun.few}?page=99`);
    expect(await screen.findByText('other.example.com')).toBeInTheDocument();
    expect(listed()).toEqual(['example.com, some paths', 'other.example.com']);
    expect(router.state.location.search).toEqual({});
  });

  it('?page=junk shows the first page', async () => {
    await renderRoute(`${base}/runs/${blockedSitesRun.many}?page=junk`);
    expect(await screen.findByText('s1.example.com')).toBeInTheDocument();
    expect(listed()[0]).toBe('s1.example.com');
  });

  it('a list that fails to load says so with the request id and Retry; the rest of the panel stays', async () => {
    const { user } = await renderRoute(`${base}/runs/${blockedSitesRun.error}`);
    expect(await screen.findByText('Could not load the blocked sites')).toBeInTheDocument();
    expect(screen.getByText('Request ID: req-123')).toBeInTheDocument();
    expect(within(await panel()).getByText('Activity')).toBeInTheDocument();
    server.use(
      routeHandler('runs.blockedSites', async () =>
        jsonResponse({
          items: [{ host: 'back.example.com', kind: 'site', profiles: [] }],
          page: 1,
          pageSize: 20,
          total: 1,
        }),
      ),
    );
    await user.click(screen.getByRole('button', { name: 'Retry' }));
    expect(await screen.findByText('back.example.com')).toBeInTheDocument();
  });

  it('keeps the last list while the stream reconnects', async () => {
    dbRun(62).blockedSiteCount = 1;
    server.use(
      routeHandler('runs.blockedSites', async () =>
        jsonResponse({
          items: [{ host: 'kept.example.com', kind: 'site', profiles: [] }],
          page: 1,
          pageSize: 20,
          total: 1,
        }),
      ),
    );
    await renderRoute(`${base}/runs/62`);
    expect(await screen.findByText('kept.example.com')).toBeInTheDocument();
    act(() =>
      FakeEventSource.matching(`/api/runs/${runId(62)}/events`)
        .at(-1)
        ?.fail(),
    );
    expect(screen.getByText('kept.example.com')).toBeInTheDocument();
  });
});
