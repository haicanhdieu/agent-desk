import { FINAL_RUN_STATUSES } from '@agentdesk/contracts';
import { render, screen } from '@testing-library/react';
import { describe, expect, it } from 'vitest';
import { runDetails, terminalByRun } from '@/mocks';
import type { RunSummary } from '@/mocks/types';
import { RunDetail } from '@/screens/RunDetail';
import { RunRow, TicketGroupRow } from './RunRow';

const run: RunSummary = {
  id: 70,
  status: 'succeeded',
  command: '/code-build',
  skill: 'code-build',
  agent: 'claude',
  model: 'opus',
  ticket: {
    kind: 'issue',
    number: 12,
    title: 'Export invoices',
    labels: [],
    href: 'https://board.example/FB-12',
  },
  triggeredBy: { login: 'minh' },
  startedAt: '14:09',
  duration: '4m 51s',
};

const fakeBoard = { displayName: 'Fake Board', changeRequestLabel: 'Change request' };
const github = { displayName: 'GitHub', changeRequestLabel: 'Pull request' };
const gitlab = { displayName: 'GitLab', changeRequestLabel: 'Merge request' };

function inTable(ui: React.ReactNode) {
  return render(
    <table>
      <tbody>{ui}</tbody>
    </table>,
  );
}

describe('RunRow task note', () => {
  it('shows the task note above the status note', () => {
    inTable(
      <RunRow
        run={{ ...run, status: 'idle', taskNote: 'Still on Add the CSV export', statusNote: 'Started 2m ago' }}
        tree="none"
        href="/runs/70"
      />,
    );
    const task = screen.getByText('Still on Add the CSV export');
    const status = screen.getByText('Started 2m ago');
    expect(task.compareDocumentPosition(status) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
  });
});

describe('RunRow of a scheduled run (BR-24)', () => {
  const scheduled = {
    ...run,
    id: 71,
    command: '',
    ticket: null,
    ruleName: 'Nightly docs',
    triggerSource: 'schedule' as const,
    triggeredBy: { login: 'Alex Admin' },
  };

  it('shows "Spawned by <name>" in place of the ticket, with no Open in link', () => {
    inTable(<RunRow run={scheduled} tree="none" href="/runs/71" ticketRef="FB-12" ticketProvider={fakeBoard} />);
    expect(screen.getByText(/Spawned by/)).toHaveTextContent('Spawned by Nightly docs');
    expect(screen.queryByRole('link', { name: /Open in/ })).toBeNull();
    expect(screen.queryByText('FB-12')).toBeNull();
  });

  it('shows "Schedule · <owner>" with a decorative clock under Triggered by', () => {
    inTable(<RunRow run={scheduled} tree="none" href="/runs/71" />);
    const cell = screen.getByText('Schedule · Alex Admin').closest('td');
    expect(cell).toHaveAttribute('data-label', 'Triggered by');
    expect(cell?.querySelector('svg')).toHaveAttribute('aria-hidden', 'true');
  });

  it('leaves a comment run unchanged: ticket ref, no Spawned by, no Schedule prefix', () => {
    inTable(<RunRow run={run} tree="none" href="/runs/70" ticketRef="FB-12" ticketProvider={fakeBoard} />);
    expect(screen.getByText('FB-12')).toBeInTheDocument();
    expect(screen.queryByText(/Spawned by/)).toBeNull();
    expect(screen.queryByText(/Schedule ·/)).toBeNull();
    expect(screen.getByText('minh')).toBeInTheDocument();
  });
});

describe('RunRow with provider refs', () => {
  it('shows "Open in Fake Board" and the ref as the provider gives it', () => {
    inTable(<RunRow run={run} tree="none" href="/runs/70" ticketRef="FB-12" ticketProvider={fakeBoard} />);
    expect(screen.getByRole('link', { name: 'Open in Fake Board' })).toHaveAttribute(
      'href',
      'https://board.example/FB-12',
    );
    expect(screen.getByText('FB-12')).toBeInTheDocument();
  });

  it('shows a second ref and "Open in GitHub" for the change request the run opened', () => {
    inTable(
      <RunRow
        run={run}
        tree="none"
        href="/runs/70"
        ticketRef="FB-12"
        ticketProvider={fakeBoard}
        changeRequest={{ ref: '#148', url: 'https://github.com/x/y/pull/148', provider: github }}
      />,
    );
    expect(screen.getByText('#148')).toBeInTheDocument();
    expect(screen.getByText('Pull request')).toHaveClass('sr-only');
    expect(screen.getByRole('link', { name: 'Open in GitHub' })).toHaveAttribute(
      'href',
      'https://github.com/x/y/pull/148',
    );
    expect(screen.getByRole('link', { name: 'Open in Fake Board' })).toBeInTheDocument();
  });

  it('shows no second ref and no open link when no change request was opened', () => {
    inTable(
      <RunRow
        run={run}
        tree="none"
        href="/runs/70"
        ticketRef="FB-12"
        ticketProvider={fakeBoard}
        changeRequest={null}
      />,
    );
    expect(screen.queryByRole('link', { name: 'Open in GitHub' })).toBeNull();
    expect(screen.getAllByText(/FB-12|#/)).toHaveLength(1);
  });

  it('has no open link when the ticket has no url', () => {
    inTable(
      <RunRow
        run={{ ...run, ticket: { kind: 'issue', number: 12, title: 'Export invoices', labels: [], href: '' } }}
        tree="none"
        href="/runs/70"
        ticketRef="FB-12"
        ticketProvider={fakeBoard}
      />,
    );
    expect(screen.queryByRole('link', { name: /Open in/ })).toBeNull();
  });
});

describe('RunDetail header with provider refs', () => {
  const data = runDetails.RunSucceeded;
  const refs = {
    ticketRef: 'ACME-142',
    ticketProvider: { displayName: 'Jira', changeRequestLabel: 'Change request' },
    changeRequest: { ref: '!48', url: 'https://gitlab.example/p/-/merge_requests/48', provider: gitlab },
  };
  const lines = terminalByRun[data.run.id];

  it('reads "/code-build on ACME-142 opened !48" with an action for each provider', () => {
    render(<RunDetail data={{ ...data, run: { ...data.run, command: '/code-build' } }} lines={lines} refs={refs} />);
    expect(screen.getByText('ACME-142')).toBeInTheDocument();
    expect(screen.getByText('!48')).toBeInTheDocument();
    expect(screen.getByText(/opened/)).toBeInTheDocument();
    expect(screen.getByRole('link', { name: 'Open ACME-142 in Jira' })).toHaveAttribute('href', data.run.ticket?.href);
    expect(screen.getByRole('link', { name: 'Open !48 in GitLab' })).toHaveAttribute('href', refs.changeRequest.url);
  });

  it('has no icon link for a ticket with no url', () => {
    const run = data.run.ticket && { ...data.run, ticket: { ...data.run.ticket, href: '' } };
    render(<RunDetail data={{ ...data, run: run ?? data.run }} lines={lines} refs={refs} />);
    expect(screen.getByText('ACME-142')).toBeInTheDocument();
    expect(screen.queryByRole('link', { name: 'Open ACME-142 in Jira' })).toBeNull();
    expect(screen.getByRole('link', { name: 'Open !48 in GitLab' })).toBeInTheDocument();
  });

  it('says no change request is open yet, with only the ticket action', () => {
    render(<RunDetail data={data} lines={lines} refs={{ ...refs, changeRequest: null }} />);
    expect(screen.getByText('No change request yet')).toBeInTheDocument();
    expect(screen.queryByText('!48')).toBeNull();
    expect(screen.queryByRole('link', { name: /!48|GitLab/ })).toBeNull();
    expect(screen.getByRole('link', { name: 'Open ACME-142 in Jira' })).toBeInTheDocument();
  });
});

describe('TicketGroupRow with a provider ref', () => {
  it('shows a change request only group as the provider gives it', () => {
    const pr = {
      kind: 'pr' as const,
      number: 5,
      title: 'Fix export',
      labels: [],
      href: 'https://gitlab.example/p/-/merge_requests/5',
    };
    inTable(
      <TicketGroupRow
        group={{ ticket: pr, runs: [], runsUsed: 1, runsMax: 10 }}
        colSpan={9}
        ticketRef="!5"
        ticketProvider={gitlab}
      />,
    );
    expect(screen.getByText('!5')).toBeInTheDocument();
    expect(screen.getByRole('link', { name: 'Open in GitLab' })).toHaveAttribute('href', pr.href);
    expect(screen.getByRole('link', { name: 'Merge request !5' })).toBeInTheDocument();
  });

  it('opens the group row ticket in a new tab', () => {
    const pr = {
      kind: 'pr' as const,
      number: 5,
      title: 'Fix export',
      labels: [],
      href: 'https://gitlab.example/p/-/merge_requests/5',
    };
    inTable(
      <TicketGroupRow
        group={{ ticket: pr, runs: [], runsUsed: 1, runsMax: 10 }}
        colSpan={9}
        ticketRef="!5"
        ticketProvider={gitlab}
      />,
    );
    const open = screen.getByRole('link', { name: 'Open in GitLab' });
    expect(open).toHaveAttribute('target', '_blank');
    expect(open).toHaveAttribute('rel', 'noopener noreferrer');
  });
});

describe('RunRow duration cell', () => {
  it.each(['running', 'done', 'paused'] as const)(
    'shows the last run and the whole run under it for a %s run',
    (status) => {
      inTable(
        <RunRow run={{ ...run, status, duration: '7m 50s', totalDuration: '32m 50s' }} tree="none" href="/runs/70" />,
      );
      const cell = screen.getByText('7m 50s').closest('td');
      expect(cell).toHaveTextContent('Last run 7m 50s32m 50s total');
      expect(screen.getByText('32m 50s total')).toBeInTheDocument();
    },
  );

  it.each(FINAL_RUN_STATUSES)('shows only the total duration, without the word total, for a %s run', (status) => {
    inTable(
      <RunRow run={{ ...run, status, duration: '7m 50s', totalDuration: '32m 50s' }} tree="none" href="/runs/70" />,
    );
    const total = screen.getByTitle('Run: every runner pod added up');
    expect(total.closest('td')).toHaveTextContent(/^32m 50s$/);
    // The primary (white, larger) style, not the muted second line.
    expect(total).not.toHaveAttribute('class');
  });

  it('shows the one duration of a finished single-pod run as its total', () => {
    inTable(<RunRow run={{ ...run, duration: '4m 51s' }} tree="none" href="/runs/70" />);
    expect(screen.getByTitle('Run: every runner pod added up').closest('td')).toHaveTextContent(/^4m 51s$/);
  });

  it('shows one line for an unfinished run with a single pod', () => {
    inTable(<RunRow run={{ ...run, status: 'running', duration: '4m 51s' }} tree="none" href="/runs/70" />);
    expect(screen.queryByText(/total$/)).not.toBeInTheDocument();
  });
});
