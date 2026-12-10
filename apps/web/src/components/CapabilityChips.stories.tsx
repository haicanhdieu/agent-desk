import type { Meta, StoryObj } from '@storybook/react-vite';
import { CapabilityChips } from './CapabilityChips';

const meta = {
  title: 'Components/CapabilityChips',
  component: CapabilityChips,
  args: { providerName: 'GitHub', capabilities: { code: true, board: true } },
} satisfies Meta<typeof CapabilityChips>;
export default meta;
type Story = StoryObj<typeof meta>;

export const RepositoryAndBoard: Story = {};
export const BoardOnly: Story = { args: { providerName: 'Jira', capabilities: { code: false, board: true } } };
export const RepositoryOnly: Story = { args: { providerName: 'Fake', capabilities: { code: true, board: false } } };
/** A provider that offers neither shows an empty list, never a placeholder chip. */
export const None: Story = { args: { providerName: 'Nothing', capabilities: { code: false, board: false } } };
