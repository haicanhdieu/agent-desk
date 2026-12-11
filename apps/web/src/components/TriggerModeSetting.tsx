import { useId, type ReactNode } from 'react';
import type { WebhookReadyDto } from '@agentdesk/contracts';
import { AppLink, Icon, InlineStatus, SegmentedControl } from '@/ds';
import { connectionCopy as c, pollIntervals, triggerSideCopy as t } from '@/mocks/connection';
import type { PollInterval, TriggerMode } from '@/mocks/types';
import { InfoTip } from './InfoTip';
import styles from './Composites.module.css';

/** A reason with what to do about it, the provider's tip and the Setup guide link (the tip is plain text). */
export interface TriggerProblem {
  reason: string;
  fix?: string;
  tip?: string;
  href?: string;
}

export interface TriggerModeSettingProps {
  /** The accessible name of the mode control, per side ("Board trigger mode"). */
  label?: string;
  mode: TriggerMode;
  interval: PollInterval;
  /** The modes this side can use; the control always shows (a saved mode that is not offered stays in it). */
  modes?: TriggerMode[];
  /** Whether the connection's webhook is ready. Not ready: Webhook is off (with an (i) why), Polling stays pickable. */
  webhookReady?: WebhookReadyDto;
  /** The repository and board share this connection: both switchers move together, and the hint says so. */
  shared?: boolean;
  onChange?(next: { mode: TriggerMode; interval: PollInterval }): void;
  /** The reader may see the mode but not change it: text, no control. */
  readOnly?: boolean;
  /** Webhook cannot be offered: why, what to do, the provider tip and the guide. */
  unavailable?: TriggerProblem;
  /** `setting_up`: the controls are off while the hook is added. `checking`: the hook is being re-checked. */
  state?: 'idle' | 'setting_up' | 'checking';
  /** The save of Webhook just failed (role=alert). */
  setupFailed?: Omit<TriggerProblem, 'fix'> & { fix: string };
  /** An earlier setup of Webhook failed; the side is on Polling and Webhook is still offered. */
  lastFailure?: Omit<TriggerProblem, 'fix'> & { fix: string };
  /** The side's connection delivers webhooks for the whole app: no hook of its own. */
  appLevelNote?: string;
  /** The side's provider tip and Setup guide link, shown next to the options (BR-9). Left out when a problem line shows them. */
  guide?: Pick<TriggerProblem, 'tip' | 'href'>;
  /** The help line under the control; the default says what each mode does. */
  help?: string;
  /** Shown under the control, e.g. when saving the change failed. */
  error?: string;
}

const switcher = { display: 'flex', alignItems: 'center', gap: 8 } as const;
const noBorder = { border: 0, padding: 0, margin: 0, minInlineSize: 0 } as const;

function Guide({ href }: { href?: string }): ReactNode {
  if (!href) return null;
  return (
    <AppLink href={href} target="_blank" rel="noopener noreferrer">
      {t.setupGuide}
    </AppLink>
  );
}

function ProblemLines({ problem, lead }: { problem: TriggerProblem; lead: string }) {
  return (
    <>
      <span>{lead}</span>
      {problem.fix && <span> {problem.fix}</span>}
      {problem.tip && <span> {problem.tip}</span>} <Guide href={problem.href} />
    </>
  );
}

/** One side's trigger: Webhook / Polling (as the connection allows), the interval while polling, and what happened to the hook. */
export function TriggerModeSetting({
  label = c.triggerModeTerm,
  mode,
  interval,
  modes = ['webhook', 'polling'],
  webhookReady,
  shared = false,
  onChange,
  readOnly = false,
  unavailable,
  state = 'idle',
  setupFailed,
  lastFailure,
  appLevelNote,
  guide,
  help = c.triggerModeHelp,
  error,
}: TriggerModeSettingProps) {
  const ids = { error: useId(), reason: useId(), failed: useId(), tip: useId() };
  const notReady = webhookReady !== undefined && !webhookReady.ready;
  const tipText = t.webhookTip[webhookReady?.reason ?? 'not_configured'];
  const described = [unavailable && ids.reason, error && ids.error, setupFailed && ids.failed]
    .filter(Boolean)
    .join(' ');
  const aria = {
    ...(described ? { 'aria-describedby': described } : {}),
    ...(error ? { 'aria-invalid': true as const } : {}),
  };
  const busy = state === 'setting_up';
  const modeText = (m: TriggerMode) => c.modes[m].title;
  // A saved mode that is no longer offered stays in the selector, so the user can still switch away from it.
  const shownModes = modes.includes(mode) ? modes : [mode, ...modes];

  if (readOnly) {
    return (
      <div className={styles.triggerMode}>
        <span>{mode === 'polling' ? t.pollingReadOnly(interval) : t.webhookReadOnly}</span>
        {notReady && <span className={`muted ${styles.triggerHelp}`}>{t.webhookNotReady}</span>}
        {appLevelNote && <span className={`muted ${styles.triggerHelp}`}>{appLevelNote}</span>}
      </div>
    );
  }

  return (
    <div className={styles.triggerMode}>
      <fieldset disabled={busy} style={noBorder} className={styles.triggerMode}>
        <span style={switcher}>
          <SegmentedControl
            aria-label={label}
            {...aria}
            value={mode}
            options={shownModes.map((m) =>
              notReady && m === 'webhook'
                ? { value: m, label: modeText(m), disabled: true, 'aria-describedby': ids.tip }
                : { value: m, label: modeText(m) },
            )}
            onChange={(m) => onChange?.({ mode: m, interval })}
          />
          {notReady && (
            <>
              <span id={ids.tip} hidden>
                {tipText}
              </span>
              <InfoTip label={t.webhookTipLabel}>{tipText}</InfoTip>
            </>
          )}
        </span>
        {mode === 'polling' && (
          <SegmentedControl
            aria-label={c.intervalLabel}
            {...aria}
            value={interval}
            options={pollIntervals.map((i) => ({ value: i, label: i }))}
            onChange={(i) => onChange?.({ mode, interval: i })}
          />
        )}
      </fieldset>
      {busy && (
        <InlineStatus tone="idle" icon={<Icon name="refresh" size={12} />}>
          {t.settingUp}
        </InlineStatus>
      )}
      {state === 'checking' && <span className={`muted ${styles.triggerHelp}`}>{t.checking}</span>}
      {unavailable && (
        <span id={ids.reason} className={styles.triggerHelp}>
          <ProblemLines problem={unavailable} lead={t.unavailable(unavailable.reason)} />
        </span>
      )}
      {lastFailure && !setupFailed && (
        <span className={`muted ${styles.triggerHelp}`}>
          <ProblemLines problem={lastFailure} lead={t.lastFailure(lastFailure.reason)} />
        </span>
      )}
      {appLevelNote && <span className={`muted ${styles.triggerHelp}`}>{appLevelNote}</span>}
      <span className={styles.triggerHelp}>{help}</span>
      {shared && <span className={`muted ${styles.triggerHelp}`}>{t.sharedConnectionHint}</span>}
      {guide && (guide.tip || guide.href) && !unavailable && !lastFailure && !setupFailed && (
        <span className={`muted ${styles.triggerHelp}`}>
          {guide.tip && <span>{guide.tip}</span>} <Guide href={guide.href} />
        </span>
      )}
      {setupFailed && (
        <span id={ids.failed} role="alert" className={styles.triggerError}>
          <ProblemLines problem={setupFailed} lead={t.setupFailed(setupFailed.reason)} />
        </span>
      )}
      {error && (
        <span id={ids.error} className={styles.triggerError}>
          {error}
        </span>
      )}
    </div>
  );
}
