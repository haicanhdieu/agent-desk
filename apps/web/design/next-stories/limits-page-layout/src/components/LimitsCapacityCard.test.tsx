import { render, screen } from '@testing-library/react';
import { describe, expect, it } from 'vitest';
import { limitsCapacity } from '../mocks/limits';
import { LimitsCapacityCard } from './LimitsCapacityCard';

const ASK = 'Ask an organization admin to change it.';

describe('LimitsCapacityCard', () => {
  it('has no Edit, and tells who can change it', () => {
    render(<LimitsCapacityCard {...limitsCapacity('ready')} />);
    expect(screen.getByRole('heading', { name: 'Capacity' })).toBeInTheDocument();
    expect(screen.getByText('Set by your organization')).toBeInTheDocument();
    expect(screen.getByText(ASK)).toBeInTheDocument();
    expect(screen.queryByRole('button')).not.toBeInTheDocument();
    expect(screen.queryByRole('link')).not.toBeInTheDocument();
  });

  it('links to the organization Resources page instead, when given the link', () => {
    render(<LimitsCapacityCard {...limitsCapacity('ready')} resourcesHref="/o/harbor/settings/resources" />);
    expect(screen.getByRole('link', { name: 'Change in organization Resources' })).toHaveAttribute(
      'href',
      '/o/harbor/settings/resources',
    );
    expect(screen.queryByText(ASK)).not.toBeInTheDocument();
  });

  it('says nothing under the meters when the platform capacity is not set', () => {
    render(<LimitsCapacityCard {...limitsCapacity('unset')} />);
    expect(screen.queryByText(ASK)).not.toBeInTheDocument();
  });
});
