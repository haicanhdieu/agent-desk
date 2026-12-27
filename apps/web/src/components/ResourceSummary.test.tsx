import type { ResourceFigures } from '@agentdesk/contracts';
import { render, screen } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { describe, expect, it, vi } from 'vitest';
import { ResourceSummary } from './ResourceSummary';

const figures: ResourceFigures = {
  cpu: { guaranteed: 4000, maximum: 8000, reserved: 2000, borrowed: 0, available: 6000 },
  memory: { guaranteed: 4096, maximum: 8192, reserved: 6144, borrowed: 2048, available: 2048 },
};

describe('ResourceSummary', () => {
  it('shows a meter and "<n> of <max>" values per resource when ready', () => {
    render(<ResourceSummary state="ready" figures={figures} onRetry={vi.fn()} />);
    expect(screen.getAllByRole('meter')).toHaveLength(2);
    expect(screen.getByText('2 of 8 CPU')).toBeInTheDocument();
    expect(screen.getByText('6 of 8 GB')).toBeInTheDocument();
    expect(screen.getByText('Based on reserved size, not live usage.')).toBeInTheDocument();
  });

  it('shows a dash for usage but still the pool size when the reserved figure cannot be read', () => {
    const unread: ResourceFigures = {
      cpu: { ...figures.cpu, reserved: null },
      memory: { ...figures.memory, reserved: null },
    };
    render(<ResourceSummary state="ready" figures={unread} onRetry={vi.fn()} />);
    expect(screen.getByText('– of 8 CPU')).toBeInTheDocument();
    expect(screen.getByText('– of 8 GB')).toBeInTheDocument();
    expect(screen.getAllByText('Usage unavailable')).toHaveLength(2);
  });

  it('shows a busy skeleton while loading', () => {
    const { container } = render(<ResourceSummary state="loading" figures={null} onRetry={vi.fn()} />);
    expect(screen.getByLabelText('Loading resources')).toHaveAttribute('aria-busy', 'true');
    expect(container.querySelector('[aria-hidden="true"]')).not.toBeNull();
    expect(screen.queryByRole('meter')).not.toBeInTheDocument();
  });

  it('says "No limits set yet" when empty', () => {
    render(<ResourceSummary state="empty" figures={null} onRetry={vi.fn()} />);
    expect(screen.getByText('No limits set yet')).toBeInTheDocument();
  });

  it('shows "Not set" when the platform total is unset', () => {
    render(<ResourceSummary state="unset" figures={null} onRetry={vi.fn()} />);
    expect(screen.getAllByText('Not set').length).toBeGreaterThan(0);
    expect(screen.queryByRole('meter')).not.toBeInTheDocument();
  });

  it('shows an error banner with Retry', async () => {
    const onRetry = vi.fn();
    render(<ResourceSummary state="error" figures={null} onRetry={onRetry} />);
    expect(screen.getByText("Couldn't load resource usage")).toBeInTheDocument();
    await userEvent.click(screen.getByRole('button', { name: 'Retry' }));
    expect(onRetry).toHaveBeenCalledOnce();
  });

  it('detailed: says the borrowed part and the guarantee under each bar', () => {
    render(<ResourceSummary detailed state="ready" figures={figures} onRetry={vi.fn()} />);
    const [cpu, memory] = screen
      .getAllByRole('list', { hidden: true })
      .filter((list) => list.getAttribute('aria-hidden') === 'true');
    expect(cpu).toHaveTextContent(/^Running now 2Available 6Guaranteed 4$/);
    expect(memory).toHaveTextContent(/^Running now 6, 2 of it borrowedAvailable 2Guaranteed 4$/);
    expect(screen.getByRole('meter', { name: /^CPU: .*4 cores guaranteed$/ })).toBeInTheDocument();
    expect(screen.getByText('Borrowed, spare room above the guarantee')).toBeInTheDocument();
    expect(screen.queryByText('Based on reserved size, not live usage.')).not.toBeInTheDocument();
  });

  it('detailed: says in words what is above the maximum', () => {
    const over: ResourceFigures = { ...figures, cpu: { ...figures.cpu, maximum: 4000, reserved: 6000 } };
    render(<ResourceSummary detailed state="ready" figures={over} onRetry={vi.fn()} />);
    expect(screen.getByText('2 CPU above the maximum. New and resumed runs wait.')).toBeInTheDocument();
  });

  it('detailed: an empty project says that runs wait', () => {
    render(<ResourceSummary detailed state="empty" figures={null} onRetry={vi.fn()} />);
    expect(
      screen.getByText('No limits set yet. Runs wait until an organization admin sets a maximum.'),
    ).toBeInTheDocument();
  });
});
