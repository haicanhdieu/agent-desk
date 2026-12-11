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
  /** Whether the connection's webhook is ready. Not ready: Webhook is off (the (i) says why), Polling stays pickable. */
  webhookReady?: WebhookReadyDto;
  /** The repository and board share this connection: both switchers move together, and the (i) says so. */
  shared?: boolean;
  onChange?(next: { mode: TriggerMode; interval: PollInterval }): void;
  /** The reader may see the mode but not change it: text, no control. */
  readOnly?: boolean;
  /** Webhook cannot be offered: why, what to do, the provider tip and the guide. */
  unavailable?: TriggerProblem;
  /** `setting_up`: the mode is being saved, so the controls are off. */
  state?: 'idle' | 'setting_up';
  /** The side's provider tip and Setup guide link, shown in the (i) beside the options (BR-9). Left out when a problem line shows them. */
  guide?: Pick<TriggerProblem, 'tip' | 'href'>;
  /** The first line of the (i); the default says what each mode does. */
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

/** One side's trigger: Webhook / Polling (as the connection allows), an (i) that explains them, and the interval while polling. */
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
  guide,
  help = c.triggerModeHelp,
  error,
}: TriggerModeSettingProps) {
  const ids = { error: useId(), reason: useId(), tip: useId() };
  const notReady = webhookReady !== undefined && !webhookReady.ready;
  const tipText = t.webhookTip[webhookReady?.reason ?? 'not_configured'];
  const described = [unavailable && ids.reason, error && ids.error].filter(Boolean).join(' ');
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
      </div>
    );
  }

  return (
    <div className={styles.triggerMode}>
      {/* The (i) sits outside the disabled fieldsets: a save in flight must not disable it or its Setup guide link. */}
      <span style={switcher}>
        <fieldset disabled={busy} style={noBorder}>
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
            <span id={ids.tip} hidden>
              {tipText}
            </span>
          )}
        </fieldset>
        <InfoTip label={notReady ? t.webhookTipLabel : t.modeTipLabel}>
          {notReady && <span>{tipText}</span>}
          <span>{help}</span>
          {shared && <span>{t.sharedConnectionHint}</span>}
          {guide && (guide.tip || guide.href) && !unavailable && (
            <span>
              {guide.tip && <span>{guide.tip}</span>} <Guide href={guide.href} />
            </span>
          )}
        </InfoTip>
      </span>
      {mode === 'polling' && (
        <fieldset disabled={busy} style={noBorder}>
          <SegmentedControl
            aria-label={c.intervalLabel}
            {...aria}
            value={interval}
            options={pollIntervals.map((i) => ({ value: i, label: i }))}
            onChange={(i) => onChange?.({ mode, interval: i })}
          />
        </fieldset>
      )}
      {busy && (
        <InlineStatus tone="idle" icon={<Icon name="refresh" size={12} />}>
          {t.settingUp}
        </InlineStatus>
      )}
      {unavailable && (
        <span id={ids.reason} className={styles.triggerHelp}>
          <ProblemLines problem={unavailable} lead={t.unavailable(unavailable.reason)} />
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
