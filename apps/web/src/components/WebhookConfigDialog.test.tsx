import { fireEvent, render, screen, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { WebhookConfigurationDto } from '@agentdesk/contracts';
import { CopyValue } from './CopyValue';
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

  it('shows the Webhook URL once when the API also lists it first in values', () => {
    const withUrlValue: WebhookConfigurationDto = {
      ...config,
      values: [{ label: 'Webhook URL', value: config.url }, ...config.values],
    };
    render(<WebhookConfigDialog {...props({ config: withUrlValue })} />);
    const dialog = screen.getByRole('dialog', { name: 'Configure webhook' });
    expect(within(dialog).getAllByText('Webhook URL')).toHaveLength(1);
    expect(within(dialog).getAllByText(config.url)).toHaveLength(1);
    expect(within(dialog).getAllByRole('button', { name: 'Copy Webhook URL' })).toHaveLength(1);
    expect(within(dialog).getByText('Issue comments')).toBeInTheDocument();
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

describe('WebhookConfigDialog provider-issued secret', () => {
  const issuedConfig: WebhookConfigurationDto = {
    ...config,
    values: [],
    issuedSecret: {
      label: 'Signing token',
      help: 'The token you generated in GitLab. It starts with whsec_.',
      pattern: '^whsec_[A-Za-z0-9+/]+={0,2}$',
      invalid: 'This is not a GitLab signing token. Paste the token GitLab generated; it starts with whsec_.',
    },
  };
  const iprops = (over: Partial<WebhookConfigDialogProps> = {}) =>
    props({ provider: 'GitLab', config: issuedConfig, ...over });
  const tokenField = () => screen.getByLabelText('Signing token');
  const GOOD_TOKEN = 'whsec_c2lnbmluZy1rZXktZm9yLXRlc3Rz';
  const INVALID = 'This is not a GitLab signing token. Paste the token GitLab generated; it starts with whsec_.';

  it('BR-28: asks for a masked signing token, with no Generate and no Copy secret', () => {
    render(<WebhookConfigDialog {...iprops()} />);
    const dialog = screen.getByRole('dialog', { name: 'Configure webhook' });
    expect(
      within(dialog).getByText(
        'Webhooks are set up by hand. Put these values in GitLab, then paste the signing token here.',
      ),
    ).toBeInTheDocument();
    expect(tokenField()).toHaveAttribute('type', 'password');
    expect(tokenField()).toHaveAccessibleDescription(/The token you generated in GitLab/);
    expect(within(dialog).queryByRole('button', { name: 'Generate' })).toBeNull();
    expect(within(dialog).queryByRole('button', { name: 'Copy secret' })).toBeNull();
    expect(within(dialog).getAllByRole('button', { name: /^Copy / })).toHaveLength(1);
    expect(within(dialog).getByRole('button', { name: 'Copy Webhook URL' })).toBeInTheDocument();
  });

  it.each([
    ['not-a-signing-token', 'not-a-signing-token'],
    ['empty', ''],
    ['a bad character', 'whsec_not*base64!!'],
    ['15 characters', 'whsec_' + 'a'.repeat(9)],
    ['257 characters', 'whsec_' + 'a'.repeat(251)],
  ])('BR-37: %s shows the invalid text, saves nothing and keeps what was typed', async (_name, value) => {
    const onSave = vi.fn();
    render(<WebhookConfigDialog {...iprops({ onSave })} />);
    if (value) {
      await userEvent.click(tokenField());
      await userEvent.paste(value);
    }
    await userEvent.click(screen.getByRole('button', { name: 'Save' }));
    expect(screen.getByText(INVALID)).toBeInTheDocument();
    expect(onSave).not.toHaveBeenCalled();
    expect(tokenField()).toHaveValue(value);
  });

  it.each([
    ['16 characters', 'whsec_' + 'a'.repeat(10)],
    ['256 characters', 'whsec_' + 'a'.repeat(250)],
  ])('BR-37: %s is saved', async (_name, value) => {
    const onSave = vi.fn();
    render(<WebhookConfigDialog {...iprops({ onSave })} />);
    await userEvent.click(tokenField());
    await userEvent.paste(value);
    await userEvent.click(screen.getByRole('button', { name: 'Save' }));
    expect(onSave).toHaveBeenCalledWith(value);
  });

  it('BR-37: a provider pattern that is not a valid expression refuses the token instead of throwing', async () => {
    const onSave = vi.fn();
    const config = {
      ...issuedConfig,
      issuedSecret: { label: 'Signing token', help: 'Paste the token.', pattern: '(', invalid: INVALID },
    };
    render(<WebhookConfigDialog {...iprops({ onSave, config })} />);
    await userEvent.click(tokenField());
    await userEvent.paste(GOOD_TOKEN);
    await userEvent.click(screen.getByRole('button', { name: 'Save' }));
    expect(screen.getByText(INVALID)).toBeInTheDocument();
    expect(onSave).not.toHaveBeenCalled();
  });

  it('BR-37: a pasted token with spaces and a newline around it is saved trimmed', async () => {
    const onSave = vi.fn();
    render(<WebhookConfigDialog {...iprops({ onSave })} />);
    fireEvent.change(tokenField(), { target: { value: ` ${GOOD_TOKEN}\n` } });
    await userEvent.click(screen.getByRole('button', { name: 'Save' }));
    expect(onSave).toHaveBeenCalledWith(GOOD_TOKEN);
  });

  it('a saved signing token is not shown: the field is empty and a note says to paste a new one', () => {
    render(<WebhookConfigDialog {...iprops({ config: { ...issuedConfig, configured: true } })} />);
    expect(tokenField()).toHaveValue('');
    expect(screen.getByText('A signing token is saved. Paste a new one to replace it.')).toBeInTheDocument();
  });

  it.each([
    ['loading', { loading: true }],
    ['a load error', { loadError: true }],
  ])('the lead is not shown while %s', (_name, over) => {
    render(<WebhookConfigDialog {...iprops({ config: undefined, ...over })} />);
    expect(screen.queryByText(/then save your secret here/)).toBeNull();
    expect(screen.queryByText(/then paste the/)).toBeNull();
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

describe('WebhookConfigDialog managed body', () => {
  const BOARD = { path: 'b1', name: 'Roadmap' };
  const OLD = { path: 'b0', name: 'Old roadmap' };
  const ACTIVE = { id: 'wh-1', board: BOARD, current: true };
  const OLD_ROW = { id: 'wh-0', board: OLD, current: false };
  const managed = (
    m: Partial<NonNullable<WebhookConfigurationDto['managed']>> = {},
    rest: Partial<WebhookConfigurationDto> = {},
  ): WebhookConfigurationDto => ({
    url: 'https://desk.example.test/webhooks/example/o1/c1',
    values: [],
    steps: [],
    usesSecret: false,
    configured: false,
    configuredAt: null,
    lastEventAt: null,
    managed: { board: BOARD, listensFor: 'card comments', webhooks: [], secretSet: true, ...m },
    ...rest,
  });
  const mprops = (over: Partial<WebhookConfigDialogProps> = {}) =>
    props({ provider: 'Example Board Provider', config: managed(), onCreate: vi.fn(), onRemove: vi.fn(), ...over });

  it('BR-8: not created shows the board, the URL with copy, what it listens for, Not created, Cancel and Create webhook', () => {
    render(<WebhookConfigDialog {...mprops()} />);
    const dialog = screen.getByRole('dialog', { name: 'Configure webhook' });
    expect(within(dialog).getByText('Roadmap')).toBeInTheDocument();
    expect(within(dialog).getByText('https://desk.example.test/webhooks/example/o1/c1')).toBeInTheDocument();
    expect(within(dialog).getByRole('button', { name: 'Copy Webhook URL' })).toBeInTheDocument();
    expect(within(dialog).getByText('Listens for card comments')).toBeInTheDocument();
    expect(within(dialog).getByText('Not created')).toBeInTheDocument();
    expect(within(dialog).getByRole('button', { name: 'Cancel' })).toBeInTheDocument();
    expect(within(dialog).getByRole('button', { name: 'Create webhook' })).toBeEnabled();
    expect(within(dialog).queryByLabelText('Webhook secret')).toBeNull();
    expect(within(dialog).queryByRole('button', { name: 'Save' })).toBeNull();
  });

  it('a made-up provider name is drawn from data', () => {
    render(<WebhookConfigDialog {...mprops({ provider: 'Zebra Boards' })} />);
    expect(screen.getByText(/Zebra Boards/)).toBeInTheDocument();
  });

  it('Create webhook calls onCreate', async () => {
    const onCreate = vi.fn();
    render(<WebhookConfigDialog {...mprops({ onCreate })} />);
    await userEvent.click(screen.getByRole('button', { name: 'Create webhook' }));
    expect(onCreate).toHaveBeenCalledTimes(1);
  });

  it('BR-30: a failed check shows Try again and never Not created', async () => {
    const onRetry = vi.fn();
    render(<WebhookConfigDialog {...mprops({ config: undefined, loadError: true, onRetry })} />);
    expect(screen.getByRole('alert')).toHaveTextContent('Could not check the webhook at Example Board Provider.');
    expect(screen.queryByRole('button', { name: 'Create webhook' })).toBeNull();
    expect(screen.queryByRole('button', { name: 'Remove from Example Board Provider' })).toBeNull();
    expect(screen.queryByText('Not created')).toBeNull();
    await userEvent.click(screen.getByRole('button', { name: 'Try again' }));
    expect(onRetry).toHaveBeenCalledTimes(1);
  });

  it('while checking shows a skeleton and no Not created', () => {
    render(<WebhookConfigDialog {...mprops({ config: undefined, loading: true })} />);
    expect(screen.getByRole('status', { name: 'Checking Example Board Provider…' })).toBeInTheDocument();
    expect(screen.getByText('Checking Example Board Provider…')).toBeInTheDocument();
    expect(screen.queryByText('Not created')).toBeNull();
    expect(screen.queryByRole('button', { name: 'Create webhook' })).toBeNull();
  });

  it('while creating Create is busy and the dialog cannot be closed', async () => {
    const onClose = vi.fn();
    render(<WebhookConfigDialog {...mprops({ creating: true, onClose })} />);
    expect(screen.getByRole('button', { name: 'Creating…' })).toBeDisabled();
    expect(screen.getByRole('button', { name: 'Cancel' })).toBeDisabled();
    await userEvent.keyboard('{Escape}');
    expect(onClose).not.toHaveBeenCalled();
  });

  it('BR-9: an active webhook is read only with Remove and Close, and no Create', async () => {
    const onClose = vi.fn();
    render(<WebhookConfigDialog {...mprops({ config: managed({ webhooks: [ACTIVE] }), onClose })} />);
    expect(screen.getByText('Active on Example Board Provider')).toBeInTheDocument();
    expect(screen.queryByRole('button', { name: 'Create webhook' })).toBeNull();
    expect(screen.getByRole('button', { name: 'Remove from Example Board Provider' })).toBeInTheDocument();
    await userEvent.click(screen.getByRole('button', { name: 'Close' }));
    expect(onClose).toHaveBeenCalledTimes(1);
  });

  it('#772: a board with no automatic trigger is not promised Polling', async () => {
    render(<WebhookConfigDialog {...mprops({ config: managed({ webhooks: [ACTIVE] }), boardHasNoTrigger: true })} />);
    await userEvent.click(screen.getByRole('button', { name: 'Remove from Example Board Provider' }));
    expect(
      screen.getByText('Remove the webhook from Example Board Provider? The board stays on No automatic trigger.'),
    ).toBeInTheDocument();
  });

  it('BR-12: Remove asks to confirm with Cancel focused; Cancel removes nothing', async () => {
    const onRemove = vi.fn();
    render(<WebhookConfigDialog {...mprops({ config: managed({ webhooks: [ACTIVE] }), onRemove })} />);
    await userEvent.click(screen.getByRole('button', { name: 'Remove from Example Board Provider' }));
    expect(
      screen.getByText('Remove the webhook from Example Board Provider? The board goes back to Polling.'),
    ).toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'Cancel' })).toHaveFocus();
    await userEvent.click(screen.getByRole('button', { name: 'Cancel' }));
    expect(onRemove).not.toHaveBeenCalled();
    expect(screen.queryByText(/Remove the webhook from/)).toBeNull();
  });

  it('BR-12: confirming removes that webhook', async () => {
    const onRemove = vi.fn();
    render(<WebhookConfigDialog {...mprops({ config: managed({ webhooks: [ACTIVE] }), onRemove })} />);
    await userEvent.click(screen.getByRole('button', { name: 'Remove from Example Board Provider' }));
    await userEvent.click(screen.getByRole('button', { name: 'Remove' }));
    expect(onRemove).toHaveBeenCalledWith('wh-1');
  });

  it('while removing the confirm button is busy and the dialog cannot be closed', async () => {
    const onClose = vi.fn();
    const config = managed({ webhooks: [ACTIVE] });
    const { rerender } = render(<WebhookConfigDialog {...mprops({ config })} />);
    await userEvent.click(screen.getByRole('button', { name: 'Remove from Example Board Provider' }));
    await userEvent.click(screen.getByRole('button', { name: 'Remove' }));
    rerender(<WebhookConfigDialog {...mprops({ config, removing: true, onClose })} />);
    expect(screen.getByRole('button', { name: 'Removing…' })).toBeDisabled();
    expect(screen.getByRole('button', { name: 'Cancel' })).toBeDisabled();
    await userEvent.keyboard('{Escape}');
    expect(onClose).not.toHaveBeenCalled();
  });

  it('BR-29: a failed remove shows an error and the webhook stays Active', () => {
    render(<WebhookConfigDialog {...mprops({ config: managed({ webhooks: [ACTIVE] }), removeError: true })} />);
    expect(screen.getByRole('alert')).toHaveTextContent(
      'Could not remove the webhook. Nothing was changed. Try again.',
    );
    expect(screen.getByText('Active on Example Board Provider')).toBeInTheDocument();
  });

  it('BR-29, BR-9: after a failed confirmed remove the Active actions (Remove from, Close) are back', async () => {
    const config = managed({ webhooks: [ACTIVE] });
    const { rerender } = render(<WebhookConfigDialog {...mprops({ config })} />);
    await userEvent.click(screen.getByRole('button', { name: 'Remove from Example Board Provider' }));
    await userEvent.click(screen.getByRole('button', { name: 'Remove' }));
    rerender(<WebhookConfigDialog {...mprops({ config, removeError: true })} />);
    expect(screen.getByRole('button', { name: 'Close' })).toBeEnabled();
    await userEvent.click(screen.getByRole('button', { name: 'Remove from Example Board Provider' }));
    expect(screen.getByRole('button', { name: 'Remove' })).toBeInTheDocument();
  });

  it('BR-35: an already deleted webhook shows the notice, Not created and no error', () => {
    render(<WebhookConfigDialog {...mprops({ alreadyDeleted: true })} />);
    expect(screen.getByRole('status')).toHaveTextContent('This webhook was already deleted in Example Board Provider');
    expect(screen.queryByRole('alert')).toBeNull();
    expect(screen.getByText('Not created')).toBeInTheDocument();
  });

  it('BR-35: the already-deleted notice is an info notice, not a warning', () => {
    render(<WebhookConfigDialog {...mprops({ alreadyDeleted: true })} />);
    expect(screen.getByRole('status').className).toMatch(/\boff\b/);
    expect(screen.getByRole('status').className).not.toMatch(/\bwarn\b/);
  });

  it('BR-15: an old-board webhook has its own Remove while Create stays enabled', async () => {
    const onRemove = vi.fn();
    render(<WebhookConfigDialog {...mprops({ config: managed({ webhooks: [OLD_ROW] }), onRemove })} />);
    expect(screen.getByText('A webhook is still on Old roadmap.')).toBeInTheDocument();
    expect(screen.getByText('Not created')).toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'Create webhook' })).toBeEnabled();
    await userEvent.click(screen.getByRole('button', { name: 'Remove the webhook on Old roadmap' }));
    expect(screen.getByText('Remove the webhook on Old roadmap from Example Board Provider?')).toBeInTheDocument();
    expect(screen.queryByText(/Polling/)).toBeNull();
    await userEvent.click(screen.getByRole('button', { name: 'Remove' }));
    expect(onRemove).toHaveBeenCalledWith('wh-0');
  });

  it('BR-15: the current webhook shows next to an old-board one, which is disabled while removing', () => {
    render(<WebhookConfigDialog {...mprops({ config: managed({ webhooks: [ACTIVE, OLD_ROW] }), removing: true })} />);
    expect(screen.getByText('Active on Example Board Provider')).toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'Remove the webhook on Old roadmap' })).toBeDisabled();
    expect(screen.getByRole('button', { name: 'Remove from Example Board Provider' })).toBeDisabled();
  });

  it('BR-16: with no board it says so and Create is not possible', () => {
    render(
      <WebhookConfigDialog
        {...mprops({ config: managed({ board: null }), boardHref: '/o/acme/p/p1/desk/connections' })}
      />,
    );
    expect(screen.getByText(/^Pick a board on/)).toHaveTextContent('Pick a board on Sources first.');
    expect(screen.getByRole('link', { name: 'Sources' })).toHaveAttribute('href', '/o/acme/p/p1/desk/connections');
    expect(screen.getByRole('button', { name: 'Create webhook' })).toBeDisabled();
  });

  it('BR-18: a missing secret says the signing secret is not set', () => {
    render(<WebhookConfigDialog {...mprops({ config: managed({ secretSet: false }) })} />);
    expect(screen.getByText(/signing secret is not set/)).toBeInTheDocument();
  });

  it.each([
    ['webhook_board_missing', 'Pick a board on Sources first.'],
    ['webhook_secret_missing', 'The signing secret is not set. Reconnect to set it, then create the webhook.'],
    ['webhook_unreachable', 'Example Board Provider could not reach Agent Desk. Check the public URL and try again.'],
    ['reauth', 'The connection needs to be reconnected before a webhook can be created.'],
    ['unavailable', 'Example Board Provider did not answer. Try again.'],
  ] as const)('BR-19: a %s create refusal shows its text', (createError, text) => {
    render(<WebhookConfigDialog {...mprops({ createError })} />);
    expect(screen.getByRole('alert')).toHaveTextContent(text);
  });

  it('a plugin message replaces the generic text', () => {
    render(
      <WebhookConfigDialog
        {...mprops({ createError: 'webhook_unreachable', messages: { webhook_unreachable: 'Open the firewall.' } })}
      />,
    );
    expect(screen.getByRole('alert')).toHaveTextContent('Open the firewall.');
    expect(screen.queryByText(/could not reach Agent Desk/)).toBeNull();
  });

  it('the last event shows for a managed webhook', () => {
    render(
      <WebhookConfigDialog
        {...mprops({ config: managed({ webhooks: [ACTIVE] }, { lastEventAt: '2026-12-11T11:00:00.000Z' }) })}
      />,
    );
    expect(screen.getByText(/^Last event: /)).toBeInTheDocument();
  });
});

describe('WebhookConfigDialog managed body, refetch states', () => {
  const cfg: WebhookConfigurationDto = {
    url: 'https://desk.example.test/webhooks/example/o1/c1',
    values: [],
    steps: [],
    usesSecret: false,
    configured: false,
    configuredAt: null,
    lastEventAt: null,
    managed: { board: { path: 'b1', name: 'Roadmap' }, listensFor: 'card comments', webhooks: [], secretSet: true },
  };

  it('a failed re-check keeps the managed body, shows the error and Try again, and Create is off', async () => {
    const onRetry = vi.fn();
    render(<WebhookConfigDialog {...props({ config: cfg, loadError: true, onRetry })} />);
    expect(screen.getByRole('alert')).toHaveTextContent('Could not check the webhook at GitHub.');
    expect(screen.getByRole('button', { name: 'Create webhook' })).toBeDisabled();
    await userEvent.click(screen.getByRole('button', { name: 'Try again' }));
    expect(onRetry).toHaveBeenCalledTimes(1);
  });

  it('a re-check in flight shows a loading status and Create is off', () => {
    render(<WebhookConfigDialog {...props({ config: cfg, loading: true })} />);
    expect(screen.getByRole('status', { name: 'Checking GitHub…' })).toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'Create webhook' })).toBeDisabled();
  });
});
