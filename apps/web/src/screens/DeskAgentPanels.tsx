import { useState, type ReactNode } from 'react';
import {
  Banner,
  Button,
  Dialog,
  DurationInput,
  Field,
  Icon,
  InlineStatus,
  LabelChip,
  Skeleton,
  StatusIcon,
  TextInput,
  UnitInput,
  minutesIn,
  splitMinutes,
} from '@/ds';
import {
  AgentList,
  AgentPane,
  DangerZone,
  DeleteAgentDialog,
  CapacityNote,
  KeyValue,
  ResourceSummary,
  RunnerSizeFields,
  SettingsSection,
  TriggerModeSetting,
  type AgentListProps,
  type AgentPaneProps,
  type DeleteAgentDialogProps,
  type ResourceSummaryProps,
} from '@/components';
import type { ConnectionHealth, RunnerSize, WebhookRegistrationStatus } from '@agentdesk/contracts';
import { DEFAULT_POLL_INTERVAL, connectionCopy as c, triggerSideCopy as t } from '@/mocks/connection';
import type { PollInterval, TriggerMode } from '@/mocks/types';
import styles from './Screens.module.css';
import { deleteProjectBody } from './deleteProjectCopy';

export type LimitField =
  | 'timeoutMinutes'
  | 'pausedKeepMinutes'
  | 'doneKeepMinutes'
  | 'idleEndMinutes'
  | 'maxConcurrent'
  | 'maxRunsPerTicket'
  | 'autoResumeMax';
export type AgentLimits = Record<LimitField, number>;

type DurationUnit = ReturnType<typeof splitMinutes>['unit'];

/** Used only when a caller shows no capacity: the panel never displays it. */
const DEFAULT_RUNNER: RunnerSize = { cpuMillicores: 1000, memoryMiB: 2048 };

/** The one scroll area of a tab: focusable and named, so a keyboard user can scroll it. */
function PanelScroll({ label, lead, children }: { label: string; lead?: ReactNode; children: ReactNode }) {
  return (
    <div className={styles.agentScroll} role="region" aria-label={label} tabIndex={0}>
      {lead}
      {children}
    </div>
  );
}

/** The Agents tab: the list (heading, rows, Pagination) beside the add or edit pane, and the delete dialog. */
export function AgentsPanel({
  list,
  pane,
  deleteDialog,
  lead,
}: {
  list: AgentListProps;
  pane?: AgentPaneProps;
  deleteDialog?: DeleteAgentDialogProps;
  /** The first item of the list's scroll area (the setup warning in the shell). */
  lead?: ReactNode;
}) {
  return (
    <>
      <div className={styles.agentsRow}>
        <div className={styles.agentsCol}>
          <AgentList {...list} lead={lead} />
        </div>
        {pane && <AgentPane key={`${pane.mode}-${pane.agent?.id ?? 'new'}`} {...pane} />}
      </div>
      {deleteDialog && <DeleteAgentDialog {...deleteDialog} />}
    </>
  );
}

export interface GitHubPanelProps {
  /** `loading` and `error` replace the rows; the other tabs are unaffected. */
  state?: 'ready' | 'loading' | 'error';
  error?: { requestId?: string };
  onRetry?(): void;
  items: { term: string; value: ReactNode }[];
  mode: TriggerMode;
  interval: PollInterval;
  onTriggerChange(next: { mode: TriggerMode; interval: PollInterval }): void;
  triggerError?: string;
  onCheckNow?(): void;
  checkingNow?: boolean;
  checkNowError?: string;
  /** The first item of the scroll area (the setup warning in the shell). */
  lead?: ReactNode;
}

/** The GitHub connection tab: the connection details; its description is the page header's meta row (#365). */
export function GitHubPanel({
  state = 'ready',
  error,
  onRetry,
  items,
  mode,
  interval,
  onTriggerChange,
  triggerError,
  onCheckNow,
  checkingNow = false,
  checkNowError,
  lead,
}: GitHubPanelProps) {
  // The trigger mode row sits right after Repository, as on the board.
  const triggerRow = {
    term: c.triggerModeTerm,
    value: <TriggerModeSetting mode={mode} interval={interval} onChange={onTriggerChange} error={triggerError} />,
  };
  const at = items.findIndex((g) => g.term === 'Repository') + 1 || items.length;
  const rows = [...items.slice(0, at), triggerRow, ...items.slice(at)];
  // No intro column: the description is the page header's meta row (#365), so only the details are left here.
  return (
    <PanelScroll label="Repository connection" lead={lead}>
      <div className={styles.agentPanelBody}>
        {state === 'loading' && (
          <div role="status" aria-label="Loading the connection" aria-busy="true" className={styles.agentLoading}>
            <Skeleton variant="text" lines={4} width="70%" />
          </div>
        )}
        {state === 'error' && (
          <Banner
            tone="err"
            icon={<Icon name="warning" size={16} />}
            live="assertive"
            actions={<Button onClick={onRetry}>Retry</Button>}
          >
            <span>Could not load the connection. Try again.</span>
            {error?.requestId && <span className="mono">Request ID: {error.requestId}</span>}
          </Banner>
        )}
        {state === 'ready' && (
          <>
            <div className={styles.githubRows}>
              <KeyValue termWidth={150} items={rows} />
            </div>
            {mode === 'polling' && (
              <div className={styles.deskActions}>
                <Button variant="ghost" size="sm" icon="refresh" onClick={onCheckNow} disabled={checkingNow}>
                  {checkingNow ? c.checking : c.checkNow}
                </Button>
              </div>
            )}
            {checkNowError && (
              <Banner tone="err" icon={<Icon name="warning" size={16} />} title={checkNowError} live="assertive" />
            )}
          </>
        )}
      </div>
    </PanelScroll>
  );
}

const SIDE_HEALTH = {
  working: { tone: 'ok', text: 'Working', icon: 'check' },
  needs_reconnect: { tone: 'idle', text: 'Needs reconnect', icon: 'warning' },
  unavailable: { tone: 'off', text: 'Unavailable', icon: 'info' },
} as const;

function SideStatus({ health }: { health: ConnectionHealth }) {
  const h = SIDE_HEALTH[health];
  return (
    <InlineStatus tone={h.tone} icon={<Icon name={h.icon} size={12} />}>
      {h.text}
    </InlineStatus>
  );
}

/** One side's trigger as the Repository and board tab shows it (mapped from `ProjectConnectionDto`, spec "Data on screen"). */
export interface SideTriggerView {
  mode: TriggerMode;
  interval: PollInterval;
  /** The modes this side's connection can use; without `webhook` the option is hidden and `registration` says why. */
  modes: TriggerMode[];
  /** `reason` and `fix` are already worded (`webhookReasonCopy`); `reason` is null when nothing went wrong. */
  registration: { status: WebhookRegistrationStatus; reason: string | null; fix?: string };
  /** A saved Webhook with no working hook: the banner above the side's connection rows. */
  warning?: { title: string; body: string };
  /** The last webhook event, worded ("comment, 2 min ago, accepted (webhook)"); absent reads "none yet" on a Webhook side. */
  lastEvent?: string;
  /** The last poll, worded ("20s ago, no new comments (polling)"). */
  lastChecked?: string;
  /** The next scheduled poll, worded ("in 5 min"); absent when polling is paused or nothing is scheduled. */
  nextCheck?: string;
  /** The plugin's `webhookTip`, plain text. */
  tip?: string;
  /** The plugin's `docsUrl`, for the "Setup guide" link. */
  docsUrl?: string;
  /** The side's connection delivers webhooks for the whole app: Webhook needs no hook of its own. */
  appLevel?: boolean;
  /** No `project:update`: the mode is text. */
  readOnly: boolean;
  /** A save is in flight: the latest pick shows and the controls are off. */
  saving?: boolean;
  /** The save of Webhook just failed with a reason from the provider. */
  setupFailed?: { reason: string; fix: string };
  /** Any other save error, from the problem title. */
  error?: string;
}

type TriggerSide = 'board' | 'code';

const NOUN = { board: 'board', code: 'repository' } as const;

/** The Trigger mode row, its Last event / Last checked row and the warning, for one side. */
function sideRows(
  side: TriggerSide,
  view: SideTriggerView,
  same: boolean,
  onSave: (side: TriggerSide, next: { mode: TriggerMode; interval: PollInterval }) => void,
) {
  const noun = NOUN[side];
  const { registration } = view;
  const hasWebhook = view.modes.includes('webhook');
  const pending = view.mode === 'webhook' && registration.status === 'pending';
  const failedBefore = view.mode === 'polling' && ['failed', 'skipped'].includes(registration.status);
  const problem = registration.reason
    ? { reason: registration.reason, fix: registration.fix ?? '', tip: view.tip, href: view.docsUrl }
    : undefined;
  const row = (
    <TriggerModeSetting
      label={side === 'board' ? t.boardLabel : t.repositoryLabel}
      mode={view.mode}
      interval={view.interval}
      modes={view.modes}
      onChange={(next) => onSave(side, next)}
      readOnly={view.readOnly}
      state={view.saving && view.mode === 'webhook' ? 'setting_up' : pending ? 'checking' : 'idle'}
      unavailable={!hasWebhook && problem ? problem : undefined}
      lastFailure={hasWebhook && failedBefore && problem ? { ...problem, fix: problem.fix ?? '' } : undefined}
      setupFailed={view.setupFailed ? { ...view.setupFailed, tip: view.tip, href: view.docsUrl } : undefined}
      appLevelNote={view.appLevel ? t.appLevel(noun) : undefined}
      {...((view.tip || view.docsUrl) && { guide: { tip: view.tip, href: view.docsUrl } })}
      help={same ? t.sameConnectionHelp : t.modeHelp}
      error={view.error}
    />
  );
  const heard =
    view.mode === 'webhook'
      ? {
          term: 'Last event',
          text: pending ? t.checking : (view.lastEvent ?? t.lastEventNone),
          ok: !pending && view.lastEvent !== undefined && !view.warning,
        }
      : view.lastChecked !== undefined
        ? { term: 'Last checked', text: view.lastChecked, ok: true }
        : undefined;
  const items = [
    { term: c.triggerModeTerm, value: row },
    ...(heard
      ? [
          {
            term: heard.term,
            value: heard.ok ? (
              <InlineStatus tone="ok" icon={<StatusIcon status="succeeded" size={12} />}>
                {heard.text}
              </InlineStatus>
            ) : (
              <span className="muted">{heard.text}</span>
            ),
          },
        ]
      : []),
    ...(view.mode === 'polling' && view.nextCheck !== undefined
      ? [{ term: c.nextCheckTerm, value: <span className="muted">{view.nextCheck}</span> }]
      : []),
  ];
  return { items };
}

export interface ConnectionPanelProps {
  /** `loading` and `error` replace the blocks; the other tabs are unaffected. */
  state?: 'ready' | 'loading' | 'error';
  error?: { requestId?: string };
  onRetry?(): void;
  /** Repository and board are on one connection: one Trigger mode row, in the Board section, covers both. */
  sameConnection?: boolean;
  /** Where agents write code: "{Provider}, {account}", its health, the repository and its default branch. */
  repository: {
    connection: string;
    health: ConnectionHealth;
    repo: string;
    defaultBranch: string;
    branchNote?: string;
    /** Only when the sides differ: the repository's own trigger. */
    trigger?: SideTriggerView;
    /** The connection was removed: the block reads "No connection" and "Not connected". */
    missing?: boolean;
    /** The Connections page, for a person who may connect: the action of a removed connection. */
    connectHref?: string;
  };
  /** Where commands come from: "{Provider}, {account}", its health, the board and its last event. */
  board: {
    connection: string;
    health: ConnectionHealth;
    name: string;
    lastEvent?: string;
    /** Without it the panel builds the board's trigger from `mode`, `interval` and `onTriggerChange`. */
    trigger?: SideTriggerView;
    missing?: boolean;
    connectHref?: string;
  };
  /** The trigger when `board.trigger` is not given (the older, project-wide control). */
  mode?: TriggerMode;
  interval?: PollInterval;
  onTriggerChange?(next: { mode: TriggerMode; interval: PollInterval }): void;
  triggerError?: string;
  /** A side picked a mode or an interval. */
  onSave?(side: TriggerSide, next: { mode: TriggerMode; interval: PollInterval }): void;
  /** The warning's action: save Polling for the side at once. */
  onSwitchToPolling?(side: TriggerSide): void;
  onCheckNow?(): void;
  checkingNow?: boolean;
  checkNowError?: string;
  /** The first item of the scroll area (the setup warning in the shell). */
  lead?: ReactNode;
}

/**
 * The "Repository and board" tab: a Repository block and a Board block, each with its connection, health and what it
 * points at. The description is the page header's meta row.
 */
export function ConnectionPanel({
  state = 'ready',
  error,
  onRetry,
  sameConnection = true,
  repository,
  board,
  mode = 'webhook',
  interval = DEFAULT_POLL_INTERVAL,
  onTriggerChange,
  triggerError,
  onSave,
  onSwitchToPolling,
  onCheckNow,
  checkingNow = false,
  checkNowError,
  lead,
}: ConnectionPanelProps) {
  const save = (side: TriggerSide, next: { mode: TriggerMode; interval: PollInterval }) => {
    onSave?.(side, next);
    onTriggerChange?.(next);
  };
  // The older callers pass one project-wide mode: it becomes the board's trigger.
  const boardTrigger: SideTriggerView = board.trigger ?? {
    mode,
    interval,
    modes: ['webhook', 'polling'],
    registration: { status: 'not_applicable', reason: null },
    ...(mode === 'polling' ? { lastChecked: board.lastEvent } : { lastEvent: board.lastEvent }),
    readOnly: false,
    error: triggerError,
  };
  const sides = [
    ...(repository.trigger ? [{ side: 'code' as const, view: repository.trigger }] : []),
    { side: 'board' as const, view: boardTrigger },
  ];
  const polling = sides.some((s) => s.view.mode === 'polling');
  const rows = (side: TriggerSide) => {
    const found = sides.find((s) => s.side === side);
    return found ? sideRows(side, found.view, sameConnection, save).items : [];
  };
  const warning = (side: TriggerSide) => {
    const view = sides.find((s) => s.side === side)?.view;
    if (!view?.warning) return null;
    return (
      <Banner
        tone="warn"
        icon={<Icon name="warning" size={16} />}
        title={view.warning.title}
        live="polite"
        actions={
          view.readOnly ? undefined : (
            <Button size="sm" onClick={() => onSwitchToPolling?.(side)}>
              {c.switchToPolling}
            </Button>
          )
        }
      >
        {view.warning.body}
      </Banner>
    );
  };
  const openConnect = (href: string | undefined) =>
    href !== undefined && (
      <div className={styles.deskActions}>
        <Button variant="ghost" size="sm" href={href}>
          Open Connect
        </Button>
      </div>
    );
  const loading = (label: string) => (
    <div role="status" aria-label={label} aria-busy="true" className={styles.agentLoading}>
      <Skeleton variant="text" lines={4} width="70%" />
    </div>
  );
  return (
    <PanelScroll label="Repository and board" lead={lead}>
      <div className={styles.agentPanelBody}>
        {state === 'loading' && (
          <>
            {loading(t.loading.repository)}
            {loading(t.loading.board)}
          </>
        )}
        {state === 'error' && (
          <Banner
            tone="err"
            icon={<Icon name="warning" size={16} />}
            live="assertive"
            actions={<Button onClick={onRetry}>Retry</Button>}
          >
            <span>{t.loadError}</span>
            {error?.requestId && <span className="mono">Request ID: {error.requestId}</span>}
          </Banner>
        )}
        {state === 'ready' && (
          <>
            <SettingsSection nested title="Repository" description="Where agents write code.">
              {repository.missing ? (
                <>
                  <KeyValue
                    termWidth={150}
                    items={[
                      { term: 'Connection', value: 'No connection' },
                      { term: 'Status', value: 'Not connected' },
                    ]}
                  />
                  {openConnect(repository.connectHref)}
                </>
              ) : (
                <>
                  {warning('code')}
                  <KeyValue
                    termWidth={150}
                    items={[
                      { term: 'Connection', value: repository.connection },
                      { term: 'Status', value: <SideStatus health={repository.health} /> },
                      { term: 'Repository', value: <span className="mono">{repository.repo}</span> },
                      {
                        term: 'Default branch',
                        value: (
                          <>
                            <span className="mono">{repository.defaultBranch}</span>
                            {repository.branchNote && <span className="faint"> {repository.branchNote}</span>}
                          </>
                        ),
                      },
                      ...rows('code'),
                    ]}
                  />
                </>
              )}
            </SettingsSection>
            <SettingsSection nested title="Board" description="Where commands come from.">
              {board.missing ? (
                <>
                  <KeyValue
                    termWidth={150}
                    items={[
                      { term: 'Connection', value: 'No connection' },
                      { term: 'Status', value: 'Not connected' },
                    ]}
                  />
                  {openConnect(board.connectHref)}
                </>
              ) : (
                <>
                  {warning('board')}
                  <KeyValue
                    termWidth={150}
                    items={[
                      { term: 'Connection', value: board.connection },
                      { term: 'Status', value: <SideStatus health={board.health} /> },
                      { term: 'Board', value: <span className="mono">{board.name}</span> },
                      ...rows('board'),
                    ]}
                  />
                </>
              )}
              {!board.missing && polling && (
                <div className={styles.deskActions}>
                  <Button variant="ghost" size="sm" icon="refresh" onClick={onCheckNow} disabled={checkingNow}>
                    {checkingNow ? c.checking : c.checkNow}
                  </Button>
                  <span className={`muted ${styles.helpLine13}`}>{t.checkNowCaption}</span>
                </div>
              )}
              {checkNowError && (
                <Banner tone="err" icon={<Icon name="warning" size={16} />} title={checkNowError} live="assertive" />
              )}
            </SettingsSection>
          </>
        )}
      </div>
    </PanelScroll>
  );
}

/** The limits as the person is editing them. Lives in the Limits tab, so leaving the tab drops unsaved edits. */
export function useLimitsForm(initial: AgentLimits, initialRunner: RunnerSize = DEFAULT_RUNNER) {
  const [runner, setRunner] = useState<RunnerSize>(initialRunner);
  const [units, setUnits] = useState<Record<'timeout' | 'pausedKeep' | 'doneKeep', DurationUnit>>(() => ({
    timeout: splitMinutes(initial.timeoutMinutes).unit,
    pausedKeep: splitMinutes(initial.pausedKeepMinutes).unit,
    doneKeep: splitMinutes(initial.doneKeepMinutes).unit,
  }));
  const [values, setValues] = useState({
    timeout: splitMinutes(initial.timeoutMinutes).value,
    pausedKeep: splitMinutes(initial.pausedKeepMinutes).value,
    doneKeep: splitMinutes(initial.doneKeepMinutes).value,
    idle: String(initial.idleEndMinutes),
    concurrent: String(initial.maxConcurrent),
    perTicket: String(initial.maxRunsPerTicket),
    autoResume: String(initial.autoResumeMax),
  });
  return {
    units,
    values,
    runner,
    setRunner,
    setUnit: (k: keyof typeof units) => (unit: DurationUnit) => setUnits({ ...units, [k]: unit }),
    set: (k: keyof typeof values) => (e: { target: { value: string } }) =>
      setValues({ ...values, [k]: e.target.value }),
    toLimits: (): AgentLimits => ({
      timeoutMinutes: minutesIn(values.timeout, units.timeout),
      pausedKeepMinutes: minutesIn(values.pausedKeep, units.pausedKeep),
      doneKeepMinutes: minutesIn(values.doneKeep, units.doneKeep),
      idleEndMinutes: Number(values.idle),
      maxConcurrent: Number(values.concurrent),
      maxRunsPerTicket: Number(values.perTicket),
      autoResumeMax: Number(values.autoResume),
    }),
  };
}

export interface LimitsCapacity {
  /** The project's figures (guaranteed, maximum, running now) and the state of that read. */
  summary: ResourceSummaryProps;
  /** The runner size as saved, the project maximum, and a refused save's messages. */
  runner: { value: RunnerSize; maximum: RunnerSize; errors?: { cpu?: string; memory?: string } };
  /** The platform total is not set: runs wait. */
  platformUnset?: boolean;
}

export interface LimitsPanelProps {
  form: ReturnType<typeof useLimitsForm>;
  /** The runner size is the second argument when the panel shows `capacity`. */
  onSave?(limits: AgentLimits, runnerSize?: RunnerSize): void;
  /** What the organization gave this project, and the runner size of one run. Without it the panel shows neither. */
  capacity?: LimitsCapacity;
  /** Per-field messages from a refused save; the typed values stay. */
  errors?: Partial<Record<LimitField, string>>;
  /** A save failure that belongs to no field. */
  error?: string;
  saving?: boolean;
  /** The reader may see the limits but not change them. */
  readOnly?: boolean;
  /** The first item of the scroll area (the setup warning in the shell). */
  lead?: ReactNode;
}

const narrow = { width: 90 };

/** The Limits tab: the five run-lifecycle limits and the three counters, project-wide. */
export function LimitsPanel({
  form,
  onSave,
  errors = {},
  error,
  saving = false,
  readOnly = false,
  lead,
  capacity,
}: LimitsPanelProps) {
  const { values, units, set, setUnit } = form;
  // A runner size box holds text that is not a number: Save waits, so it never saves the old number.
  const [sizeBad, setSizeBad] = useState(false);
  // No intro column: the description is the page header's meta row (#365), so only the fields are left here.
  return (
    <>
      <PanelScroll label="Limits" lead={lead}>
        <div className={`${styles.agentPanelBody} ${styles.agentPanelBodyUncapped}`}>
          {capacity && (
            <>
              <SettingsSection
                nested
                title="Capacity"
                badge={<LabelChip name="Set by your organization" tone="idle" />}
                description="What this project can reserve. Organization admins change it."
              >
                {capacity.platformUnset && (
                  <Banner tone="warn" icon={<Icon name="warning" size={16} />}>
                    Platform capacity is not set. Runs wait until the operator sets it.
                  </Banner>
                )}
                <ResourceSummary {...capacity.summary} />
              </SettingsSection>
              <SettingsSection nested title="Runner size" description="The size of one run.">
                <RunnerSizeFields
                  value={form.runner}
                  maximum={capacity.runner.maximum}
                  readOnly={readOnly}
                  errors={capacity.runner.errors ?? {}}
                  onChange={form.setRunner}
                  onInvalidChange={setSizeBad}
                />
                <CapacityNote kind="applies" />
              </SettingsSection>
            </>
          )}
          <SettingsSection nested title="Run lifecycle" description="How long a run and its sessions last.">
            <fieldset disabled={readOnly} className={styles.limitsFields}>
              <div className={`${styles.grid2Gap16} ${styles.limitsGrid}`}>
                <Field
                  label="Run time limit"
                  help="From 1 minute to 7 days. The repo token is renewed while the run lasts."
                  error={errors.timeoutMinutes}
                >
                  {({ id, describedBy, invalid }) => (
                    <DurationInput
                      id={id}
                      aria-describedby={describedBy}
                      aria-invalid={invalid}
                      unitLabel="Run time limit unit"
                      unit={units.timeout}
                      onUnitChange={setUnit('timeout')}
                      value={values.timeout}
                      onChange={set('timeout')}
                    />
                  )}
                </Field>
                <Field
                  label="Keep a paused run for"
                  help="After this, a paused run expires and its saved session is deleted."
                  error={errors.pausedKeepMinutes}
                >
                  {({ id, describedBy, invalid }) => (
                    <DurationInput
                      id={id}
                      aria-describedby={describedBy}
                      aria-invalid={invalid}
                      unitLabel="Keep a paused run for unit"
                      unit={units.pausedKeep}
                      onUnitChange={setUnit('pausedKeep')}
                      value={values.pausedKeep}
                      onChange={set('pausedKeep')}
                    />
                  )}
                </Field>
                <Field
                  label="Keep a finished run's session for"
                  help="How long a finished run can be reopened. 0 turns this off."
                  error={errors.doneKeepMinutes}
                >
                  {({ id, describedBy, invalid }) => (
                    <DurationInput
                      id={id}
                      aria-describedby={describedBy}
                      aria-invalid={invalid}
                      unitLabel="Keep a finished run's session for unit"
                      unit={units.doneKeep}
                      onUnitChange={setUnit('doneKeep')}
                      value={values.doneKeep}
                      onChange={set('doneKeep')}
                    />
                  )}
                </Field>
                <Field
                  label="End idle runs after"
                  help="Only counts while no terminal is open."
                  error={errors.idleEndMinutes}
                >
                  {({ id, describedBy, invalid }) => (
                    <UnitInput
                      id={id}
                      aria-describedby={describedBy}
                      aria-invalid={invalid}
                      unit="minutes unattended"
                      value={values.idle}
                      onChange={set('idle')}
                    />
                  )}
                </Field>
                <Field
                  label="Runs per ticket"
                  help="Stops runaway chains. Further commands are ignored. 0 or empty means unlimited."
                  error={errors.maxRunsPerTicket}
                >
                  {({ id, describedBy, invalid }) => (
                    <TextInput
                      numeric
                      id={id}
                      aria-describedby={describedBy}
                      aria-invalid={invalid}
                      inputMode="numeric"
                      style={narrow}
                      value={values.perTicket}
                      onChange={set('perTicket')}
                    />
                  )}
                </Field>
                <Field
                  label="Automatic resumes after a crash"
                  help="How many times in a row a run resumes by itself after its pod is killed or the agent crashes. Typing in the terminal or pressing Resume starts the count again. 0 turns it off."
                  error={errors.autoResumeMax}
                >
                  {({ id, describedBy, invalid }) => (
                    <TextInput
                      numeric
                      id={id}
                      aria-describedby={describedBy}
                      aria-invalid={invalid}
                      inputMode="numeric"
                      style={narrow}
                      value={values.autoResume}
                      onChange={set('autoResume')}
                    />
                  )}
                </Field>
              </div>
            </fieldset>
          </SettingsSection>
        </div>
      </PanelScroll>
      {/* The bar is pinned under the scrolling panel; a refused save shows its banner in it, next to the button. */}
      {(error || !readOnly) && (
        <div
          className={`${styles.agentSaveBar} ${styles.agentSaveBarSettings}${
            error ? ` ${styles.agentSaveBarWithError}` : ''
          }`}
        >
          <div className={styles.agentSaveBarContent}>
            {!readOnly && (
              <Button
                variant="primary"
                disabled={saving || (capacity !== undefined && sizeBad)}
                aria-busy={saving || undefined}
                onClick={() => (capacity ? onSave?.(form.toLimits(), form.runner) : onSave?.(form.toLimits()))}
              >
                Save limits
              </Button>
            )}
            {error && (
              <div className={styles.agentSaveError}>
                <Banner tone="err" icon={<Icon name="warning" size={16} />} title={error} live="assertive" />
              </div>
            )}
          </div>
        </div>
      )}
    </>
  );
}

/** The Danger zone tab: Delete project, behind a confirm dialog. */
export function DangerPanel({ onDeleteProject, lead }: { onDeleteProject(): void; lead?: ReactNode }) {
  const [confirming, setConfirming] = useState(false);
  return (
    <PanelScroll label="Danger zone" lead={lead}>
      <div className={styles.dangerCol}>
        <DangerZone
          title="Delete project"
          body={deleteProjectBody}
          actionLabel="Delete project"
          onAction={() => setConfirming(true)}
        />
      </div>
      <Dialog
        open={confirming}
        title="Delete project"
        onClose={() => setConfirming(false)}
        footer={
          <>
            <Button variant="ghost" onClick={() => setConfirming(false)}>
              Cancel
            </Button>
            <Button
              variant="solid-danger"
              icon="trash"
              onClick={() => {
                setConfirming(false);
                onDeleteProject();
              }}
            >
              Delete project
            </Button>
          </>
        }
      >
        <p>{deleteProjectBody}</p>
      </Dialog>
    </PanelScroll>
  );
}
