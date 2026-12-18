import type { Meta, StoryObj } from '@storybook/react-vite';
import { userEvent, within } from 'storybook/test';
import { RuleRow } from './RuleRow';
import { ruleAgentOptions, TRIAGE_PROMPT } from '../mocks';
import { ruleAgentWarning } from './RuleSentence';

const rule = {
  id: 'r1',
  command: 'code-build',
  target: 'issue' as const,
  labels: ['user-story'],
  skill: 'code-build',
  agentId: 'agent-claude',
  agentLabel: 'Claude',
  enabled: true,
};
const meta = {
  title: 'Next/runners/Components/RuleRow',
  component: RuleRow,
  args: { rule, stats: '14 runs this week, last 14:15', onToggle: () => {}, onSelect: () => {}, onDelete: () => {} },
  decorators: [
    (S) => (
      <div style={{ width: 760, border: '1px solid var(--line)', borderRadius: 10, overflow: 'hidden' }}>
        <S />
      </div>
    ),
  ],
} satisfies Meta<typeof RuleRow>;
export default meta;
type Story = StoryObj<typeof meta>;

export const Enabled: Story = {};
export const Selected: Story = {
  args: {
    selected: true,
    rule: { ...rule, id: 'r2', command: 'code-review', target: 'pr', labels: [], skill: 'code-review' },
    stats: '9 runs this week, last 14:09',
  },
};
export const Disabled: Story = {
  args: {
    rule: { ...rule, enabled: false, command: 'qa-e2e', target: 'pr', labels: ['needs-qa'], skill: 'qa-e2e' },
    stats: 'Turned off 3 Nov',
  },
};
export const MissingSkillWarning: Story = {
  args: {
    rule: { ...rule, command: 'docs-update', target: 'pr', labels: [], skill: 'docs-update' },
    stats: 'Never ran',
    warning:
      'Skill docs-update is not in .claude/skills/ on main. Comments with /docs-update are ignored until you add it or pick another skill.',
  },
};
/** A custom prompt rule: "Custom prompt" and the prompt's first line where the skill name goes (cut with an ellipsis). */
export const CustomPrompt: Story = {
  args: {
    rule: { ...rule, id: 'r6', command: 'triage', labels: [], skill: '', kind: 'prompt', prompt: TRIAGE_PROMPT },
    stats: '5 runs this week, last 13:40',
  },
};
/** The More button's menu, open: Edit opens the rule, Delete removes it. Escape or a press outside closes it. */
export const ActionsMenuOpen: Story = {
  decorators: [
    (S) => (
      <div style={{ minHeight: 140 }}>
        <S />
      </div>
    ),
  ],
  play: async ({ canvasElement }) => {
    await userEvent.click(within(canvasElement).getByRole('button', { name: /^More actions for \// }));
  },
};
/** No Edit or Delete to offer: the More button is disabled. */
export const NoActions: Story = { args: { onSelect: undefined, onDelete: undefined } };
/** A rule on Project default reads "with the project default agent". */
export const ProjectDefaultAgent: Story = { args: { rule: { ...rule, agentId: null, agentLabel: undefined } } };
/** The rule's agent has no working credential (Claude Code or Codex with none, or a rejected credential). */
export const AgentCredentialWarning: Story = {
  args: {
    rule: { ...rule, agentId: 'agent-codex', agentLabel: 'Codex - Work' },
    warning: ruleAgentWarning(ruleAgentOptions[1]!),
  },
};

/** The rule names a runner: a chip with its name after the sentence (BR-33). */
export const RunnerChip: Story = {
  args: { rule: { ...rule, runnerId: 'runner-large', runnerLabel: 'Large build' } },
};
/** The rule names the runner that is the current default: the chip still shows (BR-53). */
export const RunnerChipDefaultRunner: Story = {
  args: { rule: { ...rule, runnerId: 'runner-default', runnerLabel: 'Default' } },
};
/** On Project default: no chip. */
export const RunnerProjectDefault: Story = { args: { rule: { ...rule, runnerId: null } } };
