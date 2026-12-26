import type { Meta, StoryObj } from '@storybook/react-vite';
import { Fragment } from 'react';
import { Button, PR_STATES, RUN_STATUSES } from '@/ds';
import { prStateRuns } from '../mocks';
import { mixedRunRefs, pendingRunRefs, refProviders } from '../mocks/dto/runs';
import { usageCellNoCost, usageCellNone, usageCellPartial, usageCellSubCent, usageCellValue } from '@/mocks/usage';
import type { RunSummary, TicketGroup, Ticket } from '../mocks/types';
import { DataTable } from '@/components/DataTable';
import { RunRow, TicketGroupRow } from '@/components/RunRow';

const ticket: Ticket = {
  kind: 'issue',
  number: 142,
  title: 'Export invoices as CSV from the billing page',
  labels: [{ name: 'user-story', color: 'var(--label-story)' }],
  href: 'https://github.com/',
};
const kim = { login: 'kim-hale', initials: 'KH' };
const bot = { login: 'agent-desk[bot]', bot: true };
const base: RunSummary = {
  id: 60,
  status: 'succeeded',
  command: '/build',
  skill: 'code-build',
  agent: 'claude',
  model: 'opus',
  ticket,
  triggeredBy: kim,
  startedAt: '14:02',
  duration: '6m 12s',
};
const notes: Partial<Record<string, string>> = {
  idle: 'Waiting 3m. Pauses after 10 min without activity',
  failed: 'API authentication failed (401)',
  cancelled: 'Cancelled by kim-hale',
  queued: 'Next in line. 2 of 2 slots busy (1 needs you)',
};
const columns = [
  { key: 'run', header: 'Run' },
  { key: 'status', header: 'Status' },
  { key: 'ticket', header: 'Ticket' },
  { key: 'rule', header: 'Spawner' },
  { key: 'by', header: 'Triggered by' },
  { key: 'started', header: 'Started' },
  { key: 'dur', header: 'Duration' },
  { key: 'usage', header: 'Usage' },
  {
    key: 'actions',
    header: (
      <span style={{ position: 'absolute', width: 1, height: 1, overflow: 'hidden', clip: 'rect(0 0 0 0)' }}>
        Actions
      </span>
    ),
  },
];
const pr148: Ticket = { ...ticket, kind: 'pr', number: 148, title: 'Add CSV export to billing', labels: [] };
const group = (t: Ticket = ticket): TicketGroup => ({
  ticket: t,
  chainNote: 'Issue #142 (1 of 10 runs) → PR #148 (1 of 10 runs)',
  runsUsed: 1,
  runsMax: 10,
  linked: [{ ticket: { kind: 'pr', number: 148 }, runsUsed: 1 }],
  runs: [],
});

const meta = {
  title: 'Next/idle-pod-release/Components/RunRow',
  component: RunRow,
  decorators: [
    (Story) => (
      <DataTable columns={columns}>
        <Story />
      </DataTable>
    ),
  ],
} satisfies Meta<typeof RunRow>;
export default meta;
type Story = StoryObj<typeof meta>;

export const Succeeded: Story = { args: { run: base, tree: 'last', href: '#' } };

export const LongRoutingRule: Story = {
  args: {
    run: { ...base, command: '/code-build-and-review-with-a-very-long-routing-rule-command' },
    tree: 'last',
    href: '#',
  },
};

export const NoRoutingRule: Story = { args: { run: { ...base, command: '' }, tree: 'last', href: '#' } };

export const EveryStatus: Story = {
  args: { run: base, tree: 'last', href: '#' },
  render: () => (
    <>
      {RUN_STATUSES.map((s, i) => (
        <RunRow
          key={s}
          run={{
            ...base,
            id: 50 + i,
            status: s,
            statusNote: notes[s],
            duration: s === 'queued' ? undefined : base.duration,
          }}
          tree={i === RUN_STATUSES.length - 1 ? 'last' : 'mid'}
          href="#"
        />
      ))}
    </>
  ),
};

export const IdleWithActions: Story = {
  args: {
    run: {
      ...base,
      id: 62,
      status: 'idle',
      statusNote: notes.idle,
      triggeredBy: bot,
      ticket: { ...ticket, kind: 'pr', number: 148 },
    },
    tree: 'last',
    href: '#',
    actions: (
      <>
        <Button variant="go" size="sm" href="#">
          Open terminal
        </Button>{' '}
        <Button size="sm">Finish</Button>
      </>
    ),
  },
};

export const Running: Story = {
  args: {
    run: { ...base, id: 61, status: 'running' },
    tree: 'last',
    href: '#',
    actions: (
      <Button size="sm" href="#">
        Watch
      </Button>
    ),
  },
};

/** A Fake Board ticket as the board gives it: "FB-12", with "Open in Fake Board". */
export const BoardTicket: Story = {
  args: {
    run: { ...base, ticket: { ...ticket, href: 'https://board.example.com/FB-12' } },
    tree: 'last',
    href: '#',
    ticketRef: 'FB-12',
    ticketProvider: refProviders.fakeBoard,
  },
};

/** A Jira ticket whose run opened a GitLab merge request: two refs, one "Open in" each. */
export const MixedRefs: Story = {
  args: {
    run: { ...base, ticket: { ...ticket, href: 'https://acme.atlassian.net/browse/ACME-142' } },
    tree: 'last',
    href: '#',
    ...mixedRunRefs,
  },
};

/** The run has not opened its change request yet: one ref, no second link. */
export const ChangeRequestNotOpened: Story = {
  args: {
    run: { ...base, ticket: { ...ticket, href: 'https://acme.atlassian.net/browse/ACME-142' } },
    tree: 'last',
    href: '#',
    ...pendingRunRefs,
  },
};

export const Connectors: Story = {
  args: { run: base, tree: 'mid', href: '#' },
  render: () => (
    <>
      <TicketGroupRow group={group()} colSpan={9} />
      <RunRow run={base} tree="mid" href="#" />
      <RunRow run={{ ...base, id: 61, status: 'failed', statusNote: notes.failed }} tree="mid" href="#" />
      <RunRow run={{ ...base, id: 62, ticket: pr148 }} tree="last" href="#" />
    </>
  ),
};

/** Ungrouped list: no ticket header, so no tree connector. */
export const Ungrouped: Story = {
  args: { run: base, tree: 'none', href: '#' },
  render: () => (
    <>
      <RunRow run={base} tree="none" href="#" />
      <RunRow run={{ ...base, id: 61, status: 'failed', statusNote: notes.failed }} tree="none" href="#" />
    </>
  ),
};

/** Ungrouped list: a ticket title longer than the column is cut with an ellipsis (full title in the tooltip). */
export const UngroupedLongTitle: Story = {
  args: { run: base, tree: 'none', href: '#' },
  render: () => (
    <RunRow
      run={{
        ...base,
        ticket: {
          ...ticket,
          title:
            'Export invoices as CSV from the billing page including every historical adjustment, credit note and proration',
        },
      }}
      tree="none"
      href="#"
    />
  ),
};

export const GroupHeader: Story = {
  args: { run: base, tree: 'last', href: '#' },
  render: () => <TicketGroupRow group={group()} colSpan={9} />,
};

export const LongTitle: Story = {
  args: { run: base, tree: 'last', href: '#' },
  render: () => (
    <TicketGroupRow
      group={group({
        ...ticket,
        title:
          'Export invoices as CSV from the billing page including every historical adjustment, credit note, proration, tax rounding rule and regional variant we have ever shipped'.repeat(
            2,
          ),
      })}
      colSpan={9}
    />
  ),
};

/** The ticket number links to GitHub in a new window; an empty href (untrusted URL dropped) is plain text. */
export const TicketLinks: Story = {
  args: { run: base, tree: 'mid', href: '#' },
  render: () => (
    <>
      <TicketGroupRow group={group()} colSpan={9} />
      <RunRow run={base} tree="mid" href="#" />
      <RunRow run={{ ...base, id: 61, ticket: { ...ticket, kind: 'pr', number: 148 } }} tree="mid" href="#" />
      <RunRow run={{ ...base, id: 62, ticket: { ...ticket, href: '' } }} tree="last" href="#" />
      <TicketGroupRow group={group({ ...ticket, href: '' })} colSpan={9} />
    </>
  ),
};

const prGroup = (t: Ticket, runsUsed: number): TicketGroup => ({ ticket: t, runsUsed, runsMax: 10, runs: [] });

/** Issue-led header: the chain note carries each ticket's own count and nothing sits on the right. */
export const GroupHeaderIssueAndPr: Story = {
  args: { run: base, tree: 'last', href: '#' },
  render: () => (
    <>
      <TicketGroupRow group={group()} colSpan={9} />
      <RunRow run={base} tree="mid" href="#" />
      <RunRow run={{ ...base, id: 62, ticket: pr148 }} tree="last" href="#" />
    </>
  ),
};

export const GroupHeaderSeveralPrs: Story = {
  args: { run: base, tree: 'last', href: '#' },
  render: () => (
    <>
      <TicketGroupRow
        group={{
          ...group(),
          chainNote: 'Issue #142 (1 of 10 runs) → PR #148 (1 of 10 runs), PR #150 (2 of 10 runs)',
          linked: [
            { ticket: { kind: 'pr', number: 148 }, runsUsed: 1 },
            { ticket: { kind: 'pr', number: 150 }, runsUsed: 2 },
          ],
        }}
        colSpan={9}
      />
      <RunRow run={base} tree="mid" href="#" />
      <RunRow run={{ ...base, id: 62, ticket: pr148 }} tree="mid" href="#" />
      <RunRow run={{ ...base, id: 63, ticket: { ...pr148, number: 150 } }} tree="last" href="#" />
    </>
  ),
};

/** A narrow artboard: the title ellipsises first, then the chain note. The full note is its tooltip. */
export const GroupHeaderLongChain: Story = {
  args: { run: base, tree: 'last', href: '#' },
  decorators: [
    (Story) => (
      <div style={{ width: 720 }}>
        <Story />
      </div>
    ),
  ],
  render: () => (
    <TicketGroupRow
      group={{
        ...group({
          ...ticket,
          title: 'Export invoices as CSV from the billing page including every historical adjustment and credit note',
        }),
        chainNote:
          'Issue #142 (1 of 10 runs) → PR #148 (1 of 10 runs), PR #150 (2 of 10 runs), PR #153 (1 of 10 runs), PR #157 (3 of 10 runs), PR #160 (1 of 10 runs), PR #164 (2 of 10 runs)',
        linked: [148, 150, 153, 157, 160, 164].map((number) => ({
          ticket: { kind: 'pr' as const, number },
          runsUsed: 1,
        })),
      }}
      colSpan={9}
    />
  ),
};

/** A PR run that arrived after the link was lost sits in the merged group; PR #148's own group keeps the older run. */
export const GroupHeaderSplitPr: Story = {
  args: { run: base, tree: 'last', href: '#' },
  render: () => (
    <>
      <TicketGroupRow group={group()} colSpan={9} />
      <RunRow run={{ ...base, id: 64, ticket: pr148 }} tree="last" href="#" />
      <TicketGroupRow group={prGroup(pr148, 2)} colSpan={9} />
      <RunRow run={{ ...base, id: 50, ticket: pr148 }} tree="last" href="#" />
    </>
  ),
};

/** The issue leads the header although only PR runs are on this page. */
export const GroupHeaderPrRunsOnly: Story = {
  args: { run: base, tree: 'last', href: '#' },
  render: () => (
    <>
      <TicketGroupRow group={group()} colSpan={9} />
      <RunRow run={{ ...base, id: 62, ticket: pr148 }} tree="mid" href="#" />
      <RunRow run={{ ...base, id: 63, ticket: pr148 }} tree="last" href="#" />
    </>
  ),
};

/** Flat rows: each live PR state, then PR #174 whose state is unknown (neutral). */
export const PrStates: Story = {
  args: { run: base, tree: 'none', href: '#' },
  render: () => (
    <>
      {prStateRuns.map((r) => (
        <RunRow key={r.id} run={r} tree="none" href="#" />
      ))}
    </>
  ),
};

/** PR-led group headers, one per state, each over its run. */
export const GroupHeaderPrStates: Story = {
  args: { run: base, tree: 'last', href: '#' },
  render: () => (
    <>
      {PR_STATES.map((s, i) => {
        const r = prStateRuns[i];
        return (
          <Fragment key={s}>
            <TicketGroupRow group={{ ticket: r.ticket, runsUsed: 1, runsMax: 10, runs: [r] }} colSpan={9} />
            <RunRow run={r} tree="last" href="#" />
          </Fragment>
        );
      })}
    </>
  ),
};

/** Usage column: value, partial, no cost, below a cent, none, absent. */
export const Usage: Story = {
  args: { run: { ...base, usage: usageCellValue }, tree: 'none', href: '#' },
  render: () => (
    <>
      <RunRow run={{ ...base, usage: usageCellValue }} tree="none" href="#" />
      <RunRow run={{ ...base, id: 61, usage: usageCellPartial }} tree="none" href="#" />
      <RunRow run={{ ...base, id: 62, usage: usageCellNoCost }} tree="none" href="#" />
      <RunRow run={{ ...base, id: 63, usage: usageCellSubCent }} tree="none" href="#" />
      <RunRow run={{ ...base, id: 64, usage: usageCellNone }} tree="none" href="#" />
      <RunRow run={{ ...base, id: 65 }} tree="none" href="#" />
    </>
  ),
};

// Run activity: the optional task line above the status note Plain text, one line, full text in the tooltip.
const idleNote = 'Waiting 3m. Pauses after 10 min without activity';
/** Running: the task text alone. */
export const RunningTask: Story = {
  args: {
    run: { ...base, id: 61, status: 'running', taskNote: 'Add the CSV export endpoint' },
    tree: 'last',
    href: '#',
  },
};
/** Needs you, a helper still active: the question, then the task in brackets. */
export const NeedsYouQuestionWithTask: Story = {
  args: {
    run: {
      ...base,
      id: 62,
      status: 'idle',
      taskNote: 'Needs you: Should the export include voided invoices? (still on Review the billing migration)',
      statusNote: idleNote,
    },
    tree: 'last',
    href: '#',
  },
};
/** Needs you, no helper: the question only. */
export const NeedsYouQuestionOnly: Story = {
  args: {
    run: {
      ...base,
      id: 62,
      status: 'idle',
      taskNote: 'Needs you: Should the export include voided invoices?',
      statusNote: idleNote,
    },
    tree: 'last',
    href: '#',
  },
};
/** Idle without a question, a helper still active. */
export const IdleStillOn: Story = {
  args: {
    run: { ...base, id: 62, status: 'idle', taskNote: 'Still on Review the billing migration', statusNote: idleNote },
    tree: 'last',
    href: '#',
  },
};
/** A long task is cut to one line with an ellipsis; the full text is the tooltip. */
export const TaskLongText: Story = {
  args: {
    run: {
      ...base,
      id: 62,
      status: 'idle',
      taskNote:
        'Still on Rewrite every invoice export path so that the CSV, the PDF and the e-mailed statement all read the same totals from one place',
      statusNote: idleNote,
    },
    tree: 'last',
    href: '#',
  },
};

/** BR-24: a run a schedule started: "Spawned by <name>" with the clock in place of the ticket, no Open in provider link,
 * and Triggered by "Schedule · <owner>". */
export const ScheduledRun: Story = {
  args: {
    run: {
      ...base,
      id: 64,
      command: '',
      ticket: null,
      ruleName: 'Weekly wiki update',
      triggerSource: 'schedule',
      skill: 'update-wiki',
    },
    tree: 'none',
    href: '#',
  },
};
/** BR-31: a Run now run: no ticket, Spawned by <name>, Triggered by the person who pressed it. */
export const RunNowRun: Story = {
  args: {
    run: { ...base, id: 65, status: 'running', command: '', ticket: null, ruleName: 'Weekly wiki update' },
    tree: 'none',
    href: '#',
  },
};
/** Grouped list: a spawner's ticketless runs under one header, with no ticket count and nothing to open. */
export const GroupHeaderSpawner: Story = {
  args: { run: base, tree: 'last', href: '#' },
  render: () => (
    <>
      <TicketGroupRow
        group={{ ticket: null, ruleName: 'Weekly wiki update', runsUsed: 0, runsMax: 0, runs: [] }}
        colSpan={9}
      />
      <RunRow
        run={{
          ...base,
          id: 64,
          command: '',
          ticket: null,
          ruleName: 'Weekly wiki update',
          triggerSource: 'schedule',
        }}
        tree="last"
        href="#"
      />
    </>
  ),
};

/** A resumed run: the latest pod's time on the first line, every pod added up under it. */
export const ResumedTwoLineDuration: Story = {
  args: {
    run: { ...base, id: 63, status: 'running', duration: '7m 50s', totalDuration: '32m 50s' },
    tree: 'last',
    href: '#',
  },
};

/** #655: a finished run that was resumed shows one number, every pod added up. */
export const FinishedResumedTotalDuration: Story = {
  args: {
    run: { ...base, id: 66, status: 'succeeded', duration: '7m 50s', totalDuration: '32m 50s' },
    tree: 'last',
    href: '#',
  },
};
