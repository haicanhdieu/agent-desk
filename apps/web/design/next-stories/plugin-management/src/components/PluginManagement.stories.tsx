import type { Meta, StoryObj } from '@storybook/react-vite';
import { fn } from 'storybook/test';
import { orgPluginRows, platformPluginRows } from '../mocks/pluginFixtures';
import { PluginManagement } from './PluginManagement';

const claude = platformPluginRows[0];
if (!claude) throw new Error('plugin fixtures lost Claude');

const meta = {
  title: 'Next/plugin-management/Components/PluginManagement',
  component: PluginManagement,
  args: { scope: 'platform', rows: platformPluginRows, onToggle: fn() },
  decorators: [
    (S) => (
      <div style={{ maxWidth: 880 }}>
        <S />
      </div>
    ),
  ],
} satisfies Meta<typeof PluginManagement>;
export default meta;
type Story = StoryObj<typeof meta>;

export const Platform: Story = {};
export const Org: Story = { args: { scope: 'org', rows: orgPluginRows } };
export const OrgReadOnly: Story = { args: { scope: 'org', rows: orgPluginRows, readOnly: true } };
export const PlatformEmpty: Story = { args: { rows: [] } };
export const OrgEmpty: Story = { args: { scope: 'org', rows: [] } };
export const RowBusy: Story = { args: { busyId: 'claude' } };
export const WriteFailed: Story = {
  args: { notice: { title: 'Could not disable Claude', requestId: 'req_01JDR2A5M8QX' } },
};
export const DisableConfirm: Story = {
  args: { disableConfirm: { row: claude, busy: false, onConfirm: fn(), onCancel: fn() } },
};
export const Disabling: Story = {
  args: { disableConfirm: { row: claude, busy: true, onConfirm: fn(), onCancel: fn() } },
};
