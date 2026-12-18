import { useState } from 'react';
import type { Meta, StoryObj } from '@storybook/react-vite';
import type { RuleDraft } from '../../spawners/src/components';
import { scheduleTimeZones, weeklySchedule } from '../../spawners/src/mocks';
import { runnerIds, runnerWhereOptions } from '../src/mocks';
import { SpawnerFormWhere, type SpawnerWhereProps } from './SpawnerPaneWhere';

// Design only (not promoted): #541's spawner form with Where after Who. See SpawnerPaneWhere.tsx.

const agents = [
  { id: 'agent-claude', label: 'Claude', provider: 'claude', needsCredential: true, connection: 'ok' as const },
];

const commandDraft: RuleDraft = {
  name: '',
  command: 'code-build',
  target: 'issue',
  labels: ['user-story'],
  skill: 'code-build',
  agentId: null,
  model: null,
  enabled: true,
};
const scheduleDraft: RuleDraft = {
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
};

function Stateful({ draft, where }: { draft: RuleDraft; where: SpawnerWhereProps }) {
  const [value, setValue] = useState(draft);
  const [runnerId, setRunnerId] = useState(where.value);
  return (
    <SpawnerFormWhere
      form={{
        value,
        onChange: setValue,
        skills: ['code-build', 'code-review', 'update-wiki'],
        agents,
        defaultAgentName: 'Claude',
        timeZones: scheduleTimeZones,
        defaultTimeZone: 'Asia/Saigon',
      }}
      where={{
        ...where,
        value: runnerId,
        currentName: runnerId === where.value ? where.currentName : undefined,
        onChange: setRunnerId,
      }}
    />
  );
}

const meta = {
  title: 'Next/runners/Components/SpawnerFormWhere',
  component: Stateful,
  decorators: [
    (S) => (
      <div style={{ width: 640 }}>
        <S />
      </div>
    ),
  ],
} satisfies Meta<typeof Stateful>;
export default meta;
type Story = StoryObj<typeof meta>;

const ready = { runners: runnerWhereOptions, state: 'ready' as const };

/** A new command spawner: Where starts on Project default, which names the current default runner. */
export const CommandProjectDefault: Story = {
  args: { draft: commandDraft, where: { ...ready, value: null } },
};
/** A scheduled spawner that names a runner: the card is picked and "What a run gets" shows its facts. */
export const ScheduleRunnerPicked: Story = {
  args: { draft: scheduleDraft, where: { ...ready, value: runnerIds.largeBuild, currentName: 'Large build' } },
};
/** The picked runner is above the project maximum (BR-41): the chip and the warn line under Where. */
export const AboveMaximum: Story = {
  args: { draft: scheduleDraft, where: { ...ready, value: runnerIds.gpu, currentName: 'GPU experiments' } },
};
/** The picked runner was deleted: shown as unavailable, and the save is refused (BR-44). */
export const RunnerGone: Story = {
  args: { draft: commandDraft, where: { ...ready, value: runnerIds.deleted, currentName: 'Old build box' } },
};
/** No `setup:read`: Where is locked and the spawner keeps its runner (BR-35). */
export const Locked: Story = {
  args: {
    draft: scheduleDraft,
    where: { runners: [], locked: true, value: runnerIds.largeBuild, currentName: 'Large build' },
  },
};
/** The runner list is still loading: the cards are disabled and the pick is kept. */
export const Loading: Story = {
  args: {
    draft: scheduleDraft,
    where: { runners: [], state: 'loading', value: runnerIds.largeBuild, currentName: 'Large build' },
  },
};
/** The runner list could not be read: the pick is kept. */
export const LoadError: Story = {
  args: {
    draft: scheduleDraft,
    where: { runners: [], state: 'error', value: runnerIds.largeBuild, currentName: 'Large build' },
  },
};
