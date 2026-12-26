import { useEffect, useId, useState, type ReactNode } from 'react';
import { Banner, Button, Icon, Popover, StatusIcon, type IconName } from '@/ds';
import {
  ConnectionIndicator,
  EventLog,
  Note,
  PopoverCard,
  StartupChecklist,
  Terminal,
  TerminalBar,
  TerminalPane,
  TerminalKeys,
  TerminalPlaceholder,
  Transcript,
  type TerminalKey,
  type TermLine,
  type TranscriptProps,
} from '@/components';
import { secondsLeftOf } from '@/features/runs/detail.map';
import type { RunDetailData } from '@/mocks';
import { DEFAULT_PROVIDER_NAME } from '@/mocks/connection';

export interface RunTerminalAreaProps {
  data: RunDetailData;
  lines?: TermLine[];
  /** Replaces the static terminal (the live terminal). */
  terminal?: ReactNode;
  /** A cancel, finish or resume is in flight: Finish, Resume and Reopen session wait. */
  busy?: boolean;
  /** Finish buttons show only with this handler (the viewer holds run:update on this run). */
  onFinish?(): void;
  /** Resume a paused run, or re-open a succeeded run whose session is kept. Resume and Reopen show only with it. */
  onResume?(): void;
  onReconnect?(): void;
  /** Shows the "Connection to the terminal lost" overlay (`false` suppresses it); defaults to the connection reconnecting (the board). */
  reconnectOverlay?: boolean;
  /** The overlay's text; defaults to the board's. */
  reconnectBody?: ReactNode;
  /**
   * "Keep session" in the last-minute countdown (`data.countdown`): only with this handler (the viewer holds run:update
   * on this run).
   */
  onKeepSession?(): void;
  /** A keep request is in flight: the button waits. */
  keepPending?: boolean;
  /**
   * No live pod: show this Transcript in the terminal area (bar: one "Transcript" tab, no Find/Copy all).
   * Absent: today's stored scrollback or placeholder.
   */
  transcript?: TranscriptProps;
  /** The pane's accessible name; defaults to "Terminal", or "Transcript" when a Transcript is shown. */
  label?: string;
  /** The extra keys row under the live terminal shows only with this handler (the socket is open and writable). */
  onKey?(key: TerminalKey): void;
  /** Display name of the code host the agent pushes to (`ProviderDto.displayName`). */
  providerName?: string;
  /** The run agent's manifest label (`capabilities.label`), named in the starting and resuming copy. */
  agentLabel?: string;
}

/** One view tab: the "Transcript, coming in MVP" tab is removed. */
const views = (label: string) => [{ id: 'term', label, icon: 'terminal' as IconName }];

const transcriptViews = (label: string) => [{ id: 'transcript', label, icon: 'transcript' as IconName }];

/** Why a succeeded run cannot be reopened (its disk is gone). */
const REOPEN_UNAVAILABLE_HINT = 'Reopen unavailable: the disk was removed, so the session cannot be reopened';

/** The countdown shows in the last minute; a shorter idle time shows it from the start. */
const COUNTDOWN_FROM_SECONDS = 60;
const KEEP_EXHAUSTED_HINT = 'Kept twice in a row. Type in the terminal to keep the session.';

const minutesSeconds = (seconds: number) => `${Math.floor(seconds / 60)}:${String(seconds % 60).padStart(2, '0')}`;

/**
 * Reads the clock at mount and every second (the shared clock ticks every 30 s), so a late mount or a new deadline is
 * right at once. Without a deadline it counts down from `secondsLeft`.
 */
function Ticking({
  countdown,
  children,
}: {
  countdown: NonNullable<RunDetailData['countdown']>;
  children(left: number): ReactNode;
}) {
  const [mountedAt] = useState(() => Date.now());
  const [now, setNow] = useState(mountedAt);
  useEffect(() => {
    const timer = setInterval(() => setNow(Date.now()), 1000);
    return () => clearInterval(timer);
  }, []);
  const { deadline, secondsLeft } = countdown;
  const left = deadline
    ? secondsLeftOf(deadline, now)
    : Math.max(0, secondsLeft - Math.floor((now - mountedAt) / 1000));
  return <>{children(left)}</>;
}

interface CountdownProps {
  data: RunDetailData;
  onKeepSession?(): void;
  keepPending?: boolean;
  /** More buttons after "Keep session". */
  actions?: ReactNode;
  /** More lines under the countdown text. */
  children?: ReactNode;
}

function CountdownBanner({
  data,
  left,
  onKeepSession,
  keepPending,
  actions,
  children,
}: CountdownProps & { left: number }) {
  const hintId = useId();
  const idle = data.run.status === 'idle' && !data.reopened;
  const exhausted = data.countdown?.extensionsLeft === 0;
  const what = data.countdown?.keepsNothing
    ? 'The run ends as succeeded and nothing is kept.'
    : `Files are kept and the run can be ${idle ? 'resumed' : 'reopened'}.`;
  return (
    <Banner
      tone="warn"
      flush
      centered
      icon={<Icon name="warning" size={20} />}
      title={
        <>
          {idle ? 'This run pauses in ' : 'This session closes in '}
          <span role="timer" className="num">
            {minutesSeconds(left)}
          </span>
        </>
      }
      actions={
        <>
          {onKeepSession && (
            <Button
              icon="clock"
              disabled={exhausted || keepPending}
              aria-busy={keepPending || undefined}
              aria-describedby={exhausted ? hintId : undefined}
              onClick={onKeepSession}
            >
              Keep session
            </Button>
          )}
          {actions}
        </>
      }
    >
      {children}
      <div>{what} Type in the terminal or press Keep session to keep it going.</div>
      {exhausted && onKeepSession && <div id={hintId}>{KEEP_EXHAUSTED_HINT}</div>}
    </Banner>
  );
}

/**
 * The countdown's one announcement. It stays mounted, empty, while the run has a countdown: a screen reader may not
 * read a live region that is added already filled.
 */
function CountdownStatus({ data, left }: { data: RunDetailData; left: number }) {
  const idle = data.run.status === 'idle' && !data.reopened;
  return (
    <span role="status" className="sr-only">
      {left > COUNTDOWN_FROM_SECONDS
        ? ''
        : idle
          ? 'This run pauses in less than a minute.'
          : 'This session closes in less than a minute.'}
    </span>
  );
}

/** The countdown on its own, for the page notices on a phone's Details view. Nothing before the last minute. */
export function CountdownNotice(props: Omit<CountdownProps, 'actions' | 'children'>) {
  const { countdown } = props.data;
  if (!countdown) return null;
  return (
    <Ticking countdown={countdown}>
      {(left) => (
        <>
          <CountdownStatus data={props.data} left={left} />
          {left > COUNTDOWN_FROM_SECONDS ? null : <CountdownBanner {...props} left={left} />}
        </>
      )}
    </Ticking>
  );
}

/** "Copy /cmd" renders the command in mono, like the boards. */
function ActionLabel({ label }: { label: string }) {
  return label.startsWith('Copy /') ? (
    <>
      Copy <span className="mono">{label.slice(5)}</span>
    </>
  ) : (
    <>{label}</>
  );
}

/** The ticket reply command (ADR 0106): a comment starting `/reply ` on the issue or pull request answers the agent. */
const REPLY_ON_TICKET = 'Or comment /reply <your answer> on the issue or pull request.';
const REPLY_ON_TICKET_RESUMES =
  'Or comment /reply <your answer> on the issue or pull request: that also resumes the run.';

/** Notes under the title: the agent's note, then the session line. */
function SessionLines({ data }: { data: RunDetailData }) {
  return (
    <>
      {data.agentNote && <div>{data.agentNote}</div>}
      {data.session?.detail && <div>{data.session.detail}</div>}
      {data.session?.autoResumeGaveUp && <div>{data.session.autoResumeGaveUp}</div>}
    </>
  );
}

/** The error above the buttons when a resume fell back and the run is parked again. */
function ResumeFailure({ data }: { data: RunDetailData }) {
  const failure = data.session?.resumeFailure;
  if (!failure) return null;
  return <Banner tone="err" flush live="polite" icon={<StatusIcon status="failed" size={18} />} title={failure} />;
}

/** The live session is ending (the idle timer or Finish; the page cannot tell which, so the wording stays neutral): the terminal is closed until the run is parked or finished. */
function PausingNotice() {
  return (
    <Banner
      tone="idle"
      flush
      centered
      live="polite"
      icon={<StatusIcon status="starting" size={20} title="Ending" />}
      title="Session ending…"
    >
      <div>The session is being saved. This page updates by itself when the session has ended.</div>
    </Banner>
  );
}

/** After a Resume, until the agent starts a new turn: what was kept and what was lost. */
function ResumedBanner({ text }: { text: string }) {
  return <Banner tone="off" flush icon={<StatusIcon status="running" size={18} title="Resumed" />} title={text} />;
}

function PausedNotice({
  data,
  busy,
  onResume,
  onFinish,
}: {
  data: RunDetailData;
  busy?: boolean;
  onResume?(): void;
  onFinish?(): void;
}) {
  return (
    <>
      <ResumeFailure data={data} />
      <Banner
        tone="idle"
        flush
        centered
        icon={<StatusIcon status="paused" size={20} title={data.session?.stopped ? 'Stopped' : 'Paused'} />}
        title={data.session?.headline ?? 'Paused: can be resumed'}
        actions={
          <>
            {data.session?.timeLimitHref && (
              <Button icon="clock" href={data.session.timeLimitHref}>
                Change time limit
              </Button>
            )}
            {onResume && (
              <Button variant="go" icon="play" disabled={busy} onClick={onResume}>
                Resume
              </Button>
            )}
            {onFinish && (
              <Button icon="check" disabled={busy} onClick={onFinish}>
                Finish
              </Button>
            )}
          </>
        }
      >
        <SessionLines data={data} />
        <div>{REPLY_ON_TICKET_RESUMES}</div>
      </Banner>
    </>
  );
}

function ExpiredNotice({ data }: { data: RunDetailData }) {
  return (
    <Banner
      tone="off"
      flush
      centered
      icon={<StatusIcon status="expired" size={18} title="Expired" />}
      title={data.session?.headline ?? 'Expired'}
    />
  );
}

function EndNotice({ data, busy, onResume }: { data: RunDetailData; busy?: boolean; onResume?(): void }) {
  const { endNote, run } = data;
  if (!endNote) return null;
  const status = run.status;
  if (status === 'failed' || status === 'timed_out') {
    return (
      <Banner
        tone={status === 'failed' ? 'err' : 'late'}
        flush
        prominent
        icon={
          <StatusIcon
            status={status}
            size={20}
            title={status === 'timed_out' ? 'Timed out' : data.failureStage === 'setup' ? 'Setup failed' : 'Failed'}
          />
        }
        title={endNote.title}
        actionsPlacement="below"
        actions={endNote.actions.map((a, i) => (
          <Button key={a.label} variant={i === 0 ? 'default' : 'ghost'} icon={a.icon} href={a.href}>
            <ActionLabel label={a.label} />
          </Button>
        ))}
      >
        {endNote.body}
      </Banner>
    );
  }
  const succeeded = status === 'succeeded';
  const kept = succeeded && data.session?.state === 'kept';
  const banner = (
    <Banner
      tone={succeeded ? 'ok' : 'off'}
      flush
      centered
      inlineTitle={!kept}
      icon={
        <StatusIcon
          status={succeeded ? 'succeeded' : 'cancelled'}
          size={18}
          title={succeeded ? 'Succeeded' : 'Cancelled'}
        />
      }
      title={endNote.title}
      actions={
        succeeded ? (
          <>
            {endNote.actions.map((a) => (
              <Button key={a.label} size="sm" href={a.href} iconRight={a.icon}>
                {a.label}
              </Button>
            ))}
            {onResume && (
              <Button
                variant="go"
                size="sm"
                icon="play"
                disabled={busy || !kept}
                title={kept ? undefined : REOPEN_UNAVAILABLE_HINT}
                onClick={onResume}
              >
                Reopen session
              </Button>
            )}
          </>
        ) : undefined
      }
    >
      {endNote.body}
      {kept && <SessionLines data={data} />}
    </Banner>
  );
  // A succeeded run shows a failed resume above its banner: with a kept session, or a queued Resume that found none.
  return succeeded ? (
    <>
      <ResumeFailure data={data} />
      {banner}
    </>
  ) : (
    banner
  );
}

export function RunTerminalArea({
  data,
  lines = [],
  terminal,
  busy,
  onFinish,
  onResume,
  onReconnect,
  reconnectOverlay,
  reconnectBody,
  onKeepSession,
  keepPending,
  transcript,
  label,
  onKey,
  providerName = DEFAULT_PROVIDER_NAME,
  agentLabel = 'the agent',
}: RunTerminalAreaProps) {
  const { run, connection } = data;
  const status = run.status;
  const isEnded =
    status === 'succeeded' ||
    status === 'failed' ||
    status === 'timed_out' ||
    status === 'cancelled' ||
    status === 'expired';
  const reconnecting = connection.state === 'reconnecting';

  const bar = (
    <TerminalBar
      views={views(isEnded ? 'Final scrollback' : status === 'paused' ? 'Saved scrollback' : 'Terminal')}
      activeView="term"
      size={data.termSize}
      connection={<ConnectionIndicator state={connection.state} label={connection.label} />}
    />
  );

  if (status === 'starting' || status === 'queued') {
    return (
      <TerminalPane bar={bar}>
        <TerminalPlaceholder
          title={data.resuming ? 'Resuming the run' : 'Starting the agent'}
          body={
            data.resuming
              ? `Waiting for a slot, then starting the pod. The terminal opens here by itself when ${agentLabel} is back. You can leave this page.`
              : `The terminal opens here by itself when ${agentLabel} is ready, usually within a minute. You can leave this page; the run keeps going.`
          }
        >
          <StartupChecklist steps={data.startup ?? []} />
          <Note tone="faint">
            If the pod is still pending after 2 minutes the run fails with the scheduler&apos;s message.
          </Note>
        </TerminalPlaceholder>
      </TerminalPane>
    );
  }

  // No live pod and a Transcript to show: it replaces the terminal, the cancelled placeholder and the saved scrollback.
  if (transcript && (data.pausing || status === 'paused' || isEnded)) {
    const transcriptNotice = data.pausing ? (
      <PausingNotice />
    ) : status === 'paused' ? (
      <PausedNotice data={data} busy={busy} onResume={onResume} onFinish={onFinish} />
    ) : status === 'expired' ? (
      <ExpiredNotice data={data} />
    ) : (
      <EndNotice data={data} busy={busy} onResume={onResume} />
    );
    return (
      <TerminalPane
        label={label ?? 'Transcript'}
        notice={transcriptNotice}
        bar={
          <TerminalBar
            views={transcriptViews(
              status === 'succeeded' && data.session?.state !== 'kept' ? 'Transcript (read-only)' : 'Transcript',
            )}
            activeView="transcript"
            tools={false}
            connection={<ConnectionIndicator state={connection.state} label={connection.label} />}
          />
        }
      >
        <Transcript {...transcript} />
      </TerminalPane>
    );
  }

  if (status === 'cancelled') {
    const branch = data.endNote?.actions[0];
    return (
      <TerminalPane notice={<EndNotice data={data} />} bar={bar}>
        <TerminalPlaceholder
          title="No scrollback was saved"
          body={`The pod stopped before the terminal could be captured. What the agent pushed is on ${providerName}; everything else ended with the pod.`}
        >
          <EventLog timeWidth={70} events={(data.lifecycle ?? []).map((e) => ({ at: e.at, text: e.text }))} />
          {branch && (
            <div className="row">
              <Button icon={branch.icon} href={branch.href}>
                {branch.label}
              </Button>
            </div>
          )}
        </TerminalPlaceholder>
      </TerminalPane>
    );
  }

  if (data.pausing) {
    return (
      <TerminalPane notice={<PausingNotice />} bar={bar}>
        <Terminal lines={lines} cursor={false} dimmed />
      </TerminalPane>
    );
  }

  const note = data.agentNote;
  const resumed = data.resumed === undefined ? null : <ResumedBanner text={data.resumed} />;
  const restingNotice = data.reopened ? (
    <Banner
      tone="ok"
      flush
      centered
      icon={<StatusIcon status="succeeded" size={20} title="Succeeded" />}
      title="Session open: this run already succeeded"
    >
      {note && <div>{note}</div>}
      <div>
        The result stays as it is. Type in the terminal to keep working, then Close session to save it again. Closing
        keeps the disk for a fresh keep time.
      </div>
    </Banner>
  ) : status === 'done' ? (
    <Banner
      tone="ok"
      flush
      centered
      icon={<StatusIcon status="done" size={20} title="Done" />}
      title="The agent says the task is done"
      actions={
        onFinish && (
          <Button variant="go" icon="check" disabled={busy} onClick={onFinish}>
            Finish run
          </Button>
        )
      }
    >
      {note && <div>{note}</div>}
      <div>Review the work, type in the terminal to ask for changes, or Finish to end the run as succeeded.</div>
    </Banner>
  ) : status === 'idle' ? (
    <Banner
      tone="idle"
      flush
      centered
      icon={<StatusIcon status="idle" size={20} title="Needs you" />}
      title="The agent is waiting for your answer"
      actions={
        onFinish && (
          <Button variant="go" icon="check" disabled={busy} onClick={onFinish}>
            Finish run
          </Button>
        )
      }
    >
      {note && <div>{note}</div>}
      <div>
        Type your answer in the terminal below, or Finish to end the run as succeeded. Pauses after{' '}
        {data.idle?.after ?? '5 min'} without activity.
      </div>
      <div>{REPLY_ON_TICKET}</div>
    </Banner>
  ) : undefined;
  const { countdown } = data;
  const liveNotice =
    restingNotice && countdown ? (
      <Ticking countdown={countdown}>
        {(left) => (
          <>
            <CountdownStatus data={data} left={left} />
            {left > COUNTDOWN_FROM_SECONDS ? (
              restingNotice
            ) : (
              <CountdownBanner
                data={data}
                left={left}
                onKeepSession={onKeepSession}
                keepPending={keepPending}
                actions={
                  onFinish &&
                  !data.reopened && (
                    <Button variant="go" icon="check" disabled={busy} onClick={onFinish}>
                      Finish run
                    </Button>
                  )
                }
              >
                {note && <div>{note}</div>}
                {status === 'idle' && !data.reopened && <div>{REPLY_ON_TICKET}</div>}
              </CountdownBanner>
            )}
          </>
        )}
      </Ticking>
    ) : (
      restingNotice
    );
  const notice = liveNotice ? (
    <>
      {resumed}
      {liveNotice}
    </>
  ) : status === 'paused' ? (
    <PausedNotice data={data} busy={busy} onResume={onResume} onFinish={onFinish} />
  ) : status === 'expired' ? (
    <ExpiredNotice data={data} />
  ) : isEnded ? (
    <EndNotice data={data} busy={busy} onResume={onResume} />
  ) : undefined;

  const overlay =
    (reconnectOverlay ?? reconnecting) ? (
      <Popover
        open
        role="status"
        label="Connection to the terminal lost"
        width={460}
        style={{ left: '50%', top: '30%', transform: 'translateX(-50%)' }}
      >
        <PopoverCard
          icon={<StatusIcon status="starting" size={18} />}
          title="Connection to the terminal lost"
          body={
            reconnectBody ??
            'The agent keeps working; tmux holds the session. Retrying in 4 s. Input is paused until the screen redraws.'
          }
          actions={
            <Button size="sm" icon="refresh" onClick={onReconnect}>
              Reconnect now
            </Button>
          }
        />
      </Popover>
    ) : undefined;

  return (
    <TerminalPane notice={notice} bar={bar} overlay={overlay} keys={onKey && <TerminalKeys onKey={onKey} />}>
      {terminal ?? (
        <Terminal
          lines={lines}
          cursor={status === 'idle' || status === 'done'}
          anchor={status === 'failed' || status === 'timed_out' ? 'top' : 'bottom'}
          dimmed={reconnecting}
        />
      )}
    </TerminalPane>
  );
}
