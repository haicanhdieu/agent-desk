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

  it('says no activity was reported when there are no items, even if a kind is unsupported', () => {
    render(<RunActivity live activity={ready({ tasks: { supported: false } })} />);
    expect(screen.getByText('No activity reported yet')).toBeInTheDocument();
  });
});
