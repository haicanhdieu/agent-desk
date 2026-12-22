import type { ReactNode } from 'react';
import { render, screen, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { RouteLoadError, RouteSkeleton } from '@/components';
import {
  ignored,
  ignoredPrStates,
  pagedIgnored,
  pagedNeedsYou,
  pagedProjects,
  pagedRules,
  pagedRuns,
  pagedSkills,
  pagedVersions,
  prStateRuns,
  prStateTickets,
  runs,
  ticketGroups,
} from '@/mocks';
import type { TicketGroup } from '@/mocks/types';
import { filterGroups, Runs, type RunsFilter } from './Runs';
import { RunsPage } from './RunsPage';
import { RunsProblems } from './RunsProblems';
import { ProjectShellFrame } from './projectShellFrame';
import { expectShellOwnedPage, headerActions } from '@/test/shellAssert';

const counts: Record<RunsFilter, number> = { needs_you: 1, active: 2, queued: 1, ended: 6, all: 9, ignored: 3 };
const base = {
  capacity: { usage: 'CPU 2 / 6 cores · RAM 4 / 9 GiB', free: 'free for 1 dev-build, 2 dev-review' },
  today: 'Today: 9 runs, 1 failed',
  counts,
  groups: ticketGroups,
};
const needsYouRun = {
  run: runs.find((r) => r.id === 62)!,
  askedAgo: '3 minutes ago',
  href: '/runs/62',
  slotNote:
    'It holds one of your 2 slots, so Run 63 is waiting. It ends on its own after 30 minutes with nobody attached.',
};
const runIds = () =>
  screen.queryAllByRole('link', { name: /^Run \d+$/ }).map((a) => Number(a.textContent!.replace('Run ', '')));

describe('filterGroups', () => {
  it('keeps everything for all, drops emptied groups otherwise', () => {
    expect(filterGroups(ticketGroups, 'all')).toBe(ticketGroups);
    const g = filterGroups(ticketGroups, 'needs_you');
    expect(g).toHaveLength(1);
    expect(g[0].runs.map((r) => r.id)).toEqual([62]);
    expect(filterGroups(ticketGroups, 'queued').map((x) => x.runs[0].id)).toEqual([63]);
    // `active` matches the API filter: starting, running, idle and done.
    expect(filterGroups(ticketGroups, 'active').flatMap((x) => x.runs.map((r) => r.id))).toEqual([62, 61]);
  });
});

describe('Runs under the Active filter', () => {
  it('lists a done run, as the API counts it, so the rows match the pager range', () => {
    const doneRun = { ...runs.find((r) => r.id === 61)!, id: 90, status: 'done' as const };
    const groups = [{ ...ticketGroups[0], runs: [doneRun] }];
    render(
      <Runs
        {...base}
        groups={groups}
        filter="active"
        pagination={{
          page: 1,
          pageSize: 20,
          total: 1,
          onPageChange: () => undefined,
          onPageSizeChange: () => undefined,
        }}
      />,
    );
    expect(runIds()).toEqual([90]);
    expect(screen.queryByText('No runs match this filter')).not.toBeInTheDocument();
  });
});

describe('Runs', () => {
  it('shows only Run 62 and its #142 group for needs_you', () => {
    render(<Runs {...base} filter="needs_you" />);
    expect(runIds()).toEqual([62]);
    expect(screen.getByText('Export invoices as CSV from the billing page')).toBeInTheDocument();
    expect(screen.queryByText('Rate-limit the public webhook endpoint')).not.toBeInTheDocument();
  });

  it('has a Spawner column header and no Skill column', () => {
    render(<Runs {...base} filter="all" />);
    expect(screen.getByRole('columnheader', { name: 'Spawner' })).toBeInTheDocument();
    expect(screen.queryByRole('columnheader', { name: 'Routing rule' })).not.toBeInTheDocument();
    expect(screen.queryByRole('columnheader', { name: 'Skill' })).not.toBeInTheDocument();
  });

  it('the search help for all runs names spawner names and commands', () => {
    render(<Runs {...base} groups={[]} filter="all" search={{ value: 'zzz', applied: 'zzz', onChange: vi.fn() }} />);
    expect(screen.getByText(/run numbers, spawner names and commands, and who triggered the run/)).toBeInTheDocument();
    expect(screen.queryByText(/routing rule/i)).not.toBeInTheDocument();
  });

  describe('a run with no ticket (BR-24)', () => {
    const scheduled = {
      ...runs.find((r) => r.id === 61)!,
      id: 91,
      command: '',
      ticket: null,
      ruleName: 'Weekly wiki update',
      triggerSource: 'schedule' as const,
      triggeredBy: { login: 'Mai Tran' },
    };
    const manual = {
      ...runs.find((r) => r.id === 61)!,
      id: 92,
      command: '',
      ticket: null,
      ruleName: scheduled.ruleName,
      triggeredBy: scheduled.triggeredBy,
    };
    const groups = [
      { ticket: null, ruleName: 'Weekly wiki update', runsUsed: 0, runsMax: 0, runs: [scheduled, manual] },
    ];

    it('groups the runs under Spawned by <name> with no ticket link, count or open-in link', () => {
      render(<Runs {...base} groups={groups} filter="all" />);
      const header = screen.getAllByText('Spawned by')[0].closest('tr')!;
      expect(header.className).toMatch(/grp/);
      expect(within(header).getByText('Weekly wiki update')).toBeInTheDocument();
      expect(within(header).queryByRole('link')).toBeNull();
      expect(within(header).queryByText(/of \d+ runs/)).toBeNull();
    });

    it('a row shows Spawned by <name> in the Ticket cell and the name in the Spawner cell', () => {
      render(<Runs {...base} groups={groups} filter="all" />);
      const row = screen.getByRole('link', { name: 'Run 91' }).closest('tr')!;
      expect(within(row).getByText('Spawned by')).toBeInTheDocument();
      expect(within(row).getByTitle('Weekly wiki update')).toBeInTheDocument();
      expect(within(row).getAllByText('Weekly wiki update').length).toBeGreaterThan(0);
      expect(within(row).queryByText(/^#\d+/)).toBeNull();
    });

    it('Triggered by reads Schedule · <owner> for a schedule run and the person for a Run now run', () => {
      render(<Runs {...base} groups={groups} filter="all" />);
      const sched = screen.getByRole('link', { name: 'Run 91' }).closest('tr')!;
      expect(within(sched).getByText('Schedule · Mai Tran')).toBeInTheDocument();
      const now = screen.getByRole('link', { name: 'Run 92' }).closest('tr')!;
      expect(within(now).getByText('Mai Tran')).toBeInTheDocument();
      expect(within(now).queryByText(/Schedule ·/)).toBeNull();
    });
  });

  it('has a Usage column header after Duration and shows each row cell from the fixture', () => {
    render(<Runs {...base} filter="all" />);
    const heads = screen.getAllByRole('columnheader').map((h) => h.textContent);
    expect(heads.indexOf('Usage')).toBe(heads.indexOf('Duration') + 1);
    const row = (id: number) => {
      const tr = screen.getByRole('link', { name: new RegExp(`^Run ${id}\\b`) }).closest('tr');
      if (!tr) throw new Error(`no row for run ${id}`);
      return tr;
    };
    expect(row(60)).toHaveTextContent('48.2k · ~$0.42');
    expect(row(55)).toHaveTextContent('61.2k · ~$0.42+');
    expect(row(63)).toHaveTextContent('No usage data');
    expect(row(60)).not.toHaveTextContent(/model-|cache|Nov 2026/i);
  });

  it('shows ended runs 60, 55, 56, 57, 54, 52', () => {
    render(<Runs {...base} filter="ended" />);
    expect(runIds()).toEqual([60, 55, 56, 57, 54, 52]);
  });

  it('shows the empty state when there are no groups', () => {
    render(<Runs {...base} groups={[]} filter="all" />);
    expect(screen.queryByRole('table')).not.toBeInTheDocument();
    expect(screen.getByRole('heading', { level: 2, name: 'No runs match this filter' })).toBeInTheDocument();
  });

  describe('search', () => {
    it('shows no search box without a search prop (the Ignored view)', () => {
      render(<Runs {...base} filter="all" />);
      expect(screen.queryByRole('searchbox', { name: 'Search runs' })).not.toBeInTheDocument();
    });

    it('shows the typed text and reports edits and the clear button', async () => {
      const onChange = vi.fn();
      render(<Runs {...base} filter="all" search={{ value: 'log', applied: 'log', onChange }} />);
      const box = screen.getByRole('searchbox', { name: 'Search runs' });
      expect(box).toHaveValue('log');
      await userEvent.type(box, 'i');
      expect(onChange).toHaveBeenLastCalledWith('logi');
      await userEvent.click(screen.getByRole('button', { name: 'Clear search' }));
      expect(onChange).toHaveBeenLastCalledWith('');
    });

    it('an empty result for a search says so with the query, apart from the status-filter empty state', async () => {
      const onChange = vi.fn();
      render(<Runs {...base} groups={[]} filter="ended" search={{ value: 'zzz', applied: 'zzz', onChange }} />);
      expect(screen.getByRole('heading', { level: 2, name: 'No runs match “zzz”' })).toBeInTheDocument();
      expect(screen.queryByRole('heading', { name: 'No runs match this filter' })).not.toBeInTheDocument();
      const clear = screen.getAllByRole('button', { name: 'Clear search' });
      await userEvent.click(clear[clear.length - 1]);
      expect(onChange).toHaveBeenLastCalledWith('');
    });

    it('with no query the status-filter empty state stays', () => {
      render(<Runs {...base} groups={[]} filter="ended" search={{ value: '', applied: '', onChange: () => {} }} />);
      expect(screen.getByRole('heading', { level: 2, name: 'No runs match this filter' })).toBeInTheDocument();
    });

    it('marks the results region busy while a search loads, and keeps the box editable', () => {
      render(
        <Runs
          {...base}
          filter="all"
          search={{ value: 'a', applied: '', onChange: () => {} }}
          pagination={{
            page: 1,
            pageSize: 20,
            total: 9,
            busy: true,
            onPageChange: () => {},
            onPageSizeChange: () => {},
          }}
        />,
      );
      expect(screen.getByRole('region', { name: 'Run results' })).toHaveAttribute('aria-busy', 'true');
      expect(screen.getByRole('searchbox', { name: 'Search runs' })).toBeEnabled();
    });
  });

  it('orders group #131 rows 55, 56, 57 with tree mid, mid, last', () => {
    const { container } = render(<Runs {...base} filter="all" />);
    const rows = ['Run 55', 'Run 56', 'Run 57'].map((t) => screen.getByRole('link', { name: t }).closest('tr')!);
    expect(rows.map((r) => r.nextElementSibling === rows[rows.indexOf(r) + 1] || r === rows[2])).toEqual([
      true,
      true,
      true,
    ]);
    const trees = rows.map((r) => r.querySelector('span[aria-hidden="true"]')!.className);
    expect(trees[0]).toMatch(/mid/);
    expect(trees[1]).toMatch(/mid/);
    expect(trees[2]).not.toMatch(/mid/);
    expect(container.querySelectorAll('tr')).toHaveLength(1 + 6 + 9);
  });

  it('marks the active chip pressed and takes chip counts from props', () => {
    render(<Runs {...base} filter="ended" />);
    const group = screen.getByRole('group', { name: 'Filter by status' });
    expect(within(group).getByRole('button', { name: /^Ended/ })).toHaveAttribute('aria-pressed', 'true');
    expect(within(group).getByRole('button', { name: /^All/ })).toHaveAttribute('aria-pressed', 'false');
    expect(within(group).getByRole('button', { name: /^All/ })).toHaveTextContent('9');
    expect(screen.getByRole('button', { name: /^Ignored/ })).toHaveTextContent('3');
  });

  it('calls onFilter with the clicked chip', async () => {
    const onFilter = vi.fn();
    const { default: userEvent } = await import('@testing-library/user-event');
    render(<Runs {...base} filter="all" onFilter={onFilter} />);
    await userEvent.click(screen.getByRole('button', { name: /^Queued/ }));
    expect(onFilter).toHaveBeenCalledWith('queued');
  });

  it('toggles ticket grouping with the Grouped by ticket button without changing the runs', async () => {
    const { default: userEvent } = await import('@testing-library/user-event');
    const { container } = render(<Runs {...base} filter="all" />);
    const toggle = () => screen.getByRole('button', { name: 'Grouped by ticket' });
    const groupTitle = 'Rate-limit the public webhook endpoint';
    const idsBefore = runIds().sort((a, b) => a - b);
    expect(toggle()).toHaveAttribute('aria-pressed', 'true');
    expect(toggle()).toHaveClass('pressed');
    expect(screen.getByText(groupTitle)).toBeInTheDocument();
    expect(container.querySelectorAll('tr')).toHaveLength(1 + 6 + 9);

    await userEvent.click(toggle());
    expect(toggle()).toHaveAttribute('aria-pressed', 'false');
    expect(toggle()).not.toHaveClass('pressed');
    expect(screen.queryByText(/ of \d+ runs$/)).not.toBeInTheDocument();
    expect(container.querySelectorAll('tr')).toHaveLength(1 + 9);
    expect(runIds().sort((a, b) => a - b)).toEqual(idsBefore);
    expect(runIds()).toEqual([...runIds()].sort((a, b) => b - a));

    await userEvent.click(toggle());
    expect(toggle()).toHaveAttribute('aria-pressed', 'true');
    expect(toggle()).toHaveClass('pressed');
    expect(screen.getByText(groupTitle)).toBeInTheDocument();
    expect(container.querySelectorAll('tr')).toHaveLength(1 + 6 + 9);
  });

  it('waitingRun shows the waiting note and no idle-run text or actions', () => {
    render(<Runs {...base} filter="all" waitingRun={63} />);
    expect(screen.getByText('Run 63 is waiting for a free slot.')).toBeInTheDocument();
    expect(screen.queryByText(/needs you\./)).not.toBeInTheDocument();
    expect(screen.queryByRole('link', { name: 'Answer in terminal' })).not.toBeInTheDocument();
    expect(screen.queryByRole('button', { name: 'Finish run' })).not.toBeInTheDocument();
  });

  it('the idle banner has no Finish run without onFinishIdle (the viewer may not finish this run)', () => {
    render(<Runs {...base} filter="all" needsYouRun={needsYouRun} />);
    expect(screen.getByRole('link', { name: 'Answer in terminal' })).toBeInTheDocument();
    expect(screen.queryByRole('button', { name: 'Finish run' })).not.toBeInTheDocument();
  });

  it('the Finish button on an idle run row finishes that run', async () => {
    const onFinishRun = vi.fn();
    render(<Runs {...base} filter="all" onFinishRun={onFinishRun} canFinishRun={() => true} />);
    await userEvent.click(screen.getByRole('button', { name: 'Finish' }));
    expect(onFinishRun).toHaveBeenCalledTimes(1);
    expect(onFinishRun.mock.calls[0][0]).toMatchObject({ id: 62 });
  });

  it('a run row has no Finish button where the viewer may not finish that run', () => {
    render(<Runs {...base} filter="all" onFinishRun={vi.fn()} canFinishRun={() => false} />);
    expect(screen.queryByRole('button', { name: 'Finish' })).not.toBeInTheDocument();
  });

  it('the idle banner wins over waitingRun, which would repeat its slot note', () => {
    render(<Runs {...base} filter="all" needsYouRun={needsYouRun} waitingRun={63} />);
    expect(screen.getByText('Run 62 needs you.')).toBeInTheDocument();
    expect(screen.queryByText('Run 63 is waiting for a free slot.')).not.toBeInTheDocument();
  });

  it('renders the needs-you banner, header, row actions and one main', () => {
    render(
      <Runs
        {...base}
        filter="all"
        needsYouRun={needsYouRun}
        onFinishIdle={() => undefined}
        search={{ value: '', applied: '', onChange: () => undefined }}
      />,
    );
    expect(screen.getAllByRole('main')).toHaveLength(1);
    expect(screen.getByRole('heading', { level: 1, name: 'Runs' })).toBeInTheDocument();
    expect(screen.getByText('Run 62 needs you.')).toBeInTheDocument();
    expect(screen.getByRole('link', { name: 'Answer in terminal' })).toHaveAttribute('href', '/runs/62');
    expect(screen.getByRole('button', { name: 'Finish run' })).toBeInTheDocument();
    expect(screen.getByRole('link', { name: 'Open terminal' })).toBeInTheDocument();
    expect(screen.getByRole('link', { name: 'Watch' })).toBeInTheDocument();
    expect(screen.getByText('CPU 2 / 6 cores · RAM 4 / 9 GiB')).toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'Grouped by ticket' })).toHaveAttribute('aria-pressed', 'true');
    expect(screen.getByPlaceholderText('Ticket number or title')).toBeInTheDocument();
    expect(screen.queryByRole('status')).not.toBeInTheDocument();
    expect(screen.queryByRole('alert')).not.toBeInTheDocument();
  });

  it('renders the chips as links when filterHref is given', () => {
    render(<Runs {...base} filter="queued" filterHref={(f) => `/runs?filter=${f}`} />);
    const group = screen.getByRole('group', { name: 'Filter by status' });
    expect(within(group).getByRole('link', { name: /^Queued/ })).toHaveAttribute('aria-current', 'page');
    expect(within(group).getByRole('link', { name: /^All/ })).toHaveAttribute('href', '/runs?filter=all');
    expect(within(group).getByRole('link', { name: /^All/ })).not.toHaveAttribute('aria-current');
    expect(screen.getByRole('link', { name: /^Ignored/ })).toHaveAttribute('href', '/runs?filter=ignored');
  });

  it('uses runHref for run links and showAllHref for the empty state', () => {
    render(<Runs {...base} filter="all" runHref={(r) => `/p/x/runs/${r.id}`} />);
    expect(screen.getByRole('link', { name: 'Run 61' })).toHaveAttribute('href', '/p/x/runs/61');
    expect(screen.getByRole('link', { name: 'Watch' })).toHaveAttribute('href', '/p/x/runs/61');
  });

  it('links "Show all runs" when showAllHref is given', () => {
    render(<Runs {...base} groups={[]} filter="queued" showAllHref="/p/x/runs" />);
    expect(screen.getByRole('link', { name: 'Show all runs' })).toHaveAttribute('href', '/p/x/runs');
  });

  it('gives long ticket titles an ellipsis title attribute', () => {
    const long = 'x'.repeat(200);
    const first = ticketGroups[0];
    if (first?.ticket == null) throw new Error('the first mock group has a lead ticket');
    const groups = [{ ...first, ticket: { ...first.ticket, title: long } }];
    render(<Runs {...base} groups={groups} filter="all" />);
    expect(screen.getByText(long)).toHaveAttribute('title', long);
  });
});

describe('RunsProblems', () => {
  const warnings = [
    {
      tone: 'err' as const,
      icon: 'warning' as const,
      title: 'No webhooks from GitHub since 11:42',
      body: 'Comments posted since then have not started runs.',
      actions: [
        { label: 'Check again', icon: 'refresh' as const },
        { label: 'Connection details', href: '/desk/connections', variant: 'ghost' as const },
      ],
    },
    {
      tone: 'warn' as const,
      icon: 'key' as const,
      title: 'The Claude credential was rejected',
      body: 'Run 56 failed with 401 at 11:29.',
      actions: [{ label: 'Replace credential', href: '/desk/connections' }],
    },
  ];

  it('lists each ignored command with reason and detail', () => {
    render(
      <RunsProblems
        {...base}
        filter="ignored"
        counts={{ ...counts, ignored: 5 }}
        warnings={warnings}
        ignored={ignored}
      />,
    );
    expect(screen.getAllByRole('main')).toHaveLength(1);
    expect(screen.getByRole('heading', { level: 2, name: 'Ignored commands' })).toBeInTheDocument();
    const rows = within(screen.getByRole('table')).getAllByRole('row').slice(1);
    expect(rows).toHaveLength(5);
    ignored.forEach((ig, i) => {
      expect(within(rows[i]).getByText(ig.reason)).toBeInTheDocument();
      expect(within(rows[i]).getByText(ig.detail)).toBeInTheDocument();
      expect(within(rows[i]).getByText(ig.command)).toBeInTheDocument();
      expect(within(rows[i]).getByText(ig.at)).toBeInTheDocument();
      expect(within(rows[i]).getByRole('link', { name: /Comment/ })).toHaveAttribute('href', ig.href);
    });
    expect(screen.getByRole('button', { name: /^Ignored/ })).toHaveAttribute('aria-pressed', 'true');
  });

  it('shows two banners without a live role', () => {
    render(<RunsProblems {...base} filter="ignored" warnings={warnings} ignored={ignored} />);
    expect(screen.getByText('No webhooks from GitHub since 11:42')).toBeInTheDocument();
    expect(screen.getByText('The Claude credential was rejected')).toBeInTheDocument();
    expect(screen.queryByRole('alert')).not.toBeInTheDocument();
    expect(screen.queryByRole('status')).not.toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'Check again' })).toBeInTheDocument();
    expect(screen.getByRole('link', { name: 'Replace credential' })).toHaveAttribute('href', '/desk/connections');
  });
});

describe('RunsProblems empty', () => {
  it('shows an empty state when nothing was ignored', () => {
    render(<RunsProblems {...base} filter="ignored" warnings={[]} ignored={[]} />);
    expect(screen.queryByRole('table')).not.toBeInTheDocument();
    expect(screen.getByRole('heading', { name: 'No ignored commands' })).toBeInTheDocument();
  });
});

describe('pagination on the run screens', () => {
  const pagination = (total: number, busy = false) => ({
    page: 4,
    pageSize: 20 as const,
    total,
    busy,
    onPageChange: () => undefined,
    onPageSizeChange: () => undefined,
  });

  it('Runs draws the pagination control under the table and marks the table busy', () => {
    render(<Runs {...base} filter="all" pagination={pagination(63, true)} />);
    const table = screen.getByRole('table');
    const nav = screen.getByRole('navigation', { name: 'Pagination' });
    expect(table).toHaveAttribute('aria-busy', 'true');
    expect(table.compareDocumentPosition(nav) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
  });

  it('Runs without a busy page leaves aria-busy off the table', () => {
    render(<Runs {...base} filter="all" pagination={pagination(63)} />);
    expect(screen.getByRole('table')).not.toHaveAttribute('aria-busy');
  });

  it('Runs with no runs shows the empty state and no control', () => {
    render(<Runs {...base} groups={[]} filter="all" pagination={pagination(0)} />);
    expect(screen.getByText('No runs match this filter')).toBeInTheDocument();
    expect(screen.queryByRole('navigation', { name: 'Pagination' })).not.toBeInTheDocument();
  });

  it('RunsProblems draws the control under the ignored rows', () => {
    render(
      <RunsProblems {...base} filter="ignored" warnings={[]} ignored={ignored} pagination={pagination(27, true)} />,
    );
    const table = screen.getByRole('table');
    const nav = screen.getByRole('navigation', { name: 'Pagination' });
    expect(table).toHaveAttribute('aria-busy', 'true');
    expect(table.compareDocumentPosition(nav) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
  });
});

describe('RouteStates', () => {
  it('RouteSkeleton is a busy status', () => {
    render(<RouteSkeleton />);
    const status = screen.getByRole('status', { name: 'Loading' });
    expect(status).toHaveAttribute('aria-busy', 'true');
  });

  it('RouteLoadError shows title, request ID and Retry', async () => {
    const onRetry = vi.fn();
    render(<RouteLoadError title="Internal server error" detail="Try again." requestId="req-9" onRetry={onRetry} />);
    expect(screen.getByText('Internal server error')).toBeInTheDocument();
    expect(screen.getByText(/Request ID: req-9/)).toBeInTheDocument();
    await userEvent.click(screen.getByRole('button', { name: 'Retry' }));
    expect(onRetry).toHaveBeenCalledOnce();
  });
});

describe('paged fixtures', () => {
  it('pagedRuns is newest first and deterministic', () => {
    const a = pagedRuns(63);
    expect(a.map((r) => r.id).slice(0, 2)).toEqual([63, 62]);
    expect(a.at(-1)?.id).toBe(1);
    expect(a).toHaveLength(63);
    expect(pagedRuns(63)).toEqual(a);
  });
  it('the other fixtures hold exactly total rows', () => {
    expect(pagedIgnored(27)).toHaveLength(27);
    expect(pagedNeedsYou(21)).toHaveLength(21);
    expect(pagedProjects(25)).toHaveLength(25);
    expect(pagedRules(25)).toHaveLength(25);
    expect(pagedSkills(25)).toHaveLength(25);
    expect(pagedVersions(25).map((v) => v.version)).toEqual(Array.from({ length: 25 }, (_, i) => 25 - i));
  });
});

describe('PR state colours on the Runs screen', () => {
  const prGroups: TicketGroup[] = prStateRuns.map((r) => ({
    ticket: r.ticket,
    runsUsed: 1,
    runsMax: 10,
    runs: [r],
  }));
  const words = ['Open', 'Draft', 'Merged', 'Closed'];

  it('every PR icon on the Runs screen shows its state', () => {
    render(<Runs {...base} filter="all" groups={prGroups} />);
    // Each PR appears twice: once in its group header, once in its run row.
    for (const w of words) expect(screen.getAllByRole('img', { name: w })).toHaveLength(2);
    expect(screen.getAllByRole('link', { name: 'Merged PR #172' })).toHaveLength(2);
    const unknown = screen.getAllByRole('link', { name: 'PR #174' });
    expect(unknown).toHaveLength(2);
    for (const a of unknown) expect(within(a).queryByRole('img')).not.toBeInTheDocument();
  });

  it("the banner's PR icon shows its state", () => {
    const run = { ...needsYouRun.run, ticket: prStateTickets.merged };
    render(<Runs {...base} filter="all" needsYouRun={{ ...needsYouRun, run }} />);
    const banner = screen.getByRole('link', { name: 'Merged PR #172' });
    expect(within(banner).getByRole('img', { name: 'Merged' })).toBeInTheDocument();
  });

  it('Ignored PR rows show their state; issue rows do not', () => {
    render(
      <RunsProblems
        {...base}
        counts={{ ...counts, ignored: 6 }}
        warnings={[]}
        ignored={[ignored[0], ...ignoredPrStates]}
      />,
    );
    for (const w of words) expect(screen.getAllByRole('img', { name: w })).toHaveLength(1);
    const issueRow = screen.getByText('Issue #160').closest('tr')!;
    expect(within(issueRow).queryByRole('img')).not.toBeInTheDocument();
    const unknownRow = screen.getByText('PR #174').closest('tr')!;
    expect(within(unknownRow).queryByRole('img')).not.toBeInTheDocument();
  });

  it("a merged group's issue header and chain note stay plain", () => {
    render(<Runs {...base} filter="all" groups={[ticketGroups[0]]} />);
    const header = screen.getByText(ticketGroups[0].chainNote!).closest('tr')!;
    expect(within(header).queryByRole('img')).not.toBeInTheDocument();
  });
});

describe('Runs in the shell', () => {
  const menu = 'Project menu';
  const inShell = (ui: ReactNode) =>
    render(
      <ProjectShellFrame page="runs" crumbs={[{ label: 'Runs' }]}>
        {ui}
      </ProjectShellFrame>,
    );
  const search = { value: '', applied: '', onChange: vi.fn() };

  it('draws one main with the h1 Runs and the CPU and RAM line and today counts as header meta', () => {
    inShell(<Runs {...base} filter="all" search={search} />);
    const main = expectShellOwnedPage('Runs', { menu });
    const header = screen.getByRole('heading', { level: 1 }).closest('header')!;
    expect(within(header).getByText('CPU 2 / 6 cores · RAM 4 / 9 GiB')).toBeInTheDocument();
    expect(within(header).getByText('free for 1 dev-build, 2 dev-review')).toBeInTheDocument();
    expect(within(header).getByText('Today: 9 runs, 1 failed')).toBeInTheDocument();
    expect(within(main).getByRole('table')).toBeInTheDocument();
  });

  it('puts "Search runs" and "Grouped by ticket" in the header actions', () => {
    inShell(<Runs {...base} filter="all" search={search} />);
    const actions = headerActions(screen.getByRole('main'));
    expect(within(actions).getByRole('searchbox', { name: 'Search runs' })).toBeInTheDocument();
    expect(within(actions).getByRole('button', { name: 'Grouped by ticket' })).toBeInTheDocument();
  });

  it('draws the filter chips below the header, not inside it', () => {
    inShell(<Runs {...base} filter="all" search={search} />);
    const header = screen.getByRole('heading', { level: 1 }).closest('header')!;
    const chips = screen.getByRole('group', { name: 'Filter by status' });
    expect(header.contains(chips)).toBe(false);
    expect(header.compareDocumentPosition(chips) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
    expect(within(chips).getByRole('button', { name: /^All/ })).toBeInTheDocument();
  });

  it('has no repository button in the bar or the page; the repository link is in the menu block', () => {
    inShell(<Runs {...base} filter="all" search={search} />);
    const bar = screen.getAllByRole('banner').find((b) => !b.closest('main'))!;
    expect(within(bar).queryByRole('link', { name: /repository/i })).toBeNull();
    expect(within(screen.getByRole('main')).queryByRole('link', { name: /repository/i })).toBeNull();
    const nav = screen.getByRole('navigation', { name: menu });
    expect(within(nav).getByRole('link', { name: 'harbor-labs / invoicer-api' })).toHaveAttribute('target', '_blank');
  });

  it('draws no bar, menu or navigation of its own', () => {
    inShell(<Runs {...base} filter="all" search={search} />);
    expect(screen.getAllByRole('banner').filter((b) => !b.closest('main'))).toHaveLength(1);
    expect(screen.queryByRole('navigation', { name: 'Project sections' })).toBeNull();
  });

  it('the setup warnings of the Ignored view sit in the page header', () => {
    inShell(
      <RunsProblems
        {...base}
        warnings={[
          {
            tone: 'err',
            icon: 'warning',
            title: 'Polling failed',
            body: 'Rate limited.',
            actions: [{ label: 'Check again' }],
          },
        ]}
        ignored={ignored}
      />,
    );
    const main = expectShellOwnedPage('Runs', { menu });
    const header = within(main).getByRole('heading', { level: 1 }).closest('header')!;
    expect(within(header).getByText('Polling failed')).toBeInTheDocument();
    expect(within(main).getByRole('heading', { level: 2, name: 'Ignored commands' })).toBeInTheDocument();
  });

  it('a loading or failed list keeps one main and the header', () => {
    const { unmount } = inShell(
      <RunsPage {...base} filter="all">
        <RouteSkeleton />
      </RunsPage>,
    );
    expectShellOwnedPage('Runs', { menu });
    unmount();
    inShell(
      <RunsPage {...base} filter="all">
        <RouteLoadError title="Internal server error" onRetry={vi.fn()} />
      </RunsPage>,
    );
    expectShellOwnedPage('Runs', { menu });
  });
});
