import type { Meta, StoryObj } from '@storybook/react-vite';
import { ExternalIconLink } from './ExternalIconLink';

const meta = {
  title: 'Components/ExternalIconLink',
  component: ExternalIconLink,
  args: { url: 'https://github.com/acme/billing/pull/148', label: 'Open #148 in GitHub' },
} satisfies Meta<typeof ExternalIconLink>;
export default meta;
type Story = StoryObj<typeof meta>;

export const Default: Story = {};
export const WithTooltip: Story = { args: { tooltip: 'Open #148 in GitHub' } };
