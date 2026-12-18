import type { Meta, StoryObj } from '@storybook/react-vite';
import { RuleSentence } from './RuleSentence';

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
  title: 'Next/runners/Components/RuleSentence',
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
