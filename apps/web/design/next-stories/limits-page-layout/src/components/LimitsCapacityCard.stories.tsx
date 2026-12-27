import type { Meta, StoryObj } from '@storybook/react-vite';
import { LimitsCapacityCard } from './LimitsCapacityCard';
import { limitsCapacity } from '../mocks/limits';

const meta = {
  title: 'Next/limits-page-layout/Components/LimitsCapacityCard',
  component: LimitsCapacityCard,
  args: limitsCapacity('ready'),
} satisfies Meta<typeof LimitsCapacityCard>;
export default meta;
type Story = StoryObj<typeof meta>;

export const Ready: Story = {};
export const WithResourcesLink: Story = { args: { resourcesHref: '/o/harbor-labs/settings/resources' } };
export const Loading: Story = { args: limitsCapacity('loading') };
export const LoadError: Story = { args: limitsCapacity('error') };
export const NoLimits: Story = { args: limitsCapacity('empty') };
export const PlatformUnset: Story = { args: limitsCapacity('unset') };
export const UsageUnknown: Story = { args: limitsCapacity('unknown') };
export const AboveMaximum: Story = { args: limitsCapacity('over') };
