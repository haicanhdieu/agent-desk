import { render, screen } from '@testing-library/react';
import { describe, expect, it, vi } from 'vitest';
import { ProviderUsers, type ProviderUsersProps } from './ProviderUsers';

function props(over: Partial<ProviderUsersProps> = {}): ProviderUsersProps {
  return {
    state: 'forbidden',
    provider: { kind: 'github', name: 'GitHub' },
    org: 'harbor-labs',
    mappings: [],
    canCreate: false,
    canDelete: false,
    onAdd: vi.fn(),
    onRemove: vi.fn(),
    onRetry: vi.fn(),
    ...over,
  };
}

describe('ProviderUsers forbidden state', () => {
  it('says the viewer has no access and offers a way to their projects', () => {
    render(<ProviderUsers {...props({ projectsHref: '/o/harbor-labs/projects' })} />);
    expect(screen.getByRole('heading', { name: "You don't have access" })).toBeInTheDocument();
    expect(screen.getByText('Ask an owner of this organization to give you access.')).toBeInTheDocument();
    expect(screen.getByRole('link', { name: 'Go to projects' })).toHaveAttribute('href', '/o/harbor-labs/projects');
    expect(screen.queryByRole('button', { name: 'Add mapping' })).not.toBeInTheDocument();
  });

  it('offers no projects link when none is given', () => {
    render(<ProviderUsers {...props()} />);
    expect(screen.getByRole('heading', { name: "You don't have access" })).toBeInTheDocument();
    expect(screen.queryByRole('link', { name: 'Go to projects' })).not.toBeInTheDocument();
  });
});
