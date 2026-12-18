// Design only: the Spawner add and edit form of #541 with the Runners Where section, as it will look once both are in
// the product. It is not promoted: on promotion (after #541 is merged) RunnerWhereSection goes into #541's RuleForm
// after Who (spec, Gate P2 (2)), and this folder is deleted with the rest of next-stories/runners.
import { Banner, Button, Icon } from '@/ds';
import { RuleEnabledSwitch, RuleForm, SidePane } from '../../spawners/src/components';
import type { RulePaneProps } from '../../spawners/src/screens/DeskRules';
import { RunnerWhereSection, type RunnerWhereProps } from '../src/components/RunnerWhere';
import screenStyles from '@/screens/Screens.module.css';
import composites from '@/components/Composites.module.css';

export interface SpawnerWhereProps extends Pick<RunnerWhereProps, 'runners' | 'state' | 'locked' | 'error'> {
  /** The spawner's runner: null is Project default. */
  value: string | null;
  /** The runner's name as the spawner carries it (`RuleDto.runnerName`). */
  currentName?: string;
  onChange?(runnerId: string | null): void;
}

export interface SpawnerFormWhereProps {
  form: Omit<Parameters<typeof RuleForm>[0], 'headingLevel'>;
  where: SpawnerWhereProps;
}

/** #541's spawner form, then Where as its last section after Who, on the form's own 16px gap. */
export function SpawnerFormWhere({ form, where }: SpawnerFormWhereProps) {
  return (
    <div className={composites.form}>
      <RuleForm {...form} />
      <RunnerWhereSection
        runners={where.runners}
        state={where.state}
        locked={where.locked}
        error={where.error}
        value={where.value}
        currentName={where.currentName}
        onChange={where.onChange ?? (() => undefined)}
      />
    </div>
  );
}

export interface SpawnerPaneWhereProps extends RulePaneProps {
  where: SpawnerWhereProps;
}

/** #541's spawner side pane (same header switch, footer and help line as its RulePane) around SpawnerFormWhere. */
export function SpawnerPaneWhere({
  title,
  value,
  skills,
  skillFolders,
  modelField,
  onChange,
  onClose,
  onSave,
  onDelete,
  errors,
  formError,
  saving,
  promptPreview,
  agents,
  defaultAgentName,
  defaultEffortLevels,
  agentsState,
  timeZones,
  defaultTimeZone,
  nextRuns,
  where,
}: SpawnerPaneWhereProps) {
  return (
    <SidePane
      title={title}
      onClose={onClose}
      actions={<RuleEnabledSwitch checked={value.enabled} onChange={(enabled) => onChange({ ...value, enabled })} />}
      footer={
        <div className={screenStyles.paneFootStack}>
          <div className={screenStyles.paneActions}>
            {onDelete && (
              <Button variant="danger" icon="trash" onClick={onDelete}>
                Delete spawner
              </Button>
            )}
            <span className={screenStyles.grow} />
            <Button variant="ghost" onClick={onClose}>
              Cancel
            </Button>
            <Button variant="primary" disabled={saving} aria-busy={saving || undefined} onClick={onSave}>
              {title === 'New spawner' ? 'Save spawner' : 'Save changes'}
            </Button>
          </div>
          <p className={`faint ${screenStyles.helpLine}`}>
            Saving does not touch the repo. Spawners apply to comments posted after you save, or from the next scheduled
            time.
          </p>
        </div>
      }
    >
      {formError && <Banner tone="err" icon={<Icon name="warning" size={16} />} title={formError} live="assertive" />}
      <SpawnerFormWhere
        form={{
          value,
          skills,
          ...(skillFolders && { skillFolders }),
          agents: agents ?? [],
          defaultAgentName,
          defaultEffortLevels,
          agentsState,
          agentLocked: !agents && agentsState !== 'loading',
          modelField: modelField && {
            list: modelField.list,
            help: (
              <>
                Default model is <span className={`mono ${screenStyles.modelId}`}>{modelField.defaultModel}</span>, set
                on <a href={modelField.settingsHref}>Agent &amp; settings</a>.
              </>
            ),
          },
          onChange,
          errors,
          promptPreview,
          timeZones,
          defaultTimeZone,
          nextRuns,
        }}
        where={where}
      />
    </SidePane>
  );
}
