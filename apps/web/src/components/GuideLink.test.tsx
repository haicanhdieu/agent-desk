import { render, screen } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { describe, expect, it, vi } from 'vitest';
import { GuideLink } from './GuideLink';

describe('GuideLink', () => {
  it('shows the line and calls onOpen', async () => {
    const onOpen = vi.fn();
    render(<GuideLink name="Acme" onOpen={onOpen} />);
    expect(screen.getByText('Not sure what to set up at Acme?')).toBeInTheDocument();
    await userEvent.click(screen.getByRole('button', { name: 'Read the setup guide' }));
    expect(onOpen).toHaveBeenCalledTimes(1);
  });
});
