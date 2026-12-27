import type { Meta, StoryObj } from '@storybook/react-vite';
import { LimitsPane } from './LimitsPane';
import { limitsDraft, limitsPane } from '../mocks/limits';

const meta = {
  title: 'Next/limits-page-layout/Components/LimitsPane',
  component: LimitsPane,
  parameters: { layout: 'fullscreen' },
  args: limitsPane('live'),
} satisfies Meta<typeof LimitsPane>;
export default meta;
type Story = StoryObj<typeof meta>;

export const NewRuns: Story = { args: limitsPane('fresh') };
export const LiveRuns: Story = {};
export const SavedSessions: Story = { args: limitsPane('saved') };
export const SucceededSessionsOff: Story = { args: limitsPane('saved', { draft: limitsDraft({ done: false }) }) };
export const Saving: Story = { args: limitsPane('live', { canSave: true, saving: true }) };
