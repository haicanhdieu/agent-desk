import { fireEvent, render, screen, within, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { WebhookConfigurationDto } from '@agentdesk/contracts';
import { CopyValue } from './CopyValue';
import { InfoTip } from './InfoTip';
import { WebhookConfigDialog, type WebhookConfigDialogProps } from './WebhookConfigDialog';

const NOW = new Date('2026-12-11T12:00:00.000Z');

const config: WebhookConfigurationDto = {
  url: 'https://desk.example.test/webhooks/github/o1/c1',
  values: [{ label: 'Events to subscribe to', value: 'Issue comments' }],
  steps: [],
  usesSecret: true,
  configured: false,
  configuredAt: null,
  lastEventAt: null,
};

const trello: WebhookConfigurationDto = {
  ...config,
  values: [],
  steps: [
    'Open the Trello API key page and note your key and token.',
    'Send POST https://api.trello.com/1/tokens/<your token>/webhooks/?key=<your key> with callbackURL set to the Webhook URL above.',
  ],
  usesSecret: false,
};

const props = (over: Partial<WebhookConfigDialogProps> = {}): WebhookConfigDialogProps => ({
  open: true,
  provider: 'GitHub',
  config,
  loading: false,
  loadError: false,
  saving: false,
  saveError: false,
  now: NOW,
  onSave: vi.fn(),
  onClose: vi.fn(),
  onRetry: vi.fn(),
  ...over,
});

const secretField = () => screen.getByLabelText('Webhook secret');
const GOOD = 'a-secret-of-16-chars!';

afterEach(() => vi.restoreAllMocks());

describe('WebhookConfigDialog', () => {
  it('BR-3: shows the read-only values with a copy button each, and an editable secret with Generate and Copy', () => {
    render(<WebhookConfigDialog {...props()} />);
    const dialog = screen.getByRole('dialog', { name: 'Configure webhook' });
    expect(
      within(dialog).getByText('Webhooks are set up by hand. Put these values in GitHub, then save your secret here.'),
    ).toBeInTheDocument();
    expect(within(dialog).getByText('Put these in GitHub')).toBeInTheDocument();
    expect(within(dialog).getByText(config.url)).toBeInTheDocument();
    expect(within(dialog).getByText('Issue comments')).toBeInTheDocument();
    expect(within(dialog).getByRole('button', { name: 'Copy Webhook URL' })).toBeInTheDocument();
    expect(within(dialog).getByRole('button', { name: 'Copy Events to subscribe to' })).toBeInTheDocument();
    expect(secretField()).toHaveValue('');
    expect(within(dialog).getByRole('button', { name: 'Generate' })).toBeInTheDocument();
    expect(within(dialog).getByRole('button', { name: 'Copy secret' })).toBeInTheDocument();
    expect(
      within(dialog).getByText('Use the same secret in GitHub. Type your own or generate one.'),
    ).toBeInTheDocument();
  });

  it('renders nothing while closed', () => {
    render(<WebhookConfigDialog {...props({ open: false })} />);
    expect(screen.queryByRole('dialog')).toBeNull();
  });

  it('BR-4: Save sends the typed secret', async () => {
    const onSave = vi.fn();
    render(<WebhookConfigDialog {...props({ onSave })} />);
    await userEvent.type(secretField(), GOOD);
    await userEvent.click(screen.getByRole('button', { name: 'Save' }));
    expect(onSave).toHaveBeenCalledWith(GOOD);
  });

  it.each([
    ['empty', ''],
    ['15 characters', 'a'.repeat(15)],
    ['257 characters', 'a'.repeat(257)],
  ])('BR-5: a %s secret shows the length error and saves nothing', async (_name, secret) => {
    const onSave = vi.fn();
    render(<WebhookConfigDialog {...props({ onSave })} />);
    if (secret) {
      await userEvent.click(secretField());
      await userEvent.paste(secret);
    }
    await userEvent.click(screen.getByRole('button', { name: 'Save' }));
    expect(screen.getByText('The secret must be 16 to 256 characters.')).toBeInTheDocument();
    expect(secretField()).toHaveAttribute('aria-invalid', 'true');
    expect(onSave).not.toHaveBeenCalled();
  });

  it('shows a skeleton while loading, with no secret field and Save off', () => {
    render(<WebhookConfigDialog {...props({ config: undefined, loading: true })} />);
    expect(screen.queryByLabelText('Webhook secret')).toBeNull();
    expect(screen.getByRole('button', { name: 'Save' })).toBeDisabled();
  });

  it('shows the load error with Try again', async () => {
    const onRetry = vi.fn();
    render(<WebhookConfigDialog {...props({ config: undefined, loadError: true, onRetry })} />);
    expect(screen.getByRole('alert')).toHaveTextContent('Could not load the webhook configuration.');
    await userEvent.click(screen.getByRole('button', { name: 'Try again' }));
    expect(onRetry).toHaveBeenCalledTimes(1);
    expect(screen.getByRole('button', { name: 'Save' })).toBeDisabled();
  });

  it('while saving: Save is busy, the secret is read only and the dialog cannot be cancelled', async () => {
    const onClose = vi.fn();
    render(<WebhookConfigDialog {...props({ saving: true, onClose })} />);
    expect(screen.getByRole('button', { name: 'Saving…' })).toBeDisabled();
    expect(secretField()).toHaveAttribute('readonly');
    await userEvent.keyboard('{Escape}');
    expect(onClose).not.toHaveBeenCalled();
  });

  it('a save error shows inside the dialog and keeps what was typed', async () => {
    const { rerender } = render(<WebhookConfigDialog {...props()} />);
    await userEvent.type(secretField(), GOOD);
    rerender(<WebhookConfigDialog {...props({ saveError: true })} />);
    expect(screen.getByRole('alert')).toHaveTextContent('Could not save the webhook configuration. Try again.');
    expect(secretField()).toHaveValue(GOOD);
  });

  it('a saved secret is never shown: the field is empty and a note says one is saved', () => {
    render(
      <WebhookConfigDialog
        {...props({ config: { ...config, configured: true, configuredAt: '2026-12-10T09:00:00.000Z' } })}
      />,
    );
    expect(secretField()).toHaveValue('');
    expect(screen.getByText('A secret is saved. Enter or generate a new one to replace it.')).toBeInTheDocument();
  });

  it('BR-17: shows the last event as information, or that none came', () => {
    const { rerender } = render(<WebhookConfigDialog {...props()} />);
    expect(screen.getByText('No event received yet')).toBeInTheDocument();
    rerender(<WebhookConfigDialog {...props({ config: { ...config, lastEventAt: '2026-12-11T11:00:00.000Z' } })} />);
    expect(screen.getByText(/^Last event: /)).toBeInTheDocument();
    expect(screen.queryByText('No event received yet')).toBeNull();
  });

  it('Generate fills the secret from crypto.getRandomValues, long enough to save', async () => {
    const spy = vi.spyOn(crypto, 'getRandomValues');
    const onSave = vi.fn();
    render(<WebhookConfigDialog {...props({ onSave })} />);
    await userEvent.click(screen.getByRole('button', { name: 'Generate' }));
    expect(spy).toHaveBeenCalledTimes(1);
    const value = (secretField() as HTMLInputElement).value;
    expect(value.length).toBeGreaterThanOrEqual(16);
    await userEvent.click(screen.getByRole('button', { name: 'Save' }));
    expect(onSave).toHaveBeenCalledWith(value);
  });

  it('Copy secret copies the secret and says Copied', async () => {
    const user = userEvent.setup();
    const write = vi.spyOn(navigator.clipboard, 'writeText');
    render(<WebhookConfigDialog {...props()} />);
    await user.type(secretField(), GOOD);
    await user.click(screen.getByRole('button', { name: 'Copy secret' }));
    expect(write).toHaveBeenCalledWith(GOOD);
    expect(await screen.findByText('Copied')).toBeInTheDocument();
  });

  it('BR-19: for a provider without a secret it shows the steps as text, no secret field and Save sends a placeholder', async () => {
    const onClose = vi.fn();
    const onSave = vi.fn();
    render(<WebhookConfigDialog {...props({ provider: 'Trello', config: trello, onClose, onSave })} />);
    expect(screen.queryByLabelText('Webhook secret')).toBeNull();
    expect(screen.getByText(trello.steps[1])).toBeInTheDocument();
    expect(screen.getByText(/never paste them into Agent Desk/)).toBeInTheDocument();
    await userEvent.click(screen.getByRole('button', { name: 'Save' }));
    expect(onSave).toHaveBeenCalledTimes(1);
    const sent = onSave.mock.calls[0]?.[0] as string;
    expect(sent).toHaveLength(32);
    await userEvent.click(screen.getByRole('button', { name: 'Cancel' }));
    expect(onClose).toHaveBeenCalledTimes(1);
  });

  it('a copied secret stops saying Copied once the secret changes', async () => {
    const user = userEvent.setup();
    render(<WebhookConfigDialog {...props()} />);
    await user.type(secretField(), GOOD);
    await user.click(screen.getByRole('button', { name: 'Copy secret' }));
    expect(await screen.findByText('Copied')).toBeInTheDocument();
    await user.click(screen.getByRole('button', { name: 'Generate' }));
    expect(screen.queryByText('Copied')).toBeNull();
  });

  it('Cancel and Escape close it', async () => {
    const onClose = vi.fn();
    render(<WebhookConfigDialog {...props({ onClose })} />);
    await userEvent.click(screen.getByRole('button', { name: 'Cancel' }));
    await userEvent.keyboard('{Escape}');
    expect(onClose).toHaveBeenCalledTimes(2);
  });

  it('the typed secret is cleared when the dialog closes', async () => {
    const { rerender } = render(<WebhookConfigDialog {...props()} />);
    await userEvent.type(secretField(), GOOD);
    rerender(<WebhookConfigDialog {...props({ open: false })} />);
    rerender(<WebhookConfigDialog {...props()} />);
    expect(secretField()).toHaveValue('');
  });
});

describe('CopyValue', () => {
  it('shows the label and value, copies it, and says Copied in a status', async () => {
    const user = userEvent.setup();
    const write = vi.spyOn(navigator.clipboard, 'writeText');
    render(<CopyValue label="Webhook URL" value="https://x.test/hook" />);
    expect(screen.getByText('Webhook URL')).toBeInTheDocument();
    expect(screen.getByText('https://x.test/hook')).toBeInTheDocument();
    await user.click(screen.getByRole('button', { name: 'Copy Webhook URL' }));
    expect(write).toHaveBeenCalledWith('https://x.test/hook');
    expect(await screen.findByRole('status')).toHaveTextContent('Copied');
  });

  it('says to copy by hand when the clipboard refuses', async () => {
    const user = userEvent.setup();
    vi.spyOn(navigator.clipboard, 'writeText').mockRejectedValue(new Error('denied'));
    render(<CopyValue label="Webhook URL" value="https://x.test/hook" />);
    await user.click(screen.getByRole('button', { name: 'Copy Webhook URL' }));
    expect(await screen.findByRole('status')).toHaveTextContent(
      'Could not copy. Select the value and copy it by hand.',
    );
  });

  it('draws the value as text, never markup', () => {
    const { container } = render(<CopyValue label="Events" value="<b>x</b>" />);
    expect(screen.getByText('<b>x</b>')).toBeInTheDocument();
    expect(container.querySelector('b')).toBeNull();
  });
});

describe('InfoTip', () => {
  const tip = () => screen.getByRole('button', { name: 'Why is Webhook off?' });
  const renderTip = () =>
    render(
      <>
        <InfoTip label="Why is Webhook off?">Configure it first.</InfoTip>
        <button type="button">after</button>
      </>,
    );

  it('is a real button that opens on click and shows its text', async () => {
    renderTip();
    expect(screen.queryByText('Configure it first.')).toBeNull();
    await userEvent.click(tip());
    expect(screen.getByRole('status', { name: 'Why is Webhook off?' })).toHaveTextContent('Configure it first.');
    expect(tip()).toHaveAttribute('aria-expanded', 'true');
  });

  it.each([['{Enter}'], [' ']])('opens with the keyboard (%j)', async (key) => {
    renderTip();
    await userEvent.tab();
    await userEvent.keyboard('{Escape}');
    expect(screen.queryByText('Configure it first.')).toBeNull();
    await userEvent.keyboard(key);
    expect(screen.getByText('Configure it first.')).toBeInTheDocument();
  });

  it('opens on focus and closes on blur', async () => {
    renderTip();
    await userEvent.tab();
    expect(screen.getByText('Configure it first.')).toBeInTheDocument();
    await userEvent.tab();
    expect(screen.queryByText('Configure it first.')).toBeNull();
  });

  it('opens on hover and closes when the pointer leaves', async () => {
    renderTip();
    await userEvent.hover(tip());
    expect(screen.getByText('Configure it first.')).toBeInTheDocument();
    await userEvent.unhover(tip());
    await waitFor(() => expect(screen.queryByText('Configure it first.')).toBeNull());
  });

  it('stays open when the pointer leaves the button and reaches the card in time', async () => {
    renderTip();
    await userEvent.hover(tip());
    await userEvent.unhover(tip());
    await userEvent.hover(screen.getByText('Configure it first.'));
    await new Promise((resolve) => setTimeout(resolve, 300));
    expect(screen.getByText('Configure it first.')).toBeInTheDocument();
  });

  it('stays open while focus moves to a link inside it', async () => {
    render(
      <>
        <InfoTip label="Why is Webhook off?">
          <a href="https://docs.example.test/x">Setup guide</a>
        </InfoTip>
        <button type="button">after</button>
      </>,
    );
    await userEvent.tab();
    await userEvent.tab();
    expect(screen.getByRole('link', { name: 'Setup guide' })).toHaveFocus();
    await userEvent.tab();
    expect(screen.queryByRole('link', { name: 'Setup guide' })).toBeNull();
  });

  it('a press on a link inside it does not take focus away first, so the click lands', async () => {
    render(
      <InfoTip label="Why is Webhook off?">
        <a href="https://docs.example.test/x">Setup guide</a>
      </InfoTip>,
    );
    await userEvent.click(tip());
    // Safari does not focus a clicked link, so the default press would blur the button and unmount the card.
    expect(fireEvent.mouseDown(screen.getByRole('link', { name: 'Setup guide' }))).toBe(false);
  });

  it('Escape closes it and keeps focus on the button', async () => {
    renderTip();
    await userEvent.click(tip());
    await userEvent.keyboard('{Escape}');
    expect(screen.queryByText('Configure it first.')).toBeNull();
    expect(tip()).toHaveFocus();
  });
});
