import type { Meta, StoryObj } from '@storybook/react-vite';
import { fn } from 'storybook/test';
import { DeleteRuleDialog } from './DeleteRuleDialog';
import { viewport } from '@/screens/viewports';

const meta = {
  title: 'Next/spawners/Components/DeleteRuleDialog',
  component: DeleteRuleDialog,
  parameters: { layout: 'fullscreen' },
  decorators: [
    (S) => (
      <div style={{ position: 'relative', minHeight: 420 }}>
        <S />
      </div>
    ),
  ],
} satisfies Meta<typeof DeleteRuleDialog>;
export default meta;
type Story = StoryObj<typeof DeleteRuleDialog>;

const base = { name: 'Weekly wiki update', onKeep: fn(), onDelete: fn() };

/** BR-19: Keep it changes nothing; Delete spawner removes it, its runs stay. */
export const Confirm: Story = { args: { ...base, state: 'confirm' } };
/** A command spawner with no name of its own is named by its command. */
export const ConfirmCommand: Story = { args: { ...base, name: '/code-build', state: 'confirm' } };
export const Deleting: Story = { args: { ...base, state: 'deleting' } };
export const ServerError: Story = {
  args: { ...base, state: 'error', error: { title: 'Something went wrong', requestId: 'req_8f3a21' } },
};
export const HostileName: Story = { args: { ...base, state: 'confirm', name: '<b>x</b><img src=x onerror=alert(1)>' } };
/** Phone: the dialog is the full width; a long name wraps in the title. */
export const Phone: Story = {
  args: { ...base, state: 'confirm', name: 'A-very-long-spawner-name-'.repeat(10).slice(0, 256) },
  globals: viewport(390, 844),
};
