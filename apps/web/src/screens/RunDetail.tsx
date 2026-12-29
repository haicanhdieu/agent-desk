import { Fragment, useState, type ReactNode } from 'react';
import type { RunnerSize, WaitReason } from '@agentdesk/contracts';
import {
  BELOW_DESKTOP,
  Banner,
  Button,
  CommandChip,
  Icon,
  IconButton,
  Popover,
  SegmentedControl,
  StatusBadge,
  StatusIcon,
  TicketRef,
  useMediaQuery,
} from '@/ds';
import {
  CurrentTaskChip,
  PageHeader,
  PopoverCard,
  type TermLine,
  type TerminalKey,
  type TranscriptProps,
  type RunBlockedSitesProps,
} from '@/components';
import { mapRunChip, type ChipView } from '@/features/runs/activity.map';
import { formatCores, formatGb } from '@/features/resources/format';
import type { TicketRefProviderInfo } from '@/ds/TicketRef';
import type { RunDetailData } from '@/mocks';
import styles from './Screens.module.css';
import { RunSidePanel } from './RunSidePanel';
import { CountdownNotice, RunTerminalArea } from './RunTerminalArea';

/** What a queued run waits for: the reason from the API, its place in the project's queue and what it reserves. */
export interface RunWaiting {
  reason: WaitReason;
  /** 1 + the older queued runs of the project; names the place only for a run that waits for room (never a blocked one). */
  position: number | null;
  runSize?: RunnerSize;
}

const FULL_LEVEL = {
  project_full: 'project',
  org_full: 'organization',
  platform_full: 'platform',
} as const;
const BLOCKED: Record<
  'pool_unset' | 'no_allocation_org' | 'no_allocation_project' | 'broker_unavailable',
  { note: string; body: string; hint: string; startsBySelf?: true }
> = {
  broker_unavailable: {
    note: 'Blocked: the credential broker is unavailable',
    body: 'No run can start until the credential broker is back. This run starts by itself then.',
    hint: 'Ask your operator to check the credential broker.',
    // The body already says that the run starts by itself.
    startsBySelf: true,
  },
  pool_unset: {
    note: 'Blocked: platform capacity is not set',
    body: 'No run can start until the operator sets the platform capacity.',
    hint: 'Ask your operator to set the platform CPU and memory total.',
  },
  no_allocation_org: {
    note: 'Blocked: no capacity allocated to this organization',
    body: 'This run cannot start until a platform admin sets limits for your organization.',
    hint: "Ask a platform admin to set this organization's guaranteed and maximum CPU and memory.",
  },
  no_allocation_project: {
    note: 'Blocked: no capacity allocated to this project',
    body: 'This run cannot start until an organization admin gives the project a maximum above 0.',
    hint: "Ask an organization admin to set this project's limits on the Resources tab.",
  },
};

/** The one line a queued run shows in a list and in the notice: the level that is full, or why it is blocked. */
export function waitNote(reason: WaitReason, position: number | null): string {
  if (reason in BLOCKED) return BLOCKED[reason as keyof typeof BLOCKED].note;
  const text = `Waiting for capacity: ${FULL_LEVEL[reason as keyof typeof FULL_LEVEL]} is full`;
  return position === null ? text : `${text}. Queue position: ${position}`;
}

function WaitingNotice({ reason, position, runSize }: RunWaiting) {
  const blocked = reason in BLOCKED ? BLOCKED[reason as keyof typeof BLOCKED] : null;
  const title = reason === 'broker_unavailable' ? 'Waiting for the credential broker' : 'Waiting for capacity';
  return (
    <div role="status" aria-label={title}>
      <Banner
        tone={blocked ? 'warn' : 'idle'}
        icon={blocked ? <Icon name="warning" size={16} /> : <StatusIcon status="queued" size={16} />}
        title={title}
      >
        {blocked ? (
          <>
            <p>
              {blocked.body}
              {blocked.startsBySelf
                ? ' You can leave this page.'
                : ' It starts by itself after that. You can leave this page.'}
            </p>
            <p>
              <b>{waitNote(reason, position)}</b>
            </p>
            <p>{blocked.hint}</p>
          </>
        ) : (
          <>
            <p>
              The run starts by itself when CPU and memory are free for it. You can leave this page; the run keeps its
              place.
              {runSize &&
                ` It reserves ${formatCores(runSize.cpuMillicores)} CPU and ${formatGb(runSize.memoryMiB)} GB.`}
            </p>
            <p>
              <b>{waitNote(reason, position)}</b>
            </p>
            <p>
              Capacity is shared by project, organization and platform. The level named above is the one that is full.
              Based on reserved size, not live usage.
            </p>
          </>
        )}
      </Banner>
    </div>
  );
}

/** The run's ticket and change request as their providers give them (the header reads "/code-build on ACME-142 opened !48"). */
export interface RunDetailRefs {
  ticketRef: string;
  ticketProvider: TicketRefProviderInfo;
  /** The change request the run opened; null while none is open yet. */
  changeRequest: { ref: string; url: string; provider: TicketRefProviderInfo } | null;
  /** The other change requests the run created. */
  moreChangeRequests?: { ref: string; url: string; provider: TicketRefProviderInfo }[];
}

export interface RunDetailProps {
  data: RunDetailData;
  /** Provider refs for the header; without it the header shows the number-built ticket text. */
  refs?: RunDetailRefs;
  /** The run agent's name (its manifest label) for the terminal's waiting copy; without it the copy says "the agent". */
  agentLabel?: string;
  /** A queued run that waits for capacity: why, and its place in the queue. Without it no capacity notice shows. */
  waiting?: RunWaiting;
  /** Banners above the page header: the project's connections that need a person or are no longer installed. */
  notices?: ReactNode;
  lines?: TermLine[];
  panelCollapsed?: boolean;
  cancelConfirmOpen?: boolean;
  /**
   * The run actions (Cancel, Finish, Stop session, Close session, Resume) show only for the handlers that are given:
   * the route passes one only when the viewer holds that permission on this run (a member on their own runs, never a
   * viewer; issue 216). Hiding is a convenience, the API is the authority.
   */
  onCancel?(): void;
  onCancelClose?(): void;
  onCancelConfirm?(): void;
  onFinish?(): void;
  /** Resume a paused run, or re-open a succeeded run whose session is kept. */
  onResume?(): void;
  /** A resume request is in flight: Resume, Reopen session and Finish wait. */
  resuming?: boolean;
  onReconnect?(): void;
  onTogglePanel?(): void;
  /** Replaces the static terminal of a running, idle or ended run (the live terminal). */
  terminal?: ReactNode;
  /** A cancel or finish in flight ("Finishing…"): shown in the top bar; Finish and Cancel wait for it. */
  pendingNote?: string;
  /** The cancel confirmation's text; defaults to the board's. */
  cancelBody?: ReactNode;
  /** In-app hrefs; default to the prototype's. */
  links?: RunDetailLinks;
  /** Shows the terminal's "Connection to the terminal lost" overlay (`false` suppresses it); defaults to the connection reconnecting. */
  reconnectOverlay?: boolean;
  /** That overlay's text; defaults to the board's. */
  reconnectBody?: ReactNode;
  /** "Keep session" in the last-minute countdown; only for a viewer who holds run:update on this run. */
  onKeepSession?(): void;
  /** A keep request is in flight. */
  keepPending?: boolean;
  /** The project's run limit per ticket (the chain's "max N runs"); defaults to the board's 10. */
  maxRunsPerTicket?: number;
  /** No live pod: show this Transcript in the terminal area (see RunTerminalArea). */
  transcript?: TranscriptProps;
  /** Opens the "Stop the session?" confirm (Stop session pressed while the agent works). */
  onStopOpen?(): void;
  stopConfirmOpen?: boolean;
  onStopClose?(): void;
  /** Stops the session: Stop session pressed on an idle or done run, or confirmed. */
  onStop?(): void;
  /** A stop request is in flight: the action buttons wait. */
  stopping?: boolean;
  /** Closes a reopened session (the only action while `data.reopened`). */
  onCloseSession?(): void;
  /** A close request is in flight: the action buttons wait. */
  closing?: boolean;
  /**
   * An extra key was pressed (phone, BR-66): given only while the terminal socket is open and writable, so the key row
   * shows only then, and only below 1024px.
   */
  onKey?(key: TerminalKey): void;
  /** The visible height in px (the on-screen keyboard shrinks it). The phone run view is sized to it. */
  viewportHeight?: number;
  /** The header chip, computed by the route (`null`: none). Absent: derived from the loaded `data.activity`. */
  chip?: ChipView | null;
  /** Retry on the Activity section's error banner. */
  onRetryActivity?(): void;
  /** The Blocked sites section of the side panel. */
  blockedSites?: RunBlockedSitesProps;
}

type RunView = 'terminal' | 'details';
const RUN_VIEWS: Array<{ value: RunView; label: string }> = [
  { value: 'terminal', label: 'Terminal' },
  { value: 'details', label: 'Details' },
];

export interface RunDetailLinks {
  skills?: string;
  rules?: string;
  /** The Runners page (the Setup row of a run from before the upgrade). */
  setup?: string;
  /** The run's runner on its Setup script tab (the Runner row); absent once the runner is deleted. */
  runner?: string;
}

/** Icon link to a ref on its own tool, in a new tab. The ref in the name tells same-provider links apart. */
function RefLink({ url, refText, provider }: { url: string; refText: string; provider: TicketRefProviderInfo }) {
  const label = `Open ${refText} in ${provider.displayName}`;
  return (
    <a
      className={styles.runRefLink}
      href={url}
      target="_blank"
      rel="noopener noreferrer"
      aria-label={label}
      title={label}
    >
      <Icon name="external" size={14} />
    </a>
  );
}

function ChangeRequestRef({ cr }: { cr: NonNullable<RunDetailRefs['changeRequest']> }) {
  const { ref: refText, url, provider } = cr;
  return (
    <span className={styles.runRef}>
      <TicketRef refText={refText} kind="pr" provider={provider} />
      <RefLink url={url} refText={refText} provider={provider} />
    </span>
  );
}

const ENDED = ['succeeded', 'failed', 'timed_out', 'cancelled', 'expired'];
/** Mirrors the contracts' FINISHABLE_RUN_STATUSES (screens do not import contracts); a paused run has its own Finish. */
const FINISHABLE = ['idle', 'done'];
/** Mirrors the contracts' STOPPABLE_RUN_STATUSES (screens do not import contracts). */
const STOPPABLE = ['running', 'idle', 'done'];
const STOP_ENDING_HINT = 'The session is already ending';
const CLOSE_ENDING_HINT = 'The session is already ending';
const CLOSE_STARTING_HINT = 'The session is still starting';
const FINISH_HINT = 'Finish is available when the agent is waiting for you';

export function RunDetail({
  data,
  refs,
  agentLabel,
  waiting,
  notices,
  lines,
  panelCollapsed,
  cancelConfirmOpen,
  onCancel,
  onCancelClose,
  onCancelConfirm,
  onFinish,
  onResume,
  resuming,
  onReconnect,
  onTogglePanel,
  terminal,
  pendingNote,
  cancelBody,
  links,
  reconnectOverlay,
  reconnectBody,
  onKeepSession,
  keepPending,
  maxRunsPerTicket,
  transcript,
  onStopOpen,
  stopConfirmOpen,
  onStopClose,
  onStop,
  stopping,
  onCloseSession,
  closing,
  onKey,
  viewportHeight,
  chip: chipProp,
  onRetryActivity,
  blockedSites,
}: RunDetailProps) {
  const { run } = data;
  // Below 1024px the terminal and the context panel are two views of one page: both stay mounted (one socket, one
  // terminal) and the other is hidden.
  const narrow = useMediaQuery(BELOW_DESKTOP);
  const [view, setView] = useState<RunView>('terminal');
  const t = run.ticket;
  const ended = ENDED.includes(run.status);
  const finishable = FINISHABLE.includes(run.status);
  // A paused run's buttons (Resume, Finish) are in the notice above the terminal, so the top bar only links out.
  const parked = run.status === 'paused';
  const stoppable = STOPPABLE.includes(run.status);
  const busy = pendingNote !== undefined || resuming === true || stopping === true || closing === true;
  // A reopened session of a succeeded run: its result is fixed, so Finish, Stop and Cancel are gone (ADR 0108).
  const reopened = data.reopened === true;
  const starting = run.status === 'queued' || run.status === 'starting';

  // Each confirm sits inside the element wrapping its header button.
  const anchored = (button: ReactNode, popover: ReactNode) => (
    <span className={styles.runActionAnchor}>
      {button}
      {popover}
    </span>
  );

  const cancelPopover = (
    <Popover
      open={!!cancelConfirmOpen}
      role="dialog"
      label={`Cancel run ${run.id}?`}
      onClose={onCancelClose}
      width={340}
      style={{ right: 0, top: 'calc(100% + 6px)' }}
    >
      <PopoverCard
        title={`Cancel run ${run.id}?`}
        body={
          cancelBody ?? (
            <>
              The pod is stopped now. Work the agent has not pushed is lost; branch{' '}
              <span className="mono">ad/139-rate-limit-webhooks</span> has no pushes yet.
              {t && <> A &quot;cancelled&quot; comment is posted on issue #{t.number}.</>}
            </>
          )
        }
        actions={
          <>
            <Button variant="ghost" size="sm" onClick={onCancelClose}>
              Keep running
            </Button>
            <Button variant="solid-danger" size="sm" onClick={onCancelConfirm}>
              Cancel run
            </Button>
          </>
        }
      />
    </Popover>
  );
  const stopPopover = (
    <Popover
      open={!!stopConfirmOpen && stoppable && data.pausing !== true}
      role="dialog"
      label="Stop the session?"
      onClose={onStopClose}
      width={340}
      style={{ right: 0, top: 'calc(100% + 6px)' }}
    >
      <PopoverCard
        title="Stop the session?"
        body={
          <>
            The agent is in the middle of a step. Stopping now cuts that step short. Everything up to now is kept, and
            you can resume for {data.pausedKeep}.
          </>
        }
        actions={
          <>
            <Button variant="ghost" size="sm" onClick={onStopClose}>
              Keep running
            </Button>
            <Button variant="primary" size="sm" icon="pause" onClick={onStop}>
              Stop session
            </Button>
          </>
        }
      />
    </Popover>
  );

  const runButtons = (
    <>
      {reopened ? (
        onCloseSession && (
          <Button
            icon="check"
            disabled={data.pausing === true || starting || busy}
            title={data.pausing ? CLOSE_ENDING_HINT : starting ? CLOSE_STARTING_HINT : undefined}
            onClick={onCloseSession}
          >
            Close session
          </Button>
        )
      ) : ended || parked ? (
        t && (
          <Button icon="external" href={t.href} target="_blank" rel="noopener noreferrer">
            {t.kind === 'pr' ? 'View PR' : 'View issue'}
          </Button>
        )
      ) : (
        <>
          {/* Disabled like the board unless the run needs you or is done; the title explains why. */}
          {onFinish && (
            <Button
              icon="check"
              disabled={!finishable || busy}
              title={finishable ? undefined : FINISH_HINT}
              onClick={onFinish}
            >
              {finishable ? 'Finish run' : 'Finish'}
            </Button>
          )}
          {stoppable &&
            (onStopOpen || onStop) &&
            anchored(
              <Button
                icon="pause"
                disabled={data.pausing === true || busy}
                title={data.pausing ? STOP_ENDING_HINT : undefined}
                onClick={run.status === 'running' ? onStopOpen : onStop}
              >
                Stop session
              </Button>,
              stopPopover,
            )}
          {onCancel &&
            anchored(
              <Button variant="danger" icon="x" disabled={busy} onClick={onCancel}>
                Cancel run
              </Button>,
              cancelPopover,
            )}
        </>
      )}
    </>
  );
  const panelButton = (
    <IconButton
      icon="panel"
      aria-label="Collapse context panel (])"
      title="Collapse panel  ]"
      onClick={onTogglePanel}
    />
  );
  const statusBadge = reopened ? (
    <StatusBadge status="succeeded" variant="pill">
      Succeeded · Session open
    </StatusBadge>
  ) : (
    <StatusBadge status={run.status} variant="pill">
      {data.failureStage === 'setup' ? 'Setup failed' : undefined}
    </StatusBadge>
  );
  // BR-1 to BR-4: the route gives the chip (from the run's summary until the activity loads); without it the loaded
  // activity decides, by the same rules.
  const chipView =
    chipProp === undefined ? mapRunChip({ status: run.status, activity: null }, data.activity) : chipProp;
  const chip = chipView ? <CurrentTaskChip lead={chipView.lead} text={chipView.text} source={chipView.source} /> : null;
  const facts = (
    <>
      <span>
        {!t ? (
          // A ticketless run (a schedule or Run now): the spawner's name, frozen when the run started.
          <>Spawned by {run.ruleName}</>
        ) : (
          <>
            <CommandChip>{run.command}</CommandChip> on{' '}
            {refs ? (
              <span className={styles.runRef}>
                <TicketRef refText={refs.ticketRef} kind={t.kind} provider={refs.ticketProvider} prState={t.prState} />
                {t.href && <RefLink url={t.href} refText={refs.ticketRef} provider={refs.ticketProvider} />}
              </span>
            ) : (
              <TicketRef kind={t.kind} number={t.number} prState={t.prState} />
            )}
          </>
        )}
        {refs?.changeRequest && (
          <>
            {' '}
            opened <ChangeRequestRef cr={refs.changeRequest} />
            {refs.moreChangeRequests?.map((cr) => (
              <Fragment key={cr.url}>
                {', '}
                <ChangeRequestRef cr={cr} />
              </Fragment>
            ))}
          </>
        )}
      </span>
      {refs && !refs.changeRequest && <span className="muted">No change request yet</span>}
      <span className="num muted" title="Last run: how long the latest runner pod was up">
        <span className="sr-only">Last run </span>
        {ended ? (run.duration ?? data.elapsed) : data.elapsed}
      </span>
      {run.totalDuration !== undefined && (
        <span className="num muted" title="Run: every runner pod added up">
          {run.totalDuration} total
        </span>
      )}
      {busy && (
        <span className="muted" role="status">
          {pendingNote}
        </span>
      )}
    </>
  );
  const body = (
    <>
      <div className={styles.runPane} hidden={narrow && view !== 'terminal'}>
        <RunTerminalArea
          data={data}
          agentLabel={agentLabel}
          lines={lines}
          terminal={terminal}
          busy={busy}
          onFinish={onFinish}
          onResume={onResume}
          onReconnect={onReconnect}
          reconnectOverlay={reconnectOverlay}
          reconnectBody={reconnectBody}
          onKeepSession={onKeepSession}
          keepPending={keepPending}
          transcript={transcript}
          onKey={narrow ? onKey : undefined}
        />
      </div>
      <div className={styles.runSide} hidden={narrow && view !== 'details'}>
        <RunSidePanel
          data={data}
          collapsed={panelCollapsed && !narrow}
          onExpand={onTogglePanel}
          links={{ skills: links?.skills, rules: links?.rules, setup: links?.setup, runner: links?.runner }}
          maxRunsPerTicket={maxRunsPerTicket}
          onRetryActivity={onRetryActivity}
          blockedSites={blockedSites}
        />
      </div>
    </>
  );

  // The shell draws the bar and the menu: one main with the page header (title, facts, run actions) over the
  // terminal and the context panel.
  const hasActions = reopened
    ? onCloseSession !== undefined
    : ended || parked
      ? true
      : onFinish !== undefined || (stoppable && (onStopOpen || onStop) !== undefined) || onCancel !== undefined;
  const headerActions =
    hasActions || (onTogglePanel && !narrow) ? (
      <>
        {runButtons}
        {onTogglePanel && !narrow && panelButton}
      </>
    ) : undefined;
  return (
    <main
      id="main"
      className={styles.runShellMain}
      style={narrow && viewportHeight !== undefined ? { height: viewportHeight } : undefined}
    >
      <PageHeader
        title={`Run ${run.id}`}
        meta={
          <>
            {statusBadge}
            {chip}
            {facts}
          </>
        }
        actions={headerActions}
        banner={
          narrow && data.countdown ? (
            <>
              {notices}
              {/* The terminal pane's banner is hidden on the Details view, so the countdown shows here. */}
              <div hidden={view !== 'details'}>
                <CountdownNotice data={data} onKeepSession={onKeepSession} keepPending={keepPending} />
              </div>
            </>
          ) : (
            notices
          )
        }
      />
      {narrow && (
        <div className={styles.runViewSwitch}>
          <SegmentedControl<RunView> aria-label="Run view switch" value={view} options={RUN_VIEWS} onChange={setView} />
        </div>
      )}
      {waiting && run.status === 'queued' && <WaitingNotice {...waiting} />}
      <div className={styles.runBody}>{body}</div>
    </main>
  );
}
