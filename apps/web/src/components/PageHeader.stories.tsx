import type { Meta, StoryObj } from '@storybook/react-vite';
import { Banner, Button } from '@/ds';
import { viewport } from '@/screens/viewports';
import { PageHeader } from './PageHeader';

const meta = {
  title: 'Components/PageHeader',
  component: PageHeader,
  args: { title: 'Runs' },
} satisfies Meta<typeof PageHeader>;
export default meta;
type Story = StoryObj<typeof meta>;

export const Default: Story = { args: { meta: <span>24 runs this week</span> } };
export const WithActions: Story = { args: { actions: <Button variant="primary">New run</Button> } };
export const WithBanner: Story = {
  args: { banner: <Banner tone="warn">The runner pool is at capacity.</Banner> },
};
/** A short window with `compactWhenShort`: the actions stay on the title's row and the long meta is one scrolling line. */
export const ShortWindow: Story = {
  args: {
    compactWhenShort: true,
    meta: 'A runner is the pod a run starts in: its size, variables, secrets and setup script. Each spawner picks one under Where. The setup script runs once before the agent starts, and its log is kept with the run. A failed script stops the run before the agent spends anything. Change a runner and every spawner that picks it uses the new version from its next run on.',
    actions: <Button variant="primary">New runner</Button>,
  },
  globals: viewport(1280, 520),
};
export const Loading: Story = { args: { loading: true } };
