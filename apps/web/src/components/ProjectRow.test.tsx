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
