import type { Meta, StoryObj } from '@storybook/react-vite';
import { expect, within } from 'storybook/test';
import { RestoreDefaultDialog } from './RestoreDefaultDialog';

const meta = {
  title: 'Components/RestoreDefaultDialog',
  component: RestoreDefaultDialog,
  parameters: { layout: 'fullscreen' },
  args: { open: true, state: 'idle', onConfirm: () => {}, onCancel: () => {} },
  decorators: [
    (S) => (
      <div style={{ position: 'relative', height: 400 }}>
        <S />
      </div>
    ),
  ],
} satisfies Meta<typeof RestoreDefaultDialog>;
export default meta;
type Story = StoryObj<typeof meta>;

export const Confirm: Story = {};

export const Restoring: Story = {
  args: { state: 'restoring' },
  play: async ({ canvasElement }) => {
    await expect(within(canvasElement).getByRole('button', { name: 'Restoring…' })).toBeDisabled();
  },
};

export const Error: Story = {
  args: { state: 'error' },
  play: async ({ canvasElement }) => {
    await expect(within(canvasElement).getByText('Could not restore. Nothing was applied.')).toBeVisible();
  },
};
