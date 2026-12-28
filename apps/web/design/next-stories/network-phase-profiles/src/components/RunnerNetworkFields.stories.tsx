import type { Meta, StoryObj } from '@storybook/react-vite';
import { fn, userEvent, within } from 'storybook/test';
import { networkDrafts } from '../mocks';
import { RunnerNetworkFields } from './RunnerNetworkFields';

const meta = {
  title: 'Next/network-phase-profiles/Components/RunnerNetworkFields',
  component: RunnerNetworkFields,
  parameters: { layout: 'padded' },
  args: { profile: 'setup', value: networkDrafts.limited, onChange: fn(), onViewList: fn() },
} satisfies Meta<typeof RunnerNetworkFields>;
export default meta;
type Story = StoryObj<typeof meta>;

export const Limited: Story = {};
export const Agent: Story = { args: { profile: 'agent', value: networkDrafts.agent } };
export const LevelOpen: Story = {
  play: async ({ canvasElement }) => {
    await userEvent.click(within(canvasElement).getByRole('button', { name: /^Network access/ }));
  },
};
export const LimitedNoRules: Story = { args: { value: networkDrafts.empty } };
export const None: Story = { args: { value: { ...networkDrafts.limited, level: 'none' } } };
export const Full: Story = { args: { value: { ...networkDrafts.limited, level: 'full' } } };
export const LineError: Story = {
  args: {
    value: networkDrafts.badLine,
    ruleError: 'Line 3: "https://example.org" is not a valid rule. Leave out https://.',
  },
};
export const Saving: Story = { args: { disabled: true } };
export const ReadOnly: Story = { args: { readOnly: true } };
