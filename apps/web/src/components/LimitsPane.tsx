import { useEffect, useId, useRef, useState, type ReactNode } from 'react';
import { Banner, Button, DurationInput, Field, Icon, RadioCard, TextInput, Toggle, type TimeUnit } from '@/ds';
import { SidePane } from '@/components/SidePane';
import { useEditPane } from './useEditPane';
import styles from './LimitsPane.module.css';

export type LimitsCardId = 'fresh' | 'live' | 'saved';

/** The fields a pane can show a message at, named as the API names them. */
export type LimitsField =
  | 'maxRunsPerTicket'
  | 'timeoutSeconds'
  | 'idleEndSeconds'
  | 'autoResumeMax'
  | 'pausedKeepSeconds'
  | 'doneKeepSeconds'
  | 'keptDoneSessionsMax';

/** A time as typed. */
export interface TypedTime {
  value: string;
  unit: TimeUnit;
}

/** A number that can be off (or without a limit); what was typed stays while it is. */
export interface TypedCount {
  on: boolean;
  value: string;
}

/** The limits as typed in the panes. */
export interface LimitsDraft {
  maxRunsPerTicket: TypedCount;
  timeoutSeconds: TypedTime;
  autoRequeue: boolean;
  idleEndSeconds: TypedTime;
  autoResumeMax: TypedCount;
  pausedKeepSeconds: TypedTime;
  doneKeepSeconds: TypedTime & { on: boolean };
  keptDoneSessionsMax: TypedCount;
}

export interface LimitsPaneProps {
  card: LimitsCardId;
  draft: LimitsDraft;
  /** The allowed values shown beside each field. */
  ranges: Record<LimitsField, string>;
  errors?: Partial<Record<LimitsField, string>>;
  /** A save failure that belongs to no field. */
  error?: string | undefined;
  /** Something really changed and every field is right. */
  canSave: boolean;
  saving?: boolean;
  onChange(change: Partial<LimitsDraft>): void;
  /** The person left a field. */
  onLeave?(field: LimitsField): void;
  onSave(): void;
  onClose(): void;
}

const PANE = {
  fresh: { title: 'Edit new runs', reach: 'Applies from the next command.' },
  live: {
    title: 'Edit live runs',
    reach:
      'Applies to runs created after you save. Older runs keep their values, also when resumed. Only When time is up applies to every run.',
  },
  saved: {
    title: 'Edit saved sessions',
    reach: "Applies the next time a run pauses or succeeds. Dates already set don't move.",
  },
} as const;

const MINUTES_TO_DAYS: readonly TimeUnit[] = ['minutes', 'hours', 'days'];
const SECONDS_AND_MINUTES: readonly TimeUnit[] = ['seconds', 'minutes'];

/** A small text button that shows one more paragraph. */
function More({ label, children }: { label: string; children: ReactNode }) {
  const [open, setOpen] = useState(false);
  const id = useId();
  return (
    <div className={styles.more}>
      <button
        type="button"
        className={styles.moreButton}
        aria-expanded={open}
        aria-controls={open ? id : undefined}
        onClick={() => setOpen(!open)}
      >
        {label}
      </button>
      {open && (
        <p id={id} className={styles.help}>
          {children}
        </p>
      )}
    </div>
  );
}

interface TimeFieldProps {
  label: string;
  help?: string;
  time: TypedTime;
  units: readonly TimeUnit[];
  range: string;
  error?: string | undefined;
  onChange(time: TypedTime): void;
  onLeave(): void;
}

function TimeField({ label, help, time, units, range, error, onChange, onLeave }: TimeFieldProps) {
  const rangeId = useId();
  return (
    <Field label={label} help={help} error={error}>
      {({ id, describedBy, invalid }) => (
        <div className={styles.line}>
          <DurationInput
            id={id}
            inputMode="decimal"
            aria-describedby={[rangeId, describedBy].filter(Boolean).join(' ')}
            aria-invalid={invalid}
            unitLabel={`${label} unit`}
            units={units}
            unit={time.unit}
            onUnitChange={(unit) => onChange({ value: time.value, unit })}
            value={time.value}
            onChange={(e) => onChange({ value: e.target.value, unit: time.unit })}
            onBlur={onLeave}
          />
          <span id={rangeId} className={styles.range}>
            {range}
          </span>
        </div>
      )}
    </Field>
  );
}

interface CountProps {
  label: string;
  count: TypedCount;
  range: string;
  error?: string | undefined;
  disabled: boolean;
  onChange(count: TypedCount): void;
  onLeave(): void;
}

/** "At most [number]" or "No limit". */
function AtMost({ label, help, count, range, error, disabled, onChange, onLeave }: CountProps & { help: string }) {
  const name = useId();
  const rangeId = useId();
  return (
    <Field label={label} labelAs="span" help={help} error={error}>
      {({ describedBy, invalid, labelId }) => (
        <div role="radiogroup" aria-labelledby={labelId} aria-describedby={describedBy} className={styles.options}>
          <RadioCard
            type="radio"
            name={name}
            centered
            title="At most"
            checked={count.on}
            disabled={disabled}
            onChange={() => onChange({ on: true, value: count.value })}
            aside={
              <span className={styles.line}>
                <TextInput
                  numeric
                  inputMode="numeric"
                  className={styles.number}
                  aria-label={`${label}, number`}
                  aria-describedby={[rangeId, describedBy].filter(Boolean).join(' ')}
                  aria-invalid={invalid}
                  disabled={!count.on}
                  value={count.value}
                  onChange={(e) => onChange({ on: count.on, value: e.target.value })}
                  onBlur={onLeave}
                />
                <span id={rangeId} className={styles.range}>
                  {range}
                </span>
              </span>
            }
          />
          <RadioCard
            type="radio"
            name={name}
            centered
            title="No limit"
            checked={!count.on}
            disabled={disabled}
            onChange={() => onChange({ on: false, value: count.value })}
          />
        </div>
      )}
    </Field>
  );
}

/** A setting's name with its On/Off switch. */
function Switch({
  label,
  checked,
  disabled,
  onChange,
}: {
  label: string;
  checked: boolean;
  disabled: boolean;
  onChange(on: boolean): void;
}) {
  const id = useId();
  return (
    <div className={styles.switch}>
      <span id={id} className={styles.label}>
        {label}
      </span>
      <span className={styles.state}>
        <span aria-hidden="true">{checked ? 'On' : 'Off'}</span>
        <Toggle aria-labelledby={id} checked={checked} disabled={disabled} onChange={onChange} />
      </span>
    </div>
  );
}

type FormProps = Pick<LimitsPaneProps, 'draft' | 'ranges' | 'onChange' | 'onLeave'> & {
  errors: Partial<Record<LimitsField, string>>;
  disabled: boolean;
};

function NewRuns({ draft, ranges, errors, disabled, onChange, onLeave }: FormProps) {
  return (
    <div className={styles.setting}>
      <AtMost
        label="Runs per ticket"
        help="Stops agents that keep starting each other. Further commands on the ticket are ignored."
        count={draft.maxRunsPerTicket}
        range={ranges.maxRunsPerTicket}
        error={errors.maxRunsPerTicket}
        disabled={disabled}
        onChange={(maxRunsPerTicket) => onChange({ maxRunsPerTicket })}
        onLeave={() => onLeave?.('maxRunsPerTicket')}
      />
      <More label="What counts?">
        Every run on the ticket, finished ones too. Resuming, reopening and replying don&apos;t count. An issue and its
        pull request count separately. Scheduled runs without a ticket have no limit.
      </More>
    </div>
  );
}

function LiveRuns({ draft, ranges, errors, disabled, onChange, onLeave }: FormProps) {
  const whenId = useId();
  const resumes = draft.autoResumeMax;
  const rangeId = useId();
  const helpId = useId();
  return (
    <>
      <div className={styles.setting}>
        <TimeField
          label="Run time limit"
          help="How long a run may hold its runner."
          time={draft.timeoutSeconds}
          units={MINUTES_TO_DAYS}
          range={ranges.timeoutSeconds}
          error={errors.timeoutSeconds}
          onChange={(timeoutSeconds) => onChange({ timeoutSeconds })}
          onLeave={() => onLeave?.('timeoutSeconds')}
        />
        <More label="What counts?">
          All time on the runner, also while the run waits for you. Waiting in the queue and paused time don&apos;t
          count. Every Resume gets the whole limit again. The repository access token is renewed while the run lasts.
        </More>
        <span id={whenId} className={styles.label}>
          When time is up <small className="muted">Auto requeue</small>
        </span>
        <div role="radiogroup" aria-labelledby={whenId} className={styles.options}>
          <RadioCard
            type="radio"
            name={whenId}
            title="Pause the run"
            description="Its work is saved, and someone can resume it."
            checked={!draft.autoRequeue}
            disabled={disabled}
            onChange={() => onChange({ autoRequeue: false })}
          />
          <RadioCard
            type="radio"
            name={whenId}
            title="Keep going"
            description="It gets the same time again, with no maximum. It gives way when another run needs the room, and continues by itself."
            checked={draft.autoRequeue}
            disabled={disabled}
            onChange={() => onChange({ autoRequeue: true })}
          />
        </div>
        <More label="When does it keep going?">
          Only while the agent is working. A run in Needs you is paused at the limit either way, and a Done run becomes
          Succeeded.
        </More>
      </div>
      <div className={styles.setting}>
        <TimeField
          label="Pause after no activity"
          help="A run in Needs you becomes Paused. A Done run becomes Succeeded."
          time={draft.idleEndSeconds}
          units={SECONDS_AND_MINUTES}
          range={ranges.idleEndSeconds}
          error={errors.idleEndSeconds}
          onChange={(idleEndSeconds) => onChange({ idleEndSeconds })}
          onLeave={() => onLeave?.('idleEndSeconds')}
        />
        <More label="What is activity?">
          Typing in the terminal, a /reply on the ticket, the agent working, or Keep session (at most twice in a row).
          An open terminal alone doesn&apos;t count.
        </More>
      </div>
      <div className={styles.setting}>
        <Switch
          label="Automatic resumes after a crash"
          checked={resumes.on}
          disabled={disabled}
          onChange={(on) => onChange({ autoResumeMax: { on, value: resumes.value } })}
        />
        {resumes.on && (
          <>
            <div className={styles.line}>
              <span aria-hidden="true">Up to</span>
              <TextInput
                numeric
                inputMode="numeric"
                className={styles.number}
                aria-label="Automatic resumes after a crash, times in a row"
                aria-describedby={[rangeId, helpId, errors.autoResumeMax && `${rangeId}-error`]
                  .filter(Boolean)
                  .join(' ')}
                aria-invalid={errors.autoResumeMax ? true : undefined}
                value={resumes.value}
                onChange={(e) => onChange({ autoResumeMax: { on: true, value: e.target.value } })}
                onBlur={() => onLeave?.('autoResumeMax')}
              />
              <span aria-hidden="true">times in a row</span>
              <span id={rangeId} className={styles.range}>
                {ranges.autoResumeMax}
              </span>
            </div>
            {errors.autoResumeMax && (
              <span id={`${rangeId}-error`} className={styles.error}>
                {errors.autoResumeMax}
              </span>
            )}
          </>
        )}
        <p id={helpId} className={styles.help}>
          {resumes.on
            ? 'When the agent crashes or its runner is lost. After the last try the run stays Paused.'
            : 'A crashed run stays Paused until someone resumes it.'}
        </p>
        {resumes.on && (
          <More label="What starts the count again?">
            Typing in the terminal, pressing Resume or a /reply on the ticket.
          </More>
        )}
      </div>
    </>
  );
}

function SavedSessions({ draft, ranges, errors, disabled, onChange, onLeave }: FormProps) {
  const done = draft.doneKeepSeconds;
  return (
    <>
      <div className={styles.setting}>
        <TimeField
          label="Keep paused runs for"
          help="Then the run expires and its session is deleted for good."
          time={draft.pausedKeepSeconds}
          units={MINUTES_TO_DAYS}
          range={ranges.pausedKeepSeconds}
          error={errors.pausedKeepSeconds}
          onChange={(pausedKeepSeconds) => onChange({ pausedKeepSeconds })}
          onLeave={() => onLeave?.('pausedKeepSeconds')}
        />
      </div>
      <div className={styles.setting}>
        <Switch
          label="Keep succeeded sessions"
          checked={done.on}
          disabled={disabled}
          onChange={(on) => onChange({ doneKeepSeconds: { ...done, on } })}
        />
        {done.on ? (
          <>
            <TimeField
              label="Keep for"
              help="Until then you can reopen the run."
              time={done}
              units={MINUTES_TO_DAYS}
              range={ranges.doneKeepSeconds}
              error={errors.doneKeepSeconds}
              onChange={(time) => onChange({ doneKeepSeconds: { ...time, on: true } })}
              onLeave={() => onLeave?.('doneKeepSeconds')}
            />
            <AtMost
              label="Sessions to keep at most"
              help="This or the time above, whichever comes first."
              count={draft.keptDoneSessionsMax}
              range={ranges.keptDoneSessionsMax}
              error={errors.keptDoneSessionsMax}
              disabled={disabled}
              onChange={(keptDoneSessionsMax) => onChange({ keptDoneSessionsMax })}
              onLeave={() => onLeave?.('keptDoneSessionsMax')}
            />
            <More label="Which go first?">
              The sessions that would end soonest. Paused runs don&apos;t count. A lower number removes the extra ones
              when the next run succeeds.
            </More>
          </>
        ) : (
          <p className={styles.help}>
            New succeeded runs can&apos;t be reopened. Sessions already saved keep their date.
          </p>
        )}
      </div>
    </>
  );
}

const FORM = { fresh: NewRuns, live: LiveRuns, saved: SavedSessions } as const;

/** The Edit pane of one card, with its own Save. */
export function LimitsPane({
  card,
  draft,
  ranges,
  errors = {},
  error,
  canSave,
  saving = false,
  onChange,
  onLeave,
  onSave,
  onClose,
}: LimitsPaneProps) {
  const mark = useEditPane(card, onClose);
  const Form = FORM[card];
  const reachId = useId();
  // Save and the fields are off while saving, which drops the keyboard focus. A save that did not go through leaves the
  // pane open: the focus then goes to the wrong field, which reads out its message, or back to Save.
  const root = useRef<HTMLElement | null>(null);
  const wasSaving = useRef(saving);
  useEffect(() => {
    const failed = wasSaving.current && !saving;
    wasSaving.current = saving;
    if (!failed) return;
    const target =
      root.current?.querySelector<HTMLElement>('[aria-invalid="true"]:enabled') ??
      document.querySelector<HTMLElement>(`[aria-describedby="${reachId}"]`);
    target?.focus();
  }, [saving, reachId]);
  return (
    <SidePane
      title={PANE[card].title}
      onClose={onClose}
      footer={
        <div className={styles.foot}>
          {error && (
            <Banner tone="err" icon={<Icon name="warning" size={16} />} live="assertive">
              {error}
            </Banner>
          )}
          <p id={reachId} className={styles.reach}>
            <Icon name="info" size={14} />
            <span>{PANE[card].reach}</span>
          </p>
          <div className={styles.actions}>
            <Button variant="ghost" disabled={saving} onClick={onClose}>
              Cancel
            </Button>
            <Button
              variant="primary"
              disabled={!canSave || saving}
              aria-busy={saving || undefined}
              aria-describedby={reachId}
              onClick={onSave}
            >
              {saving ? 'Saving…' : 'Save limits'}
            </Button>
          </div>
        </div>
      }
    >
      <span ref={mark} hidden />
      <fieldset
        ref={(el) => {
          root.current = el;
        }}
        disabled={saving}
        className={styles.fields}
      >
        <Form
          draft={draft}
          ranges={ranges}
          errors={errors}
          disabled={saving}
          onChange={onChange}
          {...(onLeave && { onLeave })}
        />
      </fieldset>
    </SidePane>
  );
}
