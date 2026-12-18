import type { Meta, StoryObj } from '@storybook/react-vite';
import { fn } from 'storybook/test';
import { runnerSpawnerNames } from '../mocks';
import { DeleteRunnerDialog } from './DeleteRunnerDialog';
import { viewport } from '@/screens/viewports';

const meta = {
  title: 'Next/runners/Components/DeleteRunnerDialog',
  component: DeleteRunnerDialog,
  parameters: { layout: 'fullscreen' },
  decorators: [
    (S) => (
      <div style={{ position: 'relative', minHeight: 420 }}>
        <S />
      </div>
    ),
  ],
} satisfies Meta<typeof DeleteRunnerDialog>;
export default meta;
type Story = StoryObj<typeof DeleteRunnerDialog>;

const base = { name: 'Large build', onKeep: fn(), onDelete: fn() };

export const Confirm: Story = { args: { ...base, state: 'confirm' } };
export const Deleting: Story = { args: { ...base, state: 'deleting' } };
/** The default runner cannot be deleted (BR-16). */
export const BlockedDefault: Story = { args: { ...base, name: 'Default', state: 'blockedDefault' } };
/** Spawners pick it: up to 5 names from the rules list, then "and N more" (BR-17). */
export const BlockedBySpawners: Story = {
  args: { ...base, state: 'blockedSpawners', spawners: { count: 7, names: runnerSpawnerNames } },
};
/** The names are loading, could not be read, or the reader has no `rule:read`: the count only. */
export const BlockedBySpawnersCount: Story = {
  args: { ...base, state: 'blockedSpawners', spawners: { count: 3 } },
};
/** A run still uses it (BR-18). */
export const BlockedByRuns: Story = { args: { ...base, state: 'blockedRuns' } };
/** A 409 at delete time, worded by the API: a spawner picked it since the list loaded. */
export const BlockedByServer: Story = {
  args: {
    ...base,
    state: 'blockedServer',
    reason: {
      title: 'A spawner uses this runner',
      detail: 'Nightly e2e picks Large build. Pick another runner under Where first, then delete it.',
    },
  },
};
export const ServerError: Story = {
  args: { ...base, state: 'error', error: { title: 'Something went wrong', requestId: 'req_8f3a21' } },
};
export const HostileName: Story = { args: { ...base, state: 'confirm', name: '<b>x</b><img src=x onerror=alert(1)>' } };
/** Phone: the dialog is the full width; a long name wraps in the title. */
export const Phone: Story = {
  args: { ...base, state: 'confirm', name: 'Nightly full regression with browser matrix and load' },
  globals: viewport(390, 844),
};
