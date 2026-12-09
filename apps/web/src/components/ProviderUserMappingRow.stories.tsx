import type { Meta, StoryObj } from '@storybook/react-vite';
import { fn } from 'storybook/test';
import { DataTable } from './DataTable';
import { ProviderUserMappingRow, providerUserColumns } from './ProviderUserMappingRow';

const meta = {
  title: 'Components/ProviderUserMappingRow',
  component: ProviderUserMappingRow,
  parameters: { layout: 'padded' },
  args: {
    row: {
      id: 'm1',
      providerUserId: '4120938',
      login: 'kim-hale',
      userName: 'Kim Hale',
      userEmail: 'kim.hale@harborlabs.dev',
    },
    providerKind: 'github',
    providerName: 'GitHub',
    canDelete: true,
    onRemove: fn(),
  },
  decorators: [
    (S) => (
      <DataTable columns={providerUserColumns('GitHub')}>
        <S />
      </DataTable>
    ),
  ],
} satisfies Meta<typeof ProviderUserMappingRow>;
export default meta;
type Story = StoryObj<typeof meta>;

export const Default: Story = {};
export const Busy: Story = { args: { busy: true } };
export const ReadOnly: Story = { args: { canDelete: false } };
export const NoEmail: Story = { args: { row: { ...meta.args.row, userEmail: null } } };
export const LongText: Story = {
  args: {
    row: {
      ...meta.args.row,
      login: 'a-very-long-login-that-goes-on-and-on-and-on',
      providerUserId: '123456789012345678901234567890',
      userName: 'Alexandria Montgomery-Featherstonehaugh the Third of Harbor Labs',
      userEmail: 'alexandria.montgomery-featherstonehaugh@harborlabs.example.com',
    },
  },
};
