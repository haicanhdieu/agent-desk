import type { Meta, StoryObj } from '@storybook/react-vite';
import { RuleSentence, type ScheduleDraft } from './RuleSentence';

const rule = {
  command: 'code-build',
  target: 'issue' as const,
  labels: ['user-story'],
  skill: 'code-build',
  agentId: 'agent-claude',
  agentLabel: 'Claude',
  enabled: true,
};
const meta = {
  title: 'Components/RuleSentence',
  component: RuleSentence,
  decorators: [
    (S) => (
      <div style={{ width: 640 }}>
        <S />
      </div>
    ),
  ],
} satisfies Meta<typeof RuleSentence>;
export default meta;
type Story = StoryObj<typeof meta>;

export const SlotsIssue: Story = { args: { rule, variant: 'slots' } };
export const SlotsPullRequest: Story = {
  args: { rule: { ...rule, command: 'code-review', target: 'pr', labels: [], skill: 'code-review' }, variant: 'slots' },
};
export const SlotsAny: Story = { args: { rule: { ...rule, target: 'any', labels: [] }, variant: 'slots' } };
export const Plain: Story = { args: { rule, variant: 'plain' } };
export const PlainPullRequest: Story = {
  args: { rule: { ...rule, command: 'code-review', target: 'pr', labels: [], skill: 'code-review' }, variant: 'plain' },
};
export const SlotsProjectDefault: Story = {
  args: { rule: { ...rule, agentId: null, agentLabel: undefined }, variant: 'slots' },
};
export const PlainProjectDefault: Story = {
  args: { rule: { ...rule, agentId: null, agentLabel: undefined }, variant: 'plain' },
};

const weekly: ScheduleDraft = {
  repeats: 'weekly',
  minute: 0,
  time: '09:00',
  day: 'mon',
  timeZone: 'Asia/Saigon',
  cron: '0 9 * * 1',
};
const scheduled = { ...rule, trigger: 'schedule' as const, schedule: weekly, skill: 'update-wiki', agentId: null };

/** BR-5: the requirement's command example. */
export const SlotsCommandLabelled: Story = {
  args: {
    rule: { ...rule, command: 'update-wiki', labels: ['docs'], skill: 'update-wiki', agentId: null },
    variant: 'slots',
  },
};
/** BR-5: the requirement's schedule example: "On Mondays at 09:00 Asia/Saigon, run skill update-wiki ...". */
export const SlotsWeekly: Story = { args: { rule: scheduled, variant: 'slots' } };
export const SlotsHourly: Story = {
  args: { rule: { ...scheduled, schedule: { ...weekly, repeats: 'hourly', minute: 15 } }, variant: 'slots' },
};
export const SlotsDaily: Story = {
  args: { rule: { ...scheduled, schedule: { ...weekly, repeats: 'daily' } }, variant: 'slots' },
};
export const SlotsWeekdays: Story = {
  args: { rule: { ...scheduled, schedule: { ...weekly, repeats: 'weekdays' } }, variant: 'slots' },
};
export const SlotsCustom: Story = {
  args: { rule: { ...scheduled, schedule: { ...weekly, repeats: 'custom' } }, variant: 'slots' },
};
export const PlainWeekly: Story = { args: { rule: scheduled, variant: 'plain' } };
export const PlainCustomPrompt: Story = {
  args: {
    rule: { ...scheduled, kind: 'prompt', skill: '', prompt: 'Write release notes for this week.' },
    variant: 'plain',
  },
};

/** Where picked a runner: the summary sentence ends "on runner <name>" (BR-31). */
export const SlotsRunner: Story = {
  args: { rule: { ...rule, runnerId: 'runner-large', runnerLabel: 'Large build' }, variant: 'slots' },
};
/** Where on Project default: "on the project default runner" (BR-31). */
export const SlotsProjectDefaultRunner: Story = { args: { rule: { ...rule, runnerId: null }, variant: 'slots' } };
/** The list row's plain sentence leaves the runner out: the row shows it as a chip. */
export const PlainRunner: Story = {
  args: { rule: { ...rule, runnerId: 'runner-large', runnerLabel: 'Large build' }, variant: 'plain' },
};
