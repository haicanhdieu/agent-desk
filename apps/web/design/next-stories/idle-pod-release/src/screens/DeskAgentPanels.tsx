import { useState, type ReactNode } from 'react';
import {
  Banner,
  Button,
  Checkbox,
  Dialog,
  DurationInput,
  Field,
  Icon,
  LabelChip,
  TextInput,
  UnitInput,
  minutesIn,
  splitMinutes,
} from '@/ds';
import { DangerZone, ResourceSummary, SettingsSection, type ResourceSummaryProps } from '@/components';
import styles from '@/screens/Screens.module.css';
import { deleteProjectBody } from '@/screens/deleteProjectCopy';

export type LimitField =
  | 'timeoutMinutes'
  | 'pausedKeepMinutes'
  | 'doneKeepMinutes'
  | 'idleEndSeconds'
  | 'keptDoneSessionsMax'
  | 'autoRequeue'
  | 'maxConcurrent'
  | 'maxRunsPerTicket'
  | 'autoResumeMax';
export type AgentLimits = Record<Exclude<LimitField, 'autoRequeue'>, number> & { autoRequeue: boolean };

type DurationUnit = ReturnType<typeof splitMinutes>['unit'];

/** Used only when a caller shows no capacity: the panel never displays it. */

/** The one scroll area of a tab: focusable and named, so a keyboard user can scroll it. */
function PanelScroll({ label, lead, children }: { label: string; lead?: ReactNode; children: ReactNode }) {
  return (
    <div className={styles.agentScroll} role="region" aria-label={label} tabIndex={0}>
      {lead}
      {children}
    </div>
  );
}

/** The limits as the person is editing them. Lives in the Limits tab, so leaving the tab drops unsaved edits. */
export function useLimitsForm(initial: AgentLimits) {
  const [units, setUnits] = useState<Record<'timeout' | 'pausedKeep' | 'doneKeep', DurationUnit>>(() => ({
    timeout: splitMinutes(initial.timeoutMinutes).unit,
    pausedKeep: splitMinutes(initial.pausedKeepMinutes).unit,
    doneKeep: splitMinutes(initial.doneKeepMinutes).unit,
  }));
  const [values, setValues] = useState({
    timeout: splitMinutes(initial.timeoutMinutes).value,
    pausedKeep: splitMinutes(initial.pausedKeepMinutes).value,
    doneKeep: splitMinutes(initial.doneKeepMinutes).value,
    idle: String(initial.idleEndSeconds),
    keptDone: String(initial.keptDoneSessionsMax),
    concurrent: String(initial.maxConcurrent),
    perTicket: String(initial.maxRunsPerTicket),
    autoResume: String(initial.autoResumeMax),
  });
  const [autoRequeue, setAutoRequeue] = useState(initial.autoRequeue);
  return {
    autoRequeue,
    setAutoRequeue,
    units,
    values,
    setUnit: (k: keyof typeof units) => (unit: DurationUnit) => setUnits({ ...units, [k]: unit }),
    set: (k: keyof typeof values) => (e: { target: { value: string } }) =>
      setValues({ ...values, [k]: e.target.value }),
    toLimits: (): AgentLimits => ({
      timeoutMinutes: minutesIn(values.timeout, units.timeout),
      pausedKeepMinutes: minutesIn(values.pausedKeep, units.pausedKeep),
      doneKeepMinutes: minutesIn(values.doneKeep, units.doneKeep),
      idleEndSeconds: Number(values.idle),
      keptDoneSessionsMax: Number(values.keptDone),
      autoRequeue,
      maxConcurrent: Number(values.concurrent),
      maxRunsPerTicket: Number(values.perTicket),
      autoResumeMax: Number(values.autoResume),
    }),
  };
}

export interface LimitsCapacity {
  /** The project's figures (guaranteed, maximum, running now) and the state of that read. */
  summary: ResourceSummaryProps;
  /** The platform total is not set: runs wait. */
  platformUnset?: boolean;
}

export interface LimitsPanelProps {
  form: ReturnType<typeof useLimitsForm>;
  /** Saves the run-lifecycle limits only; each runner's size is set on Runners. */
  onSave?(limits: AgentLimits): void;
  /** What the organization gave this project. Without it the panel does not show it. */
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

/** The Limits tab: the run-lifecycle limits, counters and Auto requeue, project-wide. */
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
  // No intro column: the description is the page header's meta row (#365), so only the fields are left here.
  return (
    <>
      <PanelScroll label="Limits" lead={lead}>
        <div className={`${styles.agentPanelBody} ${styles.agentPanelBodyUncapped}`}>
          {capacity && (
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
                  label="Finished runs to keep"
                  help="The oldest are dropped first. Paused runs do not count. 0 or empty means unlimited."
                  error={errors.keptDoneSessionsMax}
                >
                  {({ id, describedBy, invalid }) => (
                    <TextInput
                      numeric
                      id={id}
                      aria-describedby={describedBy}
                      aria-invalid={invalid}
                      inputMode="numeric"
                      style={narrow}
                      value={values.keptDone}
                      onChange={set('keptDone')}
                    />
                  )}
                </Field>
                <Field
                  label="Pause idle runs after"
                  help="From 30 to 600 seconds without typing, a reply or agent work. An open terminal does not count."
                  error={errors.idleEndSeconds}
                >
                  {({ id, describedBy, invalid }) => (
                    <UnitInput
                      id={id}
                      aria-describedby={describedBy}
                      aria-invalid={invalid}
                      unit="seconds"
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
              <Checkbox
                label="Auto requeue"
                description="When an unfinished run reaches its time limit and no run is waiting for a pod, it gets the same time again. When a run is waiting, it gives up its pod, joins the queue and continues by itself."
                checked={form.autoRequeue}
                disabled={readOnly}
                onChange={form.setAutoRequeue}
              />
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
                disabled={saving}
                aria-busy={saving || undefined}
                onClick={() => onSave?.(form.toLimits())}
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
