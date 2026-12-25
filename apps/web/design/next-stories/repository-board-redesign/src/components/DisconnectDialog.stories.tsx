import type { Meta, StoryObj } from '@storybook/react-vite';
import { fn } from 'storybook/test';
import { DisconnectDialog } from './DisconnectDialog';

const meta = {
  title: 'Next/repository-board-redesign/Components/DisconnectDialog',
  component: DisconnectDialog,
  parameters: { layout: 'fullscreen' },
  args: {
    open: true,
    mode: 'disconnect',
    provider: 'GitHub',
    serves: { code: true, board: true },
    webhookNote: false,
    busy: false,
    onConfirm: fn(),
    onCancel: fn(),
  },
  decorators: [
    (S) => (
      <div style={{ position: 'relative', minHeight: 420 }}>
        <S />
      </div>
    ),
  ],
} satisfies Meta<typeof DisconnectDialog>;
export default meta;
type Story = StoryObj<typeof meta>;

/** Serves both sections: both will be cleared. */
export const RepositoryAndBoard: Story = {};
export const Repository: Story = { args: { serves: { code: true, board: false } } };
export const Board: Story = { args: { provider: 'Jira', serves: { code: false, board: true } } };
export const NotUsed: Story = { args: { serves: { code: false, board: false } } };
/** A cleared section was in Webhook mode: the old hook stays at the provider. */
export const WithWebhookNote: Story = { args: { webhookNote: true } };
/** A managed provider: Agent Desk removes its own webhook when the connection goes. */
export const ManagedDisconnect: Story = { args: { provider: 'Trello', managedWebhook: true, variant: 'disconnect' } };
/** Clearing a section of a managed provider. */
export const ManagedClear: Story = {
  args: { mode: 'clear', side: 'board', provider: 'Trello', managedWebhook: true, variant: 'clear' },
};
/** The webhook-mode read has not settled: Disconnect waits. */
export const CheckingWebhook: Story = { args: { webhookCheck: 'checking' } };
/** The webhook-mode read failed: an error, and Disconnect stays off. */
export const WebhookCheckFailed: Story = { args: { webhookCheck: 'failed' } };
export const Busy: Story = { args: { busy: true } };
/** BR-20: runs are still in progress; the dialog stays open with the way to them. */
export const Refused: Story = {
  args: { refusal: { runsInProgress: 3, runsHref: '/o/harbor-labs/p/invoicer/runs' } },
};
export const ClearRepository: Story = { args: { mode: 'clear', side: 'code' } };
export const ClearBoard: Story = { args: { mode: 'clear', side: 'board', provider: 'Jira' } };
export const ClearBusy: Story = { args: { mode: 'clear', side: 'code', busy: true } };
export const ClearRefused: Story = {
  args: { mode: 'clear', side: 'code', refusal: { runsInProgress: 1, runsHref: '/o/harbor-labs/p/invoicer/runs' } },
};

export const RemoveBoard: Story = {
  args: {
    open: true,
    mode: 'remove',
    side: 'board',
    provider: 'Jira',
    serves: { code: false, board: true },
    webhookNote: false,
    busy: false,
  },
};
