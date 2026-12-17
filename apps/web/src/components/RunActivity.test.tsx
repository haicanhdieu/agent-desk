import { render, screen, within } from '@testing-library/react';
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

  it('says "None yet" above the list for a supported kind with no items, and no count line for it', () => {
    render(
      <RunActivity
        live
        activity={ready({
          tasks: { supported: true, items: [{ id: 't1', text: 'Write tests', status: 'running', startedMs: 1 }] },
        })}
      />,
    );
    expect(screen.getByText('Subagents')).toBeInTheDocument();
    expect(screen.getByText('Background')).toBeInTheDocument();
    expect(screen.getAllByText('None yet')).toHaveLength(2);
    expect(screen.queryByText('Tasks')).not.toBeInTheDocument();
    expect(screen.queryByText(/subagents?, \d+ active/)).not.toBeInTheDocument();
    expect(rows().map((r) => r.getAttribute('data-kind'))).toEqual(['task']);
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

  it('says which kinds the provider does not report, and which have no history yet', () => {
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
    expect(screen.getAllByText('Not reported by this provider')).toHaveLength(2);
    expect(screen.getAllByText('No activity reported yet')).toHaveLength(1);
  });
});
