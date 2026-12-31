import { render, screen, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { describe, expect, it } from 'vitest';
import type { RunActivityView } from '@/mocks';
import { RunActivity } from './RunActivity';

const ready = (over: Partial<Extract<RunActivityView, { state: 'ready' }>> = {}): RunActivityView => ({
  state: 'ready',
  currentTask: null,
  activeHelpers: 0,
  subagents: { supported: true, items: [] },
  tasks: { supported: true, items: [] },
  background: { supported: true, items: [] },
  capReached: false,
  stale: false,
  ...over,
});

const rows = (): HTMLElement[] => within(screen.getByRole('list', { name: 'Activity' })).getAllByRole('listitem');

describe('RunActivity single list', () => {
  it('shows every kind in one list without group headings, latest first', () => {
    render(
      <RunActivity
        live
        activity={ready({
          subagents: {
            supported: true,
            items: [{ id: 's1', text: 'Explore repo', status: 'completed', startedAt: '10:00', startedMs: 1000 }],
          },
          tasks: {
            supported: true,
            items: [{ id: 't1', text: 'Write tests', status: 'running', startedAt: '10:05', startedMs: 3000 }],
          },
          background: {
            supported: true,
            items: [{ id: 'b1', text: 'Watch build', status: 'failed', startedAt: '10:02', startedMs: 2000 }],
          },
        })}
      />,
    );
    expect(screen.queryByText('Subagents')).not.toBeInTheDocument();
    expect(screen.queryByText('Tasks')).not.toBeInTheDocument();
    expect(screen.queryByText('Background')).not.toBeInTheDocument();
    expect(rows().map((r) => r.getAttribute('data-kind'))).toEqual(['task', 'background', 'subagent']);
    expect(rows()[0]).toHaveTextContent('Write tests');
  });

  it('marks finished items done and running items running, each with a type icon', () => {
    render(
      <RunActivity
        live
        activity={ready({
          subagents: {
            supported: true,
            items: [
              { id: 's1', text: 'Explore repo', status: 'completed', startedMs: 1 },
              { id: 's2', text: 'Review diff', status: 'running', startedMs: 2 },
            ],
          },
        })}
      />,
    );
    const [running, done] = rows();
    expect(running).toHaveAttribute('data-status', 'running');
    expect(done).toHaveAttribute('data-status', 'completed');
    expect(running.querySelector('svg')).not.toBeNull();
    expect(done.querySelector('svg')).not.toBeNull();
  });

  it('says no activity was reported when every kind is supported and empty', () => {
    render(<RunActivity live activity={ready()} />);
    expect(screen.getByText('No activity reported yet')).toBeInTheDocument();
  });

  it('renders no group headings or "None yet" rows for kinds without items', () => {
    render(
      <RunActivity
        live
        activity={ready({
          tasks: { supported: true, items: [{ id: 't1', text: 'Write tests', status: 'running', startedMs: 1 }] },
        })}
      />,
    );
    expect(screen.queryByText('Subagents')).not.toBeInTheDocument();
    expect(screen.queryByText('Background')).not.toBeInTheDocument();
    expect(screen.queryByText('None yet')).not.toBeInTheDocument();
    expect(screen.queryByText(/subagents?, \d+ active/)).not.toBeInTheDocument();
    expect(rows().map((r) => r.getAttribute('data-kind'))).toEqual(['task']);
  });

  it('collapses and expands the whole section without changing the list', async () => {
    render(
      <RunActivity
        live
        activity={ready({
          tasks: {
            supported: true,
            items: [
              { id: 't1', text: 'First', status: 'completed', startedMs: 1 },
              { id: 't2', text: 'Second', status: 'running', startedMs: 2 },
            ],
          },
        })}
      />,
    );
    const toggle = screen.getByRole('button', { name: /Hide/ });
    expect(toggle).toHaveAttribute('aria-expanded', 'true');
    await userEvent.click(toggle);
    expect(screen.getByRole('button', { name: /Show/ })).toHaveAttribute('aria-expanded', 'false');
    expect(screen.queryByRole('list', { name: 'Activity' })).not.toBeInTheDocument();
    expect(screen.getByRole('list', { name: 'Activity', hidden: true })).toBeInTheDocument();
    await userEvent.click(screen.getByRole('button', { name: /Show/ }));
    expect(rows().map((r) => r.textContent)).toEqual([
      expect.stringContaining('Second'),
      expect.stringContaining('First'),
    ]);
  });

  it('keeps the subagent count line above the single list', () => {
    render(
      <RunActivity
        live
        activity={ready({
          subagents: {
            supported: true,
            items: [
              { id: 's1', text: 'A', status: 'completed', startedMs: 1 },
              { id: 's2', text: 'B', status: 'running', startedMs: 2 },
              { id: 's3', text: 'C', status: 'completed', startedMs: 3 },
            ],
          },
        })}
      />,
    );
    expect(screen.getByRole('status')).toHaveTextContent('3 subagents, 1 active');
  });

  it('shows no count line when there are no subagents', () => {
    render(<RunActivity live activity={ready()} />);
    expect(screen.queryByRole('status')).not.toBeInTheDocument();
  });

  const nothing = { supported: false } as const;
  const unsupported = { tasks: nothing, subagents: nothing, background: nothing };
  const task = { text: 'Fix the exporter', source: 'declared' } as const;

  it('BR-10: an agent that reports no kind and no current task says activity is not reported', () => {
    render(<RunActivity live activity={ready(unsupported)} />);
    expect(screen.getByText('Activity is not reported by this agent')).toBeInTheDocument();
    expect(screen.queryByText('No activity reported yet')).not.toBeInTheDocument();
  });

  it('BR-10: with a current task it does not say activity is not reported', () => {
    render(<RunActivity live activity={ready({ ...unsupported, currentTask: task })} />);
    expect(screen.getByText('Fix the exporter')).toBeInTheDocument();
    expect(screen.queryByText('Activity is not reported by this agent')).not.toBeInTheDocument();
  });

  it('BR-10: one reported kind with no items says no activity was reported yet', () => {
    render(<RunActivity live activity={ready({ ...unsupported, tasks: { supported: true, items: [] } })} />);
    expect(screen.getByText('No activity reported yet')).toBeInTheDocument();
    expect(screen.queryByText('Activity is not reported by this agent')).not.toBeInTheDocument();
  });

  it('BR-10: a run from before the feature says no activity was reported yet', () => {
    const legacy = { supported: false, legacy: true } as const;
    render(<RunActivity live activity={ready({ tasks: legacy, subagents: legacy, background: legacy })} />);
    expect(screen.getByText('No activity reported yet')).toBeInTheDocument();
    expect(screen.queryByText('Activity is not reported by this agent')).not.toBeInTheDocument();
  });

  it('shows no per-kind notes for kinds the provider does not report', () => {
    render(
      <RunActivity
        live
        activity={ready({
          tasks: { supported: false },
          background: { supported: false },
          subagents: { supported: false, legacy: true },
        })}
      />,
    );
    expect(screen.queryByText('Not reported by this provider')).not.toBeInTheDocument();
    expect(screen.getAllByText('No activity reported yet')).toHaveLength(1);
  });
});
