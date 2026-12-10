import { useEffect, useRef, useState, type ReactNode } from 'react';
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
import { DisconnectDialog } from '@/components/DisconnectDialog';
import { SidePicker, type SidePickerProps } from '@/components/SidePicker';
import type { ConnectionHealth, RunnerSize, SideTarget, WebhookRegistrationStatus } from '@agentdesk/contracts';
import { connectionCopy as c, disconnectCopy as d, triggerSideCopy as t } from '@/mocks/connection';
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

/** The words of the Repository and Board sections (spec "Copy"). */
const s = {
  code: {
    title: 'Repository',
    description: 'Where agents write code.',
    connectFirst: 'Connect a repository plugin first.',
    notSet: 'No repository set. Runs cannot start.',
    save: 'Save repository',
  },
  board: {
    title: 'Board',
    description: 'Where commands come from.',
    connectFirst: 'Connect a board plugin first.',
    notSet: 'No board set. No tickets will be picked up.',
    save: 'Save board',
  },
  openConnections: 'Open Connections',
  pluginTerm: 'Connected plugin',
  accountTerm: 'Account',
  change: 'Change',
  clear: 'Clear',
  cancel: 'Cancel',
  saving: 'Saving…',
  noPeopleMapped: 'No people mapped yet',
  webhookPending: 'Setting up the webhook',
  webhookPendingBody: (noun: string) => `Comments on this ${noun} start runs once the provider confirms the hook.`,
  webhookWarningTitle: (provider: string) => `${provider}: hook is not working`,
  webhookWarningBody: (noun: string, reason: string) => `Comments on this ${noun} do not start runs. ${reason}`,
  registerAgain: 'Register again',
  webhookHelp:
    "Agent Desk cannot remove old webhooks at the provider. Delete the old webhook in the provider's settings.",
} as const;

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

/** One section of Repository and board (the Repository or the Board), as the page draws it. */
export interface SectionView {
  /** `connect_first`: no plugin of this type is connected yet (no picker); `not_set`: the picker; `set`: the summary. */
  state: 'loading' | 'error' | 'connect_first' | 'not_set' | 'set';
  /** The set section's plugin, account and repository or board, with the connection's health. */
  summary?: { provider: string; account: string; path: string; health: ConnectionHealth };
  /** The picker the section opens: when it is not set, and on Change. The caller owns its choice. */
  picker: SidePickerProps;
  /** Save is in flight: Save is busy and the picker is read only. */
  saving: boolean;
  /** Clear is in flight (the confirm dialog is busy). */
  clearing?: boolean;
  /** The server refused with 409: runs are in progress. Shown in the section, or in the Clear confirm when it is open. */
  refusal?: { runsInProgress: number; runsHref: string };
  /** The section's webhook: still being registered, or not working (with the provider's reason). */
  webhook?: 'pending' | { reason: string };
  /** How many people are mapped on the section's connection; 0 says "No people mapped yet". */
  mappingCount: number;
  /** The section's trigger mode rows; only drawn for a set section. */
  trigger?: SideTriggerView;
}

export interface ConnectionPanelProps {
  /** `loading` and `error` replace the sections; the other tabs are unaffected. */
  state?: 'ready' | 'loading' | 'error';
  error?: { requestId?: string };
  onRetry?(): void;
  /** Repository and board are on one connection: one Trigger mode row, in the Board section, covers both. */
  sameConnection?: boolean;
  /** Where agents write code. */
  repository: SectionView;
  /** Where commands come from. */
  board: SectionView;
  /** The Save button: the picked repository or board. */
  onSave(side: TriggerSide, target: SideTarget): void;
  /** The Clear confirm's button. */
  onClear(side: TriggerSide): void;
  /** The warning's action: save Polling for the side at once. */
  onSwitchToPolling(side: TriggerSide): void;
  /** The warning's other action: ask the provider to register the hook again. */
  onRegisterAgain(side: TriggerSide): void;
  /** The project's Connections page, for "Open Connections". */
  connectionsHref: string;
  /** A side picked a trigger mode or an interval. */
  onTriggerSave?(side: TriggerSide, next: { mode: TriggerMode; interval: PollInterval }): void;
  onCheckNow?(): void;
  checkingNow?: boolean;
  checkNowError?: string;
  /** A person pressed Change or Cancel on a set section: the caller resets the picker to the saved choice. */
  onChangeStart?(side: TriggerSide): void;
  onChangeCancel?(side: TriggerSide): void;
  /** Stories only: the sections that start with their picker open (Change was pressed). */
  initialChanging?: readonly TriggerSide[];
  /** Stories only: the section whose Clear confirm starts open. */
  initialClearing?: TriggerSide;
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
  onSave,
  onClear,
  onSwitchToPolling,
  onRegisterAgain,
  connectionsHref,
  onTriggerSave,
  onCheckNow,
  checkingNow = false,
  checkNowError,
  onChangeStart,
  onChangeCancel,
  initialChanging = [],
  initialClearing,
  lead,
}: ConnectionPanelProps) {
  // Which sections show their picker (Change pressed) and which Clear confirm is open.
  const [changing, setChanging] = useState<readonly TriggerSide[]>(initialChanging);
  const [clearing, setClearing] = useState<TriggerSide | undefined>(initialClearing);
  const views = { code: repository, board };
  // A save that finished without a refusal closes the picker it was opened from.
  const wasSaving = useRef({ code: repository.saving, board: board.saving });
  useEffect(() => {
    const current = { code: repository, board };
    for (const side of ['code', 'board'] as const) {
      const view = current[side];
      if (wasSaving.current[side] && !view.saving && view.refusal === undefined && view.state === 'set') {
        setChanging((now) => now.filter((s) => s !== side));
      }
      wasSaving.current[side] = view.saving;
    }
  }, [repository, board]);
  const save = (side: TriggerSide, next: { mode: TriggerMode; interval: PollInterval }) => onTriggerSave?.(side, next);
  const sides = [
    ...(repository.trigger ? [{ side: 'code' as const, view: repository.trigger }] : []),
    ...(board.trigger ? [{ side: 'board' as const, view: board.trigger }] : []),
  ];
  const polling = board.state === 'set' && sides.some((x) => x.view.mode === 'polling');
  const rows = (side: TriggerSide) => {
    const found = sides.find((s) => s.side === side);
    return found && views[side].state === 'set' ? sideRows(side, found.view, sameConnection, save).items : [];
  };
  const warning = (side: TriggerSide) => {
    const view = views[side];
    const provider = view.summary?.provider ?? '';
    if (view.webhook === 'pending') {
      return (
        <Banner tone="off" icon={<Icon name="info" size={16} />} title={s.webhookPending} live="polite">
          {s.webhookPendingBody(NOUN[side])}
        </Banner>
      );
    }
    if (view.webhook !== undefined) {
      return (
        <Banner
          tone="warn"
          icon={<Icon name="warning" size={16} />}
          title={s.webhookWarningTitle(provider)}
          live="polite"
          actions={
            view.trigger?.readOnly ? undefined : (
              <>
                <Button size="sm" onClick={() => onRegisterAgain(side)}>
                  {s.registerAgain}
                </Button>
                <Button size="sm" onClick={() => onSwitchToPolling(side)}>
                  {c.switchToPolling}
                </Button>
              </>
            )
          }
        >
          {s.webhookWarningBody(NOUN[side], view.webhook.reason)}
        </Banner>
      );
    }
    // The older warning a trigger carries (a saved Webhook with no hook).
    const old = sides.find((x) => x.side === side)?.view;
    if (!old?.warning) return null;
    return (
      <Banner
        tone="warn"
        icon={<Icon name="warning" size={16} />}
        title={old.warning.title}
        live="polite"
        actions={
          old.readOnly ? undefined : (
            <Button size="sm" onClick={() => onSwitchToPolling(side)}>
              {c.switchToPolling}
            </Button>
          )
        }
      >
        {old.warning.body}
      </Banner>
    );
  };
  const refusalBanner = (view: SectionView) =>
    view.refusal && (
      <Banner
        tone="err"
        icon={<Icon name="warning" size={16} />}
        live="assertive"
        actions={
          <Button size="sm" href={view.refusal.runsHref}>
            {d.viewRuns}
          </Button>
        }
      >
        {d.refusal(view.refusal.runsInProgress)}
      </Banner>
    );
  const loading = (label: string) => (
    <div role="status" aria-label={label} aria-busy="true" className={styles.agentLoading}>
      <Skeleton variant="text" lines={4} width="70%" />
    </div>
  );
  const picked = (view: SectionView) => view.picker.value.connectionId !== null && !!view.picker.value.path;
  const picker = (side: TriggerSide, view: SectionView, cancellable: boolean) => (
    <>
      {clearing !== side && refusalBanner(view)}
      <SidePicker {...view.picker} />
      <div className={styles.deskActions}>
        <Button
          variant="primary"
          disabled={!picked(view) || view.saving}
          aria-busy={view.saving || undefined}
          onClick={() => {
            const { connectionId, path } = view.picker.value;
            if (connectionId !== null && path) onSave(side, { connectionId, path });
          }}
        >
          {view.saving ? s.saving : s[side].save}
        </Button>
        {cancellable && (
          <Button
            variant="ghost"
            disabled={view.saving}
            onClick={() => {
              setChanging((now) => now.filter((x) => x !== side));
              onChangeCancel?.(side);
            }}
          >
            {s.cancel}
          </Button>
        )}
      </div>
    </>
  );
  const sectionOf = (side: TriggerSide) => {
    const view = views[side];
    const copy = s[side];
    // A refused save keeps the picker open with the choice (the Clear confirm shows its own refusal).
    const isChanging = changing.includes(side) || (view.refusal !== undefined && clearing !== side);
    return (
      <SettingsSection nested title={copy.title} description={copy.description}>
        {view.state === 'loading' && loading(side === 'code' ? t.loading.repository : t.loading.board)}
        {view.state === 'error' && (
          <Banner
            tone="err"
            icon={<Icon name="warning" size={16} />}
            live="assertive"
            actions={<Button onClick={onRetry}>Retry</Button>}
          >
            <span>{t.loadError}</span>
          </Banner>
        )}
        {view.state === 'connect_first' && (
          <>
            <Banner tone="off" icon={<Icon name="info" size={16} />} title={copy.connectFirst} />
            <div className={styles.deskActions}>
              <Button href={connectionsHref}>{s.openConnections}</Button>
            </div>
          </>
        )}
        {view.state === 'not_set' && (
          <>
            <p className="muted">{copy.notSet}</p>
            {picker(side, view, false)}
          </>
        )}
        {view.state === 'set' && view.summary && (
          <>
            {warning(side)}
            <KeyValue
              termWidth={150}
              items={[
                { term: s.pluginTerm, value: view.summary.provider },
                { term: s.accountTerm, value: view.summary.account },
                { term: 'Status', value: <SideStatus health={view.summary.health} /> },
                { term: copy.title, value: <span className="mono">{view.summary.path}</span> },
                ...rows(side),
              ]}
            />
            {view.mappingCount === 0 && <span className="muted">{s.noPeopleMapped}</span>}
            {view.trigger?.mode === 'webhook' && <span className={`muted ${styles.helpLine13}`}>{s.webhookHelp}</span>}
            {isChanging ? (
              picker(side, view, true)
            ) : (
              <div className={styles.deskActions}>
                <Button
                  size="sm"
                  onClick={() => {
                    setChanging((now) => [...now, side]);
                    onChangeStart?.(side);
                  }}
                >
                  {s.change}
                </Button>
                <Button size="sm" variant="ghost" onClick={() => setClearing(side)}>
                  {s.clear}
                </Button>
              </div>
            )}
            {side === 'board' && polling && (
              <div className={styles.deskActions}>
                <Button variant="ghost" size="sm" icon="refresh" onClick={onCheckNow} disabled={checkingNow}>
                  {checkingNow ? c.checking : c.checkNow}
                </Button>
                <span className={`muted ${styles.helpLine13}`}>{t.checkNowCaption}</span>
              </div>
            )}
            {side === 'board' && checkNowError && (
              <Banner tone="err" icon={<Icon name="warning" size={16} />} title={checkNowError} live="assertive" />
            )}
          </>
        )}
      </SettingsSection>
    );
  };
  const clearView = clearing === undefined ? undefined : views[clearing];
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
            {sectionOf('code')}
            {sectionOf('board')}
          </>
        )}
      </div>
      {clearing !== undefined && clearView?.state === 'set' && clearView.summary && (
        <DisconnectDialog
          open
          mode="clear"
          provider={clearView.summary.provider}
          serves={{ code: clearing === 'code', board: clearing === 'board' }}
          side={clearing}
          webhookNote={(clearView.trigger ?? board.trigger)?.mode === 'webhook'}
          busy={clearView.clearing === true}
          refusal={clearView.refusal}
          onConfirm={() => onClear(clearing)}
          onCancel={() => setClearing(undefined)}
        />
      )}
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
