import { render, screen, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import {
  activityFixtures,
  blockedSites,
  runDetailPrMerged,
  runDetails,
  runnerRunDetails,
  runnerRunLinks,
  runUsageDetails,
  terminalByRun,
  transcriptFixtures,
} from '@/mocks';
import { setViewportWidth } from '@/test/fakeMatchMedia';
import type { RunDetailKey } from '@/mocks';
import { RunDetail as RunDetailScreen, waitNote } from './RunDetail';
import { ProjectShellFrame } from './projectShellFrame';
import { expectShellOwnedPage, headerActions } from '@/test/shellAssert';

// The screen shows a run action only for a handler it is given (the route passes one where the viewer holds the
// permission). These tests exercise the buttons themselves, so they render a viewer who may do everything; the
// "without a handler" cases below use the bare screen.
const noop = () => undefined;
const RunDetail = (props: React.ComponentProps<typeof RunDetailScreen>) => (
  <RunDetailScreen
    onCancel={noop}
    onFinish={noop}
    onResume={noop}
    onStopOpen={noop}
    onStop={noop}
    onCloseSession={noop}
    {...props}
  />
);

const linesFor = (k: RunDetailKey) => terminalByRun[runDetails[k].run.id];
const show = (k: RunDetailKey, extra: Partial<React.ComponentProps<typeof RunDetail>> = {}) =>
  render(<RunDetail data={runDetails[k]} lines={linesFor(k)} {...extra} />);

const ended: RunDetailKey[] = ['RunSucceeded', 'RunFailed', 'RunTimedOut', 'RunCancelled', 'RunExpired'];
const FINISH_TITLE = 'Finish is available when the agent is waiting for you';

describe('RunDetail page header', () => {
  it('the header reads Run 62 and never holds the ticket title', () => {
    const data = runDetails.RunSucceeded;
    render(
      <RunDetailScreen
        data={{
          ...data,
          run: { ...data.run, id: 62 },
          pullRequest: data.pullRequest && {
            ...data.pullRequest,
            ticket: { ...data.pullRequest.ticket, title: '<b>Export</b> invoices as CSV' },
          },
        }}
      />,
    );
    const h1 = screen.getByRole('heading', { level: 1 });
    expect(h1).toHaveTextContent('Run 62');
    expect(h1.closest('header')).not.toHaveTextContent('Export');
  });
});

describe('RunDetail without a ticket (BR-24)', () => {
  const ticketless = (k: RunDetailKey, ruleName = 'Weekly wiki update') => {
    const data = runDetails[k];
    return {
      ...data,
      run: { ...data.run, command: '', ticket: null, ruleName, triggerSource: 'schedule' as const },
    };
  };

  it('the header reads Spawned by <name> in place of the command on a ticket', () => {
    render(<RunDetail data={ticketless('RunRunning')} lines={linesFor('RunRunning')} />);
    const header = screen.getByRole('heading', { level: 1 }).closest('header')!;
    expect(within(header).getByText('Spawned by Weekly wiki update')).toBeInTheDocument();
  });

  it('the side panel has a Spawned by section and fact with the no-ticket note, and no Ticket or chain section', () => {
    render(<RunDetail data={ticketless('RunRunning')} lines={linesFor('RunRunning')} />);
    expect(screen.getByText("No ticket. The run works on the repository's default branch.")).toBeInTheDocument();
    expect(screen.getAllByText('Spawned by').length).toBeGreaterThanOrEqual(2);
    expect(screen.getAllByText('Weekly wiki update').length).toBeGreaterThan(0);
    expect(screen.queryByText('Ticket')).not.toBeInTheDocument();
    expect(screen.queryByText('Chain on this ticket')).not.toBeInTheDocument();
  });

  it('Triggered by shows the schedule word for a schedule run', () => {
    const data = ticketless('RunRunning');
    render(<RunDetail data={data} lines={linesFor('RunRunning')} />);
    expect(screen.getByText(`Schedule · ${data.run.triggeredBy.login}`)).toBeInTheDocument();
  });

  it('an ended run offers no View issue or View PR', () => {
    render(<RunDetail data={ticketless('RunSucceeded')} lines={linesFor('RunSucceeded')} />);
    expect(screen.queryByRole('link', { name: 'View issue' })).not.toBeInTheDocument();
    expect(screen.queryByRole('link', { name: 'View PR' })).not.toBeInTheDocument();
  });

  it('the cancel popover does not mention a ticket comment, and a run on a ticket still does', () => {
    const { unmount } = render(
      <RunDetail
        data={ticketless('RunRunning')}
        lines={linesFor('RunRunning')}
        cancelConfirmOpen
        onCancelClose={noop}
      />,
    );
    const dialog = screen.getByRole('dialog', { name: 'Cancel run 61?' });
    expect(within(dialog).getByText(/The pod is stopped now/)).toBeInTheDocument();
    expect(within(dialog).queryByText(/comment is posted/)).not.toBeInTheDocument();
    unmount();
    show('RunRunning', { cancelConfirmOpen: true, onCancelClose: noop });
    expect(
      within(screen.getByRole('dialog', { name: 'Cancel run 61?' })).getByText(/comment is posted/),
    ).toBeInTheDocument();
  });
});

describe('RunDetail without action handlers (a viewer, or a member on another person run)', () => {
  const bare = (k: RunDetailKey) => render(<RunDetailScreen data={runDetails[k]} lines={linesFor(k)} />);

  it('an idle run shows no Finish, Stop session or Cancel run, in the top bar or the notice', () => {
    bare('RunIdle');
    expect(screen.queryByRole('button', { name: /^Finish/ })).not.toBeInTheDocument();
    expect(screen.queryByRole('button', { name: 'Stop session' })).not.toBeInTheDocument();
    expect(screen.queryByRole('button', { name: 'Cancel run' })).not.toBeInTheDocument();
    expect(screen.getByText('The agent is waiting for your answer')).toBeInTheDocument();
  });

  it('a running run shows no Cancel run or Stop session', () => {
    bare('RunRunning');
    expect(screen.queryByRole('button', { name: 'Cancel run' })).not.toBeInTheDocument();
    expect(screen.queryByRole('button', { name: 'Stop session' })).not.toBeInTheDocument();
  });

  it('a done run shows no Finish run', () => {
    bare('RunDone');
    expect(screen.queryByRole('button', { name: /^Finish/ })).not.toBeInTheDocument();
  });

  it('a paused run shows no Resume and no Finish', () => {
    bare('RunPaused');
    expect(screen.queryByRole('button', { name: 'Resume' })).not.toBeInTheDocument();
    expect(screen.queryByRole('button', { name: /^Finish/ })).not.toBeInTheDocument();
  });

  it('a succeeded run with a kept session shows no Reopen session', () => {
    render(<RunDetailScreen data={runDetails.RunSucceeded} />);
    expect(screen.queryByRole('button', { name: 'Reopen session' })).not.toBeInTheDocument();
  });

  it('a reopened session shows no Close session', () => {
    render(<RunDetailScreen data={{ ...runDetails.RunSucceeded, reopened: true }} />);
    expect(screen.queryByRole('button', { name: 'Close session' })).not.toBeInTheDocument();
  });
});

describe('RunDetail actions', () => {
  it.each(['RunStarting', 'RunRunning', 'RunReconnect'] as RunDetailKey[])(
    '%s: Finish is disabled with the explanatory title',
    (k) => {
      show(k);
      const finish = screen.getByRole('button', { name: 'Finish' });
      expect(finish).toBeDisabled();
      expect(finish).toHaveAttribute('title', FINISH_TITLE);
      expect(screen.getByRole('button', { name: 'Cancel run' })).toBeEnabled();
    },
  );

  it('idle: Finish run is enabled (top bar and notice strip) and has no explanatory title', () => {
    show('RunIdle');
    const buttons = screen.getAllByRole('button', { name: 'Finish run' });
    expect(buttons).toHaveLength(2);
    for (const b of buttons) {
      expect(b).toBeEnabled();
      expect(b).not.toHaveAttribute('title', FINISH_TITLE);
    }
    expect(screen.queryByRole('button', { name: 'Finish' })).not.toBeInTheDocument();
  });

  it.each(ended)('%s: no Cancel run or Finish, the ticket link points at the ticket', (k) => {
    show(k);
    const ticket = runDetails[k].run.ticket;
    if (ticket === null) throw new Error(`${k} has no ticket`);
    const label = ticket.kind === 'pr' ? 'View PR' : 'View issue';
    expect(screen.queryByRole('button', { name: 'Cancel run' })).not.toBeInTheDocument();
    expect(screen.queryByRole('button', { name: /^Finish/ })).not.toBeInTheDocument();
    expect(screen.getByRole('link', { name: label })).toHaveAttribute('href', ticket.href);
  });

  it.each([
    ['pr', 'View PR'],
    ['issue', 'View issue'],
  ] as const)('labels the link of a %s ticket "%s", never "View ticket"', (kind, label) => {
    const base = runDetails.RunSucceeded;
    if (base.run.ticket === null) throw new Error('RunSucceeded has no ticket');
    render(
      <RunDetail
        data={{ ...base, run: { ...base.run, ticket: { ...base.run.ticket, kind } } }}
        lines={linesFor('RunSucceeded')}
      />,
    );
    expect(screen.getByRole('link', { name: label })).toBeInTheDocument();
    expect(screen.queryByRole('link', { name: 'View ticket' })).not.toBeInTheDocument();
  });

  it.each(ended)('%s: the ticket link opens in a new tab without giving the page access to the opener', (k) => {
    show(k);
    const link = screen.getByRole('link', { name: /^View (PR|issue)$/ });
    expect(link).toHaveAttribute('target', '_blank');
    expect(link).toHaveAttribute('rel', 'noopener noreferrer');
  });

  it.each(Object.keys(runDetails) as RunDetailKey[])('%s: never says Retry about the run and has one main', (k) => {
    show(k);
    expect(screen.queryByText(/^retry$/i)).not.toBeInTheDocument();
    expect(screen.queryByRole('button', { name: /retry/i })).not.toBeInTheDocument();
    expect(screen.queryByRole('link', { name: /retry/i })).not.toBeInTheDocument();
    expect(screen.getAllByRole('main')).toHaveLength(1);
  });

  it('page header: title, command on ticket, elapsed and the panel buttons', () => {
    show('RunRunning', { onTogglePanel: () => undefined });
    const header = screen.getByRole('heading', { level: 1 }).closest('header') as HTMLElement;
    expect(screen.getByRole('heading', { level: 1 })).toHaveTextContent('Run 61');
    expect(within(header).getByText('/code-build')).toBeInTheDocument();
    expect(screen.getAllByText('Issue #139').length).toBeGreaterThan(0);
    expect(screen.getAllByText('7:40').length).toBeGreaterThan(0);
    expect(screen.getByRole('button', { name: 'Collapse context panel (])' })).toBeInTheDocument();
    expect(screen.queryByRole('button', { name: /Full screen/ })).not.toBeInTheDocument();
  });
});

describe('RunDetail done and agent notes', () => {
  it('done: Finish run is enabled in the top bar and the banner', () => {
    show('RunDone');
    const buttons = screen.getAllByRole('button', { name: 'Finish run' });
    expect(buttons).toHaveLength(2);
    for (const b of buttons) expect(b).toBeEnabled();
    expect(screen.queryByRole('button', { name: 'Finish' })).not.toBeInTheDocument();
  });

  it('done: banner title and body, with no agent note', () => {
    show('RunDone');
    expect(screen.getByText('The agent says the task is done')).toBeInTheDocument();
    expect(
      screen.getByText(
        'Review the work, type in the terminal to ask for changes, or Finish to end the run as succeeded.',
      ),
    ).toBeInTheDocument();
  });

  it('done: the agent note shows above the body as plain text, never markup', () => {
    const data = { ...runDetails.RunDone, agentNote: '<b>x</b> opened PR #9' };
    const { container } = render(<RunDetail data={data} lines={linesFor('RunDone')} />);
    expect(screen.getByText('<b>x</b> opened PR #9')).toBeInTheDocument();
    expect([...container.querySelectorAll('b')].some((b) => b.textContent === 'x')).toBe(false);
  });

  it('done: Finish is held while a finish is in flight', () => {
    show('RunDone', { pendingNote: 'Finishing…' });
    for (const b of screen.getAllByRole('button', { name: 'Finish run' })) expect(b).toBeDisabled();
  });

  it('needs you: the agent note shows above the existing body', () => {
    const data = { ...runDetails.RunIdle, agentNote: 'Which database should I use?' };
    render(<RunDetail data={data} lines={linesFor('RunIdle')} />);
    expect(screen.getByText('The agent is waiting for your answer')).toBeInTheDocument();
    expect(screen.getByText('Which database should I use?')).toBeInTheDocument();
    expect(screen.getByText(/Type your answer in the terminal below/)).toBeInTheDocument();
  });
});

describe('RunDetail paused, kept and expired sessions', () => {
  const kept = {
    ...runDetails.RunSucceeded,
    agentNote: 'Opened PR #148.',
    session: { state: 'kept', detail: 'Session kept until 13 Nov, 09:05' },
  } as const;

  it('paused: the lines around the agent note, then Resume and Finish; no Cancel, no disabled Finish', () => {
    show('RunPaused');
    const text = screen.getByText(/^Paused: waiting for your answer\. Can be resumed for/);
    const note = screen.getByText(runDetails.RunPaused.agentNote ?? 'missing note');
    const since = screen.getByText(/^Paused .*, after 5 min without activity$/);
    expect(text.compareDocumentPosition(note) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
    expect(note.compareDocumentPosition(since) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
    expect(screen.getByRole('button', { name: 'Resume' })).toBeEnabled();
    expect(screen.getByRole('button', { name: 'Finish' })).toBeEnabled();
    expect(screen.queryByRole('button', { name: 'Cancel run' })).not.toBeInTheDocument();
    expect(screen.getByRole('link', { name: /^View (PR|issue)$/ })).toBeInTheDocument();
  });

  it('a queued run lists its lifecycle entries, such as the automatic requeue', () => {
    const text = 'Requeued automatically: the pod was freed at the time limit for a waiting run.';
    const data = runDetails.RunRunning;
    render(
      <RunDetail data={{ ...data, run: { ...data.run, status: 'queued' }, lifecycle: [{ at: '14:15:18', text }] }} />,
    );
    expect(screen.getByText(text)).toBeInTheDocument();
  });

  it('paused: the buttons call back', async () => {
    const onResume = vi.fn();
    const onFinish = vi.fn();
    show('RunPaused', { onResume, onFinish });
    await userEvent.click(screen.getByRole('button', { name: 'Resume' }));
    await userEvent.click(screen.getByRole('button', { name: 'Finish' }));
    expect(onResume).toHaveBeenCalledTimes(1);
    expect(onFinish).toHaveBeenCalledTimes(1);
  });

  it('paused: both buttons wait while a resume is in flight', () => {
    show('RunPaused', { resuming: true });
    expect(screen.getByRole('button', { name: 'Resume' })).toBeDisabled();
    expect(screen.getByRole('button', { name: 'Finish' })).toBeDisabled();
  });

  it('paused: both buttons wait while a finish is in flight', () => {
    show('RunPaused', { pendingNote: 'Finishing…' });
    expect(screen.getByRole('button', { name: 'Resume' })).toBeDisabled();
    expect(screen.getByRole('button', { name: 'Finish' })).toBeDisabled();
  });

  it('paused: a resume failure is an error banner above the buttons', () => {
    const data = {
      ...runDetails.RunPaused,
      session: { state: 'paused', resumeFailure: 'Resume failed: no pod' },
    } as const;
    render(<RunDetail data={data} />);
    const failure = screen.getByText('Resume failed: no pod');
    expect(failure.compareDocumentPosition(screen.getByRole('button', { name: 'Resume' }))).toBe(
      Node.DOCUMENT_POSITION_FOLLOWING,
    );
  });

  it('succeeded with a kept session: the note, the kept-until line and Reopen session', async () => {
    const onResume = vi.fn();
    render(<RunDetail data={kept} lines={linesFor('RunSucceeded')} onResume={onResume} />);
    expect(screen.getByText('Opened PR #148.')).toBeInTheDocument();
    expect(screen.getByText('Session kept until 13 Nov, 09:05')).toBeInTheDocument();
    await userEvent.click(screen.getByRole('button', { name: 'Reopen session' }));
    expect(onResume).toHaveBeenCalledTimes(1);
    expect(screen.queryByRole('button', { name: 'Resume' })).not.toBeInTheDocument();
    expect(screen.queryByRole('button', { name: /^Finish/ })).not.toBeInTheDocument();
  });

  it('succeeded without a kept session: Reopen session is disabled and says the disk is gone', () => {
    show('RunSucceeded');
    const reopen = screen.getByRole('button', { name: 'Reopen session' });
    expect(reopen).toBeDisabled();
    expect(reopen).toHaveAttribute('title', expect.stringContaining('Reopen unavailable'));
  });

  describe('a reopened session of a succeeded run', () => {
    const reopened = { ...runDetails.RunDone, reopened: true } as const;

    it('shows the Succeeded · Session open pill and Close session as the only action', async () => {
      const onCloseSession = vi.fn();
      render(<RunDetail data={reopened} onCloseSession={onCloseSession} />);
      expect(screen.getByText('Succeeded · Session open')).toBeInTheDocument();
      await userEvent.click(screen.getByRole('button', { name: 'Close session' }));
      expect(onCloseSession).toHaveBeenCalledTimes(1);
      expect(screen.queryByRole('button', { name: /^(Finish|Stop session|Cancel run)/ })).not.toBeInTheDocument();
    });

    it('replaces the stale "task is done" banner, which had a Finish run button', () => {
      render(<RunDetail data={reopened} />);
      expect(screen.queryByText('The agent says the task is done')).not.toBeInTheDocument();
      expect(screen.getByText('Session open: this run already succeeded')).toBeInTheDocument();
    });

    it('also replaces the waiting-for-your-answer banner while the agent asks a question', () => {
      render(<RunDetail data={{ ...runDetails.RunIdle, reopened: true }} />);
      expect(screen.queryByText('The agent is waiting for your answer')).not.toBeInTheDocument();
      expect(screen.queryByRole('button', { name: /^Finish/ })).not.toBeInTheDocument();
      expect(screen.getByRole('button', { name: 'Close session' })).toBeInTheDocument();
    });

    it('Close session waits while a close is in flight and while the session is ending', () => {
      const { rerender } = render(<RunDetail data={reopened} closing />);
      expect(screen.getByRole('button', { name: 'Close session' })).toBeDisabled();
      rerender(<RunDetail data={{ ...reopened, pausing: true }} />);
      expect(screen.getByRole('button', { name: 'Close session' })).toBeDisabled();
    });

    it('Close session waits while the reopen is still starting', () => {
      render(<RunDetail data={{ ...runDetails.RunStarting, reopened: true }} />);
      expect(screen.getByRole('button', { name: 'Close session' })).toBeDisabled();
    });
  });

  it('expired: the expired line and no action buttons', () => {
    show('RunExpired');
    expect(
      screen.getByText('Nobody resumed this run within 7 days. The saved session was deleted.'),
    ).toBeInTheDocument();
    expect(screen.queryByRole('button', { name: /^(Resume|Finish|Cancel|Reopen)/ })).not.toBeInTheDocument();
    expect(screen.getByRole('link', { name: /^View (PR|issue)$/ })).toBeInTheDocument();
  });
});

describe('RunDetail top bar elapsed', () => {
  it.each([
    ['RunStarting', '0:24'],
    ['RunRunning', '7:40'],
    ['RunIdle', '4:51'],
    ['RunReconnect', '9:02'],
    ['RunSucceeded', '6m 12s'],
    ['RunFailed', '1m 10s'],
    ['RunTimedOut', '30m'],
    ['RunCancelled', '7m 50s'],
  ] as [RunDetailKey, string][])('%s shows %s', (k, text) => {
    show(k);
    expect(within(screen.getByRole('banner')).getByText(text)).toBeInTheDocument();
  });
});

describe('RunDetail cancel confirmation', () => {
  it('is absent by default', () => {
    show('RunRunning');
    expect(screen.queryByRole('dialog')).not.toBeInTheDocument();
  });

  it('opens a dialog named Cancel run 61? with Keep running and Cancel run; Escape closes', async () => {
    const onCancelClose = vi.fn();
    show('RunRunning', { cancelConfirmOpen: true, onCancelClose });
    const dialog = screen.getByRole('dialog', { name: 'Cancel run 61?' });
    expect(within(dialog).getByRole('button', { name: 'Cancel run' })).toBeInTheDocument();
    expect(within(dialog).getByRole('button', { name: 'Keep running' })).toBeInTheDocument();
    await userEvent.keyboard('{Escape}');
    expect(onCancelClose).toHaveBeenCalled();
  });

  it('Keep running calls the close handler', async () => {
    const onCancelClose = vi.fn();
    show('RunRunning', { cancelConfirmOpen: true, onCancelClose });
    await userEvent.click(screen.getByRole('button', { name: 'Keep running' }));
    expect(onCancelClose).toHaveBeenCalledTimes(1);
  });
});

describe('RunDetail reconnecting and collapsed panel', () => {
  it('shows Reconnecting, attempt 3 and a status region with Reconnect now', () => {
    show('RunReconnect', { panelCollapsed: true });
    expect(screen.getByText('Reconnecting, attempt 3')).toBeInTheDocument();
    const region = screen.getByRole('status', { name: 'Connection to the terminal lost' });
    expect(within(region).getByRole('button', { name: 'Reconnect now' })).toBeInTheDocument();
  });

  it('collapsed: Expand button instead of the context sections', () => {
    show('RunReconnect', { panelCollapsed: true });
    expect(screen.getByRole('button', { name: 'Expand context panel (])' })).toBeInTheDocument();
    const rail = screen.getByRole('complementary', { name: 'Run context, collapsed' });
    for (const name of ['Issue #139', 'Running', 'Chain: 1 of 2'])
      expect(within(rail).getByRole('img', { name })).toBeInTheDocument();
    expect(screen.queryByRole('complementary', { name: 'Run context' })).not.toBeInTheDocument();
    expect(screen.queryByRole('heading', { name: 'Ticket' })).not.toBeInTheDocument();
    expect(screen.queryByText('Chain on this ticket')).not.toBeInTheDocument();
  });

  it('expanded: the context panel and its sections are there', () => {
    show('RunRunning');
    expect(screen.getByRole('complementary', { name: 'Run context' })).toBeInTheDocument();
    expect(screen.getByText('Chain on this ticket')).toBeInTheDocument();
    expect(screen.queryByRole('status', { name: 'Connection to the terminal lost' })).not.toBeInTheDocument();
  });
});

describe('RunDetail per state', () => {
  it('starting: placeholder, checklist and no terminal yet', () => {
    show('RunStarting');
    expect(screen.getByRole('heading', { name: 'Starting the agent' })).toBeInTheDocument();
    expect(screen.getByText('No terminal yet')).toBeInTheDocument();
    expect(screen.getByText('Cloning harbor-labs/invoicer-api at main')).toBeInTheDocument();
    expect(screen.getByText(/If the pod is still pending after 2 minutes/)).toBeInTheDocument();
    expect(screen.queryByRole('log')).not.toBeInTheDocument();
    expect(screen.queryByText('Pull request')).not.toBeInTheDocument();
    expect(screen.queryByText(/None yet\. A link appears here/)).not.toBeInTheDocument();
  });

  it('running: live terminal, time meter, lifecycle, and no Pull request section', () => {
    show('RunRunning');
    expect(screen.queryByText('Pull request')).not.toBeInTheDocument();
    expect(screen.queryByText(/None yet\. A link appears here/)).not.toBeInTheDocument();
    expect(screen.getByRole('log', { name: 'Claude Code terminal' })).toBeInTheDocument();
    expect(screen.getByText('Live, attached as kim-hale')).toBeInTheDocument();
    expect(screen.getByRole('progressbar', { name: '26% of run time limit used' })).toBeInTheDocument();
    expect(screen.getByText('Lifecycle')).toBeInTheDocument();
    expect(screen.getByText('Claude Code started')).toBeInTheDocument();
  });

  it('idle: amber notice, cursor, Waiting for you with the amber timer note', () => {
    const { container } = show('RunIdle');
    expect(screen.getByText('The agent is waiting for your answer')).toBeInTheDocument();
    expect(container.querySelector('[class*="cursor"]')).not.toBeNull();
    expect(screen.getByText('Waiting for you')).toBeInTheDocument();
    expect(screen.getByText('Pauses at 14:18:58')).toBeInTheDocument();
    expect(screen.getByText('14:13:58')).toBeInTheDocument();
    expect(screen.getByText(/With no typing or reply it pauses after 5 min and can be resumed\./)).toBeInTheDocument();
    expect(screen.getByText('It holds 1 of 2 slots. Run 63 is queued behind it.')).toBeInTheDocument();
  });

  it('succeeded: ok banner with Go to run 62, Final scrollback, pull request with diffstat', () => {
    const { container } = show('RunSucceeded');
    expect(screen.getByText('Succeeded in 6m 12s.').closest('[class*="banner"]')).toHaveClass('ok', 'flush');
    expect(screen.getByRole('link', { name: 'Go to run 62' })).toHaveAttribute('href', '/runs/62');
    expect(screen.getByRole('tab', { name: /Final scrollback/ })).toBeInTheDocument();
    expect(screen.queryByText('coming in MVP')).not.toBeInTheDocument();
    expect(screen.getByText('+214 −12')).toBeInTheDocument();
    expect(container.querySelector('[class*="cursor"]')).toBeNull();
  });

  it('succeeded with a linked PR: the Pull request section shows its title and link', () => {
    show('RunSucceeded');
    const section = screen.getByText('Pull request').closest('section') ?? document.body;
    expect(within(section).getByText(/Export invoices as CSV/)).toBeInTheDocument();
  });

  it('succeeded without a linked PR: no Pull request section and no empty note', () => {
    const noPr = { ...runDetails.RunSucceeded };
    delete noPr.pullRequest;
    render(<RunDetail data={noPr} lines={linesFor('RunSucceeded')} />);
    expect(screen.queryByText('Pull request')).not.toBeInTheDocument();
    expect(screen.queryByText(/None yet/)).not.toBeInTheDocument();
  });

  it('failed: err banner with actions and no Retry, top-anchored terminal', () => {
    show('RunFailed');
    const banner = screen.getByText(/Failed after 1m 10s/).closest('[class*="banner"]')!;
    expect(banner).toHaveClass('err', 'flush', 'prominent');
    expect(within(banner as HTMLElement).getByRole('link', { name: 'Replace credential' })).toBeInTheDocument();
    expect(within(banner as HTMLElement).getByRole('button', { name: 'Copy /code-review' })).toBeInTheDocument();
    expect(within(banner as HTMLElement).getByRole('link', { name: 'Open PR #133' })).toBeInTheDocument();
    expect(screen.getByRole('log').className).toMatch(/top/);
  });

  it('timed out: late banner, Change time limit, meter at 100% in the late tone', () => {
    show('RunTimedOut');
    const banner = screen.getByText('Timed out at the 30 min limit').closest('[class*="banner"]')!;
    expect(banner).toHaveClass('late', 'flush', 'prominent');
    expect(within(banner as HTMLElement).getByRole('link', { name: 'Change time limit' })).toBeInTheDocument();
    expect(within(banner as HTMLElement).getByRole('button', { name: 'Copy /code-e2e' })).toBeInTheDocument();
    expect(screen.getByRole('progressbar', { name: '100% of run time limit used' }).className).toMatch(/late/);
  });

  it('cancelled: off banner, no scrollback saved, event log, branch link', () => {
    show('RunCancelled');
    expect(screen.getByText('Cancelled by kim-hale at 13:10:41.').closest('[class*="banner"]')).toHaveClass(
      'off',
      'flush',
    );
    expect(screen.getByRole('heading', { name: 'No scrollback was saved' })).toBeInTheDocument();
    expect(screen.getByText('Pod removed, run cancelled')).toBeInTheDocument();
    expect(screen.getByRole('link', { name: 'Branch ad/120-dark-mode on GitHub' })).toBeInTheDocument();
    expect(screen.queryByRole('log')).not.toBeInTheDocument();
  });

  it('ended runs show the Ended line and an Ended row; no credential value anywhere', () => {
    const { container } = show('RunSucceeded');
    expect(screen.getByText('Ended, read-only, 1,208 lines')).toBeInTheDocument();
    expect(screen.getByText('Ended')).toBeInTheDocument();
    expect(container.textContent).not.toMatch(/sk-ant|ghp_|oauth-token|Bearer /i);
  });
});

describe('RunDetail app props', () => {
  it('pendingNote shows in the top bar and holds Finish and Cancel', () => {
    show('RunIdle', { pendingNote: 'Finishing…' });
    expect(within(screen.getByRole('banner')).getByRole('status')).toHaveTextContent('Finishing…');
    for (const b of screen.getAllByRole('button', { name: 'Finish run' })) expect(b).toBeDisabled();
    expect(screen.getByRole('button', { name: 'Cancel run' })).toBeDisabled();
  });

  it('terminal replaces the static terminal', () => {
    show('RunRunning', { terminal: <div data-testid="live" /> });
    expect(screen.getByTestId('live')).toBeInTheDocument();
    expect(screen.queryByRole('log')).not.toBeInTheDocument();
  });

  it('cancelBody replaces the confirmation text', () => {
    show('RunRunning', {
      links: {
        skills: '/o/a/p/1/desk/skills',
        rules: '/o/a/p/1/desk/rules',
      },
      cancelConfirmOpen: true,
      cancelBody: 'Stops the pod.',
    });
    expect(screen.getByText('Stops the pod.')).toBeInTheDocument();
  });
});

describe('RunDetail pausing, resumed and pause reasons', () => {
  const idle = runDetails.RunIdle;

  it('pausing: says so, closes the terminal view, and the idle notice is gone', () => {
    const data = { ...idle, pausing: true, connection: { state: 'none', label: 'Ending…' } } as const;
    render(<RunDetail data={data} />);
    expect(screen.getByText('Session ending…')).toBeInTheDocument();
    expect(
      screen.getByText('The session is being saved. This page updates by itself when the session has ended.'),
    ).toBeInTheDocument();
    expect(screen.queryByText(/Pausing/)).not.toBeInTheDocument();
    expect(screen.getByText('Ending…')).toBeInTheDocument();
    expect(screen.queryByText('The agent is waiting for your answer')).not.toBeInTheDocument();
    expect(screen.queryByRole('button', { name: 'Resume' })).not.toBeInTheDocument();
  });

  it('pausing: the last scrollback shows greyed', () => {
    const data = { ...idle, pausing: true, connection: { state: 'none', label: 'Ending…' } } as const;
    render(<RunDetail data={data} lines={[[{ text: 'last words' }]]} />);
    const log = screen.getByRole('log');
    expect(log).toHaveTextContent('last words');
    expect(log.className).toMatch(/dimmed/);
  });

  it('resumed: the banner sits above the idle notice, the note stays text', () => {
    const text =
      'Resumed. The agent asked: <b>x</b>. Background tasks and sub-agents that were running when it paused were stopped.';
    render(<RunDetail data={{ ...idle, resumed: text }} lines={linesFor('RunIdle')} />);
    const banner = screen.getByText(text);
    expect(banner.compareDocumentPosition(screen.getByText('The agent is waiting for your answer'))).toBe(
      Node.DOCUMENT_POSITION_FOLLOWING,
    );
    expect(banner.querySelector('b')).toBeNull();
  });

  it('no resumed text: no resumed banner', () => {
    show('RunIdle');
    expect(screen.queryByText(/^Resumed\./)).not.toBeInTheDocument();
  });

  it('resuming: a queued run says it is resuming, not starting the agent', () => {
    render(<RunDetail data={{ ...runDetails.RunStarting, resuming: true }} />);
    expect(screen.getByText('Resuming the run')).toBeInTheDocument();
    expect(screen.queryByText('Starting the agent')).not.toBeInTheDocument();
    show('RunStarting');
    expect(screen.getByText('Starting the agent')).toBeInTheDocument();
  });

  it('a succeeded run with a failed queued resume shows the message and a disabled Reopen session', () => {
    const data = {
      ...runDetails.RunSucceeded,
      session: { state: 'none', resumeFailure: 'Resume failed: nothing was kept to resume from' },
    } as const;
    render(<RunDetail data={data} lines={linesFor('RunSucceeded')} />);
    expect(screen.getByText('Resume failed: nothing was kept to resume from')).toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'Reopen session' })).toBeDisabled();
  });

  it('paused by a crashed agent: the headline with the exit code, and Resume and Finish', () => {
    const data = {
      ...runDetails.RunPaused,
      session: {
        state: 'paused',
        headline: 'Paused: agent crashed (exit code 2)',
        detail: 'Paused 2 min ago, the agent crashed. Can be resumed for 5 days.',
      },
    } as const;
    render(<RunDetail data={data} onResume={() => {}} />);
    expect(screen.getByText('Paused: agent crashed (exit code 2)')).toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'Resume' })).toBeEnabled();
    expect(screen.getByRole('button', { name: 'Finish' })).toBeEnabled();
  });
});

describe('RunDetail transcript and stopped', () => {
  const ready = { state: 'ready', items: transcriptFixtures.default, hasEarlier: true } as const;

  it('a live run shows only the Terminal tab and no Transcript tab', () => {
    show('RunRunning');
    expect(screen.getByRole('tab', { name: 'Terminal' })).toBeInTheDocument();
    expect(screen.getAllByRole('tab')).toHaveLength(1);
    expect(screen.queryByText('coming in MVP')).not.toBeInTheDocument();
  });

  it('a stopped run shows the Stopped notice headline and detail, Resume and Finish, and the Transcript under a bar without Find or Copy all', () => {
    render(<RunDetail data={runDetails.RunStopped} transcript={ready} onResume={() => {}} />);
    expect(screen.getByText('Stopped: can be resumed for 7 days.')).toBeInTheDocument();
    expect(screen.getByText('Stopped by you 2 min ago.')).toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'Resume' })).toBeEnabled();
    expect(screen.getByRole('button', { name: 'Finish' })).toBeEnabled();
    expect(screen.getAllByRole('tab')).toHaveLength(1);
    expect(screen.getByRole('tab', { name: 'Transcript' })).toHaveAttribute('aria-selected', 'true');
    expect(screen.getByText('Paused, read-only')).toBeInTheDocument();
    expect(screen.queryByRole('button', { name: /Find/ })).not.toBeInTheDocument();
    expect(screen.queryByRole('button', { name: 'Copy all' })).not.toBeInTheDocument();
    expect(screen.getByRole('log', { name: 'Transcript of the agent conversation' })).toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'Show earlier messages' })).toBeInTheDocument();
  });

  it("the paused notice's icon reads Stopped only for a stopped run", () => {
    const { unmount } = render(<RunDetail data={runDetails.RunStopped} transcript={ready} />);
    expect(screen.getByRole('img', { name: 'Stopped' })).toBeInTheDocument();
    unmount();
    render(<RunDetail data={runDetails.RunPaused} transcript={ready} />);
    expect(screen.getAllByRole('img', { name: 'Paused' }).length).toBeGreaterThan(0);
    expect(screen.queryByRole('img', { name: 'Stopped' })).not.toBeInTheDocument();
  });

  it('a session ending shows Session ending… above a loading Transcript', () => {
    const data = { ...runDetails.RunIdle, pausing: true, connection: { state: 'none', label: 'Ending…' } } as const;
    render(<RunDetail data={data} transcript={{ state: 'loading', items: [] }} />);
    const notice = screen.getByText('Session ending…');
    const loading = screen.getByRole('status', { name: 'Loading the transcript' });
    expect(notice.compareDocumentPosition(loading)).toBe(Node.DOCUMENT_POSITION_FOLLOWING);
    expect(screen.getByRole('tab', { name: 'Transcript' })).toBeInTheDocument();
    expect(screen.getByText('Ending…')).toBeInTheDocument();
  });

  it('a cancelled run with a transcript shows the Transcript, not No scrollback was saved', () => {
    render(<RunDetail data={runDetails.RunCancelled} transcript={ready} />);
    expect(screen.getByRole('log', { name: 'Transcript of the agent conversation' })).toBeInTheDocument();
    expect(screen.getByText(/Cancelled by kim-hale/)).toBeInTheDocument();
    expect(screen.queryByText('No scrollback was saved')).not.toBeInTheDocument();
  });

  it('an expired run with a transcript keeps the Transcript under the Expired notice', () => {
    render(<RunDetail data={runDetails.RunExpired} transcript={ready} />);
    expect(screen.getByText(/Nobody resumed this run within 7 days/)).toBeInTheDocument();
    expect(screen.getByRole('log')).toBeInTheDocument();
  });

  it('a succeeded run after Finish shows Finished. The session was deleted and cannot be resumed. and a disabled Reopen session', () => {
    render(<RunDetail data={runDetails.RunSucceededFinished} transcript={ready} />);
    expect(screen.getByText('Succeeded in 9m 03s.')).toBeInTheDocument();
    expect(screen.getByText('Finished. The session was deleted and cannot be resumed.')).toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'Reopen session' })).toBeDisabled();
    expect(screen.getByRole('tab', { name: 'Transcript (read-only)' })).toBeInTheDocument();
    expect(screen.getByText('Ended, read-only')).toBeInTheDocument();
  });

  it("without a transcript prop a paused run keeps today's Saved scrollback tab", () => {
    show('RunPaused');
    expect(screen.getByRole('tab', { name: 'Saved scrollback' })).toBeInTheDocument();
    expect(screen.getAllByRole('tab')).toHaveLength(1);
    expect(screen.queryByText('coming in MVP')).not.toBeInTheDocument();
    expect(screen.queryByRole('log', { name: 'Transcript of the agent conversation' })).not.toBeInTheDocument();
  });

  it('starting and resuming keep their placeholder even with a transcript prop', () => {
    const { unmount } = render(<RunDetail data={runDetails.RunStarting} transcript={ready} />);
    expect(screen.getByText('Starting the agent')).toBeInTheDocument();
    expect(screen.queryByRole('log', { name: 'Transcript of the agent conversation' })).not.toBeInTheDocument();
    unmount();
    render(<RunDetail data={{ ...runDetails.RunStarting, resuming: true }} transcript={ready} />);
    expect(screen.getByText('Resuming the run')).toBeInTheDocument();
    expect(screen.queryByRole('log', { name: 'Transcript of the agent conversation' })).not.toBeInTheDocument();
  });
});

describe('RunDetail Stop session', () => {
  const STOP_TITLE = 'The session is already ending';
  const topBarNames = () =>
    within(screen.getByRole('banner'))
      .getAllByRole('button')
      .map((b) => b.textContent);

  it.each([
    ['RunRunning', 'Finish'],
    ['RunIdle', 'Finish run'],
    ['RunDone', 'Finish run'],
  ] as [RunDetailKey, string][])('Stop session sits between Finish run and Cancel run on %s', (k, finish) => {
    show(k);
    const names = topBarNames();
    const i = names.indexOf(finish);
    expect(i).toBeGreaterThanOrEqual(0);
    expect(names.slice(i, i + 3)).toEqual([finish, 'Stop session', 'Cancel run']);
  });

  it.each(['RunPaused', 'RunSucceeded', 'RunFailed', 'RunStopped'] as RunDetailKey[])('is absent on %s', (k) => {
    show(k);
    expect(screen.queryByRole('button', { name: 'Stop session' })).not.toBeInTheDocument();
  });

  it('is disabled with the title The session is already ending while the session ends', () => {
    render(<RunDetail data={runDetails.RunIdleEnding} />);
    const stop = screen.getByRole('button', { name: 'Stop session' });
    expect(stop).toBeDisabled();
    expect(stop).toHaveAttribute('title', STOP_TITLE);
  });

  it('is enabled on a running run and has no title', () => {
    show('RunRunning');
    const stop = screen.getByRole('button', { name: 'Stop session' });
    expect(stop).toBeEnabled();
    expect(stop).not.toHaveAttribute('title');
  });

  it.each([
    ['a cancel or finish', { pendingNote: 'Finishing…' }],
    ['a resume', { resuming: true }],
    ['a stop', { stopping: true }],
  ] as [string, Partial<React.ComponentProps<typeof RunDetail>>][])(
    'is disabled while %s is in flight',
    (_n, extra) => {
      show('RunIdle', extra);
      expect(screen.getByRole('button', { name: 'Stop session' })).toBeDisabled();
    },
  );

  it('on a running run it calls onStopOpen; on idle and done it calls onStop', async () => {
    const onStopOpen = vi.fn();
    const onStop = vi.fn();
    const { unmount } = show('RunRunning', { onStopOpen, onStop });
    await userEvent.click(screen.getByRole('button', { name: 'Stop session' }));
    expect(onStopOpen).toHaveBeenCalledTimes(1);
    expect(onStop).not.toHaveBeenCalled();
    unmount();
    for (const k of ['RunIdle', 'RunDone'] as RunDetailKey[]) {
      const r = show(k, { onStopOpen, onStop });
      await userEvent.click(screen.getByRole('button', { name: 'Stop session' }));
      r.unmount();
    }
    expect(onStop).toHaveBeenCalledTimes(2);
    expect(onStopOpen).toHaveBeenCalledTimes(1);
  });

  it('the confirm is absent by default', () => {
    show('RunRunning');
    expect(screen.queryByRole('dialog', { name: 'Stop the session?' })).not.toBeInTheDocument();
  });

  it('the confirm stays closed when the run is no longer stoppable or is ending, even if it was open', () => {
    const r = show('RunPaused', { stopConfirmOpen: true });
    expect(screen.queryByRole('dialog', { name: 'Stop the session?' })).not.toBeInTheDocument();
    r.unmount();
    show('RunRunning', { stopConfirmOpen: true, data: { ...runDetails.RunRunning, pausing: true } });
    expect(screen.queryByRole('dialog', { name: 'Stop the session?' })).not.toBeInTheDocument();
  });

  it('the confirm has the title, the body with the keep time, Keep running and Stop session; Escape and Keep running call onStopClose; Stop session calls onStop', async () => {
    const onStopClose = vi.fn();
    const onStop = vi.fn();
    show('RunRunningStop', { stopConfirmOpen: true, onStopClose, onStop });
    const dialog = screen.getByRole('dialog', { name: 'Stop the session?' });
    expect(within(dialog).getByText('Stop the session?')).toBeInTheDocument();
    expect(
      within(dialog).getByText(
        'The agent is in the middle of a step. Stopping now cuts that step short. Everything up to now is kept, and you can resume for 7 days.',
      ),
    ).toBeInTheDocument();
    await userEvent.click(within(dialog).getByRole('button', { name: 'Keep running' }));
    expect(onStopClose).toHaveBeenCalledTimes(1);
    await userEvent.keyboard('{Escape}');
    expect(onStopClose).toHaveBeenCalledTimes(2);
    await userEvent.click(within(dialog).getByRole('button', { name: 'Stop session' }));
    expect(onStop).toHaveBeenCalledTimes(1);
  });
});

describe('RunDetail paused notice, automatic resume gave up', () => {
  const GAVE_UP = 'Tried to resume automatically 5 times.';
  const stopped = runDetails.RunStopped;
  const gaveUp = {
    ...stopped,
    session: { ...stopped.session, state: 'paused', autoResumeGaveUp: GAVE_UP },
  } as const;

  it('shows the line after the detail line, beside Resume and Finish', () => {
    render(<RunDetail data={gaveUp} onResume={() => {}} />);
    const detail = screen.getByText(stopped.session?.detail ?? 'missing detail');
    const line = screen.getByText(GAVE_UP);
    expect(detail.compareDocumentPosition(line) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
    expect(screen.getByRole('button', { name: 'Resume' })).toBeEnabled();
    expect(screen.getByRole('button', { name: 'Finish' })).toBeEnabled();
  });

  it('without it the notice is unchanged', () => {
    render(<RunDetail data={stopped} onResume={() => {}} />);
    expect(screen.queryByText(/Tried to resume automatically/)).not.toBeInTheDocument();
  });
});

describe('PR state colours on Run detail', () => {
  it('the top bar, Ticket card, chain step and Pull request section of a merged PR read "Merged"', () => {
    render(<RunDetail data={runDetailPrMerged} lines={terminalByRun[62]} />);
    expect(screen.getAllByRole('img', { name: 'Merged' })).toHaveLength(4);
  });

  it('the collapsed rail names the state', () => {
    render(<RunDetail data={runDetailPrMerged} lines={terminalByRun[62]} panelCollapsed />);
    const item = screen.getByRole('img', { name: 'Merged PR #148' });
    expect(item.querySelector('svg')?.parentElement).toHaveClass('prMerged');
  });

  it('an issue run keeps the issue icon everywhere', () => {
    show('RunRunning');
    expect(screen.queryByRole('img', { name: /^(Open|Draft|Merged|Closed)$/ })).not.toBeInTheDocument();
  });

  it('an unknown PR keeps "PR #148" on the rail', () => {
    render(<RunDetail data={runDetails.RunIdle} lines={terminalByRun[62]} panelCollapsed />);
    expect(screen.getByRole('img', { name: 'PR #148' })).toBeInTheDocument();
    expect(screen.queryByRole('img', { name: 'Merged PR #148' })).not.toBeInTheDocument();
  });
});

describe('RunDetail usage boards', () => {
  it('shows the Usage section before the chain, with the cost explanation only in the tooltip', async () => {
    render(<RunDetail data={runUsageDetails.RunSucceededUsage} lines={terminalByRun[60]} />);
    const usage = screen.getByText('Usage', { selector: 'span, div, h2, h3' });
    const chain = screen.getByText('Chain on this ticket');
    expect(usage.compareDocumentPosition(chain) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
    expect(screen.queryByText(/Estimate at public API rates/)).not.toBeInTheDocument();
    await userEvent.hover(screen.getByRole('button', { name: 'About estimated cost' }));
    expect(screen.getAllByText(/Estimate at public API rates/)).toHaveLength(1);
  });

  it('shows the Usage section above the Activity section', () => {
    const activity = {
      state: 'ready' as const,
      currentTask: null,
      activeHelpers: 0,
      subagents: { supported: true as const, items: [{ id: 's1', text: 'Explore repo', status: 'running' as const }] },
      tasks: { supported: true as const, items: [] },
      background: { supported: true as const, items: [] },
      capReached: false,
      stale: false,
    };
    render(<RunDetail data={{ ...runUsageDetails.RunSucceededUsage, activity }} lines={terminalByRun[60]} />);
    const usage = screen.getByText('Usage', { selector: 'span, div, h2, h3' });
    const act = screen.getByText('Activity', { selector: 'span, div, h2, h3' });
    expect(usage.compareDocumentPosition(act) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
  });

  it('truncates a long model name and keeps it in the title', () => {
    render(<RunDetail data={runUsageDetails.RunSucceededUsageUnpriced} lines={terminalByRun[60]} />);
    const usage = runUsageDetails.RunSucceededUsageUnpriced.usage;
    if (usage?.state !== 'data') throw new Error('expected data');
    const long = usage.models[1].name;
    expect(screen.getByRole('rowheader', { name: long })).toHaveAttribute('title', long);
  });

  it('shows no usage numbers for a run with none', () => {
    render(<RunDetail data={runUsageDetails.RunSucceededUsageNone} lines={terminalByRun[60]} />);
    expect(screen.getByText('No usage data for this run.')).toBeInTheDocument();
  });
});

describe('RunDetail page header in the shell', () => {
  const menu = 'Project menu';
  const crumbs = [{ label: 'Runs', href: '/runs' }, { label: 'Run 62' }];
  const inShell = (k: RunDetailKey, props: Partial<React.ComponentProps<typeof RunDetailScreen>> = {}) =>
    render(
      <ProjectShellFrame page="runs" crumbs={crumbs}>
        <RunDetailScreen data={runDetails[k]} lines={linesFor(k)} {...props} />
      </ProjectShellFrame>,
    );
  const allHandlers = {
    onCancel: noop,
    onFinish: noop,
    onStopOpen: noop,
    onStop: noop,
    onCloseSession: noop,
    onTogglePanel: noop,
  };
  const headerButtons = (main: HTMLElement) =>
    within(headerActions(main))
      .getAllByRole('button')
      .map((b) => b.textContent || b.getAttribute('aria-label'));

  it('draws one main with the h1 "Run 62" and the status, command, ticket and elapsed as header meta', () => {
    inShell('RunIdle');
    const main = expectShellOwnedPage('Run 62', { menu });
    const header = screen.getByRole('heading', { level: 1 }).closest('header')!;
    expect(within(header).getByText('/code-review')).toBeInTheDocument();
    expect(within(header).getByText('PR #148')).toBeInTheDocument();
    expect(within(header).getByText('4:51')).toBeInTheDocument();
    expect(within(main).getByRole('log')).toBeInTheDocument();
  });

  it('puts every action in the header when every handler is given', () => {
    inShell('RunRunning', allHandlers);
    const main = expectShellOwnedPage('Run 61', { menu });
    expect(headerButtons(main)).toEqual(['Finish', 'Stop session', 'Cancel run', 'Collapse context panel (])']);
  });

  it('an idle run offers Finish run enabled in the header', () => {
    inShell('RunIdle', allHandlers);
    const main = expectShellOwnedPage('Run 62', { menu });
    expect(within(headerActions(main)).getByRole('button', { name: 'Finish run' })).toBeEnabled();
  });

  it('a reopened session offers only Close session before the panel button', () => {
    render(
      <ProjectShellFrame page="runs" crumbs={crumbs}>
        <RunDetailScreen
          data={{ ...runDetails.RunDone, reopened: true }}
          lines={linesFor('RunDone')}
          {...allHandlers}
        />
      </ProjectShellFrame>,
    );
    const main = expectShellOwnedPage('Run 62', { menu });
    expect(headerButtons(main)).toEqual(['Close session', 'Collapse context panel (])']);
    expect(
      within(screen.getByRole('heading', { level: 1 }).closest('header')!).getByText('Succeeded · Session open'),
    ).toBeInTheDocument();
  });

  it('an ended run links to the ticket in a new tab instead of Finish, Stop and Cancel', () => {
    inShell('RunSucceeded', allHandlers);
    const main = expectShellOwnedPage('Run 60', { menu });
    const actions = within(headerActions(main));
    expect(actions.getByRole('link', { name: /^View (PR|issue)$/ })).toHaveAttribute('target', '_blank');
    for (const name of [/^Finish/, 'Stop session', 'Cancel run', 'Close session']) {
      expect(actions.queryByRole('button', { name })).toBeNull();
    }
  });

  it('without handlers the header has no Finish, Stop, Cancel or Close and no panel button', () => {
    inShell('RunIdle');
    const main = expectShellOwnedPage('Run 62', { menu });
    expect(main.querySelector('[data-page-header-actions]')).toBeNull();
    expect(screen.queryByRole('button', { name: /^Finish/ })).toBeNull();
    expect(screen.queryByRole('button', { name: 'Stop session' })).toBeNull();
    expect(screen.queryByRole('button', { name: 'Cancel run' })).toBeNull();
  });

  it('has no Full screen control', () => {
    inShell('RunRunning', allHandlers);
    expect(screen.queryByRole('button', { name: /Full screen/ })).toBeNull();
  });

  it('shows the pending note as a status in the header', () => {
    inShell('RunIdle', { ...allHandlers, pendingNote: 'Finishing…' });
    const header = screen.getByRole('heading', { level: 1 }).closest('header')!;
    expect(within(header).getByRole('status')).toHaveTextContent('Finishing…');
  });

  it('the cancel confirm sits inside the element wrapping the Cancel run header button', () => {
    inShell('RunRunning', { ...allHandlers, cancelConfirmOpen: true });
    const main = expectShellOwnedPage('Run 61', { menu });
    const dialog = within(main).getByRole('dialog', { name: 'Cancel run 61?' });
    const button = within(headerActions(main)).getAllByRole('button', { name: 'Cancel run' })[0]!;
    expect(button.parentElement).toContainElement(dialog);
    expect(dialog.getAttribute('style') ?? '').not.toMatch(/right: 150px|top: 56px/);
    expect(within(dialog).getByRole('button', { name: 'Keep running' })).toBeInTheDocument();
  });

  it('the stop confirm sits inside the element wrapping the Stop session header button', () => {
    inShell('RunRunning', { ...allHandlers, stopConfirmOpen: true });
    const main = expectShellOwnedPage('Run 61', { menu });
    const dialog = within(main).getByRole('dialog', { name: 'Stop the session?' });
    const button = within(headerActions(main)).getAllByRole('button', { name: 'Stop session' })[0]!;
    expect(button.parentElement).toContainElement(dialog);
    expect(dialog.getAttribute('style') ?? '').not.toMatch(/right: 290px|top: 56px/);
    expect(within(dialog).getByRole('button', { name: 'Keep running' })).toBeInTheDocument();
  });

  it('still shows the run agent name', () => {
    inShell('RunRunning');
    const main = expectShellOwnedPage('Run 61', { menu });
    expect(within(main).getByText(runDetails.RunRunning.run.agent)).toBeInTheDocument();
  });

  it('the notice links keep exactly the hrefs they are given', () => {
    const base = runDetails.RunFailed;
    const links = [
      { label: 'Connection details', href: '/o/acme/p/1/desk/agent#connection' },
      { label: 'Switch to polling', href: '/o/acme/p/1/desk/agent?tab=trigger' },
      { label: 'Change time limit', href: '/o/acme/p/1/desk/agent?tab=limits' },
      { label: 'Replace credential', href: '/o/acme/p/1/desk/connections?edit=3' },
    ];
    render(
      <ProjectShellFrame page="runs" crumbs={crumbs}>
        <RunDetailScreen
          data={{
            ...base,
            endNote: { ...base.endNote!, actions: links.map((l) => ({ ...l, icon: 'external' as const })) },
          }}
          lines={linesFor('RunFailed')}
        />
      </ProjectShellFrame>,
    );
    for (const l of links) {
      expect(screen.getByRole('link', { name: l.label })).toHaveAttribute('href', l.href);
    }
  });

  it('draws the Collapse button that toggles the panel', async () => {
    const onTogglePanel = vi.fn();
    inShell('RunRunning', { ...allHandlers, onTogglePanel });
    await userEvent.click(screen.getByRole('button', { name: 'Collapse context panel (])' }));
    expect(onTogglePanel).toHaveBeenCalledTimes(1);
  });
});

describe('RunDetail effort', () => {
  it('names the effort next to the model in the Agent fact, and nothing when the run has none', () => {
    const data = runDetails.RunSucceeded;
    const { rerender } = render(<RunDetailScreen data={{ ...data, run: { ...data.run, effort: 'high' } }} />);
    expect(screen.getByText('effort high')).toBeInTheDocument();
    rerender(<RunDetailScreen data={{ ...data, run: { ...data.run, effort: undefined } }} />);
    expect(screen.queryByText(/effort/)).toBeNull();
  });
});

describe('RunDetail queued for capacity (#367)', () => {
  const queued = (waiting: React.ComponentProps<typeof RunDetailScreen>['waiting']) => {
    const base = runDetails.RunStarting;
    return render(
      <RunDetail
        data={{ ...base, run: { ...base.run, status: 'queued', statusNote: undefined } }}
        lines={linesFor('RunStarting')}
        waiting={waiting}
      />,
    );
  };
  const SIZE = { cpuMillicores: 4000, memoryMiB: 16 * 1024 };

  it('names the full level, the place in the queue and what the run reserves', () => {
    queued({ reason: 'org_full', position: 2, runSize: SIZE });
    const notice = screen.getByRole('status', { name: 'Waiting for capacity' });
    expect(
      within(notice).getByText('Waiting for capacity: organization is full. Queue position: 2'),
    ).toBeInTheDocument();
    expect(notice).toHaveTextContent('You can leave this page; the run keeps its place.');
    expect(notice).toHaveTextContent('It reserves 4 CPU and 16 GB.');
    expect(notice).toHaveTextContent('Based on reserved size, not live usage.');
  });

  it.each([
    ['project_full', 'Waiting for capacity: project is full'],
    ['org_full', 'Waiting for capacity: organization is full'],
    ['platform_full', 'Waiting for capacity: platform is full'],
  ] as const)('%s reads "%s" with its position', (reason, text) => {
    queued({ reason, position: 1 });
    expect(screen.getByText(`${text}. Queue position: 1`)).toBeInTheDocument();
  });

  it.each([
    [
      'pool_unset',
      'Blocked: platform capacity is not set',
      'Ask your operator to set the platform CPU and memory total.',
    ],
    [
      'no_allocation_org',
      'Blocked: no capacity allocated to this organization',
      "Ask a platform admin to set this organization's guaranteed and maximum CPU and memory.",
    ],
    [
      'no_allocation_project',
      'Blocked: no capacity allocated to this project',
      "Ask an organization admin to set this project's limits on the Resources tab.",
    ],
  ] as const)('%s is blocked: one reason, who can fix it, and no queue position', (reason, text, hint) => {
    queued({ reason, position: 1 });
    const notice = screen.getByRole('status', { name: 'Waiting for capacity' });
    expect(within(notice).getByText(text)).toBeInTheDocument();
    expect(notice).toHaveTextContent(hint);
    expect(notice).not.toHaveTextContent('Position');
    expect(notice).toHaveTextContent('It starts by itself after that.');
  });

  it('broker_unavailable is a notice named for the credential broker, with its own body and hint', () => {
    queued({ reason: 'broker_unavailable', position: 1 });
    const notice = screen.getByRole('status', { name: 'Waiting for the credential broker' });
    expect(within(notice).getByText('Blocked: the credential broker is unavailable')).toBeInTheDocument();
    expect(notice).toHaveTextContent(
      'No run can start until the credential broker is back. This run starts by itself then. You can leave this page.',
    );
    expect(notice).not.toHaveTextContent('It starts by itself after that.');
    expect(notice).toHaveTextContent('Ask your operator to check the credential broker.');
    expect(notice).not.toHaveTextContent('Position');
    expect(screen.queryByRole('status', { name: 'Waiting for capacity' })).toBeNull();
  });

  it('shows no capacity notice for a run that does not wait for it', () => {
    queued(undefined);
    expect(screen.queryByRole('status', { name: 'Waiting for capacity' })).toBeNull();
  });

  it('keeps the starting placeholder under the notice', () => {
    queued({ reason: 'project_full', position: 1 });
    expect(screen.getByText('Waiting for capacity: project is full. Queue position: 1')).toBeInTheDocument();
    expect(screen.getAllByRole('main')).toHaveLength(1);
  });
});

describe('waitNote (#367)', () => {
  it('words each reason for a list row, naming the place in the queue only while it waits', () => {
    expect(waitNote('project_full', 1)).toBe('Waiting for capacity: project is full. Queue position: 1');
    expect(waitNote('org_full', 3)).toBe('Waiting for capacity: organization is full. Queue position: 3');
    expect(waitNote('platform_full', null)).toBe('Waiting for capacity: platform is full');
    expect(waitNote('pool_unset', 1)).toBe('Blocked: platform capacity is not set');
    expect(waitNote('no_allocation_org', 1)).toBe('Blocked: no capacity allocated to this organization');
    expect(waitNote('no_allocation_project', 1)).toBe('Blocked: no capacity allocated to this project');
    expect(waitNote('broker_unavailable', 1)).toBe('Blocked: the credential broker is unavailable');
  });
});

describe('RunDetail activity chip and retry', () => {
  const ready = activityFixtures.running;
  const observed = { ...ready, currentTask: { text: 'Editing billing.ts', source: 'observed' as const } };

  it('an idle run whose current task is observed shows no chip', () => {
    show('RunIdle', { data: { ...runDetails.RunIdle, activity: observed } });
    expect(screen.queryByRole('group', { name: /^(Still on|Working on):/ })).not.toBeInTheDocument();
  });

  it('an idle run keeps a Still on chip for a declared task with an active helper', () => {
    show('RunIdle', { data: { ...runDetails.RunIdle, activity: ready } });
    expect(screen.getByRole('group', { name: 'Still on: Add the CSV export endpoint (Declared)' })).toBeInTheDocument();
  });

  it('a running run shows the Working on chip (BR-1)', () => {
    show('RunRunning', { data: { ...runDetails.RunRunning, activity: ready } });
    expect(
      screen.getByRole('group', { name: 'Working on: Add the CSV export endpoint (Declared)' }),
    ).toBeInTheDocument();
  });

  it('an idle run with no active helper shows no chip (BR-3)', () => {
    show('RunIdle', { data: { ...runDetails.RunIdle, activity: { ...ready, activeHelpers: 0 } } });
    expect(screen.queryByRole('group', { name: /^(Still on|Working on):/ })).not.toBeInTheDocument();
  });

  it('a succeeded run shows no chip (BR-4)', () => {
    show('RunSucceeded', { data: { ...runDetails.RunSucceeded, activity: ready } });
    expect(screen.queryByRole('group', { name: /^(Still on|Working on):/ })).not.toBeInTheDocument();
  });

  it('the side panel shows the Current task line while the run runs', () => {
    show('RunRunning', { data: { ...runDetails.RunRunning, activity: ready } });
    expect(screen.getByText(/^Current task/)).toBeInTheDocument();
  });

  it('the side panel shows the Current task line for an idle run with an active helper', () => {
    show('RunIdle', { data: { ...runDetails.RunIdle, activity: ready } });
    expect(screen.getByText(/^Current task/)).toBeInTheDocument();
  });

  it('the side panel shows no Current task line for an idle run with no active helper', () => {
    show('RunIdle', { data: { ...runDetails.RunIdle, activity: { ...ready, activeHelpers: 0 } } });
    expect(screen.queryByText(/^Current task/)).not.toBeInTheDocument();
  });

  it('the side panel shows no observed Current task line for an idle run', () => {
    show('RunIdle', { data: { ...runDetails.RunIdle, activity: observed } });
    expect(screen.queryByText(/^Current task/)).not.toBeInTheDocument();
  });

  it('a given chip is drawn as it is, ahead of the loaded activity', () => {
    show('RunRunning', {
      data: { ...runDetails.RunRunning, activity: { state: 'loading' } },
      chip: { lead: 'Working on', text: 'Add the CSV export endpoint', source: 'declared' },
    });
    expect(
      screen.getByRole('group', { name: 'Working on: Add the CSV export endpoint (Declared)' }),
    ).toBeInTheDocument();
  });

  it('a null chip draws no chip even when the activity has a current task', () => {
    show('RunRunning', { data: { ...runDetails.RunRunning, activity: ready }, chip: null });
    expect(screen.queryByRole('group', { name: /^(Still on|Working on):/ })).not.toBeInTheDocument();
  });

  it('an activity error without a request id shows no Request suffix', () => {
    show('RunRunning', {
      data: {
        ...runDetails.RunRunning,
        activity: { state: 'error', message: 'The server did not answer.', requestId: '' },
      },
    });
    expect(screen.getByText(/The server did not answer\./)).not.toHaveTextContent('Request');
  });

  it('an activity error with a request id shows it', () => {
    show('RunRunning', {
      data: {
        ...runDetails.RunRunning,
        activity: { state: 'error', message: 'The server did not answer.', requestId: 'req_7f3a91' },
      },
    });
    expect(screen.getByText(/The server did not answer\./)).toHaveTextContent('Request req_7f3a91');
  });

  it('Retry on the activity error calls onRetryActivity', async () => {
    const onRetryActivity = vi.fn();
    show('RunRunning', {
      data: {
        ...runDetails.RunRunning,
        activity: { state: 'error', message: 'The server did not answer.', requestId: '' },
      },
      onRetryActivity,
    });
    await userEvent.click(screen.getByRole('button', { name: 'Retry' }));
    expect(onRetryActivity).toHaveBeenCalledTimes(1);
  });
});

describe('RunDetail Runner fact (BR-37)', () => {
  it('links the runner name to its Setup script tab when the runner still exists, with its setup version', () => {
    render(<RunDetail data={runnerRunDetails.linked} links={runnerRunLinks} />);
    const link = screen.getByRole('link', { name: 'Large build' });
    expect(link).toHaveAttribute('href', runnerRunLinks.runner);
    expect(link.closest('dd, div, li')?.parentElement).toHaveTextContent('Large build, 2 CPU, 4 GB, setup v2');
  });

  it('shows the name as plain text when no runner link is given (the runner was deleted)', () => {
    render(<RunDetail data={runnerRunDetails.setupFailedRunnerDeleted} lines={terminalByRun[58]} />);
    expect(screen.queryByRole('link', { name: 'Old build box' })).toBeNull();
    expect(screen.getByText(/Old build box/)).toBeInTheDocument();
  });

  it('shows the name only when the run used no setup script', () => {
    render(<RunDetail data={runnerRunDetails.noSetupScript} links={runnerRunLinks} />);
    expect(screen.getByRole('link', { name: 'Triage' })).toBeInTheDocument();
    expect(screen.queryByText(/setup v/)).toBeNull();
  });

  it('the Runner fact replaces the Setup fact: the version shows once', () => {
    render(<RunDetail data={runnerRunDetails.linked} links={{ ...runnerRunLinks, setup: '/runners' }} />);
    expect(screen.queryByText('Setup', { selector: 'dt' })).toBeNull();
    expect(screen.getAllByText(/setup v2/)).toHaveLength(1);
    expect(screen.queryByText('Version 2')).toBeNull();
  });

  it('a pre-upgrade run keeps the Setup fact with its setup link and no Runner fact', () => {
    render(
      <RunDetail
        data={runnerRunDetails.setupFailedPreUpgrade}
        lines={terminalByRun[58]}
        links={{ setup: '/o/harbor-labs/p/invoicer-api/desk/runners?tab=script' }}
      />,
    );
    expect(screen.getByRole('link', { name: 'Version 5' })).toHaveAttribute(
      'href',
      '/o/harbor-labs/p/invoicer-api/desk/runners?tab=script',
    );
    expect(screen.queryByText('Runner', { selector: 'dt' })).toBeNull();
    expect(screen.getByRole('link', { name: 'Open Runners' })).toBeInTheDocument();
  });
});

describe('RunDetail countdown on a phone', () => {
  afterEach(() => setViewportWidth(1024));

  it('the Details view carries its own copy with Keep session only', async () => {
    setViewportWidth(390);
    const data = { ...runDetails.RunIdle, countdown: { secondsLeft: 42, extensionsLeft: 2 } };
    render(<RunDetail data={data} onKeepSession={() => undefined} />);
    await userEvent.click(screen.getByRole('radio', { name: 'Details' }));
    // The terminal pane's copy (hidden with the pane) and the page notice's copy.
    const timers = screen.getAllByRole('timer', { hidden: true });
    expect(timers).toHaveLength(2);
    const copy = timers.find((t) => t.closest('[hidden]') === null);
    expect(copy).toHaveTextContent('0:42');
    expect(screen.getAllByRole('button', { name: 'Keep session', hidden: true })).toHaveLength(2);
    // Only the terminal pane's banner has the reply line.
    expect(screen.getAllByText('Or comment /reply <your answer> on the issue or pull request.')).toHaveLength(1);
  });
});

describe('RunDetail blocked sites', () => {
  it('stands between Activity and the chain, and a site is text, never a link', () => {
    show('RunRunning', {
      data: { ...runDetails.RunRunning, activity: activityFixtures.running },
      blockedSites: blockedSites.few,
    });
    const panel = screen.getByRole('complementary', { name: 'Run context' });
    const at = (text: string) => within(panel).getByText(text);
    const follows = (a: HTMLElement, b: HTMLElement) =>
      Boolean(a.compareDocumentPosition(b) & Node.DOCUMENT_POSITION_FOLLOWING);
    expect(follows(at('Activity'), at('Blocked sites'))).toBe(true);
    expect(follows(at('Blocked sites'), at('Chain on this ticket'))).toBe(true);
    expect(at('telemetry.example.net').closest('a')).toBeNull();
    expect(within(panel).queryByRole('link', { name: /example/ })).toBeNull();
  });
});
