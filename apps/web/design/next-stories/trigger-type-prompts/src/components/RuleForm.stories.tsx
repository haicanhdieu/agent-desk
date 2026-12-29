import { useState } from 'react';
import type { Meta, StoryObj } from '@storybook/react-vite';
import { agentModelsFixtures } from '@/mocks/dto/agentModels';
import { toModelList } from '@/components/ModelPicker';
import { RuleForm, type RuleFormProps } from './RuleForm';
import type { RuleDraft } from '@/components/RuleSentence';
import {
  promptSystemLines,
  ruleAgentOptions,
  scheduleSystemLines,
  runnerIds,
  runnerWhereOptions,
  scheduleTimeZones,
  TRIAGE_PROMPT,
  weeklyNextRuns,
  weeklySchedule,
} from '../mocks';

function Stateful(props: Omit<RuleFormProps, 'onChange'>) {
  const [value, setValue] = useState<RuleDraft>(props.value);
  return <RuleForm {...props} value={value} onChange={setValue} />;
}

const skills = ['code-build', 'code-review', 'code-e2e'];
const agents = ruleAgentOptions;
const liveList = toModelList({ status: 'success', data: agentModelsFixtures.live }, null);
const modelField = { list: liveList, help: 'Default model is the one picked in step 2.' };
const meta = {
  title: 'Next/trigger-type-prompts/Components/RuleForm',
  component: RuleForm,
  render: (args) => <Stateful {...args} />,
  decorators: [
    (S) => (
      <div style={{ width: 640 }}>
        <S />
      </div>
    ),
  ],
} satisfies Meta<typeof RuleForm>;
export default meta;
type Story = StoryObj<typeof meta>;

export const CodeBuild: Story = {
  args: {
    skills,
    agents,
    onChange: () => {},
    value: {
      command: 'code-build',
      target: 'issue',
      labels: ['user-story'],
      skill: 'code-build',
      agentId: 'agent-claude',
      agentLabel: 'Claude',
      enabled: true,
    },
  },
};
export const CodeReview: Story = {
  args: {
    skills,
    agents,
    onChange: () => {},
    value: {
      command: 'code-review',
      target: 'pr',
      labels: [],
      skill: 'code-review',
      agentId: 'agent-claude',
      agentLabel: 'Claude',
      enabled: true,
    },
  },
};
export const MissingSkill: Story = {
  args: {
    skills,
    agents,
    onChange: () => {},
    value: {
      command: 'docs-update',
      target: 'any',
      labels: [],
      skill: 'docs-update',
      agentId: 'agent-claude',
      agentLabel: 'Claude',
      enabled: false,
    },
  },
};
export const WithErrors: Story = {
  args: {
    skills,
    agents,
    onChange: () => {},
    value: {
      command: 'code-build',
      target: 'issue',
      labels: [],
      skill: 'code-build',
      agentId: 'agent-claude',
      agentLabel: 'Claude',
      enabled: true,
    },
    errors: { command: 'Command already used', skill: 'This skill no longer exists' },
  },
};

const ready = { state: 'ready', systemLines: promptSystemLines } as const;
const triage: RuleDraft = {
  command: 'triage',
  target: 'issue',
  labels: [],
  skill: '',
  kind: 'prompt',
  prompt: TRIAGE_PROMPT,
  agentId: 'agent-claude',
  agentLabel: 'Claude',
  enabled: true,
};

/** Skill / Custom prompt offered, skill chosen. */
export const SkillMode: Story = {
  args: {
    skills,
    agents,
    onChange: () => {},
    promptPreview: ready,
    value: { ...triage, command: 'code-build', labels: ['user-story'], skill: 'code-build', kind: 'skill' },
  },
};
export const PromptEmpty: Story = {
  args: {
    skills,
    agents,
    onChange: () => {},
    promptPreview: ready,
    value: { ...triage, prompt: '' },
  },
};
export const PromptFilled: Story = {
  args: { skills, agents, onChange: () => {}, promptPreview: ready, value: triage },
};
export const PromptOverLimit: Story = {
  args: {
    skills,
    agents,
    onChange: () => {},
    promptPreview: ready,
    value: { ...triage, prompt: `${TRIAGE_PROMPT}\n${'Check every linked issue as well. '.repeat(120)}` },
    errors: { prompt: 'Keep the prompt to 4000 characters or fewer.' },
  },
};
export const PromptPreviewLoading: Story = {
  args: { skills, agents, onChange: () => {}, promptPreview: { state: 'loading' }, value: triage },
};
export const PromptPreviewError: Story = {
  args: {
    skills,
    agents,
    onChange: () => {},
    promptPreview: { state: 'error', onRetry: () => {} },
    value: triage,
  },
};

/** The Model field: Default model first, then the provider's list, then Other model…. */
export const WithModelField: Story = {
  args: { skills, agents, onChange: () => {}, modelField, value: { ...triage, model: null } },
};
export const ModelPicked: Story = {
  args: {
    skills,
    agents,
    onChange: () => {},
    modelField,
    value: { ...triage, model: 'claude-haiku-4-5-20251001' },
  },
};
export const ModelTyped: Story = {
  args: { skills, agents, onChange: () => {}, modelField, value: { ...triage, model: 'sonnet' } },
};
export const ModelLoading: Story = {
  args: {
    skills,
    agents,
    onChange: () => {},
    modelField: { ...modelField, list: toModelList({ status: 'pending' }, null) },
    value: { ...triage, model: null },
  },
};
export const ModelListError: Story = {
  args: {
    skills,
    agents,
    onChange: () => {},
    modelField: { ...modelField, list: toModelList({ status: 'error' }, null) },
    value: { ...triage, model: null },
  },
};
export const ModelFieldError: Story = {
  args: {
    skills,
    agents,
    onChange: () => {},
    modelField,
    value: { ...triage, model: 'bad name' },
    errors: { model: 'Use 1 to 200 letters, digits or . _ : / @ [ ] + -, starting with a letter or digit.' },
  },
};

const withDefault = { skills, agents, defaultAgentName: 'Claude', onChange: () => {}, promptPreview: ready };
/** Saved on Project default: the first option, "Project default (<name>)". */
export const AgentProjectDefault: Story = {
  args: { ...withDefault, value: { ...triage, agentId: null, agentLabel: undefined } },
};
/** A rule that names an agent. */
export const AgentPicked: Story = {
  args: {
    ...withDefault,
    modelField,
    value: { ...triage, agentId: 'agent-codex', agentLabel: 'Codex - Work', model: null },
  },
};
/** The agent list is still loading: the select is disabled and shows "Loading agents…". */
export const AgentsLoading: Story = { args: { ...withDefault, agentsState: 'loading', value: triage } };
/** No agent:read: the select is locked and the rule keeps its agent. */
export const AgentLocked: Story = { args: { ...withDefault, agentLocked: true, agents: [], value: triage } };
/** The agent was deleted: shown as "<name> (unavailable)" with the reason. */
export const AgentGone: Story = {
  args: {
    ...withDefault,
    modelField,
    value: { ...triage, agentId: 'agent-deleted', agentLabel: 'Claude - Old', model: null },
  },
};

const schedule: RuleDraft = {
  name: 'Weekly wiki update',
  trigger: 'schedule',
  schedule: weeklySchedule,
  command: '',
  target: 'any',
  labels: [],
  skill: 'code-build',
  agentId: null,
  model: null,
  enabled: true,
};
const scheduled = {
  ...withDefault,
  modelField,
  timeZones: scheduleTimeZones,
  defaultTimeZone: 'Asia/Saigon',
  nextRuns: { kind: 'valid', times: weeklyNextRuns, timeZone: 'Asia/Saigon' } as const,
};
/** BR-4, BR-10: a command spawner: Name (empty uses the command), When by command, What, Who. */
export const CommandSpawner: Story = {
  args: {
    ...withDefault,
    modelField,
    timeZones: scheduleTimeZones,
    value: { ...triage, kind: 'skill', skill: 'code-build', name: '' },
  },
};
/** BR-10, BR-12: on a schedule, Weekly: On, At, Time zone, then Next runs. */
export const ScheduleWeekly: Story = { args: { ...scheduled, value: schedule } };
export const ScheduleHourly: Story = {
  args: {
    ...scheduled,
    value: { ...schedule, schedule: { ...weeklySchedule, repeats: 'hourly', minute: 15 } },
    nextRuns: {
      kind: 'valid',
      times: ['Fri 18 Dec, 15:15', 'Fri 18 Dec, 16:15', 'Fri 18 Dec, 17:15'],
      timeZone: 'Asia/Saigon',
    },
  },
};
export const ScheduleDaily: Story = {
  args: {
    ...scheduled,
    value: { ...schedule, schedule: { ...weeklySchedule, repeats: 'daily' } },
    nextRuns: {
      kind: 'valid',
      times: ['Sat 19 Dec, 09:00', 'Sun 20 Dec, 09:00', 'Mon 21 Dec, 09:00'],
      timeZone: 'Asia/Saigon',
    },
  },
};
export const ScheduleWeekdays: Story = {
  args: {
    ...scheduled,
    value: { ...schedule, schedule: { ...weeklySchedule, repeats: 'weekdays' } },
    nextRuns: {
      kind: 'valid',
      times: ['Mon 21 Dec, 09:00', 'Tue 22 Dec, 09:00', 'Wed 23 Dec, 09:00'],
      timeZone: 'Asia/Saigon',
    },
  },
};
export const ScheduleCustom: Story = {
  args: { ...scheduled, value: { ...schedule, schedule: { ...weeklySchedule, repeats: 'custom' } } },
};
/** BR-11, BR-12: a malformed custom cron: the Cron field error, Next runs shows the hint instead of times. */
export const ScheduleCustomInvalid: Story = {
  args: {
    ...scheduled,
    value: { ...schedule, schedule: { ...weeklySchedule, repeats: 'custom', cron: '0 9 * *' } },
    nextRuns: { kind: 'invalid' },
    errors: { cron: 'Use five fields: minute hour day month weekday.' },
  },
};
/** Next runs while it is worked out. */
export const ScheduleNextRunsComputing: Story = {
  args: { ...scheduled, value: schedule, nextRuns: { kind: 'computing' } },
};
/** BR-7: a scheduled spawner needs a name. */
export const ScheduleNameRequired: Story = {
  args: { ...scheduled, value: { ...schedule, name: '' }, errors: { name: 'Give the spawner a name.' } },
};
/** A scheduled custom prompt: the prompt works on the repository, with no ticket. */
export const SchedulePrompt: Story = {
  args: {
    ...scheduled,
    promptPreview: { state: 'ready', systemLines: scheduleSystemLines },
    value: { ...schedule, kind: 'prompt', skill: '', prompt: 'Update the wiki pages for the code merged this week.' },
  },
};
/** BR-37: the spawner's agent has no working credential: the Who section warns. */
export const AgentCredentialWarning: Story = {
  args: { ...scheduled, value: { ...schedule, agentId: 'agent-codex', agentLabel: 'Codex - Work' } },
};
/** The setup step: By command only, no When choice. */
export const SetupCommandOnly: Story = {
  args: { ...withDefault, commandOnly: true, spacious: true, value: { ...triage, kind: 'skill', skill: 'code-build' } },
};

// Where (Runners): the section after the form's other sections; the sentence ends with the runner clause.
const whereValue: RuleDraft = {
  command: 'code-build',
  target: 'issue',
  labels: ['user-story'],
  skill: 'code-build',
  agentId: 'agent-claude',
  agentLabel: 'Claude',
  enabled: true,
  runnerId: null,
};
const whereBase = { skills, agents, onChange: () => {} };
export const WhereProjectDefault: Story = {
  args: { ...whereBase, value: whereValue, where: { runners: runnerWhereOptions } },
};
export const WhereRunnerPicked: Story = {
  args: {
    ...whereBase,
    value: { ...whereValue, runnerId: runnerIds.largeBuild, runnerLabel: 'Large build' },
    where: { runners: runnerWhereOptions },
  },
};
export const WhereAboveMaximum: Story = {
  args: {
    ...whereBase,
    value: { ...whereValue, runnerId: runnerIds.gpu, runnerLabel: 'GPU experiments' },
    where: { runners: runnerWhereOptions },
  },
};
/** The picked runner was deleted since the form opened: a Where error, the save is refused (BR-44). */
export const WhereGone: Story = {
  args: {
    ...whereBase,
    value: { ...whereValue, runnerId: 'a9200000-0000-4000-8000-000000000099', runnerLabel: 'Old build box' },
    where: { runners: runnerWhereOptions },
  },
};
/** No `setup:read`: Where is locked and the spawner keeps its runner (BR-35). */
export const WhereLocked: Story = {
  args: {
    ...whereBase,
    value: { ...whereValue, runnerId: runnerIds.largeBuild, runnerLabel: 'Large build' },
    where: { runners: [], locked: true },
  },
};
