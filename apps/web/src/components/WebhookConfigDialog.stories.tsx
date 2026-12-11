import type { WebhookConfigurationDto } from '@agentdesk/contracts';
import type { Meta, StoryObj } from '@storybook/react-vite';
import { fn, userEvent, within } from 'storybook/test';
import { providerFixtures } from '@/mocks/dto/providers';
import { WebhookConfigDialog } from './WebhookConfigDialog';

const providerSetup = (id: string) => {
  const setup = providerFixtures.find((p) => p.id === id)?.webhookSetup;
  if (!setup) throw new Error(`provider fixture ${id} has no webhook setup`);
  return setup;
};

const configFor = (id: string): WebhookConfigurationDto => ({
  url: `https://desk.example.test/webhooks/${id}/org-1/connection-1`,
  ...providerSetup(id),
  configured: false,
  configuredAt: null,
  lastEventAt: null,
});

const NOW = new Date('2026-12-11T12:00:00.000Z');

const meta = {
  title: 'Components/WebhookConfigDialog',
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
/** Trello signs deliveries itself: API steps with placeholders, no secret field, no Save. */
export const Trello: Story = { args: { provider: 'Trello', config: configFor('trello') } };
