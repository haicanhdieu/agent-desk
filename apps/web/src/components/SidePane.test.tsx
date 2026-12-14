import { render, screen } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { describe, expect, it, vi } from 'vitest';
import { SidePane } from './SidePane';

describe('SidePane', () => {
  it('renders a ReactNode title and labels the aside by it', () => {
    render(
      <SidePane
        onClose={vi.fn()}
        title={
          <>
            <span data-testid="mark">M</span> Add connection
          </>
        }
      >
        body
      </SidePane>,
    );
    expect(screen.getByRole('heading', { level: 2 })).toContainElement(screen.getByTestId('mark'));
    expect(screen.getByRole('complementary', { name: /Add connection/ })).toBeInTheDocument();
  });

  it('a string title still renders', async () => {
    const onClose = vi.fn();
    render(
      <SidePane title="Settings" onClose={onClose}>
        body
      </SidePane>,
    );
    expect(screen.getByRole('heading', { level: 2, name: 'Settings' })).toBeInTheDocument();
    expect(screen.getByRole('complementary', { name: 'Settings' })).toBeInTheDocument();
    await userEvent.click(screen.getByRole('button', { name: 'Close' }));
    expect(onClose).toHaveBeenCalledOnce();
  });
});
