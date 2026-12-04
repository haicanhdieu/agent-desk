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

  it('stops Guaranteed at the guarantee left, says why, and clears the reason when Maximum moves', () => {
    const { onChange } = setup({ guaranteeLeft: 4000, maximum: 8000 });
    fireEvent.change(screen.getByRole('slider', { name: 'Guaranteed CPU' }), { target: { value: '6000' } });
    expect(onChange).toHaveBeenLastCalledWith({ guaranteed: 4000, maximum: 8000 });
    expect(screen.getByRole('status')).toHaveTextContent('Stopped at the guarantee left to give: 4 CPU');
    fireEvent.change(screen.getByRole('slider', { name: 'Maximum CPU' }), { target: { value: '7000' } });
    expect(screen.queryByRole('status')).not.toBeInTheDocument();
  });

  it('does not let Guaranteed pass Maximum', () => {
    const { onChange } = setup({ guaranteeLeft: 8000, maximum: 2000 });
    fireEvent.change(screen.getByRole('slider', { name: 'Guaranteed CPU' }), { target: { value: '3000' } });
    expect(onChange).toHaveBeenLastCalledWith({ guaranteed: 2000, maximum: 2000 });
    expect(screen.queryByRole('status')).not.toBeInTheDocument();
  });

  it('does not let Maximum pass the ceiling', () => {
    const { onChange } = setup({ ceiling: 8000, maximum: 4000 });
    fireEvent.change(screen.getByRole('slider', { name: 'Maximum CPU' }), { target: { value: '9000' } });
    expect(onChange).toHaveBeenLastCalledWith({ guaranteed: 1000, maximum: 8000 });
  });

  it('moves ten steps up on PageUp', () => {
    const { onChange } = setup();
    fireEvent.keyDown(screen.getByRole('slider', { name: 'Maximum CPU' }), { key: 'PageUp' });
    expect(onChange).toHaveBeenLastCalledWith({ guaranteed: 1000, maximum: 6500 });
  });

  it('spans 0 to the ceiling so Home and End reach the ends', () => {
    setup();
    const handle = screen.getByRole('slider', { name: 'Guaranteed CPU' });
    expect(handle).toHaveAttribute('min', '0');
    expect(handle).toHaveAttribute('max', '8000');
  });

  it('shows Running now and Borrowed with a usage bar when a reading exists', () => {
    setup({ usage: { running: 1500, borrowed: 500 } });
    expect(screen.getByText('Running now 1.5 CPU · Borrowed 0.5 CPU')).toBeInTheDocument();
    expect(screen.queryByText('Usage unavailable')).not.toBeInTheDocument();
    expect(document.querySelector('[class*="running"]')).not.toBeNull();
  });

  it('insets the range and usage bar by half a thumb so they line up with the handles', () => {
    setup({ usage: { running: 1000, borrowed: 0 } });
    const track = document.querySelector('[class*="inset"]');
    expect(track).not.toBeNull();
    expect(track?.querySelector('[class*="span"]')).not.toBeNull();
    expect(document.querySelector('[class*="usageInset"] [class*="running"]')).not.toBeNull();
  });
});
