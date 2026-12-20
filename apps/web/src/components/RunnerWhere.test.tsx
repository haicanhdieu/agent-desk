import { render, screen } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { describe, expect, it, vi } from 'vitest';
import { runnerWhereOptions } from '@/mocks/runners';
import { RunnerWhere, type RunnerWhereProps } from './RunnerWhere';

const large = runnerWhereOptions.find((r) => r.name === 'Large build')!;
const gpu = runnerWhereOptions.find((r) => r.name === 'GPU experiments')!;
const dflt = runnerWhereOptions.find((r) => r.isDefault)!;

function setup(over: Partial<RunnerWhereProps> = {}) {
  const onChange = vi.fn();
  render(<RunnerWhere value={null} runners={runnerWhereOptions} onChange={onChange} {...over} />);
  return { onChange };
}

describe('RunnerWhere', () => {
  it('offers Project default first and names the default runner (BR-14, BR-29)', () => {
    setup();
    const radios = screen.getAllByRole('radio');
    expect(radios[0]).toBeChecked();
    expect(screen.getByRole('radio', { name: /Project default/ })).toBe(radios[0]);
    expect(screen.getByText(`Follows whichever runner is the default. Now: ${dflt.name}.`)).toBeInTheDocument();
  });

  it('lists the runners with their size (BR-29)', () => {
    setup();
    for (const r of runnerWhereOptions) {
      expect(screen.getByRole('radio', { name: new RegExp(r.name) })).toBeInTheDocument();
    }
    expect(screen.getAllByText(large.size).length).toBeGreaterThan(0);
  });

  it('picking a runner reports its id (BR-29)', async () => {
    const { onChange } = setup();
    await userEvent.click(screen.getByRole('radio', { name: new RegExp(large.name) }));
    expect(onChange).toHaveBeenCalledWith(large.id);
  });

  it('shows the picked runner summary and a link to open it on Runners (BR-30)', () => {
    setup({ value: large.id });
    expect(screen.getByRole('heading', { name: 'What a run gets' })).toBeInTheDocument();
    expect(screen.getByRole('link', { name: `Open ${large.name} on Runners` })).toHaveAttribute('href', large.href);
  });

  it('shows no summary and no Open link on Project default (TC-30.4)', () => {
    setup({ value: null });
    expect(screen.queryByRole('heading', { name: 'What a run gets' })).not.toBeInTheDocument();
    expect(screen.queryByRole('link', { name: `Open ${dflt.name} on Runners` })).not.toBeInTheDocument();
  });

  it('warns when the picked runner is above the project maximum (BR-32)', () => {
    setup({ value: gpu.id });
    expect(
      screen.getByText(
        'GPU experiments is above the project maximum. Runs from this spawner will fail until it is made smaller.',
      ),
    ).toBeInTheDocument();
  });

  it('marks an above-maximum runner card with a warn-tone chip (BR-32)', () => {
    setup();
    expect(screen.getByText('Above maximum').closest('.lbl')).toHaveClass('warn');
  });

  it('shows the kept runner and a locked line without the runner list (BR-35)', () => {
    setup({ locked: true, value: large.id, currentName: large.name });
    expect(screen.queryByRole('radio')).not.toBeInTheDocument();
    expect(screen.getByText(large.name)).toBeInTheDocument();
    expect(screen.getByText('You can’t see the runner list. This spawner keeps its runner.')).toBeInTheDocument();
  });

  it('says a deleted runner is gone and keeps it as the pick (BR-44)', () => {
    setup({ value: 'deleted-id', currentName: 'Old build box' });
    expect(
      screen.getByText('This runner no longer exists. Pick another runner or the project default before you save.'),
    ).toBeInTheDocument();
    expect(screen.getByRole('radio', { name: /Old build box \(unavailable\)/ })).toBeChecked();
  });

  it('keeps the pick and says so when the list cannot load (BR-49)', () => {
    setup({ state: 'error', value: large.id, currentName: large.name });
    expect(screen.getByText('Could not load the runners. This spawner keeps its runner.')).toBeInTheDocument();
    expect(screen.queryByRole('radio')).not.toBeInTheDocument();
  });
});
