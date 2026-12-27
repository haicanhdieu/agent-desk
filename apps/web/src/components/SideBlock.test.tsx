import { render, screen, within } from '@testing-library/react';
import { describe, expect, it } from 'vitest';
import { SideBlock } from './SideBlock';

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
});
