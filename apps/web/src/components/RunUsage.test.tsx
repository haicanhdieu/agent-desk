import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { fireEvent, render, screen, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { describe, expect, it, vi } from 'vitest';
import { runDetails } from '@/mocks';
import { RunSidePanel } from '@/screens/RunSidePanel';
import { hostileModelName, longModelName, runUsageViews } from '@/mocks/runUsage';
import type { RunUsageView } from '@/mocks/types';
import { RunUsage } from './RunUsage';

const ESTIMATE = 'Estimate at public API rates, whatever credential the run used.';
const FIXED = 'Costs are fixed when recorded, so later price changes do not change them.';
const BILL = 'Your provider bill may differ.';
const PARTIAL = 'Some usage is missing or had no price when recorded, so tokens or cost may be low.';

function renderUsage(usage: RunUsageView, props: { initialOpen?: boolean; initialModelsOpen?: boolean } = {}) {
  return render(<RunUsage usage={usage} {...props} />);
}
const row = (term: string) => {
  const dt = screen.getByText(term, { selector: 'dt' });
  return dt.nextElementSibling as HTMLElement;
};
const noteText = async () => {
  await userEvent.setup().hover(screen.getByRole('button', { name: 'About estimated cost' }));
  return screen.getByRole('tooltip').textContent ?? '';
};

/** The Usage section's body: the element its toggle controls. */
const usageBody = (): HTMLElement =>
  document.getElementById(
    screen.getByRole('button', { name: /^(Hide|Show) Usage$/ }).getAttribute('aria-controls') ?? '',
  ) as HTMLElement;

describe('RunUsage', () => {
  it('SingleModel: split rows, total and one model row', () => {
    renderUsage(runUsageViews.SingleModel);
    expect(screen.getByText('Total tokens', { selector: 'dt' })).toHaveTextContent('all tokens processed');
    expect(row('Total tokens')).toHaveTextContent('48,213');
    expect(row('Input (uncached)')).toHaveTextContent('6,120');
    expect(row('Cache read')).toHaveTextContent('38,400');
    expect(row('Cache write')).toHaveTextContent('2,100');
    expect(row('Output')).toHaveTextContent('1,593');
    expect(row('Est. cost')).toHaveTextContent('~$0.42');
    expect(screen.queryByText('of which reasoning')).toBeNull();
    expect(screen.getAllByRole('row')).toHaveLength(2);
  });

  it('shows the info icon immediately after the Est. cost label', () => {
    renderUsage(runUsageViews.SingleModel);
    const label = screen.getByText('Est. cost', { selector: 'dt' });
    const icon = label.querySelector('svg');
    expect(icon).not.toBeNull();
    expect(icon?.querySelector('circle')).toHaveAttribute('cx', '12');
    expect(icon?.querySelector('circle')).toHaveAttribute('cy', '12');
    expect(icon?.querySelector('circle')).toHaveAttribute('r', '9');
    expect(icon?.querySelector('path')).toHaveAttribute('d', 'M12 11v5M12 8h.01');
    const trigger = label.lastElementChild;
    expect(trigger).toHaveAttribute('aria-label', 'About estimated cost');
    expect(trigger?.querySelector('svg')).toBe(icon);
  });

  it('hovering the info icon reveals the complete cost explanation in a tooltip', async () => {
    const user = userEvent.setup();
    renderUsage(runUsageViews.SinglePriceDate);
    expect(screen.queryByRole('tooltip')).toBeNull();

    const label = screen.getByText('Est. cost', { selector: 'dt' });
    const icon = label.querySelector('svg');
    if (!(icon instanceof SVGElement)) throw new Error('the Est. cost label has no info icon');
    await user.hover(icon);

    const tooltip = await screen.findByRole('tooltip');
    expect(tooltip.textContent).toBe(`${ESTIMATE} ${FIXED} Prices as of 21 Nov 2026. ${BILL}`);
  });

  it('keyboard focus on the info trigger reveals the tooltip and associates it with the trigger', async () => {
    const user = userEvent.setup();
    renderUsage(runUsageViews.SinglePriceDate);
    expect(screen.queryByRole('tooltip')).toBeNull();

    await user.tab();
    await user.tab();

    const trigger = screen.getByRole('button', { name: 'About estimated cost' });
    expect(trigger).toHaveFocus();
    const tooltip = await screen.findByRole('tooltip');
    expect(trigger).toHaveAttribute('aria-describedby', tooltip.id);
    expect(tooltip.textContent).toBe(`${ESTIMATE} ${FIXED} Prices as of 21 Nov 2026. ${BILL}`);
  });

  it('moving keyboard focus away from the info trigger hides the tooltip', async () => {
    const user = userEvent.setup();
    renderUsage(runUsageViews.SinglePriceDate);
    await user.tab();
    await user.tab();
    expect(screen.getByRole('tooltip')).toBeInTheDocument();

    await user.tab();

    expect(screen.queryByRole('tooltip')).toBeNull();
  });

  it('moving the pointer out of the cost label hides the tooltip', async () => {
    const user = userEvent.setup();
    renderUsage(runUsageViews.SinglePriceDate);
    await user.hover(screen.getByRole('button', { name: 'About estimated cost' }));
    expect(screen.getByRole('tooltip')).toBeInTheDocument();

    await user.unhover(screen.getByRole('button', { name: 'About estimated cost' }));

    expect(screen.queryByRole('tooltip')).toBeNull();
  });

  it('moving the pointer from the info icon into the tooltip keeps it open', async () => {
    const user = userEvent.setup();
    renderUsage(runUsageViews.SinglePriceDate);
    await user.hover(screen.getByRole('button', { name: 'About estimated cost' }));

    const icon = screen.getByRole('button', { name: 'About estimated cost' });
    const tooltip = screen.getByRole('tooltip');
    // user-event sends no relatedTarget, so React would read a move into the tooltip as leaving the page; send it as a browser does.
    fireEvent.mouseOut(icon, { relatedTarget: tooltip });
    fireEvent.mouseOver(tooltip, { relatedTarget: icon });

    expect(screen.getByRole('tooltip')).toBeInTheDocument();
  });

  describe('touch', () => {
    const trigger = () => screen.getByRole('button', { name: 'About estimated cost' });

    it('a cancelled touch (a scroll fires no click) does not stop a later keyboard focus from opening the tooltip', async () => {
      const user = userEvent.setup();
      renderUsage(runUsageViews.SinglePriceDate);
      fireEvent.pointerDown(trigger(), { pointerType: 'touch' });
      fireEvent.pointerCancel(trigger(), { pointerType: 'touch' });
      await user.keyboard('{Escape}');
      expect(screen.queryByRole('tooltip')).toBeNull();

      await user.tab();
      await user.tab();

      expect(screen.getByRole('tooltip')).toBeInTheDocument();
    });

    it('tapping the info trigger shows the tooltip and tapping it again hides it', async () => {
      const user = userEvent.setup();
      renderUsage(runUsageViews.SinglePriceDate);

      await user.pointer({ keys: '[TouchA]', target: trigger() });
      expect(screen.getByRole('tooltip')).toBeInTheDocument();

      await user.pointer({ keys: '[TouchA]', target: trigger() });
      expect(screen.queryByRole('tooltip')).toBeNull();
    });

    it('a mouse leave after the tap, as when the page scrolls under a resting pointer, keeps the tooltip open', async () => {
      const user = userEvent.setup();
      renderUsage(runUsageViews.SinglePriceDate);
      await user.pointer({ keys: '[TouchA]', target: trigger() });

      fireEvent.mouseLeave(screen.getByText('Est. cost', { selector: 'dt' }));

      expect(screen.getByRole('tooltip')).toBeInTheDocument();
    });

    it.each([
      ['mouse enter', (label: HTMLElement) => fireEvent.mouseEnter(label)],
      // The tap already focused the trigger, so send the focus event itself.
      ['focus', () => fireEvent.focus(trigger())],
    ])('a %s after the tap does not let a later mouse leave close the tooltip', async (_way, reach) => {
      const user = userEvent.setup();
      renderUsage(runUsageViews.SinglePriceDate);
      await user.pointer({ keys: '[TouchA]', target: trigger() });
      const label = screen.getByText('Est. cost', { selector: 'dt' });

      reach(label);
      fireEvent.mouseLeave(label);

      expect(screen.getByRole('tooltip')).toBeInTheDocument();
    });

    it.each([
      [
        'an outside tap',
        (user: ReturnType<typeof userEvent.setup>) =>
          user.pointer({ keys: '[TouchA]', target: screen.getByText('Total tokens', { selector: 'dt' }) }),
      ],
      ['Escape', (user: ReturnType<typeof userEvent.setup>) => user.keyboard('{Escape}')],
      ['blur', (user: ReturnType<typeof userEvent.setup>) => user.tab()],
    ])('a tap-opened tooltip that stayed open through a mouse leave still closes on %s', async (_way, close) => {
      const user = userEvent.setup();
      renderUsage(runUsageViews.SinglePriceDate);
      await user.pointer({ keys: '[TouchA]', target: trigger() });
      fireEvent.mouseLeave(screen.getByText('Est. cost', { selector: 'dt' }));
      expect(screen.getByRole('tooltip')).toBeInTheDocument();

      await close(user);

      expect(screen.queryByRole('tooltip')).toBeNull();
    });

    it('tapping outside the tooltip closes it', async () => {
      const user = userEvent.setup();
      renderUsage(runUsageViews.SinglePriceDate);
      await user.pointer({ keys: '[TouchA]', target: trigger() });
      expect(screen.getByRole('tooltip')).toBeInTheDocument();

      await user.pointer({ keys: '[TouchA]', target: screen.getByText('Total tokens', { selector: 'dt' }) });

      expect(screen.queryByRole('tooltip')).toBeNull();
    });

    it('pressing Escape dismisses the tooltip', async () => {
      const user = userEvent.setup();
      renderUsage(runUsageViews.SinglePriceDate);
      await user.pointer({ keys: '[TouchA]', target: trigger() });
      expect(screen.getByRole('tooltip')).toBeInTheDocument();

      await user.keyboard('{Escape}');

      expect(screen.queryByRole('tooltip')).toBeNull();
    });

    it('Escape that closes the tooltip does not reach a drawer or dialog around the panel', async () => {
      const user = userEvent.setup();
      const outer = vi.fn();
      document.addEventListener('keydown', outer);
      try {
        renderUsage(runUsageViews.SinglePriceDate);
        await user.pointer({ keys: '[TouchA]', target: trigger() });

        await user.keyboard('{Escape}');
        expect(screen.queryByRole('tooltip')).toBeNull();
        expect(outer).not.toHaveBeenCalled();

        await user.keyboard('{Escape}');
        expect(outer).toHaveBeenCalledTimes(1);
      } finally {
        document.removeEventListener('keydown', outer);
      }
    });
  });

  describe('tooltip placement (layout is CSS; jsdom cannot measure it)', () => {
    const css = readFileSync(resolve(__dirname, 'RunUsage.module.css'), 'utf8');
    const rule = (selector: string) => {
      const m = css.match(new RegExp(`(?:^|\\})\\s*${selector.replace('.', '\\.')}\\s*\\{([^}]*)\\}`));
      return m?.[1] ?? '';
    };

    it('gives the info trigger a touch target of at least 24px', () => {
      const info = rule('.info');
      expect(info).toMatch(/min-width:\s*24px/);
      expect(info).toMatch(/min-height:\s*24px/);
    });

    it('sizes the tooltip by the Usage panel width, not the viewport, so a narrow panel never clips it', () => {
      expect(rule('.split')).toMatch(/container-type:\s*inline-size/);
      const tooltip = rule('.tooltip');
      expect(tooltip).toMatch(/width:\s*min\(\s*280px\s*,\s*100cqw\s*\)/);
      expect(tooltip).toMatch(/max-width:\s*100cqw/);
      expect(tooltip).not.toMatch(/vw/);
    });

    it('bridges the gap between the label and the tooltip so the pointer can cross into it', () => {
      expect(rule('.tooltip')).toMatch(/top:\s*calc\(100%\s*\+\s*6px\)/);
      const bridge = rule('.tooltip::before');
      expect(bridge).toMatch(/content:\s*''/);
      expect(bridge).toMatch(/position:\s*absolute/);
      expect(bridge).toMatch(/bottom:\s*100%/);
      expect(bridge).toMatch(/height:\s*6px/);
    });

    it('lets the tooltip wrap long words instead of overflowing the panel', () => {
      expect(rule('.tooltip')).toMatch(/overflow-wrap:\s*(anywhere|break-word)/);
    });
  });

  it('MultiModel: lists each model with tokens and cost', () => {
    renderUsage(runUsageViews.MultiModel);
    expect(row('Total tokens')).toHaveTextContent('58,087');
    const table = screen.getByRole('table', { name: 'Usage by model' });
    expect(within(table).getByRole('rowheader', { name: 'model-a' })).toBeInTheDocument();
    expect(within(table).getByRole('rowheader', { name: 'model-b' })).toBeInTheDocument();
    expect(within(table).getByText('9,874')).toBeInTheDocument();
    expect(within(table).getByText('~$0.03')).toBeInTheDocument();
  });

  it('does not render the cost explanation below the totals while the tooltip is closed', () => {
    renderUsage(runUsageViews.SinglePriceDate);
    expect(screen.queryByText(new RegExp(ESTIMATE))).toBeNull();
    expect(screen.queryByText(BILL, { exact: false })).toBeNull();
  });

  it('the note appears once with the exact order and the bill sentence last', async () => {
    renderUsage(runUsageViews.SinglePriceDate);
    expect(await noteText()).toBe(`${ESTIMATE} ${FIXED} Prices as of 21 Nov 2026. ${BILL}`);
  });

  it('the price date comes from the data, not from a fixed date, and keeps its place in the sentence order', async () => {
    renderUsage({ ...runUsageViews.SinglePriceDate, priceDate: '1 Dec 2026' });
    const text = await noteText();
    expect(text).toBe(`${ESTIMATE} ${FIXED} Prices as of 1 Dec 2026. ${BILL}`);
    expect(text).not.toContain('21 Nov 2026');
  });

  it('PriceDateRange: the date sentence names both dates', async () => {
    renderUsage(runUsageViews.PriceDateRange);
    expect(await noteText()).toContain('Prices as of 18 Nov 2026 to 21 Nov 2026.');
  });

  it('without a price date there is no date sentence', async () => {
    const view = runUsageViews.SingleModel;
    renderUsage({ ...view, priceDate: undefined });
    expect(screen.queryByText(/Prices as of/)).toBeNull();
    expect(await noteText()).toBe(`${ESTIMATE} ${FIXED} ${BILL}`);
  });

  it('Partial: at least before the cost and the partial note', () => {
    renderUsage(runUsageViews.Partial);
    expect(row('Est. cost')).toHaveTextContent('at least ~$42.89');
    expect(screen.getByText(PARTIAL)).toBeInTheDocument();
  });

  it('Partial: the partial warning stays visible beside the totals, outside the tooltip, with the tooltip open or closed', async () => {
    renderUsage(runUsageViews.Partial);
    expect(screen.getByText(PARTIAL)).toBeVisible();

    const tip = await noteText();

    const warning = screen.getByText(PARTIAL);
    expect(warning).toBeVisible();
    expect(screen.getByRole('tooltip')).not.toContainElement(warning);
    expect(tip).not.toContain(PARTIAL);
  });

  it('a run without partial has no partial note', () => {
    renderUsage(runUsageViews.SingleModel);
    expect(screen.queryByText(PARTIAL)).toBeNull();
  });

  it('UnpricedModel: the unpriced cost is a dash with a title', () => {
    renderUsage(runUsageViews.UnpricedModel);
    const dash = within(screen.getByRole('table')).getByTitle('No price when this was recorded');
    expect(dash).toHaveTextContent('—');
    expect(screen.getByText(PARTIAL)).toBeInTheDocument();
  });

  it('WithReasoning: shows the of-which-reasoning line', () => {
    renderUsage(runUsageViews.WithReasoning);
    expect(screen.getByText('of which reasoning').parentElement).toHaveTextContent('640');
  });

  it('NoUsage: one toggle hides and shows the plain sentence', async () => {
    const user = userEvent.setup();
    renderUsage(runUsageViews.NoUsage);
    expect(screen.getByText('Usage')).toBeInTheDocument();
    const sentence = screen.getByText('No usage data for this run.');
    expect(sentence).toBeVisible();
    await user.click(screen.getByRole('button', { name: 'Hide Usage' }));
    expect(sentence).not.toBeVisible();
    await user.click(screen.getByRole('button', { name: 'Show Usage' }));
    expect(sentence).toBeVisible();
  });

  it('Zero: shows 0 rows and ~$0.00 with the dated note', async () => {
    renderUsage(runUsageViews.Zero);
    expect(row('Total tokens')).toHaveTextContent(/^0/);
    expect(row('Output')).toHaveTextContent('0');
    expect(row('Est. cost')).toHaveTextContent('~$0.00');
    expect(await noteText()).toContain('Prices as of 21 Nov 2026.');
  });

  describe.each(Object.entries(runUsageViews))('state %s', (_name, view: RunUsageView) => {
    it('renders the existing usage layout, and the tooltip trigger only when there is usage', () => {
      renderUsage(view);
      if (view.state === 'none') {
        expect(screen.getByText('No usage data for this run.')).toBeInTheDocument();
        expect(screen.queryByRole('button', { name: 'About estimated cost' })).toBeNull();
        return;
      }
      expect(row('Total tokens')).toHaveTextContent(view.total);
      expect(row('Est. cost')).toHaveTextContent(`${view.atLeast ? 'at least ' : ''}${view.cost}`);
      expect(screen.getByRole('button', { name: 'About estimated cost' })).toBeInTheDocument();
      expect(screen.queryByRole('tooltip')).toBeNull();
      expect(screen.queryByText(PARTIAL) !== null).toBe(view.partial === true);
      expect(screen.queryByText(new RegExp(ESTIMATE))).toBeNull();
    });
  });

  it('LongModelName: the name is truncated with a title', () => {
    expect(longModelName).toHaveLength(128);
    renderUsage(runUsageViews.LongModelName);
    expect(screen.getByRole('rowheader')).toHaveAttribute('title', longModelName);
  });

  it('HostileModelName: renders as text, never as an element', () => {
    const { container } = renderUsage(runUsageViews.HostileModelName);
    expect(container.querySelector('img')).toBeNull();
    const header = screen.getByRole('rowheader');
    expect(header).toHaveTextContent(hostileModelName);
    expect(header).toHaveAttribute('title', hostileModelName);
  });

  it('table has a caption, column headers and row headers', () => {
    renderUsage(runUsageViews.MultiModel);
    const table = screen.getByRole('table', { name: 'Usage by model' });
    expect(
      within(table)
        .getAllByRole('columnheader')
        .map((h) => h.textContent),
    ).toEqual(['Model', 'Tokens', 'Est. cost']);
    expect(within(table).getAllByRole('rowheader')).toHaveLength(2);
  });

  it('Collapsed: Hide leaves the header, Show brings the body back, a remount starts open', async () => {
    const user = userEvent.setup();
    const { unmount } = renderUsage(runUsageViews.Collapsed);
    const button = screen.getByRole('button', { name: 'Hide Usage' });
    expect(button).toHaveAttribute('aria-expanded', 'true');
    const regionId = button.getAttribute('aria-controls') ?? '';
    await user.click(button);
    const show = screen.getByRole('button', { name: 'Show Usage' });
    expect(show).toHaveAttribute('aria-expanded', 'false');
    expect(show).toHaveAttribute('aria-controls', regionId);
    expect(document.getElementById(regionId)).not.toBeVisible();
    expect(screen.getByText('Usage')).toBeVisible();
    await user.click(show);
    expect(document.getElementById(regionId)).toBeVisible();
    expect(screen.getByText('Total tokens', { selector: 'dt' })).toBeVisible();
    await user.click(screen.getByRole('button', { name: 'Hide Usage' }));
    unmount();
    renderUsage(runUsageViews.Collapsed);
    expect(usageBody()).toBeVisible();
  });

  it('initialOpen false starts collapsed', () => {
    renderUsage(runUsageViews.Collapsed, { initialOpen: false });
    expect(screen.getByRole('button', { name: 'Show Usage' })).toHaveAttribute('aria-expanded', 'false');
    expect(usageBody()).not.toBeVisible();
  });

  it('ModelsCollapsed: Hide on Models hides only the table', async () => {
    const user = userEvent.setup();
    renderUsage(runUsageViews.ModelsCollapsed);
    const models = screen.getByRole('button', { name: 'Hide Models' });
    const table = screen.getByRole('table', { name: 'Usage by model' });
    expect(models).toHaveAttribute('aria-controls', table.id);
    await user.click(models);
    expect(screen.queryByRole('table')).toBeNull();
    expect(screen.getByRole('button', { name: 'Show Models' })).toHaveAttribute('aria-expanded', 'false');
    expect(row('Total tokens')).toBeVisible();
    expect(row('Est. cost')).toBeVisible();
    expect(await noteText()).toContain(BILL);
  });

  it('in the section body the cost tooltip follows the pointer and keyboard focus', async () => {
    const user = userEvent.setup();
    renderUsage(runUsageViews.SinglePriceDate);
    const body = usageBody();
    const label = within(body).getByText('Est. cost', { selector: 'dt' });

    fireEvent.mouseEnter(label);
    expect(within(body).getByRole('tooltip')).toHaveTextContent(BILL);
    fireEvent.mouseLeave(label);
    expect(screen.queryByRole('tooltip')).toBeNull();

    await user.tab();
    await user.tab();
    expect(within(body).getByRole('button', { name: 'About estimated cost' })).toHaveFocus();
    expect(within(body).getByRole('tooltip')).toBeInTheDocument();
    await user.tab();
    expect(screen.queryByRole('tooltip')).toBeNull();
  });

  it.each(['click', 'pointerCancel'] as const)(
    'in the section body a touch that ends in %s leaves the tooltip working for the pointer',
    (end) => {
      renderUsage(runUsageViews.SinglePriceDate);
      const label = screen.getByText('Est. cost', { selector: 'dt' });
      const trigger = screen.getByRole('button', { name: 'About estimated cost' });
      // jsdom has no PointerEvent, so fireEvent would drop pointerType.
      const touch = () => {
        const down = new MouseEvent('pointerdown', { bubbles: true });
        Object.defineProperty(down, 'pointerType', { value: 'touch' });
        fireEvent(trigger, down);
      };

      touch();
      // A leave during the touch, as a scroll can send on a slow tap or long press, keeps it open.
      fireEvent.mouseLeave(label);
      expect(screen.getByRole('tooltip')).toBeInTheDocument();

      // A second touch closes it, and the mouse events a browser emulates for that touch must not reopen it.
      touch();
      fireEvent.mouseEnter(label);
      expect(screen.queryByRole('tooltip')).toBeNull();

      fireEvent[end](trigger);
      fireEvent.mouseEnter(label);
      expect(screen.getByRole('tooltip')).toBeInTheDocument();
    },
  );

  it('the Models choice is kept while the Usage section is collapsed and expanded again', async () => {
    const user = userEvent.setup();
    renderUsage(runUsageViews.MultiModel);
    const section = screen.getByRole('button', { name: 'Hide Usage' });
    const models = screen.getByRole('button', { name: 'Hide Models' });

    await user.click(models);
    expect(screen.queryByRole('table')).toBeNull();
    await user.click(section);
    await user.click(section);

    expect(models).toHaveAttribute('aria-expanded', 'false');
    expect(screen.queryByRole('table')).toBeNull();
    await user.click(models);
    expect(screen.getByRole('table', { name: 'Usage by model' })).toBeVisible();
  });

  it('initialModelsOpen false starts with the table hidden', () => {
    renderUsage(runUsageViews.ModelsCollapsed, { initialModelsOpen: false });
    expect(screen.queryByRole('table')).toBeNull();
    expect(row('Total tokens')).toBeVisible();
  });
});

describe('RunSidePanel placement', () => {
  const data = { ...runDetails.RunSucceeded, usage: runUsageViews.SingleModel };
  it('renders the Usage section directly before the chain', () => {
    render(<RunSidePanel data={data} />);
    const usage = usageBody().closest('section') as HTMLElement;
    expect(usage.nextElementSibling).toHaveTextContent('Chain on this ticket');
  });
  it('passes the collapsed flags through', () => {
    render(<RunSidePanel data={{ ...data, usageCollapsed: true }} />);
    const usage = screen.getByText('Usage').closest('section') as HTMLElement;
    expect(within(usage).getByRole('button', { name: 'Show Usage' })).toHaveAttribute('aria-expanded', 'false');
    expect(usageBody()).not.toBeVisible();
  });
  it('renders no Usage section when the run has none', () => {
    render(<RunSidePanel data={{ ...runDetails.RunSucceeded, usage: undefined }} />);
    expect(screen.queryByText('Usage')).toBeNull();
  });
});
