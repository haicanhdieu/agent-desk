import type { Meta, StoryObj } from '@storybook/react-vite';
import { viewport } from '@/screens/viewports';
import { RunnersPrototype as Prototype } from './RunnersPrototype';

// Design only (not promoted): the Runners pages and the Spawner form's Where wired into one clickable flow. Each state
// is also drawn on its own under Next/runners/Screens and Components; this story only joins them.

const meta = {
  title: 'Next/runners/Prototype',
  component: Prototype,
  parameters: { layout: 'fullscreen', docs: { story: { inline: true, height: '900px' } } },
} satisfies Meta<typeof Prototype>;
export default meta;
type Story = StoryObj<typeof meta>;

/** Starts on Runners with the default runner open. Use the project menu to go to Spawners and back. */
export const RunnersPrototype: Story = {
  name: 'Runners and Spawners, clickable',
  globals: viewport(1440, 900),
};

/** The same prototype, started on the Spawners board: New spawner or a row opens the form with Where. */
export const SpawnersPrototype: Story = {
  name: 'Spawners with Where, clickable',
  args: { start: 'spawners' },
  globals: viewport(1440, 900),
};
