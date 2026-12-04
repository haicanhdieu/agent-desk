import { fireEvent, render, screen } from '@testing-library/react';
import { describe, expect, it, vi } from 'vitest';
import { RangeSlider, type RangeSliderProps } from './RangeSlider';

function setup(over: Partial<RangeSliderProps> = {}) {
  const onChange = vi.fn();
  render(
    <RangeSlider
      title="CPU"
      labels={{ guaranteed: 'Guaranteed CPU', maximum: 'Maximum CPU' }}
      ceiling={8000}
      step={250}
      guaranteeLeft={4000}
      guaranteed={1000}
      maximum={4000}
      format={(v) => `${v / 1000} CPU`}
      usage={null}
      onChange={onChange}
      {...over}
    />,
  );
  return { onChange };
}

describe('RangeSlider', () => {
  it('does not move Maximum below Guaranteed', () => {
    const { onChange } = setup();
    fireEvent.change(screen.getByRole('slider', { name: 'Maximum CPU' }), { target: { value: '500' } });
    expect(onChange).toHaveBeenLastCalledWith({ guaranteed: 1000, maximum: 1000 });
  });

  it('lets a Guaranteed above the cap come down but not go up while the parent is over', () => {
    const { onChange } = setup({ guaranteeLeft: 0, guaranteed: 2000 });
    fireEvent.change(screen.getByRole('slider', { name: 'Guaranteed CPU' }), { target: { value: '1500' } });
    expect(onChange).toHaveBeenLastCalledWith({ guaranteed: 1500, maximum: 4000 });
    fireEvent.change(screen.getByRole('slider', { name: 'Guaranteed CPU' }), { target: { value: '2500' } });
    expect(onChange).toHaveBeenLastCalledWith({ guaranteed: 2000, maximum: 4000 });
  });

  it('keeps the track long enough for a Maximum already above the ceiling', () => {
    setup({ ceiling: 3000 });
    expect(screen.getByRole('slider', { name: 'Maximum CPU' })).toHaveAttribute('max', '4000');
  });

  it('moves ten steps down on PageDown', () => {
    const { onChange } = setup();
    fireEvent.keyDown(screen.getByRole('slider', { name: 'Maximum CPU' }), { key: 'PageDown' });
    expect(onChange).toHaveBeenLastCalledWith({ guaranteed: 1000, maximum: 1500 });
  });

  it('reads out each value with its unit for screen readers', () => {
    setup();
    expect(screen.getByRole('slider', { name: 'Guaranteed CPU' })).toHaveAttribute('aria-valuetext', '1 CPU');
  });

  it('shows the range and values but no handles when read-only', () => {
    setup({ readOnly: true });
    expect(screen.queryByRole('slider')).not.toBeInTheDocument();
    expect(screen.getByText('Guaranteed 1 CPU')).toBeInTheDocument();
    expect(screen.getByText('Maximum 4 CPU')).toBeInTheDocument();
  });

  it('says Usage unavailable without a reading', () => {
    setup({ usage: null });
    expect(screen.getByText('Usage unavailable')).toBeInTheDocument();
  });
});
