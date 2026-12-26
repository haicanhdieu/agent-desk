import { composeStories } from '@storybook/react-vite';
import { act, render, screen } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { describe, expect, it, vi } from 'vitest';
import { runDetails } from '@/mocks';
import { CountdownNotice, RunTerminalArea } from './RunTerminalArea';
import * as stories from './RunTerminalArea.stories';

const { NeedsYouWithNote, PausedIdleTimeout } = composeStories(stories);

const noop = () => undefined;
const REPLY = 'Or comment /reply <your answer> on the issue or pull request.';

describe('RunTerminalArea: answering from the ticket', () => {
  it('the Needs you banner says a /reply comment on the ticket answers the agent', () => {
    render(<NeedsYouWithNote />);
    expect(screen.getByText(REPLY)).toBeInTheDocument();
  });

  it('the paused notice carries the same line and says it also resumes the run', () => {
    render(<PausedIdleTimeout />);
    expect(screen.getByText(`${REPLY.slice(0, -1)}: that also resumes the run.`)).toBeInTheDocument();
  });

  it('neither mentions a size limit', () => {
    const { container } = render(<NeedsYouWithNote />);
    expect(container.textContent).not.toMatch(/character|limit|too long/i);
  });
});

describe('RunTerminalArea: the last-minute countdown', () => {
  const data = { ...runDetails.RunIdle, countdown: { secondsLeft: 42, extensionsLeft: 2 } };
  const show = (props: Partial<React.ComponentProps<typeof RunTerminalArea>> = {}) =>
    render(<RunTerminalArea data={data} onFinish={noop} onKeepSession={noop} {...props} />);
  const keep = () => screen.queryByRole('button', { name: 'Keep session' });

  it('shows the time as a timer, one status sentence and both buttons', async () => {
    const onKeepSession = vi.fn();
    show({ onKeepSession });
    expect(screen.getByRole('timer')).toHaveTextContent('0:42');
    const said = screen.getAllByRole('status').filter((s) => s.textContent?.includes('pauses in'));
    expect(said.map((s) => s.textContent)).toEqual(['This run pauses in less than a minute.']);
    expect(screen.getByRole('button', { name: 'Finish run' })).toBeInTheDocument();
    await userEvent.click(screen.getByRole('button', { name: 'Keep session' }));
    expect(onKeepSession).toHaveBeenCalledTimes(1);
  });

  it.each([
    ['the terminal banner', RunTerminalArea],
    ['the phone Details copy', CountdownNotice],
  ])('%s keeps one empty status region and fills it when the last minute starts', (_name, Countdown) => {
    vi.useFakeTimers({ now: Date.parse('2026-11-12T14:15:18.000Z') });
    render(<Countdown data={{ ...data, countdown: { secondsLeft: 62, extensionsLeft: 2 } }} />);
    const region = screen.getAllByRole('status').find((s) => s.classList.contains('sr-only'));
    expect(region).toBeEmptyDOMElement();
    act(() => void vi.advanceTimersByTime(3_000));
    expect(region).toBeInTheDocument();
    expect(region).toHaveTextContent('This run pauses in less than a minute.');
    vi.useRealTimers();
  });

  it('a keep in flight disables the button', () => {
    show({ keepPending: true });
    expect(keep()).toBeDisabled();
    expect(keep()).toHaveAttribute('aria-busy', 'true');
  });

  it('no keep left: the button is disabled with the hint', () => {
    show({ data: { ...data, countdown: { secondsLeft: 42, extensionsLeft: 0 } } });
    expect(keep()).toBeDisabled();
    expect(keep()).toHaveAccessibleDescription('Kept twice in a row. Type in the terminal to keep the session.');
  });

  it('without permission: the countdown, no button and no hint', () => {
    show({ data: { ...data, countdown: { secondsLeft: 42, extensionsLeft: 0 } }, onKeepSession: undefined });
    expect(screen.getByRole('timer')).toBeInTheDocument();
    expect(keep()).not.toBeInTheDocument();
    expect(screen.queryByText(/Kept twice in a row/)).not.toBeInTheDocument();
  });

  it('a done run that keeps nothing says so, and not that files are kept', () => {
    const done = { ...data, run: { ...data.run, status: 'done' as const } };
    const { container } = show({ data: { ...done, countdown: { ...data.countdown, keepsNothing: true } } });
    expect(container).toHaveTextContent('The run ends as succeeded and nothing is kept.');
    expect(container).not.toHaveTextContent('Files are kept');
  });

  it('a reopened session offers no Finish run', () => {
    show({ data: { ...data, reopened: true } });
    expect(screen.getByRole('timer')).toBeInTheDocument();
    expect(screen.queryByRole('button', { name: 'Finish run' })).not.toBeInTheDocument();
  });

  it.each([
    ['the terminal banner', RunTerminalArea],
    ['the phone Details copy', CountdownNotice],
  ])('%s restarts when the deadline moves, even to the same number of seconds', (_name, Countdown) => {
    vi.useFakeTimers({ now: Date.parse('2026-11-12T14:15:18.000Z') });
    const at = (deadline: string) => ({ ...data, countdown: { secondsLeft: 42, extensionsLeft: 2, deadline } });
    const { rerender } = render(<Countdown data={at('2026-11-12T14:16:00.000Z')} />);
    act(() => void vi.advanceTimersByTime(10_000));
    expect(screen.getByRole('timer')).toHaveTextContent('0:32');
    rerender(<Countdown data={at('2026-11-12T14:16:10.000Z')} />);
    expect(screen.getByRole('timer')).toHaveTextContent('0:42');
    vi.useRealTimers();
  });

  it.each([
    ['the terminal banner', RunTerminalArea],
    ['the phone Details copy', CountdownNotice],
  ])('%s mounted late counts from the deadline, not from the seconds read earlier', (_name, Countdown) => {
    vi.useFakeTimers({ now: Date.parse('2026-11-12T14:15:18.000Z') });
    const read = { secondsLeft: 42, extensionsLeft: 2, deadline: '2026-11-12T14:16:00.000Z' };
    act(() => void vi.advanceTimersByTime(20_000));
    render(<Countdown data={{ ...data, countdown: read }} />);
    expect(screen.getByRole('timer')).toHaveTextContent('0:22');
    vi.useRealTimers();
  });
});
