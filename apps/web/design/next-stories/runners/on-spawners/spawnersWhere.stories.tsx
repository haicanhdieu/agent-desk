import type { Meta, StoryObj } from '@storybook/react-vite';
import type { ReactNode } from 'react';
import { agentModelsFixtures } from '@/mocks/dto/agentModels';
import { toModelList, type RuleDraft } from '../../spawners/src/components';
import type { RuleAgentOption } from '../../spawners/src/components/RuleSentence';
import {
  agentSettings,
  deskFrame,
  scheduledRules,
  scheduleTimeZones,
  skills,
  spawners,
  weeklyNextRuns,
  weeklySchedule,
} from '../../spawners/src/mocks';
import { DeskRules, type RulePaneProps } from '../../spawners/src/screens/DeskRules';
import { ProjectShellFrame } from '../../spawners/src/screens/projectShellFrame';
import { runnerIds, runnerWhereOptions } from '../src/mocks';
import { SpawnerPaneWhere, type SpawnerWhereProps } from './SpawnerPaneWhere';

// Design only (not promoted): the Spawners board of #541 with Where in its add and edit form. On promotion these
// become DeskSpawnerWhere* stories on the Spawners board (spec, Gate P2 (2)). The sentence at the top of the form
// and the list rows are still #541's: the runner clause and the runner chip join them on promotion.

const meta = {
  title: 'Next/runners/Screens/Spawners Where',
  parameters: { layout: 'fullscreen' },
} satisfies Meta;
export default meta;
type Story = StoryObj<typeof meta>;

const Shell = ({ children }: { children: ReactNode }) => (
  <ProjectShellFrame page="rules" fill crumbs={[{ label: 'Spawners' }]}>
    {children}
  </ProjectShellFrame>
);

const modelField = {
  list: toModelList({ status: 'success', data: agentModelsFixtures.live }, null),
  defaultModel: 'claude-opus-4-5-20251101',
  settingsHref: '#',
};
const agents: RuleAgentOption[] = [
  {
    id: 'agent-personal',
    label: 'Claude - Personal',
    provider: 'claude',
    needsCredential: true,
    model: 'claude-opus-4-5-20251101',
    connection: 'ok',
  },
  {
    id: 'agent-work',
    label: 'Claude - Work',
    provider: 'claude',
    needsCredential: true,
    model: 'claude-sonnet-4-5-20250929',
    connection: 'ok',
  },
];

const scheduleDraft = (patch: Partial<RuleDraft> = {}): RuleDraft => ({
  name: 'Weekly wiki update',
  trigger: 'schedule',
  schedule: weeklySchedule,
  command: '',
  target: 'any',
  labels: [],
  skill: 'update-wiki',
  agentId: null,
  model: null,
  enabled: true,
  ...patch,
});
const commandDraft: RuleDraft = {
  name: '',
  command: 'update-wiki',
  target: 'issue',
  labels: ['docs'],
  skill: 'update-wiki',
  agentId: null,
  model: null,
  enabled: true,
};
const nextRuns = { kind: 'valid' as const, times: weeklyNextRuns, timeZone: 'Asia/Saigon' };
const ready = { runners: runnerWhereOptions, state: 'ready' as const };
const largeBuild = { value: runnerIds.largeBuild, currentName: 'Large build' };

/** The Spawners page with the form open: #541's board, its form with Where after Who. */
const board = (
  pane: Partial<RulePaneProps> & { value: RuleDraft; where: SpawnerWhereProps },
  page: { tab?: 'all' | 'command' | 'schedule'; editingId?: string; rules?: typeof spawners } = {},
): Story => ({
  render: () => (
    <Shell>
      <DeskRules
        frame={deskFrame}
        rules={spawners}
        skills={skills.map((s) => s.name)}
        maxRunsPerTicket={agentSettings.maxRunsPerTicket}
        onRunNow={() => undefined}
        form={
          <SpawnerPaneWhere
            title="Edit spawner"
            onDelete={() => undefined}
            skills={['update-wiki', ...skills.map((s) => s.name)]}
            modelField={modelField}
            timeZones={scheduleTimeZones}
            defaultTimeZone="Asia/Saigon"
            agents={agents}
            defaultAgentName="Claude - Personal"
            onChange={() => undefined}
            onClose={() => undefined}
            onSave={() => undefined}
            {...pane}
          />
        }
        {...page}
      />
    </Shell>
  ),
});

/** New spawner by command: Where starts on Project default, which names the current default runner. */
export const DeskSpawnerWhereNewCommand: Story = {
  name: 'Spawners, new command spawner, Where on project default',
  ...board({
    title: 'New spawner',
    onDelete: undefined,
    value: commandDraft,
    where: { ...ready, value: null },
  }),
};

/** New spawner on a schedule with a named runner picked under Where. */
export const DeskSpawnerWhereNewSchedule: Story = {
  name: 'Spawners, new scheduled spawner, runner picked',
  ...board(
    { title: 'New spawner', onDelete: undefined, value: scheduleDraft({ name: '' }), nextRuns, where: { ...ready, ...largeBuild } },
    { tab: 'schedule', rules: scheduledRules },
  ),
};

/** Editing a scheduled spawner that runs on Large build. */
export const DeskSpawnerWhereEdit: Story = {
  name: 'Spawners, edit a spawner, runner picked',
  ...board({ value: scheduleDraft(), nextRuns, where: { ...ready, ...largeBuild } }, { editingId: 's1' }),
};

/** The picked runner is above the project maximum (BR-41): the chip and the warn line under Where. */
export const DeskSpawnerWhereAboveMax: Story = {
  name: 'Spawners, edit a spawner, runner above the maximum',
  ...board(
    { value: scheduleDraft(), nextRuns, where: { ...ready, value: runnerIds.gpu, currentName: 'GPU experiments' } },
    { editingId: 's1' },
  ),
};

/** The picked runner was deleted since the form opened: the save is refused with the Where error (BR-44). */
export const DeskSpawnerWhereGone: Story = {
  name: 'Spawners, edit a spawner, runner deleted, save refused',
  ...board(
    {
      value: scheduleDraft(),
      nextRuns,
      where: {
        ...ready,
        value: runnerIds.deleted,
        currentName: 'Old build box',
        error: 'This runner no longer exists. Pick another runner or the project default before you save.',
      },
    },
    { editingId: 's1' },
  ),
};

/** No `setup:read`: Where is locked and the spawner keeps its runner (BR-35). */
export const DeskSpawnerWhereLocked: Story = {
  name: 'Spawners, edit a spawner, no permission to list runners',
  ...board({ value: scheduleDraft(), nextRuns, where: { runners: [], locked: true, ...largeBuild } }, { editingId: 's1' }),
};

/** The runner list is still loading: the cards are disabled and the pick is kept. */
export const DeskSpawnerWhereLoading: Story = {
  name: 'Spawners, edit a spawner, runners loading',
  ...board(
    { value: scheduleDraft(), nextRuns, where: { runners: [], state: 'loading', ...largeBuild } },
    { editingId: 's1' },
  ),
};

/** The runner list could not be read: the pick is kept. */
export const DeskSpawnerWhereLoadError: Story = {
  name: 'Spawners, edit a spawner, runners could not load',
  ...board(
    { value: scheduleDraft(), nextRuns, where: { runners: [], state: 'error', ...largeBuild } },
    { editingId: 's1' },
  ),
};
