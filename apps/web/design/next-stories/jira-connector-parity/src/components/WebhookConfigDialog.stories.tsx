import type { WebhookConfigurationDto } from '@agentdesk/contracts';
import type { Meta, StoryObj } from '@storybook/react-vite';
import { fn, userEvent, within } from 'storybook/test';
import { providerFixtures } from '../mocks/dto/providers';
import { WebhookConfigDialog } from '@/components/WebhookConfigDialog';

const providerSetup = (id: string) => {
  const setup = providerFixtures.find((p) => p.id === id)?.webhookSetup;
  if (!setup) throw new Error(`provider fixture ${id} has no webhook setup`);
  return setup;
};

const configFor = (id: string): WebhookConfigurationDto => {
  // The provider's `managed` is its manifest text; the configuration's `managed` is the live state (see managedConfig).
  const setup = providerSetup(id);
  return {
    url: `https://desk.example.test/webhooks/${id}/org-1/connection-1`,
    values: setup.values,
    steps: setup.steps,
    usesSecret: setup.usesSecret,
    ...(setup.issuedSecret && { issuedSecret: setup.issuedSecret }),
    configured: false,
    configuredAt: null,
    lastEventAt: null,
  };
};

const NOW = new Date('2026-12-11T12:00:00.000Z');

const meta = {
  title: 'Next/jira-connector-parity/Components/WebhookConfigDialog',
  component: WebhookConfigDialog,
  parameters: { layout: 'fullscreen' },
  args: {
    open: true,
    provider: 'GitHub',
    config: configFor('github'),
    loading: false,
    loadError: false,
    saving: false,
    saveError: false,
    now: NOW,
    onSave: fn(),
    onClose: fn(),
    onRetry: fn(),
  },
  decorators: [
    (S) => (
      <div style={{ position: 'relative', minHeight: 640 }}>
        <S />
      </div>
    ),
  ],
} satisfies Meta<typeof WebhookConfigDialog>;
export default meta;
type Story = StoryObj<typeof meta>;

/** Not configured yet (the empty state): the values to copy and an empty secret. */
export const Default: Story = {};
/** The values are loading: a skeleton, and Save is off. */
export const Loading: Story = { args: { config: undefined, loading: true } };
export const LoadError: Story = { args: { config: undefined, loadError: true } };
/** The save is in flight: the secret is read only and the dialog cannot be closed. */
export const Saving: Story = { args: { saving: true } };
/** The save failed: the error is inside the dialog and the typed secret is kept. */
export const SaveError: Story = {
  args: { saveError: true },
  play: async ({ canvasElement }) => {
    await userEvent.type(within(canvasElement).getByLabelText('Webhook secret'), 'a-secret-of-16-chars!');
  },
};
/** A secret is already saved: it is never shown, the field is empty, and the last event is information. */
export const SavedMasked: Story = {
  args: {
    config: {
      ...configFor('github'),
      configured: true,
      configuredAt: '2026-12-10T09:00:00.000Z',
      lastEventAt: '2026-12-11T11:20:00.000Z',
    },
  },
};
/** Save pressed with an empty secret: the length error shows and nothing is saved. */
export const SecretTooShort: Story = {
  play: async ({ canvasElement }) => {
    await userEvent.click(within(canvasElement).getByRole('button', { name: 'Save' }));
  },
};
/** Generate fills the secret in the browser; Copy secret copies it. */
export const Generated: Story = {
  play: async ({ canvasElement }) => {
    await userEvent.click(within(canvasElement).getByRole('button', { name: 'Generate' }));
  },
};
/** Jira is set up by hand: URL, event Comment created, a JQL filter hint, and the secret to generate or paste. */
export const Jira: Story = { args: { provider: 'Jira', config: configFor('jira') } };
/** Jira, secret saved: the dialog shows the saved note and the masked secret. */
export const JiraSaved: Story = {
  args: {
    provider: 'Jira',
    config: { ...configFor('jira'), configured: true, configuredAt: '2026-12-11T09:30:00.000Z' },
  },
};
/** Trello signs deliveries itself: API steps with placeholders, no secret field, no Save. */
export const Trello: Story = { args: { provider: 'Trello', config: configFor('trello') } };

const BOARD = { path: 'board-1', name: 'Roadmap' };
const OLD_BOARD = { path: 'board-0', name: 'Old roadmap' };

const managedConfig = (
  managed: Partial<NonNullable<WebhookConfigurationDto['managed']>> = {},
  rest: Partial<WebhookConfigurationDto> = {},
): WebhookConfigurationDto => ({
  url: 'https://desk.example.test/webhooks/example-board/org-1/connection-1',
  values: [],
  steps: [],
  usesSecret: false,
  configured: false,
  configuredAt: null,
  lastEventAt: null,
  managed: { board: BOARD, listensFor: 'card changes', webhooks: [], secretSet: true, ...managed },
  ...rest,
});

const active = { id: 'wh-1', board: BOARD, current: true };
const oldBoardRow = { id: 'wh-0', board: OLD_BOARD, current: false };

const managedArgs = { provider: 'Example Board Provider', config: managedConfig() };

/** Managed: the desk is reading which webhooks exist. */
export const ManagedChecking: Story = { args: { ...managedArgs, config: undefined, loading: true } };
/** Managed: the check failed; Retry is offered. */
export const ManagedCheckFailed: Story = { args: { ...managedArgs, config: undefined, loadError: true } };
/** Managed: no webhook yet for the board, so the dialog offers to create one. */
export const ManagedNotCreated: Story = { args: managedArgs };
/** Managed: the create call is in flight. */
export const ManagedCreating: Story = { args: { ...managedArgs, creating: true } };
/** Managed: the webhook for the project's board exists and events arrive. */
export const ManagedActive: Story = {
  args: {
    ...managedArgs,
    config: managedConfig({ webhooks: [active] }, { configured: true, lastEventAt: '2026-12-11T11:20:00.000Z' }),
  },
};
/** Managed: the remove confirmation is showing (Remove opens it). */
export const ManagedConfirmRemove: Story = {
  args: { ...managedArgs, config: managedConfig({ webhooks: [active] }) },
};
/** Managed: the remove call is in flight. */
export const ManagedRemoving: Story = {
  args: { ...managedArgs, config: managedConfig({ webhooks: [active] }), removing: true },
};
/** Managed: the remove call failed. */
export const ManagedRemoveFailed: Story = {
  args: { ...managedArgs, config: managedConfig({ webhooks: [active] }), removeError: true },
};
/** Managed: the webhook was already gone at the provider when Remove was pressed. */
export const ManagedAlreadyDeleted: Story = { args: { ...managedArgs, alreadyDeleted: true } };
/** Managed: only a webhook for a board the project no longer uses. */
export const ManagedOldBoardOnly: Story = {
  args: { ...managedArgs, config: managedConfig({ webhooks: [oldBoardRow] }) },
};
/** Managed: the current board's webhook next to one for an old board. */
export const ManagedOldBoardWithActive: Story = {
  args: { ...managedArgs, config: managedConfig({ webhooks: [active, oldBoardRow] }) },
};
/** Managed: the project has no board chosen, so nothing can be created. */
export const ManagedNoBoard: Story = { args: { ...managedArgs, config: managedConfig({ board: null }) } };
/** Managed: create failed because the board is missing. */
export const ManagedCreateFailedBoardMissing: Story = {
  args: { ...managedArgs, createError: 'webhook_board_missing' },
};
/** Managed: create failed because the secret is missing. */
export const ManagedCreateFailedSecretMissing: Story = {
  args: { ...managedArgs, createError: 'webhook_secret_missing' },
};
/** Managed: create failed because the provider cannot reach the desk. */
export const ManagedCreateFailedUnreachable: Story = { args: { ...managedArgs, createError: 'webhook_unreachable' } };
/** Managed: create failed because the connection must be reconnected. */
export const ManagedCreateFailedReauth: Story = { args: { ...managedArgs, createError: 'reauth' } };
/** Managed: create failed with no named reason. */
export const ManagedCreateFailedUnavailable: Story = { args: { ...managedArgs, createError: 'unavailable' } };

const issuedConfig = configFor('gitlab');
const issuedArgs = { provider: 'GitLab', config: issuedConfig };
const FAKE_SIGNING_TOKEN = 'whsec_fakeSigningTokenForStories00000000000000=';

/** The provider generates the secret: one paste field, nothing to generate or copy. */
export const ProviderIssued: Story = { args: issuedArgs };
/** Save pressed with a value that is not a signing token: the plugin's words, and the value stays. */
export const ProviderIssuedFormatError: Story = {
  args: issuedArgs,
  play: async ({ canvasElement }) => {
    const canvas = within(canvasElement);
    await userEvent.type(canvas.getByLabelText('Signing token'), 'not-a-signing-token');
    await userEvent.click(canvas.getByRole('button', { name: 'Save' }));
  },
};
/** A token is already saved: it is never shown, and the note says to paste a new one. */
export const ProviderIssuedSaved: Story = {
  args: {
    ...issuedArgs,
    config: { ...issuedConfig, configured: true, configuredAt: '2026-12-10T09:00:00.000Z' },
  },
};
export const ProviderIssuedSaving: Story = { args: { ...issuedArgs, saving: true } };
export const ProviderIssuedSaveError: Story = {
  args: { ...issuedArgs, saveError: true },
  play: async ({ canvasElement }) => {
    await userEvent.type(within(canvasElement).getByLabelText('Signing token'), FAKE_SIGNING_TOKEN);
  },
};
