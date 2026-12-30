import { useId, type ReactNode } from 'react';
import type { WebhookReadyDto } from '@agentdesk/contracts';
import { AppLink, Button, Field, Select } from '@/ds';
import { connectionCopy as c, pollIntervals, repositoryBoardCopy, triggerSideCopy as t } from '@/mocks/connection';
import type { PollInterval, TriggerMode } from '@/mocks/types';
import { CardSelect } from './CardSelect';
import styles from './Composites.module.css';

/** A reason with what to do about it, the provider's tip and the Setup guide link (the tip is plain text). */
export interface TriggerProblem {
  reason: string;
  fix?: string;
  tip?: string;
  href?: string;
}

export interface TriggerModeSettingProps {
  mode: TriggerMode;
  interval: PollInterval;
  /** The modes this side can use; the control always shows (a saved mode that is not offered stays in it). */
  modes?: TriggerMode[];
  /** Whether the connection's webhook is ready. Not ready: Webhook is off (a line says why), Polling stays pickable. */
  webhookReady?: WebhookReadyDto;
  onChange?(next: { mode: TriggerMode; interval: PollInterval }): void;
  /** The reader may see the mode but not change it: text, no control. */
  readOnly?: boolean;
  /** Webhook cannot be offered: why, what to do, the provider tip and the guide. */
  unavailable?: TriggerProblem;
  /** `setting_up`: the mode is being saved, so the controls are off. */
  state?: 'idle' | 'setting_up';
  /** The side's provider tip and Setup guide link, shown under the options (BR-9). */
  guide?: Pick<TriggerProblem, 'tip' | 'href'>;
  /** Shown under the control, e.g. when saving the change failed. */
  error?: string;
  /** The provider's display name, named in each option's help. */
  provider?: string;
  /** Webhook not ready: opens the webhook setup; absent when the person may not set it up. */
  onSetUpWebhook?(): void;
  /** Something to know before picking Webhook, said next to it. */
  webhookNote?: string;
}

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

/**
 * One side's trigger: Webhook / Polling / No automatic trigger (as the connection allows), each with its help, and the
 * interval while polling.
 */
export function TriggerModeSetting({
  mode,
  interval,
  modes = ['webhook', 'polling', 'none'],
  webhookReady,
  onChange,
  readOnly = false,
  unavailable,
  state = 'idle',
  guide,
  error,
  provider = '',
  onSetUpWebhook,
  webhookNote,
}: TriggerModeSettingProps) {
  const ids = { error: useId(), reason: useId() };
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
        <span>
          {mode === 'polling' ? t.pollingReadOnly(interval) : mode === 'none' ? t.noneReadOnly : t.webhookReadOnly}
        </span>
        {notReady && <span className={`muted ${styles.triggerHelp}`}>{t.webhookNotReady}</span>}
      </div>
    );
  }

  const pane = repositoryBoardCopy.pane;
  const modeHelp: Record<TriggerMode, string> = {
    webhook: pane.webhookHelp(provider),
    polling: pane.pollingHelp(provider),
    none: pane.noTriggerHelp,
  };
  return (
    <fieldset disabled={busy} style={noBorder} className={styles.triggerMode} {...aria}>
      <legend>{pane.triggerTitle}</legend>
      <span className={`muted ${styles.triggerHelp}`}>{pane.triggerHint}</span>
      <CardSelect
        label={pane.triggerTitle}
        hideLabel
        value={mode}
        disabled={busy}
        options={shownModes.map((m) => ({
          value: m,
          title: modeText(m),
          description: modeHelp[m],
          disabled: m === 'webhook' && notReady && mode !== 'webhook',
        }))}
        onChange={(m) => onChange?.({ mode: m, interval })}
      />
      {mode === 'none' && <span className={styles.triggerHelp}>{pane.noTriggerReply}</span>}
      {webhookNote && <span className={styles.triggerHelp}>{webhookNote}</span>}
      {notReady &&
        (webhookReady.reason === 'deployment_not_ready' ? (
          // Setup cannot fix this one: say who can, and offer no button.
          <span className={styles.triggerHelp}>{tipText}</span>
        ) : (
          <span className={styles.triggerHelp}>
            {pane.notSetUp(provider)}{' '}
            {onSetUpWebhook && (
              <Button size="sm" onClick={onSetUpWebhook}>
                {repositoryBoardCopy.setUpWebhook}
              </Button>
            )}
          </span>
        ))}
      {unavailable && (
        <span id={ids.reason} className={styles.triggerHelp}>
          <ProblemLines problem={unavailable} lead={t.unavailable(unavailable.reason)} />
        </span>
      )}
      {mode === 'polling' && (
        <Field label={pane.checkEvery}>
          {({ id, describedBy }) => (
            <Select
              id={id}
              aria-describedby={describedBy}
              value={interval}
              onChange={(e) => {
                const next = pollIntervals.find((i) => i === e.target.value);
                if (next) onChange?.({ mode, interval: next });
              }}
            >
              {pollIntervals.map((i) => (
                <option key={i} value={i}>
                  {i}
                </option>
              ))}
            </Select>
          )}
        </Field>
      )}
      {guide?.tip && <span className={`muted ${styles.triggerHelp}`}>{guide.tip}</span>}
      <Guide href={guide?.href} />
      {error && (
        <span id={ids.error} className={styles.triggerError}>
          {error}
        </span>
      )}
    </fieldset>
  );
}
