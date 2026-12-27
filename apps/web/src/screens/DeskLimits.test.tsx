import { render, screen } from '@testing-library/react';
import { describe, expect, it, vi } from 'vitest';
import { deskLimits, limitsPane } from '@/mocks/limits';
import { DeskLimits } from './DeskLimits';

describe('DeskLimits', () => {
  it('draws the four cards in the order of a run', () => {
    render(<DeskLimits {...deskLimits()} />);
    expect(screen.getAllByRole('heading', { level: 2 }).map((h) => h.textContent)).toEqual([
      'New runs',
      'Live runs',
      'Saved sessions',
      'Capacity',
    ]);
    expect(screen.getAllByRole('button', { name: /^Edit / })).toHaveLength(3);
    expect(screen.getByText('Failed, cancelled and timed out runs keep no session.')).toBeInTheDocument();
  });

  it('has no Edit for a person who may only look', () => {
    render(<DeskLimits {...deskLimits({ onEdit: undefined })} />);
    expect(screen.queryByRole('button', { name: /^Edit / })).not.toBeInTheDocument();
  });

  it.each([
    ['paused', 'Resume gives this run its old time limit again'],
    ['timed_out', "This run timed out before its agent started, so it can't be resumed"],
  ] as const)('arriving from a %s run, Live runs carries its note', (from, title) => {
    render(<DeskLimits {...deskLimits({ arrival: { from, runHref: '/runs/424' } })} />);
    const live = screen.getByRole('region', { name: 'Live runs' });
    expect(live).toHaveTextContent(title);
    expect(screen.getByRole('link', { name: 'Back to the run' })).toHaveAttribute('href', '/runs/424');
    expect(screen.queryByRole('complementary')).not.toBeInTheDocument();
  });

  it('asks before dropping changes', () => {
    render(
      <DeskLimits {...deskLimits({ pane: limitsPane('live'), discard: { onKeep: vi.fn(), onDiscard: vi.fn() } })} />,
    );
    expect(screen.getByText('What you changed is not saved.')).toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'Keep editing' })).toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'Discard' })).toBeInTheDocument();
  });
});
