import { render, screen, within } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { SideBlock } from './SideBlock';

afterEach(() => vi.unstubAllGlobals());

describe('SideBlock', () => {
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

  it('gives the block the measured height of its pinned header, and follows it when it wraps', () => {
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
    render(<SideBlock title="Repository" description="Where agents work" />);
    const region = screen.getByRole('region', { name: 'Repository settings' });
    const header = within(region).getByRole('heading', { name: 'Repository' }).closest('section > div');

    for (const height of [50, 80]) {
      // jsdom has no layout: the header's height is what the browser would report.
      Object.defineProperty(header, 'offsetHeight', { configurable: true, value: height });
      resized();
      expect(region.style.getPropertyValue('--head-height')).toBe(`${height}px`);
    }
  });
});
