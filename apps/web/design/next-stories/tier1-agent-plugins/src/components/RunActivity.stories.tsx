import type { Meta, StoryObj } from '@storybook/react-vite';
import { activityFixtures } from '../mocks';
import { RunActivity } from './RunActivity';

const meta = {
  title: 'Next/tier1-agent-plugins/Components/RunActivity',
  component: RunActivity,
  args: { activity: activityFixtures.running, live: true },
  // The panel is 344px wide.
  decorators: [
    (S) => (
      <div style={{ width: 344, background: 'var(--panel)' }}>
        <S />
      </div>
    ),
  ],
} satisfies Meta<typeof RunActivity>;
export default meta;
type Story = StoryObj<typeof meta>;

export const Running: Story = {};
/** The section collapsed behind its Show button. */
export const Collapsed: Story = { args: { defaultOpen: false } };
export const Loading: Story = { args: { activity: activityFixtures.loading } };
export const Empty: Story = { args: { activity: activityFixtures.empty } };
export const ErrorState: Story = { args: { activity: activityFixtures.error, onRetry: () => undefined } };
/** The agent reports no kind: "Activity is not reported by this agent". */
export const Unsupported: Story = { args: { activity: activityFixtures.allUnsupported } };
/** A run from before the feature: each group reads "No activity reported yet". */
export const Legacy: Story = { args: { activity: activityFixtures.legacy } };
export const TasksUnsupported: Story = { args: { activity: activityFixtures.tasksUnsupported } };
export const Stale: Story = { args: { activity: activityFixtures.stale } };
export const CapReached: Story = { args: { activity: activityFixtures.capReached } };
export const Finished: Story = { args: { activity: activityFixtures.finished, live: false } };
export const LongText: Story = { args: { activity: activityFixtures.longText } };
export const Observed: Story = { args: { activity: activityFixtures.observed } };
/** Codex: Tasks and Background are not reported, subagents are "Subagent N", the goal is the current task. */
export const CodexSubagentN: Story = { args: { activity: activityFixtures.codex } };
