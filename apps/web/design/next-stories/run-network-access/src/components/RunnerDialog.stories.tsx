import type { Meta, StoryObj } from '@storybook/react-vite';
import { fn } from 'storybook/test';
import { RunnerDialog } from './RunnerDialog';
import { viewport } from '@/screens/viewports';

const meta = {
  title: 'Next/run-network-access/Components/RunnerDialog',
  component: RunnerDialog,
  parameters: { layout: 'fullscreen' },
  args: { mode: 'new', onCancel: fn(), onSubmit: fn() },
  decorators: [
    (S) => (
      <div style={{ position: 'relative', minHeight: 420 }}>
        <S />
      </div>
    ),
  ],
} satisfies Meta<typeof RunnerDialog>;
export default meta;
type Story = StoryObj<typeof meta>;

/** New runner: the name only; Create runner makes a blank runner (BR-6). */
export const New: Story = {};
/** Duplicate: the name prefilled "<name> copy" and what is copied (BR-13). */
export const Duplicate: Story = { args: { mode: 'duplicate', sourceName: 'Large build' } };
export const Saving: Story = { args: { mode: 'new', initialName: 'Triage', saving: true } };
/** Another runner of the project has the name, in any case (BR-8). */
export const NameTaken: Story = {
  args: {
    mode: 'duplicate',
    sourceName: 'Large build',
    initialName: 'Triage',
    nameError: 'Another runner in this project is called Triage.',
  },
};
/** The project has 20 runners: the limit message and no submit button (BR-10). */
export const LimitReached: Story = { args: { mode: 'new', limitReached: true } };
/** A refusal with no field, such as a secret that could not be copied: nothing was created (BR-51). */
export const ServerError: Story = {
  args: {
    mode: 'duplicate',
    sourceName: 'Large build',
    error: { title: 'Could not copy the secrets of Large build', requestId: 'req_8f3a21' },
  },
};
/** Phone: the dialog takes the full width; a long source name wraps in the title. */
export const Phone: Story = {
  args: { mode: 'duplicate', sourceName: 'Nightly full regression with browser matrix and load' },
  globals: viewport(390, 844),
};
