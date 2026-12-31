import { useState } from 'react';
import { RUNNER_DESCRIPTION_MAX, RUNNER_NAME_MAX, type RunnerSize } from '@agentdesk/contracts';
import { Banner, Button, Checkbox, Field, Icon, LabelChip, Skeleton, TabPanel, Tabs, TextInput } from '@/ds';
import {
  DeleteRunnerDialog,
  EmptyState,
  RunnerDialog,
  RunnerList,
  RunnerSizeFields,
  type DeleteRunnerDialogProps,
  type RunnerDialogProps,
  type RunnerListItem,
} from '../components';
import { DeskFrame, type DeskFrameData } from './DeskFrame';
import { DeskSetupEnvironment, type DeskSetupEnvironmentProps } from './DeskSetupEnvironment';
import { DeskRunnerNetwork, type DeskRunnerNetworkProps } from './DeskRunnerNetwork';
import { RunnerSetupScript, type RunnerSetupScriptProps } from './RunnerSetupScript';
import styles from './DeskRunners.module.css';

export type RunnerPaneTab = 'general' | 'environment' | 'network' | 'script';

const PANE_TABS: { value: RunnerPaneTab; label: string }[] = [
  { value: 'general', label: 'General' },
  { value: 'environment', label: 'Environment' },
  { value: 'network', label: 'Network access' },
  { value: 'script', label: 'Setup script' },
];
const TAB_PREFIX = 'runner';

/** The open runner as its General tab shows it. */
export interface RunnerGeneralView {
  id: string;
  name: string;
  description: string;
  isDefault: boolean;
  /** The runner's size (the platform default when it has none of its own). */
  size: RunnerSize;
  /** The project maximum; null when the reader may not see it (no `project:update`). */
  maximum: RunnerSize | null;
  /** The list row's use text: "Used by 3 spawners", "Used by 1 spawner" or "Not used yet". */
  usage: string;
}

/** What General's Save changes sends: the fields as typed, and whether to make the runner the default. */
export interface RunnerGeneralDraft {
  name: string;
  description: string;
  size: RunnerSize;
  makeDefault: boolean;
}

/** What the reader may change; the API decides, these only show or hide the controls. */
export interface RunnerPermissions {
  /** `setup:update`: New runner, Delete, Name, Description, the default checkbox. */
  update: boolean;
  /** `setup:update` and `secret:update`: Duplicate. */
  duplicate: boolean;
  /** `project:update`: the size (and seeing the project maximum). */
  resize: boolean;
}

export interface DeskRunnersProps {
  frame: DeskFrameData;
  /** The route's pending state: list rows and the pane as skeletons. */
  loading?: boolean;
  /** The list could not be loaded: a banner with Retry. */
  loadError?: { title: string; detail?: string; requestId?: string };
  onRetry?(): void;
  runners: RunnerListItem[];
  /** The open runner (the default when the URL names none). */
  activeId?: string;
  onSelect?(id: string): void;
  tab: RunnerPaneTab;
  onTabChange?(tab: RunnerPaneTab): void;
  permissions: RunnerPermissions;
  /** The open runner's General tab. */
  general?: RunnerGeneralView;
  /** Story-only and after a refused save: the form starts from these values instead of the saved ones. */
  generalDraft?: Partial<RunnerGeneralDraft>;
  /** The General save is in flight: Save is busy, fields and checkbox disabled. */
  generalSaving?: boolean;
  /** Field messages of a refused General save (`/name`, `/description`, `/size/<field>`). */
  generalErrors?: { name?: string; description?: string; cpu?: string; memory?: string };
  /** A General save problem with no field, or making the runner the default failed after the fields saved. */
  generalError?: string;
  onSaveGeneral?(draft: RunnerGeneralDraft): void;
  /** The open runner's Environment tab. */
  environment?: DeskSetupEnvironmentProps;
  /** The open runner's Network access tab. */
  network?: DeskRunnerNetworkProps;
  /** The open runner's Setup script tab. */
  script?: RunnerSetupScriptProps;
  onNew?(): void;
  onDuplicate?(): void;
  onDelete?(): void;
  /** The New runner or Duplicate dialog, while it is open. */
  runnerDialog?: RunnerDialogProps;
  /** The delete confirmation or refusal, while it is open. */
  deleteDialog?: DeleteRunnerDialogProps;
}

const META =
  'A runner is the pod a run starts in: its size, variables, secrets and setup script. Each spawner picks one under Where.';

const sameSize = (a: RunnerSize, b: RunnerSize) => a.cpuMillicores === b.cpuMillicores && a.memoryMiB === b.memoryMiB;

/** The General tab: name, description, size and the default checkbox. Keyed by the runner: leaving it drops unsaved edits. */
function RunnerGeneralForm({
  runner,
  permissions,
  draft,
  saving = false,
  errors = {},
  error,
  onSave,
}: {
  runner: RunnerGeneralView;
  permissions: RunnerPermissions;
  draft?: Partial<RunnerGeneralDraft>;
  saving?: boolean;
  errors?: DeskRunnersProps['generalErrors'];
  error?: string;
  onSave?(draft: RunnerGeneralDraft): void;
}) {
  const saved: RunnerGeneralDraft = {
    name: runner.name,
    description: runner.description,
    size: runner.size,
    makeDefault: runner.isDefault,
  };
  const [value, setValue] = useState<RunnerGeneralDraft>({ ...saved, ...draft });
  const [sizeBad, setSizeBad] = useState(false);
  const [tried, setTried] = useState(false);
  const set = (patch: Partial<RunnerGeneralDraft>) => setValue((v) => ({ ...v, ...patch }));
  const dirty =
    value.name !== saved.name ||
    value.description !== saved.description ||
    !sameSize(value.size, saved.size) ||
    value.makeDefault !== saved.makeDefault;
  const nameProblem = !tried
    ? undefined
    : value.name.trim() === ''
      ? 'Give the runner a name.'
      : value.name.trim().length > RUNNER_NAME_MAX
        ? `Use ${RUNNER_NAME_MAX} characters or fewer.`
        : undefined;
  const descriptionProblem =
    value.description.length > RUNNER_DESCRIPTION_MAX
      ? `Use ${RUNNER_DESCRIPTION_MAX} characters or fewer.`
      : undefined;
  const canSave = permissions.update || permissions.resize;
  return (
    <>
      <div className={styles.general}>
        {error && <Banner tone="err" icon={<Icon name="warning" size={16} />} title={error} live="assertive" />}
        <fieldset className={styles.fields} disabled={saving}>
          <legend className="sr-only">General</legend>
          <Field
            label="Name"
            help="Shown under Where on each spawner and on every run it starts."
            error={errors.name ?? nameProblem}
          >
            {({ id, describedBy, invalid }) => (
              <TextInput
                id={id}
                aria-describedby={describedBy}
                aria-invalid={invalid}
                readOnly={!permissions.update}
                value={value.name}
                onChange={(e) => set({ name: e.target.value })}
              />
            )}
          </Field>
          <Field
            label={
              <>
                Description <span className="faint">optional</span>
              </>
            }
            help={`Up to ${RUNNER_DESCRIPTION_MAX} characters.`}
            error={errors.description ?? descriptionProblem}
          >
            {({ id, describedBy, invalid }) => (
              <TextInput
                id={id}
                aria-describedby={describedBy}
                aria-invalid={invalid}
                readOnly={!permissions.update}
                value={value.description}
                onChange={(e) => set({ description: e.target.value })}
              />
            )}
          </Field>
          <section className={styles.group} aria-labelledby="runner-size-h">
            <h3 id="runner-size-h" className={styles.groupTitle}>
              Size
            </h3>
            <RunnerSizeFields
              value={value.size}
              maximum={runner.maximum}
              readOnly={!permissions.resize}
              errors={{ cpu: errors.cpu, memory: errors.memory }}
              onChange={(size) => set({ size })}
              onInvalidChange={setSizeBad}
            />
          </section>
          <section className={styles.group} aria-labelledby="runner-use-h">
            <h3 id="runner-use-h" className={styles.groupTitle}>
              Use
            </h3>
            <p className={styles.usage}>{runner.usage}</p>
            <Checkbox
              label="Use as the project default"
              description={runner.isDefault ? 'Make another runner the default to change this.' : undefined}
              checked={value.makeDefault}
              disabled={runner.isDefault || !permissions.update || saving}
              onChange={(makeDefault) => set({ makeDefault })}
            />
          </section>
        </fieldset>
      </div>
      {canSave && (
        <div className={styles.footer}>
          <Button variant="ghost" disabled={!dirty || saving} onClick={() => setValue(saved)}>
            Cancel
          </Button>
          <Button
            variant="primary"
            disabled={!dirty || saving || sizeBad}
            aria-busy={saving || undefined}
            onClick={() => {
              setTried(true);
              if (value.name.trim() === '' || value.name.trim().length > RUNNER_NAME_MAX || descriptionProblem) return;
              onSave?.({ ...value, name: value.name.trim() });
            }}
          >
            Save changes
          </Button>
        </div>
      )}
    </>
  );
}

/** The route's pending state: three list rows and the pane as blocks. */
function DeskRunnersSkeleton() {
  return (
    <div className={styles.row} aria-busy="true">
      <div className={styles.skeletonList}>
        <Skeleton variant="block" height={72} />
        <Skeleton variant="block" height={72} />
        <Skeleton variant="block" height={72} />
      </div>
      <div className={styles.skeletonPane}>
        <Skeleton variant="block" height={320} />
      </div>
    </div>
  );
}

/** Runners (Configure > Runners): the project's runners beside the open runner's General, Environment, Network access and Setup script tabs. */
export function DeskRunners({
  frame,
  loading,
  loadError,
  onRetry,
  runners,
  activeId,
  onSelect,
  tab,
  onTabChange,
  permissions,
  general,
  generalDraft,
  generalSaving,
  generalErrors,
  generalError,
  onSaveGeneral,
  environment,
  network,
  script,
  onNew,
  onDuplicate,
  onDelete,
  runnerDialog,
  deleteDialog,
}: DeskRunnersProps) {
  const active = runners.find((r) => r.id === activeId) ?? runners[0];
  const newButton = permissions.update ? (
    <Button variant="primary" icon="plus" onClick={onNew}>
      New runner
    </Button>
  ) : undefined;

  let body;
  if (loading) body = <DeskRunnersSkeleton />;
  else if (loadError)
    body = (
      <div className={styles.message}>
        <Banner
          tone="err"
          icon={<Icon name="warning" size={16} />}
          title={loadError.title}
          live="assertive"
          actions={
            <Button size="sm" icon="refresh" onClick={onRetry}>
              Retry
            </Button>
          }
        >
          {loadError.detail}
          {loadError.requestId && <span> Request ID: {loadError.requestId}</span>}
        </Banner>
      </div>
    );
  else if (!active)
    body = (
      <div className={styles.message}>
        <EmptyState
          title="No runners yet"
          headingLevel={2}
          body="A runner holds the size, variables, secrets and setup script a run starts with."
          action={newButton}
        />
      </div>
    );
  else
    body = (
      <div className={styles.row}>
        <RunnerList runners={runners} activeId={active.id} onSelect={onSelect} />
        <div className={styles.pane}>
          <div className={styles.paneHead}>
            <span className={styles.paneTitleRow}>
              <h2 className={styles.paneTitle} tabIndex={-1} title={active.name}>
                {active.name}
              </h2>
              {active.isDefault && <LabelChip name="Default" />}
              {active.aboveMaximum && <LabelChip name="Above maximum" tone="warn" />}
            </span>
            {permissions.duplicate && (
              <Button size="sm" icon="copy" onClick={onDuplicate}>
                Duplicate
              </Button>
            )}
            {permissions.update && (
              <Button size="sm" variant="danger" icon="trash" onClick={onDelete}>
                Delete runner
              </Button>
            )}
          </div>
          <div className={styles.tabs}>
            <Tabs
              tabs={PANE_TABS}
              value={tab}
              onChange={(next) => onTabChange?.(next)}
              label="Runner sections"
              idPrefix={TAB_PREFIX}
            />
          </div>
          <div className={styles.paneBody}>
            <TabPanel value="general" active={tab} idPrefix={TAB_PREFIX}>
              {general && (
                <RunnerGeneralForm
                  key={general.id}
                  runner={general}
                  permissions={permissions}
                  draft={generalDraft}
                  saving={generalSaving}
                  errors={generalErrors}
                  error={generalError}
                  onSave={onSaveGeneral}
                />
              )}
            </TabPanel>
            <TabPanel value="environment" active={tab} idPrefix={TAB_PREFIX}>
              {environment && <DeskSetupEnvironment {...environment} />}
            </TabPanel>
            <TabPanel value="network" active={tab} idPrefix={TAB_PREFIX}>
              {network && <DeskRunnerNetwork key={active.id} {...network} />}
            </TabPanel>
            <TabPanel value="script" active={tab} idPrefix={TAB_PREFIX}>
              {script && (
                <div className={styles.scriptTab}>
                  <RunnerSetupScript {...script} />
                </div>
              )}
            </TabPanel>
          </div>
        </div>
      </div>
    );

  return (
    <>
      <DeskFrame
        active="setup"
        {...frame}
        title="Runners"
        meta={META}
        actions={newButton}
        fill
        compactWhenShort={tab === 'script'}
      >
        {body}
      </DeskFrame>
      {runnerDialog && <RunnerDialog {...runnerDialog} />}
      {deleteDialog && <DeleteRunnerDialog {...deleteDialog} />}
    </>
  );
}
