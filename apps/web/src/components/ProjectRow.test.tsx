import { render, screen } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { describe, expect, it, vi } from 'vitest';
import { projects } from '@/mocks';
import { ProjectRow } from './ProjectRow';

const warning = projects[2];

function renderRow(props: Partial<Parameters<typeof ProjectRow>[0]> = {}) {
  return render(
    <table>
      <tbody>
        <ProjectRow project={warning} href="#" {...props} />
      </tbody>
    </table>,
  );
}

describe('ProjectRow warning row', () => {
  it('shows the Switch to polling button and calls onSwitchToPolling when clicked', async () => {
    const onSwitchToPolling = vi.fn();
    renderRow({ onSwitchToPolling });
    await userEvent.click(screen.getByRole('button', { name: `Switch to polling for ${warning.name}` }));
    expect(onSwitchToPolling).toHaveBeenCalledTimes(1);
  });

  it('has no Switch to polling button without onSwitchToPolling or a link', () => {
    renderRow();
    expect(screen.queryByRole('button', { name: /Switch to polling/ })).toBeNull();
    expect(screen.queryByRole('link', { name: /Switch to polling/ })).toBeNull();
  });
});

describe('ProjectRow without a repository', () => {
  const bare = { ...warning, repo: '' };

  it('shows "No repository connected" and a Connect link when connectHref is given', () => {
    renderRow({ project: bare, connectHref: '/o/harbor/p/api/desk/connections' });
    expect(screen.getByText('No repository connected')).toBeInTheDocument();
    expect(screen.getByRole('link', { name: `Connect a repository for ${bare.name}` })).toHaveAttribute(
      'href',
      '/o/harbor/p/api/desk/connections',
    );
  });

  it('BR-58: a viewer sees the text and no Connect link', () => {
    renderRow({ project: bare });
    expect(screen.getByText('No repository connected')).toBeInTheDocument();
    expect(screen.queryByRole('link', { name: /Connect/ })).toBeNull();
  });

  it('names the status column "Connection"', () => {
    renderRow();
    expect(document.querySelector('[data-label="Connection"]')).not.toBeNull();
    expect(document.querySelector('[data-label="GitHub"]')).toBeNull();
  });
});
