import { useState } from 'react';
import type { Meta, StoryObj } from '@storybook/react-vite';
import type { PollInterval, TriggerMode } from '@/mocks';
import { webhookReasonCopy } from '@/mocks/connection';
import { TriggerModeSetting, type TriggerModeSettingProps } from './TriggerModeSetting';

const GUIDE = 'https://docs.example.test/webhooks';

function Demo(props: TriggerModeSettingProps) {
  const [value, setValue] = useState({ mode: props.mode as TriggerMode, interval: props.interval as PollInterval });
  return (
    <div style={{ maxWidth: 460 }}>
      <TriggerModeSetting {...props} {...value} onChange={setValue} />
    </div>
  );
}

const meta = {
  title: 'Components/TriggerModeSetting',
  component: TriggerModeSetting,
  parameters: { layout: 'padded' },
  args: { mode: 'polling', interval: '5 min', modes: ['webhook', 'polling', 'none'], provider: 'Jira' },
  render: (args) => <Demo {...args} />,
} satisfies Meta<typeof TriggerModeSetting>;
export default meta;
type Story = StoryObj<typeof meta>;

export const Default: Story = {};
/** Neither channel starts anything; only scheduled spawners start runs. */
export const NoAutomaticTrigger: Story = { args: { mode: 'none', modes: ['webhook', 'polling', 'none'] } };
export const SettingUp: Story = { args: { mode: 'webhook', state: 'setting_up' } };
export const Unavailable: Story = {
  args: {
    modes: ['polling'],
    unavailable: {
      ...webhookReasonCopy('secret_missing', 'board', 'GitHub'),
      tip: 'Webhooks need the deployment key and secret.',
      href: GUIDE,
    },
  },
};

/** The saved mode is Webhook but only Polling is offered: the saved mode still shows. */
export const SavedWebhookOnlyPollingOffered: Story = { args: { mode: 'webhook', modes: ['polling'] } };
/** BR-11: the connection's webhook is ready: both options are enabled. */
export const WebhookReady: Story = { args: { webhookReady: { ready: true, reason: null } } };
/** BR-8, BR-9: not ready: Webhook is off with a line and a button to set it up; Polling can be picked. */
export const WebhookNotReady: Story = {
  args: { webhookReady: { ready: false, reason: 'not_configured' }, onSetUpWebhook: () => undefined },
};
export const WebhookNotReadyOnThisDeployment: Story = {
  args: { webhookReady: { ready: false, reason: 'deployment_not_ready' } },
};
/** BR-10: saved as Webhook but not ready: both options show, and Polling can be picked. */
export const SavedWebhookNotReady: Story = {
  args: { mode: 'webhook', webhookReady: { ready: false, reason: 'not_configured' } },
};
/** BR-23: a member without the permission to change it sees the state as text. */
export const ReadOnlyNotReady: Story = {
  args: { readOnly: true, webhookReady: { ready: false, reason: 'not_configured' } },
};
export const ReadOnly: Story = { args: { interval: '10 min', readOnly: true } };
export const Error: Story = { args: { error: 'Could not switch to polling. Try again.' } };
