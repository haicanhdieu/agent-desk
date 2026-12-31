import { fireEvent, render, screen } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import type { ReactNode } from 'react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { setViewportWidth } from '@/test/fakeMatchMedia';
import { CardSelect } from './CardSelect';

const SCREEN_HEIGHT = 844;
const LIST_HEIGHT = 348;

/** jsdom has no layout: the closed control sits at `top`, 48px tall, and the open list is `LIST_HEIGHT` tall. */
async function openAt(top: number, width = 390, header?: ReactNode) {
  setViewportWidth(width);
  vi.spyOn(window, 'innerHeight', 'get').mockReturnValue(SCREEN_HEIGHT);
  vi.spyOn(HTMLElement.prototype, 'offsetHeight', 'get').mockReturnValue(LIST_HEIGHT);
  vi.spyOn(Element.prototype, 'getBoundingClientRect').mockReturnValue(new DOMRect(16, top, 358, 48));
  render(
    <CardSelect
      label="Trigger mode"
      value="a"
      options={[{ value: 'a', title: 'A' }]}
      header={header}
      onChange={() => {}}
    />,
  );
  await userEvent.setup().click(screen.getByRole('button', { name: /Trigger mode/ }));
  return screen.getByRole('dialog', { name: 'Trigger mode' });
}

describe('CardSelect on a phone', () => {
  afterEach(() => vi.restoreAllMocks());

  it('opens the list above the control when it does not fit below', async () => {
    const list = await openAt(498);

    expect(list.style.bottom).toBe('350px');
    expect(list.style.maxHeight).toBe('478px');
  });

  it('keeps the list below the control, no taller than the room there', async () => {
    const list = await openAt(100);

    expect(list.style.bottom).toBe('');
    expect(list.style.maxHeight).toBe('680px');
  });

  it('scrolls the picked card into the capped list, so none of it stays cut off', async () => {
    const scrolled: { maxHeight: string; text: string | null; options: unknown }[] = [];
    vi.spyOn(Element.prototype, 'scrollIntoView').mockImplementation(function (this: Element, options) {
      const list = this.closest<HTMLElement>('[role="dialog"]');
      scrolled.push({ maxHeight: list?.style.maxHeight ?? '', text: this.textContent, options });
    });

    await openAt(100);

    expect(scrolled).toEqual([{ maxHeight: '680px', text: 'A', options: { block: 'nearest' } }]);
  });

  it('keeps the height of a list with a search box above the control, so filtering leaves its top still', async () => {
    const list = await openAt(498, 390, <input aria-label="Search" />);

    expect(list.style.bottom).toBe('350px');
    expect(list.style.minHeight).toBe('348px');
  });

  it('sets no height floor on a list without a search box', async () => {
    const list = await openAt(498);

    expect(list.style.minHeight).toBe('');
  });

  for (const [name, event] of [
    ['the screen is resized', () => fireEvent(window, new Event('resize'))],
    ['something around it scrolls', () => fireEvent.scroll(document)],
  ] as const) {
    it(`places the open list again when ${name}`, async () => {
      const list = await openAt(498);
      vi.spyOn(Element.prototype, 'getBoundingClientRect').mockReturnValue(new DOMRect(16, 100, 358, 48));

      event();

      expect(list.style.bottom).toBe('');
      expect(list.style.maxHeight).toBe('680px');
    });
  }

  it('leaves the list where it is when its own cards scroll', async () => {
    const list = await openAt(498);
    vi.spyOn(Element.prototype, 'getBoundingClientRect').mockReturnValue(new DOMRect(16, 100, 358, 48));

    fireEvent.scroll(screen.getByRole('radiogroup'));

    expect(list.style.bottom).toBe('350px');
  });

  it('leaves the placement to the stylesheet above phone width', async () => {
    const list = await openAt(498, 1440);

    expect(list.style.bottom).toBe('');
    expect(list.style.maxHeight).toBe('');
  });
});
