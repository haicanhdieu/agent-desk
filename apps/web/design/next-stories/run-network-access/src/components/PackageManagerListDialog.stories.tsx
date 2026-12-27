import type { Meta, StoryObj } from '@storybook/react-vite';
import { fn } from 'storybook/test';
import { packageManagerGroups } from '../mocks';
import { viewport } from '@/screens/viewports';
import { PackageManagerListDialog } from './PackageManagerListDialog';

const meta = {
  title: 'Next/run-network-access/Components/PackageManagerListDialog',
  component: PackageManagerListDialog,
  parameters: { layout: 'fullscreen' },
  args: { groups: packageManagerGroups, onClose: fn() },
  decorators: [
    (S) => (
      <div style={{ position: 'relative', minHeight: 600 }}>
        <S />
      </div>
    ),
  ],
} satisfies Meta<typeof PackageManagerListDialog>;
export default meta;
type Story = StoryObj<typeof meta>;

export const Open: Story = {};
export const Phone: Story = { globals: viewport(390, 844) };
