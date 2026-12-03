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
});
