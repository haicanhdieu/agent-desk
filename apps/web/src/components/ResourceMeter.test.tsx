import type { DimensionFigures } from '@agentdesk/contracts';
import { render, screen } from '@testing-library/react';
import { describe, expect, it } from 'vitest';
import { ResourceMeter } from './ResourceMeter';

const memory: DimensionFigures = {
  guaranteed: 4096,
  maximum: 8192,
  reserved: 6144,
  borrowed: 2048,
  available: 2048,
};
const cpu: DimensionFigures = { guaranteed: 2000, maximum: 4000, reserved: 1000, borrowed: 0, available: 3000 };

describe('ResourceMeter', () => {
  it('exposes a meter with the text equivalent and aria values', () => {
    render(<ResourceMeter label="Memory" figures={memory} />);
    const meter = screen.getByRole('meter', { name: 'Memory: 6 of 8 GB running now, 2 GB borrowed, 2 GB available' });
    expect(meter).toHaveAttribute('aria-valuenow', '6');
    expect(meter).toHaveAttribute('aria-valuemax', '8');
    expect(meter).toHaveAttribute('aria-valuemin', '0');
  });

  it('writes CPU in cores', () => {
    render(<ResourceMeter label="CPU" figures={cpu} />);
    expect(
      screen.getByRole('meter', { name: 'CPU: 1 of 4 cores running now, 0 cores borrowed, 3 cores available' }),
    ).toBeInTheDocument();
  });

  it('splits the bar into within-guarantee, borrowed and available segments of the maximum', () => {
    const { container } = render(<ResourceMeter label="Memory" figures={memory} />);
    const width = (name: string) => container.querySelector<HTMLElement>(`[data-segment="${name}"]`)?.style.width;
    expect(width('within')).toBe('50%');
    expect(width('borrowed')).toBe('25%');
    expect(width('available')).toBe('25%');
    expect(container.querySelector<HTMLElement>('[data-marker="guaranteed"]')?.style.left).toBe('50%');
  });

  it('keeps running inside the guarantee when nothing is borrowed', () => {
    const { container } = render(<ResourceMeter label="CPU" figures={cpu} />);
    expect(container.querySelector<HTMLElement>('[data-segment="within"]')?.style.width).toBe('25%');
    expect(container.querySelector<HTMLElement>('[data-segment="borrowed"]')?.style.width).toBe('0%');
  });

  it('shows Running now, Borrowed and Available as text, and not Guaranteed or Maximum', () => {
    render(<ResourceMeter label="Memory" figures={memory} />);
    expect(screen.getByText('Running now')).toBeInTheDocument();
    expect(screen.getByText('Borrowed')).toBeInTheDocument();
    expect(screen.getByText('Available')).toBeInTheDocument();
    expect(screen.queryByText('Guaranteed')).not.toBeInTheDocument();
    expect(screen.queryByText('Maximum')).not.toBeInTheDocument();
  });

  it('draws an empty bar when the maximum is 0', () => {
    const { container } = render(
      <ResourceMeter label="CPU" figures={{ guaranteed: 0, maximum: 0, reserved: 0, borrowed: 0, available: 0 }} />,
    );
    expect(container.querySelector<HTMLElement>('[data-segment="within"]')?.style.width).toBe('0%');
  });

  it('says usage is unavailable when reserved is null or the meter is marked unavailable', () => {
    const { rerender } = render(
      <ResourceMeter label="CPU" figures={{ ...cpu, reserved: null, borrowed: null, available: null }} />,
    );
    expect(screen.getByRole('meter', { name: 'CPU: usage unavailable' })).toBeInTheDocument();
    rerender(<ResourceMeter label="CPU" figures={cpu} unavailable />);
    expect(screen.getByRole('meter', { name: 'CPU: usage unavailable' })).toBeInTheDocument();
  });
});
