import { render, screen, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { describe, expect, it, vi } from 'vitest';
import { runnerListItems } from '@/mocks/runners';
import { RunnerList, type RunnerListItem } from './RunnerList';

const rows = () => within(screen.getByRole('navigation', { name: 'Runners list' })).getAllByRole('listitem');

describe('RunnerList', () => {
  it('shows each runner row with name, size, counts, setup version and use text (BR-4)', () => {
    render(<RunnerList runners={runnerListItems} />);
    expect(rows()).toHaveLength(runnerListItems.length);
    const large = rows().find((r) => within(r).queryByText('Large build'));
    expect(large).toBeDefined();
    const item = runnerListItems.find((i) => i.name === 'Large build')!;
    expect(within(large!).getByText(item.size)).toBeInTheDocument();
    expect(within(large!).getByText(item.contents)).toBeInTheDocument();
    expect(within(large!).getByText(/setup v\d/)).toBeInTheDocument();
    expect(within(large!).getByText('Used by 1 spawner')).toBeInTheDocument();
  });

  it('marks only the default runner with the Default badge (BR-4)', () => {
    render(<RunnerList runners={runnerListItems} />);
    expect(runnerListItems.filter((i) => i.isDefault)).toHaveLength(1);
    for (const [i, item] of runnerListItems.entries()) {
      // The default runner is itself named "Default": its row holds the name and the badge.
      const found = within(rows()[i]!).queryAllByText('Default').length;
      expect(found).toBe(item.isDefault ? 2 : 0);
    }
  });

  it('shows Above maximum in the warn tone', () => {
    render(<RunnerList runners={runnerListItems} />);
    expect(screen.getAllByText('Above maximum')[0]!.closest('.lbl')).toHaveClass('warn');
  });

  it('shows Above maximum on a runner whose size is above the maximum (BR-12)', () => {
    render(<RunnerList runners={runnerListItems} />);
    const gpu = rows().find((r) => within(r).queryByText('GPU experiments'));
    expect(within(gpu!).getByText('Above maximum')).toBeInTheDocument();
    expect(screen.getAllByText('Above maximum')).toHaveLength(runnerListItems.filter((i) => i.aboveMaximum).length);
  });

  it('shows the use text only, with no spawner names (BR-4)', () => {
    const item: RunnerListItem = {
      id: 'r1',
      name: 'Solo',
      isDefault: false,
      aboveMaximum: false,
      size: '1 core · 2 GB',
      contents: '0 variables · 0 secrets · no setup script',
      usage: 'Used by 2 spawners',
    };
    render(<RunnerList runners={[item]} />);
    expect(screen.getByText('Used by 2 spawners')).toBeInTheDocument();
    expect(screen.queryByText('Build user stories')).not.toBeInTheDocument();
  });

  it('calls onSelect with the id on a plain click and marks the open runner', async () => {
    const onSelect = vi.fn();
    render(<RunnerList runners={runnerListItems} activeId={runnerListItems[1]!.id} onSelect={onSelect} />);
    await userEvent.click(screen.getByRole('link', { name: new RegExp(runnerListItems[2]!.name) }));
    expect(onSelect).toHaveBeenCalledWith(runnerListItems[2]!.id);
    expect(screen.getByRole('link', { current: 'page' })).toHaveTextContent(runnerListItems[1]!.name);
  });
});
