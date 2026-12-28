import type { Meta, StoryObj } from '@storybook/react-vite';
import { blockedSites } from '../mocks';
import { RunBlockedSites } from './RunBlockedSites';

const meta = {
  title: 'Next/network-phase-profiles/Components/RunBlockedSites',
  component: RunBlockedSites,
  parameters: { layout: 'padded' },
  args: blockedSites.few,
  decorators: [
    (S) => (
      <div style={{ width: 340 }}>
        <S />
      </div>
    ),
  ],
} satisfies Meta<typeof RunBlockedSites>;
export default meta;
type Story = StoryObj<typeof meta>;

export const Few: Story = {};
export const Collapsed: Story = { args: { ...blockedSites.few, defaultOpen: false } };
export const One: Story = { args: blockedSites.one };
export const BothPhases: Story = { args: blockedSites.bothPhases };
export const NoPhase: Story = { args: blockedSites.noPhase };
export const LongName: Story = { args: blockedSites.longName };
export const Paged: Story = { args: blockedSites.paged };
export const PageLoading: Story = { args: blockedSites.pageLoading };
export const Loading: Story = { args: blockedSites.loading };
export const Error: Story = { args: blockedSites.error };
