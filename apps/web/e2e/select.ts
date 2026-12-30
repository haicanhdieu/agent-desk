import { expect, type Locator } from '@playwright/test';

/** The dropdowns of an Edit pane of Sources (#729): closed, each shows the picked item only. */
export type PaneSelect = 'Repository' | 'Board' | 'Trigger mode';

/** The closed control. Its text is the picked item. */
export const paneSelect = (pane: Locator, label: PaneSelect): Locator =>
  pane.getByRole('button', { name: new RegExp(`^${label}`) });

/** Opens the dropdown, if it is closed, and gives its radio group. */
export async function openSelect(pane: Locator, label: PaneSelect): Promise<Locator> {
  const button = paneSelect(pane, label);
  if ((await button.getAttribute('aria-expanded')) !== 'true') await button.click();
  return pane.getByRole('radiogroup', { name: label, exact: true });
}

export async function closeSelect(pane: Locator, label: PaneSelect): Promise<void> {
  const button = paneSelect(pane, label);
  if ((await button.getAttribute('aria-expanded')) === 'true') await button.click();
  await expect(button).toHaveAttribute('aria-expanded', 'false');
}

/** Picks an item. A click, not a check: the list closes at once, so the radio is gone before a check could read it. */
export async function pickOption(pane: Locator, label: PaneSelect, name: string | RegExp): Promise<void> {
  const list = await openSelect(pane, label);
  await list.getByRole('radio', { name, exact: true }).click();
  await expect(paneSelect(pane, label)).toHaveAttribute('aria-expanded', 'false');
}

/** Whether a trigger mode is offered and can be picked. Leaves the dropdown closed. */
export async function expectMode(
  pane: Locator,
  mode: 'Webhook' | 'Polling' | 'No automatic trigger',
  state: 'enabled' | 'disabled',
) {
  const radio = (await openSelect(pane, 'Trigger mode')).getByRole('radio', { name: mode, exact: true });
  if (state === 'enabled') await expect(radio).toBeEnabled();
  else await expect(radio).toBeDisabled();
  await closeSelect(pane, 'Trigger mode');
}
