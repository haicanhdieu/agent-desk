import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { act, render, screen, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { Section } from '@/components';
import { runDetails } from '@/mocks';
import type { RunDetailData } from '@/mocks';
import { RunSidePanel } from './RunSidePanel';

const fixtures: [string, RunDetailData][] = [
  ['running', runDetails.RunRunning],
  ['idle', runDetails.RunIdle],
  ['succeeded', runDetails.RunSucceeded],
  ['no usage', { ...runDetails.RunSucceeded, usage: { state: 'none' } }],
  ['prompt not recorded', { ...runDetails.RunSucceeded, finalPrompt: null }],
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
      const [toggle] = within(section).getAllByRole('button', { name: /^(Hide|Show)$/ });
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

  it('makes a section body keyboard scrollable only while its content is taller than the limit', () => {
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
    const body = screen.getByRole('region', { name: 'Run' });
    const content = body.firstElementChild as HTMLElement;
    expect(body).not.toHaveAttribute('tabindex');

    Object.defineProperty(body, 'clientHeight', { configurable: true, value: 360 });
    Object.defineProperty(content, 'offsetHeight', { configurable: true, value: 900 });
    act(() => notify());
    expect(body).toHaveAttribute('tabindex', '0');

    Object.defineProperty(content, 'offsetHeight', { configurable: true, value: 200 });
    Object.defineProperty(body, 'clientHeight', { configurable: true, value: 208 });
    act(() => notify());
    expect(body).not.toHaveAttribute('tabindex');
  });
});
