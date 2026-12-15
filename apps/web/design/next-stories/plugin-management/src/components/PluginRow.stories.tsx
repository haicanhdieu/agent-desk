import type { Meta, StoryObj } from '@storybook/react-vite';
import { fn } from 'storybook/test';
import { DataTable } from '@/components/DataTable';
import { platformPluginRows } from '../mocks/pluginFixtures';
import { PluginRow, pluginColumns } from './PluginRow';

const [claude, codex, , , gitlab] = platformPluginRows;
if (!claude || !codex || !gitlab) throw new Error('plugin fixtures changed');

const meta = {
  title: 'Next/plugin-management/Components/PluginRow',
  component: PluginRow,
  args: { row: claude, onToggle: fn() },
  decorators: [
    (S) => (
      <div style={{ maxWidth: 880 }}>
        <DataTable columns={pluginColumns}>
          <S />
        </DataTable>
      </div>
    ),
  ],
} satisfies Meta<typeof PluginRow>;
export default meta;
type Story = StoryObj<typeof meta>;

/** A saved setting that says on. */
export const Enabled: Story = { args: { row: { ...claude, explicit: true } } };
/** A saved setting that says off. */
export const Disabled: Story = { args: { row: codex } };
/** No setting saved: the default applies and the status says so. */
export const EnabledDefault: Story = {};
export const DisabledDefault: Story = { args: { row: gitlab } };
/** A write is in flight: aria-busy, the switch is disabled. */
export const Busy: Story = { args: { busy: true } };
/** The org page without the update permission. */
export const ReadOnly: Story = { args: { readOnly: true } };
export const LongName: Story = {
  args: { row: { ...claude, displayName: 'Harbor Labs Internal Agent Runtime With A Very Long Name '.repeat(3) } },
};
