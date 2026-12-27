import { render, screen } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { LimitsCard } from './LimitsCard';

const card = {
  title: 'New runs',
  description: 'what a ticket may start',
  rows: [{ label: 'Runs per ticket', value: 'At most 5', detail: 'Further commands on that ticket are ignored.' }],
};

describe('LimitsCard', () => {
  afterEach(() => vi.restoreAllMocks());

  it('shows the saved values as text, with no field', () => {
    render(<LimitsCard {...card} />);
    expect(screen.getByRole('heading', { name: 'New runs' })).toBeInTheDocument();
    expect(screen.getByText('At most 5')).toBeInTheDocument();
    expect(screen.queryByRole('textbox')).not.toBeInTheDocument();
    expect(screen.queryByRole('button')).not.toBeInTheDocument();
  });

  it('names its Edit button after the card', async () => {
    const onEdit = vi.fn();
    render(<LimitsCard {...card} onEdit={onEdit} />);
    await userEvent.click(screen.getByRole('button', { name: 'Edit new runs' }));
    expect(onEdit).toHaveBeenCalledOnce();
  });

  it('has the selected border only when it is highlighted', () => {
    const { rerender } = render(<LimitsCard {...card} />);
    expect(screen.getByRole('region', { name: 'New runs' })).not.toHaveClass('highlighted');
    rerender(<LimitsCard {...card} highlighted />);
    expect(screen.getByRole('region', { name: 'New runs' })).toHaveClass('highlighted');
  });

  it('is scrolled into view when it is highlighted', () => {
    const scroll = vi.fn();
    Element.prototype.scrollIntoView = scroll;
    render(<LimitsCard {...card} highlighted />);
    expect(scroll).toHaveBeenCalledWith({ block: 'start' });
    Reflect.deleteProperty(Element.prototype, 'scrollIntoView');
  });
});
