import type { Meta, StoryObj } from '@storybook/react-vite';
import type { ComponentProps, ReactElement, ReactNode } from 'react';
import type { ConnectionHealth } from '@agentdesk/contracts';
import { fn, userEvent, within } from 'storybook/test';
import {
  AddProjectMemberDialog,
  agentDestinationTitle,
  ChangeRoleDialog,
  InviteDialog,
  type AddProjectMemberDialogProps,
  type ChangeRoleDialogProps,
  type InviteDialogStep,
  type InviteDialogValues,
  type EnvSaveError,
  type PaginationProps,
  type RuleDraft,
} from '@/components';
import { ruleAgentWarning, type RuleAgentOption } from '@/components/RuleSentence';
import type { ProjectMemberRowView, Rule } from '@/mocks/types';
import { triggerSideCopy, webhookReasonCopy } from '@/mocks/connection';
import type { SectionView, SideTriggerView } from './DeskAgentPanels';
import type { SidePickerProps } from '@/components/SidePicker';
import { projectConnectionItems } from '@/mocks/dto/connections';
import { projectBoardLists, projectRepoLists } from '@/mocks/dto/boards';
import { providerFixtures } from '@/mocks/dto/providers';
import type { DeskFrameData } from './DeskFrame';
import {
  agentSettings,
  connectionCopy,
  connections,
  deskFrame as plainDeskFrame,
  inviteProjectOptions,
  inviteRoleOptions,
  invitationLink,
  envBoardSecretRows,
  envModeSecretRows,
  envSecretPolicies,
  envPagedSecretRows,
  envPagedVariableRows,
  envVariableRows,
  pagedRules,
  pagedSkills,
  pagedVersions,
  pagedAuditLastPage,
  projectAuditRows,
  projectAuditRowsExpired,
  projectAuditRowsNoEmail,
  manyPickerOptions,
  memberPickerOptions,
  pagedProjectMemberRows,
  projectMemberRows,
  projectRoleCards,
  promptSystemLines,
  rules,
  TRIAGE_PROMPT,
  setupDraft,
  setupPhases,
  setupPlugins,
  setupScript,
  setupTestTerminal,
  setupVersions,
  skillDiffDraft,
  skillPreviewSamples,
  skills,
  pausedRules,
  scheduledRules,
  scheduleTimeZones,
  spawners,
  weeklyNextRuns,
  weeklySchedule,
  PROJECT_MAXIMUM,
  runnerById,
  runnerIds,
  runnerListItems,
  runnerSetupWarnings,
  runnerSpawnerNames,
  runnerUsageText,
  runnerWhereOptions,
} from '@/mocks';
import {
  DeskRunners as DeskRunnersScreen,
  type DeskRunnersProps,
  type RunnerGeneralView,
  type RunnerPermissions,
} from './DeskRunners';
import type { RunnerSetupScriptProps } from './RunnerSetupScript';
import { DeskAudit as DeskAuditScreen } from './DeskAudit';
import { DeskMembers as DeskMembersScreen, type DeskMembersProps } from './DeskMembers';
import screenStyles from './Screens.module.css';
import { DeskAgent as DeskAgentBase, type AgentLimits, type DeskAgentProps } from './DeskAgent';
import type { DeskSetupEnvironmentProps, EnvListGroup } from './DeskSetupEnvironment';
import { DeskRules as DeskRulesScreen, RulePane } from './DeskRules';
import { DeskSkills as DeskSkillsScreen, type DeskSkillsProps } from './DeskSkills';
import { toModelList } from '@/components';
import { agentModelsFixtures } from '@/mocks/dto/agentModels';
import { StatusIcon, Toast, ToastRegion } from '@/ds';
import { ProjectShellFrame } from './projectShellFrame';
import { viewport } from './viewports';
import { resourceAuditRows } from '@/mocks/audit';

// Artboards come from canvas.json: DeskSkills, DeskSkillDelete, the DeskRulesAgent* boards, DeskRunnerScript, DeskRunnerScriptTest 1440x900; every Agent & settings board 1440x900 (the panel scrolls inside);
// DeskRulesAgentPrompt, DeskRulesAgentPromptNew, DeskRulesAgentPromptError 1440x1080.
const meta = {
  title: 'Screens/Desk',
  parameters: { layout: 'fullscreen' },
} satisfies Meta;
export default meta;
type Story = StoryObj<typeof meta>;

/** The project shell around the Spawners board: the page draws only its own header and body. */
const RulesShell = ({ children }: { children: ReactNode }) => (
  <ProjectShellFrame page="rules" fill crumbs={[{ label: 'Spawners' }]}>
    {children}
  </ProjectShellFrame>
);

/** The project shell around an Agent & settings board. */
const AgentShell = ({ children, crumb = 'Agents' }: { children: ReactNode; crumb?: string }) => (
  <ProjectShellFrame page="connections" fill crumbs={[{ label: crumb }]}>
    {children}
  </ProjectShellFrame>
);

const artboard = (height: number, crumb = 'Agents'): NonNullable<Story['decorators']> => [
  (S) => (
    <div style={{ width: 1440, height }}>
      <ProjectShellFrame page={null} height={height} crumbs={[{ label: crumb }]}>
        <S />
      </ProjectShellFrame>
    </div>
  ),
];

/** The project, connection and warning of the Desk boards; the shell around them is the artboard's. */
const deskFrame: DeskFrameData = plainDeskFrame;

// The Danger zone shows only when the caller can delete the project, so the owner boards pass a handler.
const DeskAgentScreen = (props: DeskAgentProps) => <DeskAgentBase onDeleteProject={() => undefined} {...props} />;

const skillsProps: DeskSkillsProps = {
  frame: deskFrame,
  skills,
  activeName: 'code-build',
  historyHref: 'https://github.com/harbor-labs/invoicer-api/blob/main/.claude/skills/code-build/SKILL.md',
  dirty: true,
  changedLines: [17],
  commitMessage: 'code-build: run dotnet format before opening the PR',
};

export const DeskSkills: Story = {
  name: 'Skills editor',
  decorators: artboard(900),
  globals: viewport(1440, 900),
  render: () => <DeskSkillsScreen {...skillsProps} />,
};

export const DeskSkillsHistoryUnavailable: Story = {
  name: 'Skills, no repository history',
  decorators: artboard(900),
  globals: viewport(1440, 900),
  render: () => <DeskSkillsScreen {...skillsProps} historyHref={undefined} />,
};

// The setup warning names the first in-use runner in a warning state; "Open runner" opens its Setup script tab (BR-48).
const setupWarningStory = (name: string, warning: NonNullable<DeskFrameData['warning']>): Story => ({
  name,
  decorators: artboard(900),
  globals: viewport(1440, 900),
  render: () => <DeskSkillsScreen {...skillsProps} frame={{ ...deskFrame, warning }} />,
});

export const DeskSkillsSetupWarning: Story = setupWarningStory(
  'Skills, setup warning, runner script changed',
  runnerSetupWarnings.changed,
);
export const DeskSkillsSetupWarningFailed: Story = setupWarningStory(
  'Skills, setup warning, runner test failed',
  runnerSetupWarnings.failed,
);
export const DeskSkillsSetupWarningUntested: Story = setupWarningStory(
  'Skills, setup warning, runner not tested',
  runnerSetupWarnings.untested,
);

const pending = () => new Promise<never>(() => undefined);
const previewProps: DeskSkillsProps = {
  ...skillsProps,
  activeName: 'qa-e2e',
  historyHref: 'https://github.com/harbor-labs/invoicer-api/blob/main/.claude/skills/qa-e2e/SKILL.md',
  dirty: false,
  changedLines: [],
  view: 'preview',
};
const emptyBodySkills = skills.map((s) =>
  s.name === 'qa-e2e' ? { ...s, body: skillPreviewSamples.frontMatterOnly } : s,
);

export const DeskSkillsPreview: Story = {
  name: 'Skills, preview',
  decorators: artboard(900),
  globals: viewport(1440, 900),
  render: () => <DeskSkillsScreen {...previewProps} />,
};

export const DeskSkillsPreviewEmpty: Story = {
  name: 'Skills, preview empty',
  decorators: artboard(900),
  globals: viewport(1440, 900),
  render: () => <DeskSkillsScreen {...previewProps} skills={emptyBodySkills} />,
};

export const DeskSkillsPreviewLoading: Story = {
  name: 'Skills, preview loading',
  decorators: artboard(900),
  globals: viewport(1440, 900),
  render: () => <DeskSkillsScreen {...previewProps} preview={{ load: pending }} />,
};

export const DeskSkillsPreviewError: Story = {
  name: 'Skills, preview error',
  decorators: artboard(900),
  globals: viewport(1440, 900),
  render: () => <DeskSkillsScreen {...previewProps} preview={{ load: () => Promise.reject(new Error('offline')) }} />,
};

export const DeskSkillsPreviewDiagramLoading: Story = {
  name: 'Skills, preview diagram loading',
  decorators: artboard(900),
  globals: viewport(1440, 900),
  render: () => <DeskSkillsScreen {...previewProps} preview={{ loadMermaid: pending }} />,
};

export const DeskSkillsDiff: Story = {
  name: 'Skills, diff',
  decorators: artboard(900),
  globals: viewport(1440, 900),
  render: () => <DeskSkillsScreen {...skillsProps} changedLines={[]} view="diff" initialDraft={skillDiffDraft} />,
};

export const DeskSkillsDiffEmpty: Story = {
  name: 'Skills, diff empty',
  decorators: artboard(900),
  globals: viewport(1440, 900),
  render: () => <DeskSkillsScreen {...skillsProps} dirty={false} changedLines={[]} view="diff" />,
};

export const DeskSkillDelete: Story = {
  name: 'Skills, delete confirmation',
  decorators: artboard(900),
  globals: viewport(1440, 900),
  render: () => <DeskSkillsScreen {...skillsProps} deleting="code-e2e" rulesUsing={['/code-e2e']} />,
};

export const DeskSkillsSubmitting: Story = {
  name: 'Skills, submitting',
  decorators: artboard(900),
  globals: viewport(1440, 900),
  render: () => <DeskSkillsScreen {...skillsProps} committing />,
};

const changeRequest = {
  sourceBranch: 'agent-desk/skill-update-code-build-m3k9x2',
  targetBranch: 'main',
  url: 'https://example.com/harbor-labs/invoicer-api/pull/42',
} as const;

export const DeskSkillsSubmittedForReview: Story = {
  name: 'Skills, changes submitted for review',
  decorators: artboard(900),
  globals: viewport(1440, 900),
  render: () => (
    <DeskSkillsScreen
      {...skillsProps}
      submission={{ action: 'save', ...changeRequest }}
      onDismissSubmission={() => {}}
    />
  ),
};

export const DeskSkillDeleteSubmitting: Story = {
  name: 'Skills, delete submitting',
  decorators: artboard(900),
  globals: viewport(1440, 900),
  render: () => <DeskSkillsScreen {...skillsProps} deleting="code-e2e" deletePending />,
};

export const DeskSkillDeleteSubmittedForReview: Story = {
  name: 'Skills, deletion submitted for review',
  decorators: artboard(900),
  globals: viewport(1440, 900),
  render: () => (
    <DeskSkillsScreen
      {...skillsProps}
      dirty={false}
      submission={{ action: 'delete', ...changeRequest, sourceBranch: 'agent-desk/skill-delete-code-e2e-m3k9x2' }}
      onDismissSubmission={() => {}}
    />
  ),
};

const modelField = {
  list: toModelList({ status: 'success', data: agentModelsFixtures.live }, null),
  defaultModel: 'claude-opus-4-5-20251101',
  settingsHref: '#',
};

/** The agents the rule form offers (names as the boards draw them). */
const ruleAgents: RuleAgentOption[] = [
  {
    id: 'agent-legacy',
    label: 'Claude - Legacy key',
    provider: 'claude',
    needsCredential: true,
    model: 'claude-opus-4-5-20251101',
    connection: 'ok',
  },
  {
    id: 'agent-personal',
    label: 'Claude - Personal',
    provider: 'claude',
    needsCredential: true,
    model: 'claude-opus-4-5-20251101',
    connection: 'ok',
  },
  {
    id: 'agent-staging',
    label: 'Claude - Staging',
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
  {
    id: 'agent-reviews',
    label: 'Codex - Reviews',
    provider: 'codex',
    needsCredential: true,
    model: 'gpt-5-codex',
    connection: 'no_credential',
  },
  {
    id: 'agent-opencode',
    label: 'OpenCode',
    provider: 'opencode',
    needsCredential: false,
    connection: 'no_credential',
  },
];

/** The list the boards share: the first rule's agent has no working credential, so its row warns. */
const agentRules: Rule[] = rules.map((r) =>
  r.id === 'r3'
    ? { ...r, agentId: 'agent-reviews', agentLabel: 'Codex - Reviews', warning: ruleAgentWarning(ruleAgents[4]!) }
    : r,
);

const agentRuleDraft = (patch: Partial<RuleDraft>): RuleDraft => ({
  command: 'triage',
  target: 'issue',
  labels: [],
  skill: '',
  kind: 'prompt',
  prompt: TRIAGE_PROMPT,
  agentId: 'agent-personal',
  agentLabel: 'Claude - Personal',
  model: null,
  enabled: true,
  ...patch,
});

const rulesAgentBoard = (
  pane: Partial<ComponentProps<typeof RulePane>> & { value: RuleDraft },
  list: Rule[] = agentRules,
): Story => ({
  render: () => (
    <RulesShell>
      <DeskRulesScreen
        frame={deskFrame}
        rules={list}
        skills={skills.map((s) => s.name)}
        editingId="r6"
        maxRunsPerTicket={agentSettings.maxRunsPerTicket}
        form={
          <RulePane
            title="Edit spawner"
            skills={skills.map((s) => s.name)}
            modelField={modelField}
            promptPreview={promptReady}
            onChange={() => undefined}
            onClose={() => undefined}
            onSave={() => undefined}
            onDelete={() => undefined}
            {...pane}
          />
        }
      />
    </RulesShell>
  ),
});

/** An agent picked in the rule form: the model resets to Default model and its help names that agent. */
export const DeskRulesAgent: Story = {
  name: 'Spawners, agent picked',
  ...rulesAgentBoard({
    value: agentRuleDraft({ agentId: 'agent-work', agentLabel: 'Claude - Work' }),
    agents: ruleAgents,
    defaultAgentName: 'Claude - Personal',
  }),
};

/** The rule's agent was deleted: the select keeps its name marked unavailable and the help says to pick another. */
export const DeskRulesAgentGone: Story = {
  name: 'Spawners, agent deleted',
  ...rulesAgentBoard({
    value: agentRuleDraft({ agentId: 'agent-deleted', agentLabel: 'Claude - Legacy key' }),
    agents: ruleAgents,
    defaultAgentName: 'Claude - Personal',
  }),
};

/** The agent list is still loading: the select is disabled and shows "Loading agents…". */
export const DeskRulesAgentLoading: Story = {
  name: 'Spawners, agent list loading',
  ...rulesAgentBoard({ value: agentRuleDraft({}), agentsState: 'loading' }),
};

/** The reader may not list agents: the select is locked on the rule's own agent. */
export const DeskRulesAgentLocked: Story = {
  name: 'Spawners, no permission to list agents',
  ...rulesAgentBoard({ value: agentRuleDraft({}) }),
};

/** A rule on the project default, and a row whose agent has no working credential. */
export const DeskRulesAgentWarning: Story = {
  name: 'Spawners, agent without credential',
  ...rulesAgentBoard({
    value: agentRuleDraft({ agentId: null, agentLabel: undefined }),
    agents: ruleAgents,
    defaultAgentName: 'Claude - Personal',
  }),
};

// Where (#541 adds Who and When around it): the runner each run of the open rule starts on, and the runner chip on
// the rows that name one (r1 on Large build, r2 on Default, which is also the current default runner).
const runnerRules: Rule[] = agentRules.map((r) =>
  r.id === 'r1'
    ? { ...r, runnerId: runnerIds.largeBuild, runnerLabel: 'Large build' }
    : r.id === 'r2'
      ? { ...r, runnerId: runnerIds.default, runnerLabel: 'Default' }
      : { ...r, runnerId: null },
);
const whereBoard = (
  draft: Partial<RuleDraft>,
  where: Partial<NonNullable<ComponentProps<typeof RulePane>['where']>> = {},
  pane: Partial<ComponentProps<typeof RulePane>> = {},
): Story =>
  rulesAgentBoard(
    {
      value: agentRuleDraft(draft),
      agents: ruleAgents,
      defaultAgentName: 'Claude - Personal',
      where: { runners: runnerWhereOptions, state: 'ready', ...where },
      ...pane,
    },
    runnerRules,
  );

export const DeskRulesWhere: Story = {
  name: 'Routing rules, Where, runner picked',
  ...whereBoard({ runnerId: runnerIds.largeBuild, runnerLabel: 'Large build' }),
};

export const DeskRulesWhereProjectDefault: Story = {
  name: 'Routing rules, Where, project default',
  ...whereBoard({ runnerId: null }),
};

export const DeskRulesWhereAboveMax: Story = {
  name: 'Routing rules, Where, runner above the maximum',
  ...whereBoard({ runnerId: runnerIds.gpu, runnerLabel: 'GPU experiments' }),
};

export const DeskRulesWhereGone: Story = {
  name: 'Routing rules, Where, runner deleted, save refused',
  ...whereBoard(
    { runnerId: runnerIds.deleted, runnerLabel: 'Old build box' },
    {},
    {
      errors: { runnerId: 'This runner no longer exists. Pick another runner or the project default before you save.' },
    },
  ),
};

export const DeskRulesWhereLocked: Story = {
  name: 'Routing rules, Where, no permission to list runners',
  ...whereBoard({ runnerId: runnerIds.largeBuild, runnerLabel: 'Large build' }, { runners: [], locked: true }),
};

/** Fits the window: a short canvas with a long list, so the list's own scroll box and the pinned header and pager show. */
export const DeskRulesAgentFitsViewport: Story = {
  name: 'Spawners, fits the window',
  decorators: [
    (S) => (
      <div style={{ width: 1440, height: 560 }}>
        <S />
      </div>
    ),
  ],
  globals: viewport(1440, 900),
  render: () => (
    <RulesShell>
      <DeskRulesScreen
        frame={deskFrame}
        rules={pagedRules(20)}
        skills={skills.map((s) => s.name)}
        maxRunsPerTicket={agentSettings.maxRunsPerTicket}
        pagination={pagination(1, 24)}
      />
    </RulesShell>
  ),
};

const promptReady = { state: 'ready', systemLines: promptSystemLines } as const;

/** Editing a custom prompt rule: the prompt, its counter and the read-only lines Agent Desk adds. */
export const DeskRulesAgentPrompt: Story = {
  name: 'Spawners, custom prompt',
  render: () => (
    <RulesShell>
      <DeskRulesScreen
        frame={deskFrame}
        rules={rules}
        skills={skills.map((s) => s.name)}
        editingId="r6"
        maxRunsPerTicket={agentSettings.maxRunsPerTicket}
        promptPreview={promptReady}
        modelField={modelField}
      />
    </RulesShell>
  ),
};

/** New custom prompt rule: nothing typed yet, the system lines still loading. */
export const DeskRulesAgentPromptNew: Story = {
  name: 'Spawners, new custom prompt',
  render: () => (
    <RulesShell>
      <DeskRulesScreen
        frame={deskFrame}
        rules={rules}
        skills={skills.map((s) => s.name)}
        maxRunsPerTicket={agentSettings.maxRunsPerTicket}
        form={
          <RulePane
            title="New spawner"
            value={{
              command: 'release-notes',
              target: 'pr',
              labels: [],
              skill: '',
              kind: 'prompt',
              prompt: '',
              agentId: 'agent-claude',
              agentLabel: 'Claude',
              enabled: true,
            }}
            skills={skills.map((s) => s.name)}
            modelField={modelField}
            promptPreview={{ state: 'loading' }}
            onChange={() => undefined}
            onClose={() => undefined}
            onSave={() => undefined}
          />
        }
      />
    </RulesShell>
  ),
};

/** Prompt over the limit, and the system lines failed to load. */
export const DeskRulesAgentPromptError: Story = {
  name: 'Spawners, custom prompt errors',
  render: () => (
    <RulesShell>
      <DeskRulesScreen
        frame={deskFrame}
        rules={rules}
        skills={skills.map((s) => s.name)}
        editingId="r6"
        maxRunsPerTicket={agentSettings.maxRunsPerTicket}
        form={
          <RulePane
            title="Edit spawner"
            value={{
              command: 'triage',
              target: 'issue',
              labels: [],
              skill: '',
              kind: 'prompt',
              prompt: `${TRIAGE_PROMPT}\n${'Check every linked issue as well. '.repeat(120)}`,
              agentId: 'agent-claude',
              agentLabel: 'Claude',
              enabled: true,
            }}
            skills={skills.map((s) => s.name)}
            modelField={modelField}
            promptPreview={{ state: 'error', onRetry: () => undefined }}
            errors={{ prompt: 'Keep the prompt to 4000 characters or fewer.' }}
            onChange={() => undefined}
            onClose={() => undefined}
            onSave={() => undefined}
            onDelete={() => undefined}
          />
        }
      />
    </RulesShell>
  ),
};

/** New rule pane after a save the server refused: a duplicate command (409 with pointer /command). */
export const DeskRulesAgentNewRuleError: Story = {
  name: 'Spawners, new rule refused',
  render: () => (
    <RulesShell>
      <DeskRulesScreen
        frame={deskFrame}
        rules={rules}
        skills={skills.map((s) => s.name)}
        maxRunsPerTicket={agentSettings.maxRunsPerTicket}
        form={
          <RulePane
            title="New spawner"
            value={{
              command: 'code-build',
              target: 'pr',
              labels: [],
              skill: 'code-build',
              agentId: 'agent-claude',
              agentLabel: 'Claude',
              enabled: true,
            }}
            skills={skills.map((s) => s.name)}
            modelField={modelField}
            errors={{ command: 'A spawner for /code-build already exists in this project.' }}
            onChange={() => undefined}
            onClose={() => undefined}
            onSave={() => undefined}
          />
        }
      />
    </RulesShell>
  ),
};

/** A scheduled spawner as the form edits it (the requirement's example: Mondays at 09:00 Asia/Saigon). */
const scheduleDraft = (patch: Partial<RuleDraft>): RuleDraft => ({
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

const scheduleFormProps = {
  skills: ['update-wiki', ...skills.map((s) => s.name)],
  modelField,
  timeZones: scheduleTimeZones,
  defaultTimeZone: 'Asia/Saigon',
  agents: ruleAgents,
  defaultAgentName: 'Claude - Personal',
  onChange: () => undefined,
  onClose: () => undefined,
  onSave: () => undefined,
};

/** The Spawners page with an open form, on the tab the URL holds. */
const spawnersBoard = (
  pane: (Partial<ComponentProps<typeof RulePane>> & { value: RuleDraft }) | null,
  page: Partial<ComponentProps<typeof DeskRulesScreen>> = {},
): Story => ({
  render: () => (
    <RulesShell>
      <DeskRulesScreen
        frame={deskFrame}
        rules={spawners}
        skills={skills.map((s) => s.name)}
        maxRunsPerTicket={agentSettings.maxRunsPerTicket}
        onRunNow={() => undefined}
        {...(pane && {
          form: <RulePane title="Edit spawner" onDelete={() => undefined} {...scheduleFormProps} {...pane} />,
        })}
        {...page}
      />
    </RulesShell>
  ),
});

/** BR-21, BR-22: the All tab: command rows (slash icon, runs and last run) and scheduled rows (clock icon, next run). */
export const DeskSpawnersSchedule: Story = {
  name: 'Spawners, both kinds',
  ...spawnersBoard(null),
};

/** BR-22: the Scheduled tab lists the scheduled spawners only; Paused shows its reason (BR-29). */
export const DeskSpawnersScheduledTab: Story = {
  name: 'Spawners, Scheduled tab',
  ...spawnersBoard(null, { tab: 'schedule', rules: scheduledRules }),
};

/** BR-22: the By command tab. */
export const DeskSpawnersCommandTab: Story = {
  name: 'Spawners, By command tab',
  ...spawnersBoard(null, { tab: 'command', rules }),
};

/** BR-22: an empty Scheduled tab has its own empty state. */
export const DeskSpawnersEmptyScheduled: Story = {
  name: 'Spawners, Scheduled tab empty',
  ...spawnersBoard(null, { tab: 'schedule', rules: [] }),
};

/** BR-22: an empty By command tab. */
export const DeskSpawnersEmptyCommand: Story = {
  name: 'Spawners, By command tab empty',
  ...spawnersBoard(null, { tab: 'command', rules: [] }),
};

/** BR-4, BR-10, BR-12, BR-43: New spawner on a schedule: Name, When, What, Who; the header switch; Next runs; no Delete. */
export const DeskSpawnerNewSchedule: Story = {
  name: 'Spawners, new scheduled spawner',
  ...spawnersBoard(
    {
      title: 'New spawner',
      onDelete: undefined,
      value: scheduleDraft({ name: '' }),
      nextRuns: { kind: 'valid', times: weeklyNextRuns, timeZone: 'Asia/Saigon' },
    },
    { tab: 'schedule', rules: scheduledRules },
  ),
};

/** BR-4, BR-10, BR-43: New spawner by command (the default When): Command, Posted on, labels; no Delete. */
export const DeskSpawnerNewCommand: Story = {
  name: 'Spawners, new command spawner',
  ...spawnersBoard({
    title: 'New spawner',
    onDelete: undefined,
    value: {
      name: '',
      command: 'update-wiki',
      target: 'issue',
      labels: ['docs'],
      skill: 'update-wiki',
      agentId: null,
      model: null,
      enabled: true,
    },
  }),
};

/** BR-18, BR-43: editing a scheduled spawner: Delete spawner on the left (danger), Cancel and Save changes on the right. */
export const DeskSpawnerEditSchedule: Story = {
  name: 'Spawners, edit a scheduled spawner',
  ...spawnersBoard(
    { value: scheduleDraft({}), nextRuns: { kind: 'valid', times: weeklyNextRuns, timeZone: 'Asia/Saigon' } },
    { editingId: 's1' },
  ),
};

/** BR-11: a custom cron that fires more often than every 15 minutes: the Cron field error, Next runs shows the hint. */
export const DeskSpawnerCustomCronError: Story = {
  name: 'Spawners, custom cron refused',
  ...spawnersBoard(
    {
      value: scheduleDraft({ schedule: { ...weeklySchedule, repeats: 'custom', cron: '*/5 * * * *' } }),
      errors: { cron: 'Runs at least 15 minutes apart. This cron runs every 5 minutes.' },
      nextRuns: { kind: 'invalid' },
    },
    { editingId: 's1' },
  ),
};

/** BR-7, BR-8: a scheduled spawner saved with no name, and a name another spawner already has. */
export const DeskSpawnerNameError: Story = {
  name: 'Spawners, name required',
  ...spawnersBoard({
    title: 'New spawner',
    onDelete: undefined,
    value: scheduleDraft({ name: '' }),
    errors: { name: 'Give the spawner a name.' },
    nextRuns: { kind: 'valid', times: weeklyNextRuns, timeZone: 'Asia/Saigon' },
  }),
};

/** BR-8: the name is taken by another spawner of the project (any case). */
export const DeskSpawnerNameTaken: Story = {
  name: 'Spawners, name taken',
  ...spawnersBoard({
    title: 'New spawner',
    onDelete: undefined,
    value: scheduleDraft({ name: 'weekly wiki update' }),
    errors: { name: 'Another spawner in this project is called Weekly wiki update.' },
    nextRuns: { kind: 'valid', times: weeklyNextRuns, timeZone: 'Asia/Saigon' },
  }),
};

/** BR-28, BR-29, BR-33: a row Paused for each system reason; Run now is disabled with the reason. */
export const DeskSpawnerPaused: Story = {
  name: 'Spawners, paused',
  ...spawnersBoard(null, { tab: 'schedule', rules: pausedRules }),
  play: async ({ canvasElement }) => {
    await userEvent.click(within(canvasElement).getByRole('button', { name: 'More actions for Weekly wiki update 3' }));
  },
};

/** BR-31: Run now on a scheduled row is on its way: the menu item is disabled and busy. */
export const DeskSpawnerRunNowPending: Story = {
  name: 'Spawners, Run now pending',
  ...spawnersBoard(null, { tab: 'schedule', rules: scheduledRules, runNowPendingId: 's1' }),
  play: async ({ canvasElement }) => {
    await userEvent.click(within(canvasElement).getByRole('button', { name: 'More actions for Weekly wiki update' }));
  },
};

/** BR-31, BR-32: the toasts of Run now: started, and refused while a run from the spawner is still going. */
export const DeskSpawnerRunNowToasts: Story = {
  name: 'Spawners, Run now toasts',
  render: () => (
    <>
      <RulesShell>
        <DeskRulesScreen
          frame={deskFrame}
          rules={scheduledRules}
          tab="schedule"
          skills={skills.map((s) => s.name)}
          maxRunsPerTicket={agentSettings.maxRunsPerTicket}
          onRunNow={() => undefined}
        />
      </RulesShell>
      <ToastRegion>
        <Toast tone="ok" title="Run started" onDismiss={() => undefined} />
        <Toast tone="err" title="A run from this spawner is still going." onDismiss={() => undefined} />
      </ToastRegion>
    </>
  ),
};

/** BR-19: Delete spawner asks first; Keep it changes nothing. */
export const DeskSpawnerDeleteConfirm: Story = {
  name: 'Spawners, delete confirm',
  ...spawnersBoard(
    { value: scheduleDraft({}), nextRuns: { kind: 'valid', times: weeklyNextRuns, timeZone: 'Asia/Saigon' } },
    {
      editingId: 's1',
      confirmDelete: {
        name: 'Weekly wiki update',
        state: 'confirm',
        onKeep: () => undefined,
        onDelete: () => undefined,
      },
    },
  ),
};

/** The delete failed: the dialog keeps the error and the request id. */
export const DeskSpawnerDeleteError: Story = {
  name: 'Spawners, delete failed',
  ...spawnersBoard(
    { value: scheduleDraft({}), nextRuns: { kind: 'valid', times: weeklyNextRuns, timeZone: 'Asia/Saigon' } },
    {
      editingId: 's1',
      confirmDelete: {
        name: 'Weekly wiki update',
        state: 'error',
        error: { title: 'Something went wrong', requestId: 'req_8f3a21' },
        onKeep: () => undefined,
        onDelete: () => undefined,
      },
    },
  ),
};

/** BR-37: the spawner's agent has no working credential: the form and the row warn. */
export const DeskSpawnerAgentWarning: Story = {
  name: 'Spawners, agent without credential',
  ...spawnersBoard(
    {
      value: scheduleDraft({ agentId: 'agent-reviews', agentLabel: 'Codex - Reviews' }),
      nextRuns: { kind: 'valid', times: weeklyNextRuns, timeZone: 'Asia/Saigon' },
    },
    {
      editingId: 's1',
      rules: spawners.map((r) =>
        r.id === 's1'
          ? {
              ...r,
              agentId: 'agent-reviews',
              agentLabel: 'Codex - Reviews',
              warning: ruleAgentWarning(ruleAgents[4]!),
            }
          : r,
      ),
    },
  ),
};

const ok = <StatusIcon status="succeeded" size={12} />;

const github = (last: { term: string; text: string }) => [
  {
    term: 'App installation',
    value: (
      <span className="row" style={{ gap: 6 }}>
        {ok}harbor-labs, 1 repository
      </span>
    ),
  },
  { term: 'Repository', value: <span className="mono">harbor-labs/invoicer-api</span> },
  {
    term: last.term,
    value: (
      <span className="row" style={{ gap: 6 }}>
        {ok}
        {last.text}
      </span>
    ),
  },
  {
    term: 'Default branch',
    value: (
      <>
        <span className="mono">main</span> <span className="faint">protected, bot can commit skills</span>
      </>
    ),
  },
];

const agentLimits: AgentLimits = {
  timeoutMinutes: 30,
  pausedKeepMinutes: 1440,
  doneKeepMinutes: 120,
  idleEndMinutes: 10,
  maxConcurrent: 2,
  maxRunsPerTicket: 10,
  autoResumeMax: 5,
};
const agentGithub = github({
  term: connectionCopy.lastEventTerm,
  text: 'issue_comment, 2 min ago, accepted (webhook)',
});
const pollingGithub = github({ term: connectionCopy.lastCheckedTerm, text: '20s ago, no new comments (polling)' });

const noop = () => undefined;

/** An Agent & settings board: the Repository and board destination unless the board says otherwise. One 1440x900 artboard; the panel scrolls. */
const agentBoard = (name: string, props: Partial<DeskAgentProps>, play?: Story['play']): Story => ({
  name,
  render: () => (
    <AgentShell crumb={agentDestinationTitle(props.tab)}>
      <DeskAgentScreen frame={deskFrame} limits={agentLimits} github={agentGithub} {...props} />
    </AgentShell>
  ),
  play,
});

// GitHub connection
const githubBoard = (name: string, props: Partial<DeskAgentProps>): Story =>
  agentBoard(name, { tab: 'github', ...props });
export const DeskAgentGitHub: Story = githubBoard('GitHub connection', {});
export const DeskAgentGitHubPolling: Story = githubBoard('GitHub connection, polling', {
  connection: connections.pollingOk,
  github: pollingGithub,
});
export const DeskAgentGitHubCheckingNow: Story = githubBoard('GitHub connection, checking now', {
  connection: connections.pollingOk,
  checkingNow: true,
  github: pollingGithub,
});
export const DeskAgentGitHubCheckRefused: Story = githubBoard('GitHub connection, check refused', {
  connection: connections.pollingRevoked,
  checkNowError: "Polling is paused: the connection's token was revoked. Reconnect it, then check again.",
  github: github({ term: connectionCopy.lastCheckedTerm, text: '2 hours ago (polling)' }),
});
export const DeskAgentGitHubTriggerError: Story = githubBoard('GitHub connection, saving the trigger mode failed', {
  triggerError: 'Internal server error',
});
export const DeskAgentGitHubLoading: Story = githubBoard('GitHub connection, loading', { githubState: 'loading' });
export const DeskAgentGitHubError: Story = githubBoard('GitHub connection, could not load', {
  githubState: 'error',
  githubError: { requestId: 'req_01JDE7Q3M9KT' },
});

// Repository and board: a Repository section and a Board section, each its own state.
const sectionsHref = '/o/harbor-labs/p/invoicer-api/desk/connections';
const inProgress = { runsInProgress: 2, runsHref: '/o/harbor-labs/p/invoicer-api/runs' };
const { githubBoth, githubNeedsReconnect, jiraBoardOnly } = projectConnectionItems;
const everyConnection = [githubBoth, githubNeedsReconnect, jiraBoardOnly];
const repoItems = (projectRepoLists[githubBoth.id] ?? []).map((r) => ({ path: r.repoPath, label: r.repoPath }));
const boardItems = (projectBoardLists[jiraBoardOnly.id] ?? []).map((b) => ({ path: b.path, label: b.name }));
const REPO_PATH = 'harbor-labs/invoicer-api';

const sidePicker = (side: 'code' | 'board', over: Partial<SidePickerProps> = {}): SidePickerProps => ({
  side,
  connections: everyConnection,
  providers: providerFixtures,
  value: { connectionId: null, path: null },
  items: { state: 'idle', list: [] },
  onConnectionChange: noop,
  onPathChange: noop,
  ...over,
});
const notSet = (side: 'code' | 'board', over: Partial<SectionView> = {}): SectionView => ({
  state: 'not_set',
  picker: sidePicker(side),
  saving: false,
  mappingCount: 0,
  ...over,
});
const connectFirst = (side: 'code' | 'board'): SectionView => ({
  ...notSet(side),
  state: 'connect_first',
  picker: sidePicker(side, { connections: [] }),
});
/** The repository on GitHub, with its picker preselected (what Change opens). */
const repositorySet = (over: Partial<SectionView> = {}): SectionView => ({
  state: 'set',
  summary: { provider: 'GitHub', account: 'harbor-labs', path: REPO_PATH, health: 'working' },
  picker: sidePicker('code', {
    value: { connectionId: githubBoth.id, path: REPO_PATH },
    items: { state: 'ready', list: repoItems },
  }),
  saving: false,
  mappingCount: 3,
  ...over,
});
/** The board on Jira (the default), or on the same GitHub connection as the repository. */
const boardSet = (over: Partial<SectionView> = {}, same = false): SectionView => ({
  state: 'set',
  summary: same
    ? { provider: 'GitHub', account: 'harbor-labs', path: REPO_PATH, health: 'working' }
    : { provider: 'Jira', account: 'harbor-labs.atlassian.net', path: 'ACME', health: 'working' },
  picker: sidePicker('board', {
    value: same ? { connectionId: githubBoth.id, path: REPO_PATH } : { connectionId: jiraBoardOnly.id, path: 'ACME' },
    items: { state: 'ready', list: same ? repoItems : boardItems },
  }),
  saving: false,
  mappingCount: 3,
  ...over,
});

type SectionsPanel = NonNullable<DeskAgentProps['connectionPanel']>;
const sectionsPanel = (parts: Partial<SectionsPanel> = {}): SectionsPanel => ({
  repository: repositorySet(),
  board: boardSet(),
  sameConnection: false,
  connectionsHref: sectionsHref,
  onSave: noop,
  onClear: noop,
  onSwitchToPolling: noop,
  onTriggerSave: noop,
  ...parts,
});
const sectionsBoard = (
  name: string,
  panel: Partial<SectionsPanel> = {},
  deskProps: Partial<DeskAgentProps> = {},
): Story => ({
  name,
  render: () => (
    <AgentShell crumb="Repository and board">
      <DeskAgentScreen
        frame={deskFrame}
        limits={agentLimits}
        tab="github"
        connectionPanel={sectionsPanel(panel)}
        {...deskProps}
      />
    </AgentShell>
  ),
});

const connectionBoard = (name: string, boardHealth: ConnectionHealth): Story =>
  sectionsBoard(name, {
    board: boardSet({
      summary: { provider: 'Jira', account: 'harbor-labs.atlassian.net', path: 'ACME', health: boardHealth },
    }),
  });
export const DeskAgentConnection: Story = connectionBoard('Repository and board, both working', 'working');
export const DeskAgentConnectionNeedsReconnect: Story = connectionBoard(
  'Repository and board, the board needs reconnect',
  'needs_reconnect',
);
export const DeskAgentConnectionUnavailable: Story = connectionBoard(
  'Repository and board, the board plugin is unavailable',
  'unavailable',
);

// Every state of a section: no plugin, the picker, the summary, Change, Clear and the refusals.
export const DeskAgentConnectionNoPlugins: Story = sectionsBoard('Repository and board, no plugin connected', {
  repository: connectFirst('code'),
  board: connectFirst('board'),
});
export const DeskAgentConnectionNotSet: Story = sectionsBoard('Repository and board, plugins connected, nothing set', {
  repository: notSet('code'),
  board: notSet('board'),
});
export const DeskAgentConnectionPickerSelected: Story = sectionsBoard('Repository and board, a repository picked', {
  repository: notSet('code', {
    picker: sidePicker('code', {
      value: { connectionId: githubBoth.id, path: REPO_PATH },
      items: { state: 'ready', list: repoItems },
    }),
  }),
  board: notSet('board'),
});
export const DeskAgentConnectionPickerLoading: Story = sectionsBoard('Repository and board, the repositories load', {
  repository: notSet('code', {
    picker: sidePicker('code', {
      value: { connectionId: githubBoth.id, path: null },
      items: { state: 'loading', list: [] },
    }),
  }),
  board: notSet('board'),
});
export const DeskAgentConnectionPickerError: Story = sectionsBoard(
  'Repository and board, the repositories did not load',
  {
    repository: notSet('code', {
      picker: sidePicker('code', {
        value: { connectionId: githubBoth.id, path: null },
        items: { state: 'error', list: [] },
      }),
    }),
    board: notSet('board'),
  },
);
export const DeskAgentConnectionPickerEmpty: Story = sectionsBoard('Repository and board, no repositories found', {
  repository: notSet('code', {
    picker: sidePicker('code', {
      value: { connectionId: githubBoth.id, path: null },
      items: { state: 'ready', list: [] },
    }),
  }),
  board: notSet('board'),
});
export const DeskAgentConnectionPickerNeedsReconnect: Story = sectionsBoard(
  'Repository and board, the picked plugin needs reconnect',
  {
    repository: notSet('code', {
      picker: sidePicker('code', { value: { connectionId: githubNeedsReconnect.id, path: null } }),
    }),
    board: notSet('board'),
  },
);
export const DeskAgentConnectionRepositoryOnly: Story = sectionsBoard('Repository and board, repository only', {
  repository: repositorySet(),
  board: notSet('board'),
});
export const DeskAgentConnectionBoardOnly: Story = sectionsBoard('Repository and board, board only', {
  repository: notSet('code'),
  board: boardSet(),
});
/** The board summary shows the board's name; its path is only the fallback when the provider gives no name. */
export const DeskAgentConnectionBoardNamed: Story = sectionsBoard('Repository and board, board shown by its name', {
  repository: notSet('code'),
  board: boardSet({
    summary: {
      provider: 'Jira',
      account: 'harbor-labs.atlassian.net',
      path: 'ACME',
      name: 'Acme product board',
      health: 'working',
    },
  }),
});
export const DeskAgentConnectionChanging: Story = sectionsBoard('Repository and board, changing the repository', {
  initialChanging: ['code'],
});
export const DeskAgentConnectionSaving: Story = sectionsBoard('Repository and board, saving the repository', {
  initialChanging: ['code'],
  repository: repositorySet({ saving: true }),
});
export const DeskAgentConnectionSaveRefused: Story = sectionsBoard(
  'Repository and board, the change is refused: runs are in progress',
  { initialChanging: ['code'], repository: repositorySet({ refusal: inProgress }) },
);
export const DeskAgentConnectionClearConfirm: Story = sectionsBoard('Repository and board, clear the repository?', {
  initialClearing: 'code',
});
export const DeskAgentConnectionClearBoardConfirm: Story = sectionsBoard('Repository and board, clear the board?', {
  initialClearing: 'board',
});
export const DeskAgentConnectionClearing: Story = sectionsBoard('Repository and board, clearing the repository', {
  initialClearing: 'code',
  repository: repositorySet({ clearing: true }),
});
export const DeskAgentConnectionClearRefused: Story = sectionsBoard(
  'Repository and board, clear refused: runs are in progress',
  { initialClearing: 'code', repository: repositorySet({ refusal: inProgress }) },
);

// Trigger mode per side (#434): one row for a same-connection project, a row per side for a mixed one, and every
// state of the hook. Reasons and fixes come from `webhookReasonCopy`.
const sideTrigger = (over: Partial<SideTriggerView> = {}): SideTriggerView => ({
  mode: 'webhook',
  interval: '5 min',
  modes: ['webhook', 'polling'],
  webhookReady: { ready: true, reason: null },
  lastEvent: 'comment, 2 min ago, accepted (webhook)',
  readOnly: false,
  ...over,
});
const pollingSide = (over: Partial<SideTriggerView> = {}): SideTriggerView =>
  sideTrigger({
    mode: 'polling',
    interval: '10 min',
    lastEvent: undefined,
    lastChecked: '20s ago, no new comments (polling)',
    ...over,
  });
const TIP =
  "Webhooks need admin rights on the repository. For the project's App, set its webhook up from Configure webhook on the connection.";
const GUIDE = 'https://docs.example.test/webhooks';
const denied = webhookReasonCopy('no_permission', 'board', 'Jira');

export const DeskAgentConnectionWebhookNotWorking: Story = sectionsBoard(
  'Repository and board, the hook is not working: Switch to polling',
  {
    board: boardSet({
      webhook: { reason: 'GitHub refused the hook' },
      trigger: sideTrigger({
        webhookReady: { ready: false, reason: 'deployment_not_ready' },
        lastEvent: undefined,
      }),
    }),
  },
);

const sideBoard = (
  name: string,
  parts: {
    same?: boolean;
    code?: SideTriggerView;
    board?: SideTriggerView;
    panel?: Partial<SectionsPanel>;
    deskProps?: Partial<DeskAgentProps>;
  } = {},
): Story => {
  const same = parts.same ?? parts.code === undefined;
  return sectionsBoard(
    name,
    {
      sameConnection: same,
      repository: repositorySet(
        same ? { trigger: parts.board ?? sideTrigger() } : parts.code ? { trigger: parts.code } : {},
      ),
      board: boardSet({ trigger: parts.board ?? sideTrigger() }, same),
      ...parts.panel,
    },
    parts.deskProps,
  );
};

export const DeskAgentConnectionSame: Story = sideBoard('Repository and board, one trigger mode for both', {});
export const DeskAgentConnectionMixed: Story = sideBoard('Repository and board, a trigger mode per side', {
  code: pollingSide({ nextCheck: 'in 9 min' }),
  board: sideTrigger(),
});
export const DeskAgentConnectionSettingUp: Story = sideBoard('Repository and board, setting up the webhook', {
  board: sideTrigger({ saving: true, lastEvent: undefined }),
});
const noSecret = webhookReasonCopy('secret_missing', 'repository', 'GitHub');
export const DeskAgentConnectionWebhookUnavailable: Story = sideBoard('Repository and board, webhook not available', {
  code: pollingSide({
    modes: ['polling'],
    unavailable: { reason: noSecret.reason, fix: noSecret.fix },
    tip: TIP,
    docsUrl: GUIDE,
  }),
  board: sideTrigger(),
});
export const DeskAgentConnectionWebhookMissing: Story = sideBoard('Repository and board, saved webhook has no hook', {
  board: sideTrigger({
    webhookReady: { ready: false, reason: 'not_configured' },
    lastEvent: undefined,
    tip: TIP,
    docsUrl: GUIDE,
    warning: {
      title: triggerSideCopy.warningTitle('Jira'),
      body: triggerSideCopy.warningBody('board', denied.reason, denied.fix, TIP),
    },
  }),
});
export const DeskAgentConnectionSaveError: Story = sideBoard('Repository and board, saving the trigger mode failed', {
  board: sideTrigger({ error: 'Internal server error' }),
});
export const DeskAgentConnectionLoading: Story = sideBoard('Repository and board, loading', {
  deskProps: { githubState: 'loading' },
});
export const DeskAgentConnectionError: Story = sideBoard('Repository and board, could not load', {
  deskProps: { githubState: 'error', githubError: { requestId: 'req_01JDE7Q3M9KT' } },
});

// Limits
const limitsBoard = (name: string, props: Partial<DeskAgentProps>): Story =>
  agentBoard(name, { tab: 'limits', ...props });
export const DeskAgentLimits: Story = limitsBoard('Limits, project-wide', {});
export const DeskAgentLimitsSaving: Story = limitsBoard('Limits, saving', { savingLimits: true });
export const DeskAgentLimitsFieldErrors: Story = limitsBoard('Limits, field errors', {
  limits: { ...agentLimits, autoResumeMax: 12 },
  limitsErrors: {
    timeoutMinutes: 'Too big: expected number to be <=10080',
    autoResumeMax: 'Automatic resumes must be between 0 and 10',
  },
});
export const DeskAgentLimitsError: Story = limitsBoard('Limits, the save failed', {
  limitsError: 'Internal server error',
});
export const DeskAgentLimitsReadOnly: Story = limitsBoard('Limits, read-only', { limitsReadOnly: true });

// Limits with the capacity the organization gave the project (#367). The runner size moved to each runner's General tab.
const CORE = 1000;
const GB = 1024;
const dimension = (guaranteed: number, maximum: number, reserved: number) => ({
  guaranteed,
  maximum,
  reserved,
  borrowed: Math.max(0, reserved - guaranteed),
  available: Math.max(0, maximum - reserved),
});
/** invoicer-api: guaranteed 4 CPU and 16 GB, maximum 8 CPU and 32 GB, all of it running now. */
const projectFigures = {
  cpu: dimension(4 * CORE, 8 * CORE, 8 * CORE),
  memory: dimension(16 * GB, 32 * GB, 32 * GB),
};
const capacityOf = (
  over: Partial<NonNullable<DeskAgentProps['capacity']>> = {},
): NonNullable<DeskAgentProps['capacity']> => ({
  summary: { figures: projectFigures, state: 'ready', onRetry: noop },
  ...over,
});
const capacityBoard = (
  name: string,
  capacity: DeskAgentProps['capacity'],
  props: Partial<DeskAgentProps> = {},
): Story => limitsBoard(name, { capacity, ...props });

export const DeskAgentLimitsCapacity: Story = capacityBoard('Limits, with the project capacity', capacityOf());
export const DeskAgentLimitsNoLimits: Story = capacityBoard(
  'Limits, no limits set yet',
  capacityOf({ summary: { figures: null, state: 'empty', onRetry: noop } }),
);
export const DeskAgentLimitsPlatformUnset: Story = capacityBoard(
  'Limits, platform total not set',
  capacityOf({ platformUnset: true, summary: { figures: null, state: 'unset', onRetry: noop } }),
);
export const DeskAgentLimitsUsageLoading: Story = capacityBoard(
  'Limits, loading usage',
  capacityOf({ summary: { figures: null, state: 'loading', onRetry: noop } }),
);
export const DeskAgentLimitsUsageError: Story = capacityBoard(
  'Limits, usage could not load',
  capacityOf({ summary: { figures: null, state: 'error', onRetry: noop } }),
);

// The Runners page (Configure > Runners), 1440x900 boards: the list beside the open runner's pane. The default runner is
// open unless a story picks another; every board is drawn by an admin unless it says otherwise.
const allowed: RunnerPermissions = { update: true, duplicate: true, resize: true };
const generalOf = (id: string): RunnerGeneralView => {
  const runner = runnerById(id);
  return {
    id: runner.id,
    name: runner.name,
    description: runner.description ?? '',
    isDefault: runner.isDefault,
    size: runner.effectiveSize,
    maximum: PROJECT_MAXIMUM,
    usage: runnerUsageText(runner.usage.rules),
  };
};
const runnersProps = (id: string = runnerIds.default): DeskRunnersProps => ({
  frame: deskFrame,
  runners: runnerListItems,
  activeId: id,
  onSelect: noop,
  tab: 'general',
  onTabChange: noop,
  permissions: allowed,
  general: generalOf(id),
  onSaveGeneral: noop,
  onNew: noop,
  onDuplicate: noop,
  onDelete: noop,
  onRetry: noop,
});
const runnersScreen = (more: Partial<DeskRunnersProps> = {}, id?: string): ReactElement => (
  <DeskRunnersScreen {...runnersProps(id)} {...more} />
);
const runnerStory = (name: string, render: () => ReactElement): Story => ({
  name,
  decorators: artboard(900, 'Runners'),
  globals: viewport(1440, 900),
  render,
});

export const DeskRunners: Story = runnerStory('Runners, default runner on General', () => runnersScreen());
export const DeskRunnersLoading: Story = runnerStory('Runners, loading', () => runnersScreen({ loading: true }));
export const DeskRunnersError: Story = runnerStory('Runners, could not load', () =>
  runnersScreen({ loadError: { title: 'The server did not answer.', requestId: 'req_01JF8R2N4Q' } }),
);
export const DeskRunnersEmpty: Story = runnerStory('Runners, empty', () =>
  runnersScreen({ runners: [], activeId: undefined, general: undefined }),
);
export const DeskRunnerNotDefault: Story = runnerStory('Runners, another runner on General', () =>
  runnersScreen({}, runnerIds.largeBuild),
);
export const DeskRunnerGeneralDirty: Story = runnerStory('Runners, General, unsaved edits', () =>
  runnersScreen(
    { generalDraft: { description: 'Builds the .NET solution and runs the e2e suite.' } },
    runnerIds.largeBuild,
  ),
);
export const DeskRunnerGeneralSaving: Story = runnerStory('Runners, General, saving', () =>
  runnersScreen(
    { generalDraft: { description: 'Builds the .NET solution and runs the e2e suite.' }, generalSaving: true },
    runnerIds.largeBuild,
  ),
);
export const DeskRunnerGeneralErrors: Story = runnerStory('Runners, General, field errors', () =>
  runnersScreen(
    {
      generalDraft: { name: 'Triage', size: { cpuMillicores: 16000, memoryMiB: 0 } },
      generalErrors: {
        name: 'Another runner in this project is called Triage.',
        cpu: "Runner size is larger than this project's maximum",
        memory: 'Enter a size above 0.',
      },
    },
    runnerIds.largeBuild,
  ),
);
export const DeskRunnerGeneralReadOnly: Story = runnerStory('Runners, General, read-only', () =>
  runnersScreen({
    permissions: { update: false, duplicate: false, resize: false },
    general: { ...generalOf(runnerIds.default), maximum: null },
  }),
);
export const DeskRunnerAboveMax: Story = runnerStory('Runners, General, runner above the maximum', () =>
  runnersScreen({}, runnerIds.gpu),
);
export const DeskRunnerMaxUnknown: Story = runnerStory('Runners, General, size without the maximum', () =>
  runnersScreen(
    { permissions: { ...allowed, resize: false }, general: { ...generalOf(runnerIds.largeBuild), maximum: null } },
    runnerIds.largeBuild,
  ),
);
export const DeskRunnerGeneralMakeDefault: Story = runnerStory(
  'Runners, General, use as the project default ticked',
  () => runnersScreen({ generalDraft: { makeDefault: true } }, runnerIds.largeBuild),
);
/** The name, description and size saved, then making it the default failed: the saved values stay, the box stays ticked. */
export const DeskRunnerGeneralMakeDefaultError: Story = runnerStory(
  'Runners, General, making it the default failed after the save',
  () =>
    runnersScreen(
      { generalDraft: { makeDefault: true }, generalError: 'Large build could not be made the default runner.' },
      runnerIds.largeBuild,
    ),
);
/** The box is ticked and the name is taken: nothing was saved and nothing was made the default. */
export const DeskRunnerGeneralMakeDefaultSaveError: Story = runnerStory(
  'Runners, General, default ticked, name taken',
  () =>
    runnersScreen(
      {
        generalDraft: { name: 'Default', makeDefault: true },
        generalErrors: { name: 'Another runner in this project is called Default.' },
      },
      runnerIds.largeBuild,
    ),
);
export const DeskRunnerNew: Story = runnerStory('Runners, New runner dialog', () =>
  runnersScreen({ runnerDialog: { mode: 'new', onCancel: noop, onSubmit: noop } }),
);
export const DeskRunnerDuplicate: Story = runnerStory('Runners, Duplicate dialog', () =>
  runnersScreen(
    { runnerDialog: { mode: 'duplicate', sourceName: 'Large build', onCancel: noop, onSubmit: noop } },
    runnerIds.largeBuild,
  ),
);
export const DeskRunnerDeleteConfirm: Story = runnerStory('Runners, delete a runner?', () =>
  runnersScreen({ deleteDialog: { state: 'confirm', name: 'Triage', onKeep: noop, onDelete: noop } }, runnerIds.triage),
);
export const DeskRunnerDeleteBlocked: Story = runnerStory('Runners, delete refused, spawners pick it', () =>
  runnersScreen(
    {
      deleteDialog: {
        state: 'blockedSpawners',
        name: 'Large build',
        spawners: { count: 1, names: runnerSpawnerNames.slice(0, 1) },
        onKeep: noop,
        onDelete: noop,
      },
    },
    runnerIds.largeBuild,
  ),
);

// The Setup script tab (DeskRunnerScript*): today's Workspace setup editor, for the open runner.
const scriptProps: RunnerSetupScriptProps = {
  runnerName: 'Default',
  script: { version: 4, body: setupScript, savedBy: 'kim-hale', savedAgo: '2 days ago' },
  plugins: { plugins: setupPlugins.planned },
  versions: setupVersions,
  lastTest: {
    result: 'passed',
    matchesSaved: true,
    summary: 'Today 14:22 by kim-hale, 2m 41s. Clone, 2 plugins installed, 1 blocked, setup exited 0.',
  },
};
const scriptScreen = (script: Partial<RunnerSetupScriptProps> = {}, id?: string): ReactElement =>
  runnersScreen({ tab: 'script', script: { ...scriptProps, ...script } }, id);
const scriptStory = (name: string, script: () => Partial<RunnerSetupScriptProps> = () => ({})): Story =>
  runnerStory(`Runners, setup script${name}`, () => scriptScreen(script()));

export const DeskRunnerScript: Story = scriptStory('');

export const DeskRunnerScriptTest: Story = scriptStory(', test failed, terminal open', () => ({
  draft: setupDraft,
  changedLines: [10],
  test: {
    status: 'failed',
    phases: setupPhases.failed,
    plugins: setupPlugins.result,
    lines: setupTestTerminal,
    scriptLabel: 'Draft, 1 line changed from v4',
    checkout: 'main a91c3e2',
    started: '14:31:05 by kim-hale',
  },
}));

/** A runner with its own size: the "This test" facts show it instead of "Platform default". */
export const DeskRunnerScriptTestSized: Story = runnerStory('Runners, setup script, test on a sized runner', () =>
  scriptScreen(
    {
      runnerName: 'Large build',
      runnerSize: '4 cores · 8 GB',
      draft: setupDraft,
      changedLines: [10],
      test: {
        status: 'failed',
        phases: setupPhases.failed,
        plugins: setupPlugins.result,
        lines: setupTestTerminal,
        scriptLabel: 'Draft, 1 line changed from v4',
        checkout: 'main a91c3e2',
        started: '14:31:05 by kim-hale',
      },
    },
    runnerIds.largeBuild,
  ),
);

export const DeskRunnerScriptStale: Story = scriptStory(', changed since the last pass', () => ({
  lastTest: {
    result: 'passed',
    matchesSaved: false,
    summary: 'Yesterday 17:05 by kim-hale, on version 3. Test again before the next run.',
  },
}));

export const DeskRunnerScriptConflict: Story = scriptStory(', save refused (changed since opened)', () => ({
  draft: setupDraft,
  changedLines: [10],
  saveError: 'dana-ortiz saved version 5 since you opened this page. Copy your changes, reload, and apply them again.',
}));

/** Triage has no setup script: runs on it start the agent right after cloning. */
export const DeskRunnerScriptEmpty: Story = runnerStory('Runners, setup script, no script yet', () =>
  scriptScreen({ runnerName: 'Triage', script: null, versions: [], lastTest: undefined }, runnerIds.triage),
);

export const DeskRunnerScriptVersionsError: Story = scriptStory(', version history failed to load', () => ({
  versions: [],
  versionsError: 'Could not load the version history. Reload to try again.',
}));

export const DeskRunnerScriptLoading: Story = scriptStory(', loading', () => ({ loading: true }));

export const DeskRunnerScriptLoadError: Story = scriptStory(', load failed', () => ({
  loadError: 'The server did not answer. Reload to try again.',
}));

const pagination = (page: number, total: number): PaginationProps => ({
  page,
  pageSize: 20,
  total,
  onPageChange: noop,
  onPageSizeChange: noop,
});

/** Page 2 of 2 of 24 spawners: the control sits between the list and the guards card. */
export const DeskRulesAgentPaged: Story = {
  name: 'Spawners, page 2 of 2',
  render: () => (
    <RulesShell>
      <DeskRulesScreen
        frame={deskFrame}
        rules={pagedRules(24).slice(20)}
        skills={skills.map((s) => s.name)}
        maxRunsPerTicket={agentSettings.maxRunsPerTicket}
        pagination={pagination(2, 24)}
      />
    </RulesShell>
  ),
};

/** No spawners: the All tab's empty state, no control. */
export const DeskRulesAgentEmpty: Story = {
  name: 'Spawners, empty',
  render: () => (
    <RulesShell>
      <DeskRulesScreen
        frame={deskFrame}
        rules={[]}
        skills={skills.map((s) => s.name)}
        maxRunsPerTicket={agentSettings.maxRunsPerTicket}
        pagination={pagination(1, 0)}
      />
    </RulesShell>
  ),
};

/** Page 2 of 2 of 22 skills: the editor keeps the skill it had open, which is on page 1. */
export const DeskSkillsPaged: Story = {
  name: 'Skills, page 2 of 2',
  decorators: artboard(900),
  globals: viewport(1440, 900),
  render: () => (
    <DeskSkillsScreen
      {...skillsProps}
      skills={pagedSkills(22).slice(20)}
      active={skills.find((s) => s.name === skillsProps.activeName)}
      pagination={pagination(2, 22)}
    />
  ),
};

/** No skills: the empty state, no control. */
export const DeskSkillsEmpty: Story = {
  name: 'Skills, empty',
  decorators: artboard(900),
  globals: viewport(1440, 900),
  render: () => <DeskSkillsScreen frame={deskFrame} skills={[]} pagination={pagination(1, 0)} />,
};

export const DeskSkillsNew: Story = {
  name: 'Skills, new skill draft',
  decorators: artboard(900),
  globals: viewport(1440, 900),
  render: () => <DeskSkillsScreen {...skillsProps} creating folders={['.claude/skills']} />,
};

/** Page 2 of 2 of 23 setup script versions; the header counts all 23. */
export const DeskRunnerScriptPaged: Story = scriptStory(', version history page 2 of 2', () => ({
  versions: pagedVersions(23).slice(20),
  versionsTotal: 23,
  versionsPagination: pagination(2, 23),
}));

export const DeskRunnerScriptVersionsLoading: Story = scriptStory(', version history loading', () => ({
  versions: [],
  versionsLoading: true,
}));

/** A saved script whose history is empty: "0 versions", no control. */
export const DeskRunnerScriptVersionsEmpty: Story = scriptStory(', version history empty', () => ({
  versions: [],
  versionsTotal: 0,
  versionsPagination: pagination(1, 0),
}));

// The project Audit log (Settings > Access > Audit log), 1440x900 boards.
const audit = (state: Parameters<typeof DeskAuditScreen>[0]['state']): Story => ({
  decorators: artboard(900),
  globals: viewport(1440, 900),
  render: () => <DeskAuditScreen frame={deskFrame} state={state} />,
});
const retry = () => undefined;

export const DeskAudit: Story = {
  name: 'Audit log, newest first: members, invitations with projects, many projects, generic, deleted user',
  ...audit({ kind: 'ready', rows: projectAuditRows }),
};
export const DeskAuditLoading: Story = { name: 'Audit log, loading', ...audit({ kind: 'loading' }) };
export const DeskAuditEmpty: Story = { name: 'Audit log, empty', ...audit({ kind: 'ready', rows: [] }) };
export const DeskAuditError: Story = {
  name: 'Audit log, failed to load',
  ...audit({ kind: 'error', requestId: 'req_01JD7Q3M8V2K', onRetry: retry }),
};
export const DeskAuditPaged: Story = {
  name: 'Audit log, page 2 of 2',
  ...audit({ kind: 'ready', rows: pagedAuditLastPage, pagination: pagination(2, 25) }),
};
export const DeskAuditInvitationNoEmail: Story = {
  name: 'Audit log, invitation entries without the email (viewer does not administer every listed project)',
  ...audit({ kind: 'ready', rows: projectAuditRowsNoEmail }),
};
export const DeskAuditInvitationExpired: Story = {
  name: 'Audit log, expired invitation entries, with and without the email',
  ...audit({ kind: 'ready', rows: projectAuditRowsExpired }),
};

export const DeskAuditResourceLimits: Story = {
  name: 'Audit log, resource limits updated and runner size changed',
  ...audit({ kind: 'ready', rows: resourceAuditRows }),
};

// The project Members page (Settings > Access > Members), 1440x900 boards.
const members = (
  state: DeskMembersProps['state'],
  props: Partial<Omit<DeskMembersProps, 'state'>> = {},
  frame: DeskFrameData = deskFrame,
): Story => ({
  decorators: artboard(900),
  globals: viewport(1440, 900),
  render: () => (
    <DeskMembersScreen
      frame={frame}
      orgName="Harbor Labs"
      projectName="invoicer-api"
      state={state}
      onAdd={noop}
      onInvite={noop}
      onChangeRole={noop}
      onRemove={noop}
      {...props}
    />
  ),
});
const membersReady = (
  rows: ProjectMemberRowView[],
  more: Partial<Extract<DeskMembersProps['state'], { kind: 'ready' }>> = {},
): DeskMembersProps['state'] => ({ kind: 'ready', rows, busyUserId: null, ...more });

export const DeskMembers: Story = {
  name: 'Members: you, several roles, a long name and a person without a handle',
  ...members(membersReady(projectMemberRows)),
};
export const DeskMembersLoading: Story = { name: 'Members, loading', ...members({ kind: 'loading' }) };
export const DeskMembersEmpty: Story = {
  name: 'Members, empty (org owner)',
  ...members(membersReady([]), {}, deskFrame),
};
export const DeskMembersError: Story = {
  name: 'Members, failed to load',
  ...members({ kind: 'error', requestId: 'req_01JD7Q3M8V2K', onRetry: noop }),
};
export const DeskMembersPaged: Story = {
  name: 'Members, page 2 of 2',
  ...members(membersReady(pagedProjectMemberRows.slice(0, 5), { pagination: pagination(2, 25) })),
};
export const DeskMembersForbidden: Story = {
  name: 'Members URL opened by a member or viewer: no access under the project bar, no Settings tab, no side menu',
  decorators: artboard(900),
  globals: viewport(1440, 900),
  render: () => (
    <>
      <main className={screenStyles.emptyNotice}>
        <div className={screenStyles.emptyNoticeCol}>
          <h1>You don&apos;t have access</h1>
          <p className="muted">Ask an owner of this organization to give you access.</p>
        </div>
      </main>
    </>
  ),
};
export const DeskMembersRowMenu: Story = {
  name: 'Members, row menu on another person',
  ...members(membersReady(projectMemberRows), { openMenuUserId: 'user-tenant-4' }),
};
export const DeskMembersBusy: Story = {
  name: 'Members, a row action in flight: that menu is disabled',
  ...members(membersReady(projectMemberRows, { busyUserId: 'user-tenant-4' })),
};

// The Add member dialog over the Members page (Lee Park, project admin). Dialogs are always open boards, controlled.
const noPickerOption = memberPickerOptions[0] ?? null;
const memberRole = projectRoleCards[1]?.roleId ?? null;
const addDialog = (
  over: Partial<AddProjectMemberDialogProps> = {},
  picker: Partial<AddProjectMemberDialogProps['picker']> = {},
) => (
  <AddProjectMemberDialog
    projectName="invoicer-api"
    orgName="Harbor Labs"
    picker={{
      query: '',
      onQueryChange: noop,
      options: memberPickerOptions,
      total: memberPickerOptions.length,
      hasMore: false,
      state: { kind: 'idle' },
      picked: null,
      onPick: noop,
      onLoadMore: noop,
      ...picker,
    }}
    roles={projectRoleCards}
    roleId={null}
    onRoleChange={noop}
    errors={{}}
    saving={false}
    onSubmit={noop}
    onCancel={noop}
    {...over}
  />
);
const membersAdd = (dialog: ReturnType<typeof addDialog>): Story =>
  members(membersReady(projectMemberRows), { children: dialog });

export const DeskMembersAdd: Story = {
  name: 'Members, add dialog: Person and Role empty, no role preselected',
  ...membersAdd(addDialog()),
};
export const DeskMembersAddSearch: Story = {
  name: 'Members, add dialog: server search open, 20 of 23 loaded, more load on scroll',
  ...membersAdd(addDialog({}, { query: 'a', options: manyPickerOptions.slice(0, 20), total: 23, hasMore: true })),
};
export const DeskMembersAddNoMatch: Story = {
  name: 'Members, add dialog: no member matches the search',
  ...membersAdd(addDialog({}, { query: 'zz', options: [], total: 0 })),
};
export const DeskMembersAddAllAdded: Story = {
  name: 'Members, add dialog: everyone in the organization already has a role here',
  ...membersAdd(addDialog({}, { options: [], total: 0 })),
};
export const DeskMembersAddFieldErrors: Story = {
  name: 'Members, add dialog: submitted with no person and no role',
  ...membersAdd(addDialog({ errors: { userId: 'Choose a person.', roleId: 'Choose a role.' } })),
};
export const DeskMembersAddSaving: Story = {
  name: 'Members, add dialog: saving',
  ...membersAdd(addDialog({ roleId: memberRole, saving: true }, { picked: noPickerOption })),
};
export const DeskMembersAddFormError: Story = {
  name: 'Members, add dialog: server error, input kept',
  ...membersAdd(
    addDialog(
      {
        roleId: memberRole,
        formError: { title: 'Internal server error', requestId: 'req_01JD7Q3M8V2K' },
      },
      { picked: noPickerOption },
    ),
  ),
};
export const DeskMembersAddAlreadyOnProject: Story = {
  name: 'Members, add dialog: 409, the person got a role meanwhile; Person cleared, role kept',
  ...membersAdd(
    addDialog({
      roleId: memberRole,
      formError: {
        title: 'This person already has a role on this project.',
        detail: 'Use Change role to change it.',
      },
    }),
  ),
};
export const DeskMembersAdded: Story = {
  name: 'Members, added: list refetched, toast',
  ...members(
    membersReady([
      ...projectMemberRows,
      {
        userId: 'user-candidate-1',
        name: 'Mira Chen',
        handle: 'mira',
        you: false,
        roles: 'Member',
        orgRoles: '',
        inherited: false,
      },
    ]),
    { notice: { tone: 'ok', title: 'Mira Chen added as Member', onDismiss: noop } },
  ),
};

// Invite, change role and remove over the Members page (Lee Park, project admin). Dialogs are always open boards.
const invitePersonValues: InviteDialogValues = {
  email: '',
  roleId: '',
  scope: 'projects',
  projectIds: inviteProjectOptions.slice(0, 1).map((p) => p.id),
};
const inviteDialog = (step: InviteDialogStep) => (
  <InviteDialog
    open
    step={step}
    roles={inviteRoleOptions.projectAdmin}
    projects={inviteProjectOptions.slice(0, 1).map((p) => ({ ...p, label: 'invoicer-api' }))}
    projectsOnly
    onChange={noop}
    onSubmit={noop}
    onCancel={noop}
    onCopy={noop}
    onDone={noop}
  />
);
const changeRoleDialog = (over: Partial<ChangeRoleDialogProps> = {}) => (
  <ChangeRoleDialog
    memberName="Cleo Martin"
    orgName="Harbor Labs"
    options={projectRoleCards}
    current={memberRole}
    self={false}
    currentIsOwner={false}
    saving={false}
    onSave={noop}
    onCancel={noop}
    {...over}
  />
);
const removeConfirm = (busy = false): NonNullable<DeskMembersProps['removeConfirm']> => ({
  memberName: 'Cleo Martin',
  projectName: 'invoicer-api',
  orgName: 'Harbor Labs',
  busy,
  onConfirm: noop,
  onCancel: noop,
});
const membersWithout = (userId: string) => projectMemberRows.filter((r) => r.userId !== userId);

export const DeskMembersInvite: Story = {
  name: 'Members, invite dialog: this project fixed, project roles only',
  ...members(membersReady(projectMemberRows), {
    children: inviteDialog({
      kind: 'form',
      values: invitePersonValues,
      errors: {},
      saving: false,
    }),
  }),
};
export const DeskMembersInviteCreated: Story = {
  name: 'Members, invite dialog: invitation created',
  ...members(membersReady(projectMemberRows), {
    children: inviteDialog({
      kind: 'created',
      email: 'new.person@example.com',
      expiresOn: '23 Nov, 14:05',
      link: invitationLink,
    }),
  }),
};
export const DeskMembersChangeRole: Story = {
  name: 'Members, change role dialog: Admin, Member, Viewer, current preselected',
  ...members(membersReady(projectMemberRows), { children: changeRoleDialog() }),
};
export const DeskMembersChangeRoleSaving: Story = {
  name: 'Members, change role dialog: saving',
  ...members(membersReady(projectMemberRows), {
    children: changeRoleDialog({ current: projectRoleCards[2]?.roleId ?? null, saving: true }),
  }),
};
export const DeskMembersChangeRoleError: Story = {
  name: 'Members, change role dialog: refused (403), Banner in the dialog',
  ...members(membersReady(projectMemberRows), {
    children: changeRoleDialog({ error: { kind: 'forbidden', requestId: 'req_01JD7Q3M8V2K' } }),
  }),
};
export const DeskMembersRoleChanged: Story = {
  name: 'Members, role changed: list refetched, toast',
  ...members(membersReady(projectMemberRows), {
    notice: { tone: 'ok', title: 'Role changed', onDismiss: noop },
  }),
};
export const DeskMembersRemoveConfirm: Story = {
  name: 'Members, remove from project confirmation',
  ...members(membersReady(projectMemberRows), { removeConfirm: removeConfirm() }),
};
export const DeskMembersRemoving: Story = {
  name: 'Members, removing',
  ...members(membersReady(projectMemberRows), { removeConfirm: removeConfirm(true) }),
};
export const DeskMembersRemoved: Story = {
  name: 'Members, removed: list refetched, toast, focus on the heading',
  ...members(membersReady(membersWithout('user-tenant-4')), {
    notice: { tone: 'ok', title: 'Cleo Martin removed from invoicer-api', onDismiss: noop },
  }),
};
export const DeskMembersGone: Story = {
  name: 'Members, member removed meanwhile: dialog closed, list refetched, error toast',
  ...members(membersReady(membersWithout('user-tenant-4')), {
    notice: { tone: 'error', title: 'Member is no longer on this project', onDismiss: noop },
  }),
};

// The Environment tab boards (DeskRunnerEnvironment*): the open runner's Environment tab, the same lists as before.
const done = () => Promise.resolve(null);
const writable = (entries: EnvListGroup['entries'], more: Partial<EnvListGroup> = {}): EnvListGroup => ({
  entries,
  canWrite: true,
  secretPolicy: envSecretPolicies.allowed,
  onCreate: fn(done),
  onUpdate: fn(done),
  onRemove: fn(done),
  onRetry: fn(),
  ...more,
});
const envSecrets = () => writable(envBoardSecretRows, { secretPolicy: envSecretPolicies.allowed });
const envVariables = () => writable(envVariableRows);

const environmentScreen = (environment: DeskSetupEnvironmentProps): ReactElement =>
  runnersScreen({ tab: 'environment', environment });

const envStory = (name: string, environment: () => DeskSetupEnvironmentProps, play?: Story['play']): Story => ({
  name: `Runners, environment${name}`,
  decorators: artboard(900, 'Runners'),
  globals: viewport(1440, 900),
  render: () => environmentScreen(environment()),
  ...(play ? { play } : {}),
});

const envPageSize = 20;
const envPagination = (page: number, total: number, label: string): PaginationProps => ({
  ...pagination(page, total),
  pageSize: envPageSize,
  label,
});
const pagedVariables = (total: number) =>
  writable(envPagedVariableRows(total).slice(envPageSize), {
    total,
    pagination: envPagination(2, total, 'Variables pagination'),
  });

const groupOf = (canvasElement: HTMLElement, name: string) =>
  within(within(canvasElement).getByRole('group', { name }));

export const DeskRunnerEnvironment: Story = envStory('', () => ({ variables: envVariables(), secrets: envSecrets() }));

export const DeskRunnerEnvironmentEmpty: Story = envStory(', no entries yet', () => ({
  variables: writable([]),
  secrets: writable([]),
}));

export const DeskRunnerEnvironmentLoading: Story = envStory(', loading', () => ({
  variables: writable([], { loading: true }),
  secrets: writable([], { loading: true }),
}));

export const DeskRunnerEnvironmentError: Story = envStory(', variables failed to load', () => ({
  variables: writable([], {
    loadError: { message: 'Could not load the environment. Reload to try again.', requestId: 'req_01JDE7Q3M9KT' },
  }),
  secrets: envSecrets(),
}));

export const DeskRunnerEnvironmentAdding: Story = envStory(', adding a variable', () => ({
  variables: writable(envVariableRows, { initial: { adding: true } }),
  secrets: envSecrets(),
}));

export const DeskRunnerEnvironmentAddSecret: Story = envStory(', adding a secret', () => ({
  variables: envVariables(),
  secrets: writable(envBoardSecretRows, { initial: { adding: true } }),
}));

export const DeskRunnerEnvironmentEditing: Story = envStory(', editing a variable', () => ({
  variables: writable(envVariableRows, { initial: { editing: 'DB_HOST' } }),
  secrets: envSecrets(),
}));

export const DeskRunnerEnvironmentSaving: Story = envStory(', saving a variable', () => ({
  variables: writable(envVariableRows, { initial: { editing: 'DB_HOST', saving: true } }),
  secrets: envSecrets(),
}));

export const DeskRunnerEnvironmentSecretReplace: Story = envStory(', replacing a secret', () => ({
  variables: envVariables(),
  secrets: writable(envBoardSecretRows, { initial: { editing: 'NPM_TOKEN' } }),
}));

export const DeskRunnerEnvironmentRemove: Story = envStory(', remove a variable', () => ({
  variables: writable(envVariableRows, { initial: { removing: 'DB_HOST' } }),
  secrets: envSecrets(),
}));

/** A reserved name and a value under 6 characters: both field errors come from the contracts schema. */
export const DeskRunnerEnvironmentFieldErrors: Story = envStory(
  ', reserved name and short secret',
  () => ({ variables: envVariables(), secrets: writable(envBoardSecretRows, { initial: { adding: true } }) }),
  async ({ canvasElement }) => {
    const form = groupOf(canvasElement, 'Add secret');
    await userEvent.type(form.getByLabelText('Name'), 'GITHUB_TOKEN');
    await userEvent.type(form.getByLabelText('Value'), 'abc');
    await userEvent.click(form.getByRole('button', { name: 'Add secret' }));
  },
);

export const DeskRunnerEnvironmentNameTaken: Story = envStory(
  ', name already exists',
  () => ({
    variables: writable(envVariableRows, {
      initial: { adding: true },
      onCreate: fn(() =>
        Promise.resolve<EnvSaveError>({
          field: { name: 'DB_HOST already exists. A name can be used once, as a variable or a secret.' },
        }),
      ),
    }),
    secrets: envSecrets(),
  }),
  async ({ canvasElement }) => {
    const form = groupOf(canvasElement, 'Add variable');
    await userEvent.type(form.getByLabelText('Name'), 'DB_HOST');
    await userEvent.type(form.getByLabelText('Value'), 'db.other');
    await userEvent.click(form.getByRole('button', { name: 'Add variable' }));
  },
);

export const DeskRunnerEnvironmentLimit: Story = envStory(
  ', limit reached',
  () => ({
    variables: writable(envVariableRows, {
      initial: { adding: true },
      onCreate: fn(() =>
        Promise.resolve<EnvSaveError>({
          banner: {
            title: 'Too many entries',
            detail: 'This project has 500 entries, the most this deployment allows. Remove one to add another.',
          },
        }),
      ),
    }),
    secrets: envSecrets(),
  }),
  async ({ canvasElement }) => {
    const form = groupOf(canvasElement, 'Add variable');
    await userEvent.type(form.getByLabelText('Name'), 'AWS_REGION');
    await userEvent.type(form.getByLabelText('Value'), 'eu-central-1');
    await userEvent.click(form.getByRole('button', { name: 'Add variable' }));
  },
);

export const DeskRunnerEnvironmentSaveError: Story = envStory(
  ', save failed',
  () => ({
    variables: envVariables(),
    secrets: writable(envBoardSecretRows, {
      initial: { adding: true, draft: { mode: 'setup_only' } },
      onCreate: fn(() =>
        Promise.resolve<EnvSaveError>({
          banner: { title: 'Internal server error', requestId: 'req_01JDE8A4T2WX' },
        }),
      ),
    }),
  }),
  async ({ canvasElement }) => {
    const form = groupOf(canvasElement, 'Add secret');
    await userEvent.type(form.getByLabelText('Name'), 'SMTP_PASSWORD');
    await userEvent.type(form.getByLabelText('Value'), 'hunter2hunter2');
    await userEvent.click(form.getByRole('button', { name: 'Add secret' }));
  },
);

/** The entry was removed by someone else while this row was open. */
export const DeskRunnerEnvironmentGone: Story = envStory(
  ', entry no longer exists',
  () => ({
    variables: writable(envVariableRows, {
      initial: { editing: 'DB_HOST' },
      onUpdate: fn(() => Promise.resolve<EnvSaveError>({ gone: true })),
    }),
    secrets: envSecrets(),
  }),
  async ({ canvasElement }) => {
    await userEvent.click(groupOf(canvasElement, 'Edit DB_HOST').getByRole('button', { name: 'Save' }));
  },
);

export const DeskRunnerEnvironmentPaged: Story = envStory(', both lists on page 2', () => ({
  variables: pagedVariables(23),
  secrets: writable(envPagedSecretRows(22).slice(envPageSize), {
    total: 22,
    pagination: envPagination(2, 22, 'Secrets pagination'),
  }),
}));

/** After an add the variables list stays on its page (24 variables, page 2) and the Toast shows. */
export const DeskRunnerEnvironmentAdded: Story = {
  name: 'Runners, environment, added to another page',
  decorators: artboard(900, 'Runners'),
  globals: viewport(1440, 900),
  render: () => (
    <>
      {environmentScreen({
        variables: pagedVariables(24),
        secrets: writable(envPagedSecretRows(22).slice(envPageSize), {
          total: 22,
          pagination: envPagination(2, 22, 'Secrets pagination'),
        }),
      })}
      <ToastRegion>
        <Toast tone="ok" role="status" title="Added AWS_REGION" onDismiss={noop} />
      </ToastRegion>
    </>
  ),
};

export const DeskRunnerEnvironmentReadOnly: Story = envStory(', read-only', () => ({
  variables: writable(envVariableRows, { canWrite: false }),
  secrets: writable(envBoardSecretRows, { canWrite: false }),
}));

export const DeskRunnerEnvironmentSecretsReadOnly: Story = envStory(', secrets read-only', () => ({
  variables: envVariables(),
  secrets: writable(envBoardSecretRows, { canWrite: false }),
}));

// Secret modes (credential broker): each secret shows how runs get it; the org policy can turn Exposed off.
const modeSecrets = (more: Partial<EnvListGroup> = {}) =>
  writable(envModeSecretRows, { secretPolicy: envSecretPolicies.allowed, ...more });

export const DeskRunnerEnvironmentModes: Story = envStory(', secrets with modes', () => ({
  variables: envVariables(),
  secrets: modeSecrets(),
  exposedSecrets: 1,
}));

export const DeskRunnerEnvironmentAddGateway: Story = envStory(', adding a Gateway secret', () => ({
  variables: envVariables(),
  secrets: modeSecrets({
    initial: { adding: true, draft: { mode: 'gateway', hosts: ['registry.npmjs.org'], methods: ['GET', 'HEAD'] } },
  }),
  exposedSecrets: 1,
}));

/** F7: Forbidden and the runner still has an Exposed secret: the banner above the list, the row marked "Turned off". */
export const DeskRunnerEnvironmentForbidden: Story = envStory(', exposed secrets turned off', () => ({
  variables: envVariables(),
  secrets: modeSecrets({ secretPolicy: envSecretPolicies.forbidden }),
  exposedSecrets: 1,
}));

/** F7, read-only (`setup:read` only): the same banner and markers, no buttons. */
export const DeskRunnerEnvironmentForbiddenReadOnly: Story = envStory(
  ', exposed secrets turned off, read-only',
  () => ({
    variables: writable(envVariableRows, { canWrite: false }),
    secrets: modeSecrets({ secretPolicy: envSecretPolicies.forbidden, canWrite: false }),
    exposedSecrets: 1,
  }),
);

/** The policy read failed: no banner, Exposed disabled with its reason, the list still works. */
export const DeskRunnerEnvironmentPolicyError: Story = envStory(', secret policy failed to load', () => ({
  variables: envVariables(),
  secrets: modeSecrets({ secretPolicy: envSecretPolicies.error, initial: { adding: true } }),
  exposedSecrets: 1,
}));

/** The policy read is loading: no banner, Exposed disabled with no reason yet. */
export const DeskRunnerEnvironmentPolicyLoading: Story = envStory(', secret policy loading', () => ({
  variables: envVariables(),
  secrets: modeSecrets({ secretPolicy: envSecretPolicies.loading, initial: { adding: true } }),
  exposedSecrets: 1,
}));

/** A setup test is running: the tab strip stays and the running test keeps the values it started with. */
export const DeskRunnerEnvironmentTesting: Story = envStory(', while a test runs', () => ({
  variables: envVariables(),
  secrets: envSecrets(),
  testRunning: true,
}));

// The project Desk pages in the one shell: the "Project menu" beside a page that draws only its header and body.
const deskShellStory = (story: Story): Story => ({ ...story, parameters: { ...story.parameters, shell: true } });

export const DeskSkillsSideMenu: Story = deskShellStory({
  name: 'Skills, side menu',
  render: () => (
    <ProjectShellFrame page="skills" fill crumbs={[{ label: 'Skills' }]}>
      <DeskSkillsScreen {...skillsProps} />
    </ProjectShellFrame>
  ),
});

export const DeskRunnersSideMenu: Story = deskShellStory({
  name: 'Runners, side menu',
  render: () => (
    <ProjectShellFrame page="setup" fill crumbs={[{ label: 'Runners' }]}>
      {runnersScreen()}
    </ProjectShellFrame>
  ),
});

export const DeskRulesForbiddenSideMenu: Story = deskShellStory({
  name: 'Spawners URL opened without access: project menu, no active item',
  render: () => (
    <ProjectShellFrame page={null}>
      <main className={screenStyles.emptyNotice}>
        <div className={screenStyles.emptyNoticeCol}>
          <h1>You don&apos;t have access</h1>
          <p className="muted">Ask an owner of this organization to give you access.</p>
        </div>
      </main>
    </ProjectShellFrame>
  ),
});

const rulesShellProps = {
  rules: agentRules,
  skills: skills.map((s) => s.name),
  maxRunsPerTicket: agentSettings.maxRunsPerTicket,
};

export const DeskRulesSideMenu: Story = deskShellStory({
  name: 'Spawners, side menu',
  render: () => (
    <ProjectShellFrame page="rules" fill crumbs={[{ label: 'Spawners' }]}>
      <DeskRulesScreen frame={deskFrame} {...rulesShellProps} />
    </ProjectShellFrame>
  ),
});

export const DeskRulesSideMenuSetupWarning: Story = deskShellStory({
  name: 'Spawners, side menu, setup warning',
  render: () => (
    <ProjectShellFrame page="rules" fill crumbs={[{ label: 'Spawners' }]}>
      <DeskRulesScreen frame={{ ...deskFrame, warning: runnerSetupWarnings.failed }} {...rulesShellProps} />
    </ProjectShellFrame>
  ),
});

export const DeskAgentSideMenu: Story = deskShellStory({
  name: 'Agent & settings, side menu',
  render: () => (
    <ProjectShellFrame page="repoBoard" fill crumbs={[{ label: 'Repository and board' }]}>
      <DeskAgentScreen frame={deskFrame} tab="github" limits={agentLimits} github={agentGithub} />
    </ProjectShellFrame>
  ),
});

// BR-65, BR-83: Spawners and Skills at 390x844 (phone boards). The rules are one column with their run line under
// the rule's text; an open rule pane takes the place of the list under the page header; the skills list sits above the
// editor with its own scroll. The real shell frame draws the bar and the menu, not the board's own copy.
const deskPhoneArtboard = (
  page: 'rules' | 'skills' | 'connections' | 'repoBoard' | 'limits' | 'danger' | 'setup' | 'members' | 'audit',
  crumb: string,
): NonNullable<Story['decorators']> => [
  (S) => (
    <div style={{ width: 390, height: 844 }}>
      <ProjectShellFrame page={page} fill height={844} crumbs={[{ label: crumb }]}>
        <S />
      </ProjectShellFrame>
    </div>
  ),
];

export const DeskRulesPhone: Story = {
  name: 'Phone: spawners, one column',
  decorators: deskPhoneArtboard('rules', 'Spawners'),
  globals: viewport(390, 844),
  render: () => <DeskRulesScreen frame={deskFrame} {...rulesShellProps} />,
};

export const DeskRulesPromptPhone: Story = {
  name: 'Phone: spawner pane in place of the list',
  decorators: deskPhoneArtboard('rules', 'Spawners'),
  globals: viewport(390, 844),
  render: () => (
    <DeskRulesScreen
      frame={deskFrame}
      {...rulesShellProps}
      editingId="r6"
      modelField={modelField}
      promptPreview={promptReady}
    />
  ),
};

/** Phone: the Spawners list with both kinds, the tabs above it. */
export const DeskSpawnersPhone: Story = {
  name: 'Phone: spawners, both kinds',
  decorators: deskPhoneArtboard('rules', 'Spawners'),
  globals: viewport(390, 844),
  render: () => (
    <DeskRulesScreen
      frame={deskFrame}
      rules={spawners}
      skills={skills.map((s) => s.name)}
      maxRunsPerTicket={agentSettings.maxRunsPerTicket}
      onRunNow={() => undefined}
    />
  ),
};

/** Phone: a new scheduled spawner's pane in place of the list; the form is one column. */
export const DeskSpawnerNewSchedulePhone: Story = {
  name: 'Phone: new scheduled spawner',
  decorators: deskPhoneArtboard('rules', 'Spawners'),
  globals: viewport(390, 844),
  render: () => (
    <DeskRulesScreen
      frame={deskFrame}
      rules={scheduledRules}
      tab="schedule"
      skills={skills.map((s) => s.name)}
      maxRunsPerTicket={agentSettings.maxRunsPerTicket}
      form={
        <RulePane
          title="New spawner"
          {...scheduleFormProps}
          value={scheduleDraft({ name: '' })}
          nextRuns={{ kind: 'valid', times: weeklyNextRuns, timeZone: 'Asia/Saigon' }}
        />
      }
    />
  ),
};

/** Phone: the delete confirm takes the full width. */
export const DeskSpawnerDeleteConfirmPhone: Story = {
  name: 'Phone: spawner delete confirm',
  decorators: deskPhoneArtboard('rules', 'Spawners'),
  globals: viewport(390, 844),
  render: () => (
    <DeskRulesScreen
      frame={deskFrame}
      rules={scheduledRules}
      tab="schedule"
      skills={skills.map((s) => s.name)}
      maxRunsPerTicket={agentSettings.maxRunsPerTicket}
      confirmDelete={{
        name: 'Weekly wiki update',
        state: 'confirm',
        onKeep: () => undefined,
        onDelete: () => undefined,
      }}
    />
  ),
};

export const DeskSkillsPhone: Story = {
  name: 'Phone: skills, list above the editor',
  decorators: deskPhoneArtboard('skills', 'Skills'),
  globals: viewport(390, 844),
  render: () => <DeskSkillsScreen {...skillsProps} />,
};

// BR-65: Agent & settings at 390x844 (phone boards). The GitHub connection rows stack, and Limits is one column with
// Save limits pinned. The real shell frame draws the bar and the menu.
const agentPhone = (name: string, props: Partial<DeskAgentProps>, play?: Story['play']): Story => ({
  name,
  decorators: deskPhoneArtboard(
    props.tab === 'github' ? 'repoBoard' : (props.tab ?? 'connections'),
    agentDestinationTitle(props.tab),
  ),
  globals: viewport(390, 844),
  render: () => <DeskAgentScreen frame={deskFrame} limits={agentLimits} github={agentGithub} {...props} />,
  play,
});

export const DeskAgentGitHubPhone: Story = agentPhone('Phone: GitHub connection, rows stacked', {
  tab: 'github',
});
export const DeskAgentConnectionNotSetPhone: Story = agentPhone('Phone: Repository and board, nothing set', {
  tab: 'github',
  connectionPanel: sectionsPanel({ repository: notSet('code'), board: notSet('board') }),
});
export const DeskAgentLimitsPhone: Story = agentPhone('Phone: limits, one column with Save limits pinned', {
  tab: 'limits',
});

// BR-65: Runners at 390x844 (phone boards). The list sits above the pane with a capped height; on the Setup script tab
// the editor is full width with a usable height, the plugins and the version history come below it, and the content
// area scrolls, not the document.
export const DeskRunnersPhone: Story = {
  name: 'Phone: runners, list above the pane',
  decorators: deskPhoneArtboard('setup', 'Runners'),
  globals: viewport(390, 844),
  render: () => runnersScreen(),
};

export const DeskRunnerScriptPhone: Story = {
  name: 'Phone: runner setup script',
  decorators: deskPhoneArtboard('setup', 'Runners'),
  globals: viewport(390, 844),
  render: () => scriptScreen(),
};

// BR-65: the project Members and Audit log at 390x844 (phone boards): each row is a card with its value labels, the row
// menu and the pager are kept.
export const DeskMembersPhone: Story = {
  name: 'Phone: project members as cards with labels',
  decorators: deskPhoneArtboard('members', 'Members'),
  globals: viewport(390, 844),
  render: () => (
    <DeskMembersScreen
      frame={deskFrame}
      orgName="Harbor Labs"
      projectName="invoicer-api"
      state={membersReady(pagedProjectMemberRows.slice(0, 5), { pagination: pagination(1, 25) })}
      onAdd={noop}
      onInvite={noop}
      onChangeRole={noop}
      onRemove={noop}
    />
  ),
};

export const DeskAuditPhone: Story = {
  name: 'Phone: project audit log as cards with labels',
  decorators: deskPhoneArtboard('audit', 'Audit log'),
  globals: viewport(390, 844),
  render: () => (
    <DeskAuditScreen
      frame={deskFrame}
      state={{ kind: 'ready', rows: projectAuditRows, pagination: pagination(1, 25) }}
    />
  ),
};
