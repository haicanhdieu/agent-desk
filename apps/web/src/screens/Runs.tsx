import { useState } from 'react';
import { Banner, Button, StatusIcon } from '@/ds';
import {
  DataTable,
  EmptyState,
  NeedsYouBanner,
  Pagination,
  RunRow,
  TicketGroupRow,
  type PaginationProps,
} from '@/components';
import type { RunRowRefs } from '@/components/RunRow';
import type { RunStatus } from '@/ds/tokens';
import type { RunSummary, TicketGroup } from '@/mocks/types';
import styles from './Screens.module.css';
import { RunsPage, type RunsFilter, type RunsPageProps } from './RunsPage';

export type { RunsFilter } from './RunsPage';

export interface RunsProps extends Omit<RunsPageProps, 'children'> {
  groups: TicketGroup[];
  needsYouRun?: { run: RunSummary; askedAgo: string; slotNote: string; href: string };
  /** Number of the oldest queued run, shown as a plain "is waiting" banner when no run is idle. Ignored while `needsYouRun` is set (its slot note already names it). */
  waitingRun?: number;
  /** Finishes the idle run from its banner; the banner's Finish run button shows only with it. */
  onFinishIdle?(): void;
  /** Finishes a run from its row's Finish button; the button shows only with it and `canFinishRun`. */
  onFinishRun?(run: RunSummary): void;
  /** Whether the viewer may finish this run (the row's Finish button shows only where it is true). */
  canFinishRun?(run: RunSummary): boolean;
  /** In-app href of a run; defaults to the prototype's `/runs/<id>`. */
  runHref?(run: RunSummary): string;
  /** Href for the empty state's "Show all runs" (a link instead of the `onFilter('all')` button). */
  showAllHref?: string;
  /** The page control, drawn directly under the table; the table is aria-busy while it loads. */
  pagination?: PaginationProps;
  /** Provider refs of a run, as its ticket and change request are given; without it rows show the number-built text. */
  refsOf?(run: RunSummary): RunRowRefs;
  /** Provider ref of a group's ticket or change request (the group header). */
  groupRefsOf?(group: TicketGroup): Pick<RunRowRefs, 'ticketRef' | 'ticketProvider'>;
}

const statuses: Record<Exclude<RunsFilter, 'all' | 'ignored'>, RunStatus[]> = {
  // As the API's needs_you list: a paused run waits for a person too.
  needs_you: ['idle', 'paused'],
  // Same meaning as the API's `active` filter (ACTIVE_RUN_STATUSES): idle and done runs still hold a slot.
  active: ['starting', 'running', 'idle', 'done'],
  queued: ['queued'],
  ended: ['succeeded', 'failed', 'cancelled', 'timed_out', 'expired'],
};

/** Keeps matching runs and drops groups left empty. `ignored` is a separate list, so no run matches it. */
export function filterGroups(groups: TicketGroup[], filter: RunsFilter): TicketGroup[] {
  if (filter === 'all') return groups;
  if (filter === 'ignored') return [];
  const allowed = statuses[filter];
  return groups
    .map((g) => ({ ...g, runs: g.runs.filter((r) => allowed.includes(r.status)) }))
    .filter((g) => g.runs.length > 0);
}

const columns = [
  { key: 'run', header: 'Run', width: 110 },
  { key: 'status', header: 'Status' },
  { key: 'ticket', header: 'Ticket' },
  { key: 'rule', header: 'Spawner' },
  { key: 'by', header: 'Triggered by' },
  { key: 'started', header: 'Started' },
  { key: 'duration', header: 'Duration' },
  { key: 'usage', header: 'Usage' },
  { key: 'actions', header: <span className="sr-only">Actions</span> },
];

const defaultRunHref = (r: RunSummary) => `/runs/${r.id}`;

function rowActions(
  run: RunSummary,
  runHref: (r: RunSummary) => string,
  onFinishRun?: (run: RunSummary) => void,
  canFinishRun?: (run: RunSummary) => boolean,
) {
  if (run.status === 'idle') {
    return (
      <>
        <Button variant="go" size="sm" href={runHref(run)}>
          Open terminal
        </Button>{' '}
        {onFinishRun && canFinishRun?.(run) && (
          <Button size="sm" onClick={() => onFinishRun(run)}>
            Finish
          </Button>
        )}
      </>
    );
  }
  if (run.status === 'running')
    return (
      <Button size="sm" href={runHref(run)}>
        Watch
      </Button>
    );
  return null;
}

export function Runs({
  groups,
  needsYouRun,
  waitingRun,
  onFinishIdle,
  onFinishRun,
  canFinishRun,
  filter,
  runHref = defaultRunHref,
  showAllHref,
  grouped: groupedProp,
  onGroupedChange,
  pagination,
  refsOf,
  groupRefsOf,
  ...page
}: RunsProps) {
  // Controlled when the container passes `grouped` (it persists the choice); otherwise the screen keeps it itself.
  const [groupedState, setGroupedState] = useState(true);
  const grouped = groupedProp ?? groupedState;
  const setGrouped = (next: boolean) => {
    setGroupedState(next);
    onGroupedChange?.(next);
  };
  const shown = filterGroups(groups, filter);
  const searched = page.search?.applied ?? '';
  // Ungrouped: the same runs as one flat list, newest first. Only the layout changes, never the run data.
  const flat = shown.flatMap((g) => g.runs).sort((a, b) => b.id - a.id);
  return (
    <RunsPage {...page} filter={filter} grouped={grouped} onGroupedChange={setGrouped}>
      {needsYouRun && (
        <NeedsYouBanner
          run={needsYouRun.run}
          askedAgo={needsYouRun.askedAgo}
          slotNote={needsYouRun.slotNote}
          href={needsYouRun.href}
          onFinish={onFinishIdle}
        />
      )}
      {!needsYouRun && waitingRun !== undefined && (
        <Banner tone="idle" icon={<StatusIcon status="queued" size={18} />}>
          Run {waitingRun} is waiting for a free slot.
        </Banner>
      )}
      <section aria-label="Run results" className={styles.scroll} aria-busy={pagination?.busy ? true : undefined}>
        {shown.length === 0 && searched !== '' ? (
          <EmptyState
            title={`No runs match “${searched}”`}
            headingLevel={2}
            body={
              filter === 'all'
                ? 'Search looks at ticket numbers, titles and labels, run numbers, spawner names and commands, and who triggered the run.'
                : 'Only runs in this status view are searched. Try another view, or clear the search.'
            }
            action={
              <Button variant="ghost" onClick={() => page.search?.onChange('')}>
                Clear search
              </Button>
            }
          />
        ) : shown.length === 0 ? (
          <EmptyState
            title="No runs match this filter"
            headingLevel={2}
            body="Runs appear here when a ticket comment starts one."
            action={
              showAllHref !== undefined ? (
                <Button variant="ghost" href={showAllHref}>
                  Show all runs
                </Button>
              ) : (
                <Button variant="ghost" onClick={() => page.onFilter?.('all')}>
                  Show all runs
                </Button>
              )
            }
          />
        ) : (
          <>
            <DataTable columns={columns} busy={pagination?.busy}>
              {grouped
                ? shown.flatMap((g) => [
                    <TicketGroupRow
                      key={
                        g.ticket
                          ? `g${g.ticket.side ?? ''}:${g.ticket.kind}:${g.ticket.number}`
                          : `s${g.ruleName ?? ''}`
                      }
                      group={g}
                      colSpan={columns.length}
                      {...groupRefsOf?.(g)}
                    />,
                    ...g.runs.map((r, i) => (
                      <RunRow
                        key={r.id}
                        run={r}
                        tree={i === g.runs.length - 1 ? 'last' : 'mid'}
                        href={runHref(r)}
                        actions={rowActions(r, runHref, onFinishRun, canFinishRun)}
                        {...refsOf?.(r)}
                      />
                    )),
                  ])
                : flat.map((r) => (
                    <RunRow
                      key={r.id}
                      run={r}
                      tree="none"
                      href={runHref(r)}
                      actions={rowActions(r, runHref, onFinishRun, canFinishRun)}
                      {...refsOf?.(r)}
                    />
                  ))}
            </DataTable>
            {pagination && <Pagination {...pagination} />}
          </>
        )}
      </section>
    </RunsPage>
  );
}
