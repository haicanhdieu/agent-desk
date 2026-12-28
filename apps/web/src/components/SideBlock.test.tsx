import { render, screen, within } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { SideBlock } from './SideBlock';

afterEach(() => vi.unstubAllGlobals());

describe('SideBlock', () => {
  it('announces a problem politely, so one that appears after a save is read aloud', () => {
    render(<SideBlock title="Board" description="d" problems={[{ tone: 'warn', text: 'Webhook is not set up.' }]} />);
    expect(screen.getByRole('status')).toHaveTextContent('Webhook is not set up.');
  });

  it('has its status region on the page before a problem, and puts the problem into that same region', () => {
    const { rerender } = render(<SideBlock title="Board" description="d" />);
    const status = screen.getByRole('status');
    expect(status).toBeEmptyDOMElement();

    rerender(<SideBlock title="Board" description="d" problems={[{ tone: 'warn', text: 'Webhook is not set up.' }]} />);

    expect(screen.getByRole('status')).toBe(status);
    expect(status).toHaveTextContent('Webhook is not set up.');
  });

  it('keeps the header with the title and Edit a direct child of the settings region', () => {
    render(
      <SideBlock
        title="Repository"
        description="Where agents work"
        choice={{ name: 'acme/shop', provider: 'Provider', account: 'acme', health: 'working' }}
        onEdit={() => {}}
      />,
    );
    const region = screen.getByRole('region', { name: 'Repository settings' });
    const header = within(region).getByRole('button', { name: 'Edit repository' }).parentElement;

    expect(header).toContainElement(within(region).getByRole('heading', { name: 'Repository' }));
    // A sticky header stays only while its parent shows: the parent must be the whole block, not its first part.
    expect(header?.parentElement).toBe(region);
  });

  it('gives its scroll area the measured height of the pinned header, and follows it when it grows', () => {
    let resized = () => {};
    vi.stubGlobal(
      'ResizeObserver',
      class {
        constructor(callback: () => void) {
          resized = callback;
        }
        observe() {}
        disconnect() {}
      },
    );
    render(
      <div data-pinned-heads data-testid="area">
        <SideBlock title="Repository" description="Where agents work" />
      </div>,
    );
    const region = screen.getByRole('region', { name: 'Repository settings' });
    const header = within(region).getByRole('heading', { name: 'Repository' }).closest('section > div');

    for (const height of [50, 80]) {
      // jsdom has no layout: the header's height is what the browser would report.
      Object.defineProperty(header, 'offsetHeight', { configurable: true, value: height });
      resized();
      expect(screen.getByTestId('area').style.getPropertyValue('--head-height')).toBe(`${height}px`);
    }
  });
});
