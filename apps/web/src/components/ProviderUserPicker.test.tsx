import { render, screen } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { PICKER_ROWS } from './MemberPicker';
import { ProviderUserPicker, type ProviderUserOption, type ProviderUserPickerProps } from './ProviderUserPicker';

// jsdom has no layout: give the scroll container a fixed 8-row viewport so the virtualizer measures it.
const ROW = 36;
const stubbed = ['clientHeight', 'clientWidth'] as const;
const originals = new Map<string, PropertyDescriptor | undefined>();
beforeEach(() => {
  for (const key of stubbed) {
    originals.set(key, Object.getOwnPropertyDescriptor(HTMLElement.prototype, key));
    Object.defineProperty(HTMLElement.prototype, key, {
      configurable: true,
      value: key === 'clientHeight' ? PICKER_ROWS * ROW : 300,
    });
  }
});
afterEach(() => {
  vi.restoreAllMocks();
  for (const key of stubbed) {
    const was = originals.get(key);
    if (was) Object.defineProperty(HTMLElement.prototype, key, was);
    else Reflect.deleteProperty(HTMLElement.prototype, key);
  }
});

const kim: ProviderUserOption = { providerUserId: '4120938', login: 'kim-hale', displayName: 'Kim Hale' };
const jordan: ProviderUserOption = { providerUserId: '5530121', login: 'jordan-wu', displayName: 'Jordan Wu' };
const bot: ProviderUserOption = {
  providerUserId: '49699333',
  login: 'dependabot',
  displayName: 'Dependabot',
  unmappableReason: 'Bot account',
};
const many: ProviderUserOption[] = Array.from({ length: 50 }, (_, i) => ({
  providerUserId: String(1000 + i),
  login: `user-${i}`,
  displayName: `User ${i}`,
}));

function setup(over: Partial<ProviderUserPickerProps> = {}) {
  const handlers = { onQueryChange: vi.fn(), onPick: vi.fn() };
  const props: ProviderUserPickerProps = {
    provider: 'GitHub',
    query: '',
    options: [kim, jordan],
    state: { kind: 'idle' },
    picked: null,
    ...handlers,
    ...over,
  };
  return { ...handlers, ...render(<ProviderUserPicker {...props} />) };
}

describe('ProviderUserPicker', () => {
  it('names the provider in its placeholder and list', async () => {
    const user = userEvent.setup();
    setup();
    const box = screen.getByRole('combobox');
    expect(box).toHaveAttribute('placeholder', 'Search GitHub users');
    await user.click(box);
    expect(screen.getByRole('listbox', { name: 'GitHub users' })).toBeInTheDocument();
  });

  it('shows the login, the name and the stable id of each option', async () => {
    const user = userEvent.setup();
    setup();
    await user.click(screen.getByRole('combobox'));
    const [first] = screen.getAllByRole('option');
    expect(first).toHaveTextContent('@kim-hale');
    expect(first).toHaveTextContent('Kim Hale');
    expect(first).toHaveTextContent('id 4120938');
  });

  it('moves with the arrow keys, names the active option, picks with Enter and closes with Escape', async () => {
    const user = userEvent.setup();
    const { onPick } = setup();
    const box = screen.getByRole('combobox');
    await user.click(box);
    await user.keyboard('{ArrowDown}{ArrowDown}');
    expect(document.getElementById(box.getAttribute('aria-activedescendant') ?? '')).toHaveTextContent('@jordan-wu');
    await user.keyboard('{Enter}');
    expect(onPick).toHaveBeenCalledWith(jordan);
    await user.click(box);
    expect(screen.getByRole('listbox')).toBeInTheDocument();
    await user.keyboard('{Escape}');
    expect(screen.queryByRole('listbox')).not.toBeInTheDocument();
  });

  it('shows 8 rows of a list of 50 and keeps the rest out of the page', async () => {
    const user = userEvent.setup();
    setup({ options: many });
    await user.click(screen.getByRole('combobox'));
    const rows = screen.getAllByRole('option').length;
    expect(rows).toBeGreaterThanOrEqual(PICKER_ROWS);
    expect(rows).toBeLessThan(50);
  });

  it('shows an unmappable option disabled, with the reason as text, and never picks it', async () => {
    const user = userEvent.setup();
    const { onPick } = setup({ options: [bot, kim] });
    await user.click(screen.getByRole('combobox'));
    const [first] = screen.getAllByRole('option');
    expect(first).toHaveAttribute('aria-disabled', 'true');
    expect(first).toHaveTextContent('Bot account');
    await user.click(first as HTMLElement);
    expect(onPick).not.toHaveBeenCalled();
  });

  it('says what no match means and offers the typed fallback in words', async () => {
    const user = userEvent.setup();
    setup({ options: [], query: 'zzq' });
    await user.click(screen.getByRole('combobox'));
    expect(screen.getByText('No GitHub users match “zzq”. You can enter a login or id instead.')).toBeInTheDocument();
  });

  it('shows the chosen user as text', () => {
    setup({ picked: kim });
    expect(screen.getByRole('combobox')).toHaveValue('@kim-hale');
  });

  it('can be read only', () => {
    setup({ readOnly: true });
    expect(screen.getByRole('combobox')).toHaveAttribute('readonly');
  });
});
