import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { act, render, screen, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { Section } from '@/components';
import { activityFixtures, runDetails } from '@/mocks';
import type { RunDetailData } from '@/mocks';
import { RunSidePanel } from './RunSidePanel';

const fixtures: [string, RunDetailData][] = [
  ['running', runDetails.RunRunning],
  ['idle', runDetails.RunIdle],
  ['succeeded', runDetails.RunSucceeded],
  ['no usage', { ...runDetails.RunSucceeded, usage: { state: 'none' } }],
  ['prompt not recorded', { ...runDetails.RunSucceeded, finalPrompt: null }],
  ['ticketless', { ...runDetails.RunSucceeded, run: { ...runDetails.RunSucceeded.run, ticket: null } }],
  ['activity loading', { ...runDetails.RunRunning, activity: activityFixtures.loading }],
  ['activity error', { ...runDetails.RunRunning, activity: activityFixtures.error }],
];

const sections = (): HTMLElement[] =>
  Array.from(screen.getByRole('complementary', { name: 'Run context' }).querySelectorAll(':scope > section'));

afterEach(() => vi.unstubAllGlobals());

describe('RunSidePanel sections', () => {
  it.each(fixtures)('every section of a %s run collapses and expands', async (_name, data) => {
    const user = userEvent.setup();
    render(<RunSidePanel data={data} />);
    expect(sections().length).toBeGreaterThan(2);
    for (const section of sections()) {
      const [toggle] = within(section).getAllByRole('button', { name: /^(Hide|Show) / });
      if (!toggle) throw new Error(`no toggle in ${section.textContent}`);
      const body = document.getElementById(toggle.getAttribute('aria-controls') ?? '');
      expect(body).not.toBeNull();
      const wasOpen = toggle.getAttribute('aria-expanded') === 'true';
      await user.click(toggle);
      expect(toggle).toHaveAttribute('aria-expanded', String(!wasOpen));
      expect(body?.hidden).toBe(wasOpen);
      await user.click(toggle);
      expect(body?.hidden).toBe(!wasOpen);
    }
  });

  it('names each toggle after its section', () => {
    render(<RunSidePanel data={runDetails.RunSucceeded} />);
    expect(screen.getByRole('button', { name: 'Hide Run' })).toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'Show Prompt' })).toBeInTheDocument();
  });

  it('keeps the Activity section hidden when it was hidden while loading', async () => {
    const user = userEvent.setup();
    const data = { ...runDetails.RunRunning, activity: activityFixtures.loading };
    const { rerender } = render(<RunSidePanel data={data} />);
    await user.click(screen.getByRole('button', { name: 'Hide Activity' }));
    rerender(<RunSidePanel data={{ ...data, activity: activityFixtures.error }} />);
    expect(screen.getByRole('button', { name: 'Show Activity' })).toHaveAttribute('aria-expanded', 'false');
    rerender(<RunSidePanel data={{ ...data, activity: activityFixtures.running }} />);
    expect(screen.getByRole('button', { name: 'Show Activity' })).toHaveAttribute('aria-expanded', 'false');
  });

  it('gives every section body one maximum height with its own scroll', () => {
    const css = readFileSync(resolve(__dirname, '../components/SidePanel.module.css'), 'utf8');
    const body = css.match(/\.secBody\s*\{([^}]*)\}/)?.[1] ?? '';
    expect(body).toMatch(/max-height:\s*360px/);
    expect(body).toMatch(/overflow-y:\s*auto/);
  });

  it('leaves the Activity list without a scroll of its own inside the section body', () => {
    const css = readFileSync(resolve(__dirname, '../components/RunActivity.module.css'), 'utf8');
    expect(css).not.toMatch(/max-height|overflow-y/);
  });

  it('makes a section body a named, keyboard scrollable region only while its content is taller than the limit', () => {
    let notify = () => {};
    vi.stubGlobal(
      'ResizeObserver',
      class {
        constructor(callback: () => void) {
          notify = callback;
        }
        observe() {}
        disconnect() {}
      },
    );
    render(
      <Section title="Run" collapsible>
        content
      </Section>,
    );
    const toggle = screen.getByRole('button', { name: 'Hide Run' });
    const body = document.getElementById(toggle.getAttribute('aria-controls') ?? '') as HTMLElement;
    const content = body.firstElementChild as HTMLElement;
    expect(screen.queryByRole('region')).toBeNull();
    expect(body).not.toHaveAttribute('aria-label');
    expect(body).not.toHaveAttribute('tabindex');

    Object.defineProperty(body, 'clientHeight', { configurable: true, value: 360 });
    Object.defineProperty(content, 'offsetHeight', { configurable: true, value: 900 });
    act(() => notify());
    expect(body).toHaveAttribute('tabindex', '0');
    expect(screen.getByRole('region', { name: 'Run' })).toBe(body);

    Object.defineProperty(content, 'offsetHeight', { configurable: true, value: 200 });
    Object.defineProperty(body, 'clientHeight', { configurable: true, value: 208 });
    act(() => notify());
    expect(body).not.toHaveAttribute('tabindex');
    expect(screen.queryByRole('region')).toBeNull();
  });
});
