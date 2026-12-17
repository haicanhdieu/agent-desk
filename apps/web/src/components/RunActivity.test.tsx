import { render, screen, within } from '@testing-library/react';
import { describe, expect, it } from 'vitest';
import type { RunActivityView } from '../mocks/types';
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

/** The group's own block: its head carries the title, its body the list or the empty line. */
const groupOf = (title: string): HTMLElement => {
  const head = screen.getByText(title);
  const group = head.closest('div')?.parentElement;
  if (!group) throw new Error(`no group for ${title}`);
  return group;
};

describe('RunActivity groups', () => {
  // TC-6.2 at the lowest layer: no fake-pod flag gives a supported but empty Tasks group.
  it('shows None yet in the Tasks group when the run reported that group empty', () => {
    render(
      <RunActivity
        live
        activity={ready({
          subagents: { supported: true, items: [{ id: 's1', text: 'Explore repo', status: 'running' }] },
        })}
      />,
    );
    expect(within(groupOf('Tasks')).getByText('None yet')).toBeInTheDocument();
    expect(within(groupOf('Tasks')).queryByText('Not reported by this provider')).not.toBeInTheDocument();
  });

  it('shows Not reported by this provider, not None yet, for a group the provider cannot report', () => {
    render(
      <RunActivity
        live
        activity={ready({
          subagents: { supported: true, items: [{ id: 's1', text: 'Explore repo', status: 'running' }] },
          tasks: { supported: false },
        })}
      />,
    );
    expect(within(groupOf('Tasks')).getByText('Not reported by this provider')).toBeInTheDocument();
    expect(within(groupOf('Tasks')).queryByText('None yet')).not.toBeInTheDocument();
  });
});
