import { useId } from 'react';
import { AppLink, Icon, InlineStatus, LabelChip, RadioCard } from '@/ds';
import styles from './RunnerWhere.module.css';

/** One runner a spawner can pick, as Where shows it. */
export interface RunnerWhereOption {
  id: string;
  name: string;
  description?: string;
  /** "4 cores · 8 GB". */
  size: string;
  aboveMaximum: boolean;
  variables: number;
  secrets: number;
  /** The latest saved script version; null when the runner has no setup script. */
  setupVersion: number | null;
  isDefault: boolean;
  /** Opens the runner on the Runners page. */
  href?: string;
}

export interface RunnerWhereProps {
  /** The picked runner's id; null is Project default. */
  value: string | null;
  /** The project's runners, the default first. Not used while locked, loading or failed. */
  runners: RunnerWhereOption[];
  /** `loading`: the list is still coming (cards disabled); `error`: it could not be read (the pick is kept). */
  state?: 'ready' | 'loading' | 'error';
  /** The reader cannot see the runner list (no `setup:read`): the spawner keeps its runner. */
  locked?: boolean;
  /** The picked runner's name as the spawner carries it (`RuleDto.runnerName`), for locked, loading, error and gone. */
  currentName?: string;
  /** A refused save's message for Where (pointer `/runnerId`). */
  error?: string;
  /** The heading that names the radio group ("Where"). */
  'aria-labelledby'?: string;
  onChange(runnerId: string | null): void;
}

const plural = (n: number, one: string, many: string) => `${n} ${n === 1 ? one : many}`;

/** The picked runner's facts and its link to the Runners page. */
function RunnerSummary({ runner }: { runner: RunnerWhereOption }) {
  return (
    <section className={styles.summary} aria-label="What a run gets">
      <h4 className={styles.summaryTitle}>What a run gets</h4>
      <span className={styles.chips}>
        <LabelChip name={runner.size} />
        <LabelChip name={plural(runner.variables, 'variable', 'variables')} />
        <LabelChip name={plural(runner.secrets, 'secret', 'secrets')} />
        <LabelChip name={runner.setupVersion === null ? 'no setup script' : `setup v${runner.setupVersion}`} />
      </span>
      <p className={styles.help}>
        A run keeps the runner it started with, also when it resumes. A change here applies from the next run.
      </p>
      {runner.href && (
        <AppLink className={styles.link} href={runner.href}>
          Open {runner.name} on Runners
        </AppLink>
      )}
    </section>
  );
}

/** The Where section of a spawner: Project default or one named runner, as radio cards. */
export function RunnerWhere({
  value,
  runners,
  state = 'ready',
  locked = false,
  currentName,
  error,
  'aria-labelledby': labelledBy,
  onChange,
}: RunnerWhereProps) {
  const keptName = value === null ? 'Project default' : (currentName ?? 'its runner');
  if (locked || state === 'error') {
    return (
      <div className={styles.where}>
        <p className={styles.kept}>
          <Icon name="terminal" size={14} /> <span>{keptName}</span>
        </p>
        {locked ? (
          <p className={styles.help}>You can’t see the runner list. This spawner keeps its runner.</p>
        ) : (
          <InlineStatus tone="err" icon={<Icon name="warning" size={14} />}>
            Could not load the runners. This spawner keeps its runner.
          </InlineStatus>
        )}
      </div>
    );
  }

  const loading = state === 'loading';
  const defaultRunner = runners.find((r) => r.isDefault);
  const picked = value === null ? defaultRunner : runners.find((r) => r.id === value);
  const gone = !loading && value !== null && picked === undefined;
  const shown: RunnerWhereOption[] = loading
    ? value === null
      ? []
      : [
          {
            id: value,
            name: keptName,
            size: '',
            aboveMaximum: false,
            variables: 0,
            secrets: 0,
            setupVersion: null,
            isDefault: false,
          },
        ]
    : runners;
  const message = gone
    ? 'This runner no longer exists. Pick another runner or the project default before you save.'
    : error;
  return (
    <div className={styles.where} aria-busy={loading || undefined}>
      <div className={styles.cards} role="radiogroup" aria-labelledby={labelledBy}>
        <RadioCard
          type="radio"
          name="runner"
          checked={value === null}
          disabled={loading}
          onChange={() => onChange(null)}
          title="Project default"
          description={
            defaultRunner
              ? `Follows whichever runner is the default. Now: ${defaultRunner.name}.`
              : 'Follows whichever runner is the default.'
          }
        />
        {gone && (
          <RadioCard
            type="radio"
            name="runner"
            checked
            onChange={() => undefined}
            title={`${keptName} (unavailable)`}
            description="Deleted since this spawner was saved."
          />
        )}
        {shown.map((r) => (
          <RadioCard
            key={r.id}
            type="radio"
            name="runner"
            checked={value === r.id}
            disabled={loading}
            onChange={() => onChange(r.id)}
            title={
              <span className={styles.cardTitle}>
                <span>{r.name}</span>
                {r.aboveMaximum && <LabelChip name="Above maximum" tone="idle" />}
              </span>
            }
            description={r.description}
            aside={r.size ? <span className="faint num">{r.size}</span> : undefined}
          />
        ))}
      </div>
      {loading && <p className={styles.help}>Loading runners…</p>}
      {message && (
        <InlineStatus tone="err" icon={<Icon name="warning" size={14} />}>
          {message}
        </InlineStatus>
      )}
      {picked?.aboveMaximum && (
        <InlineStatus tone="warn" icon={<Icon name="warning" size={14} />}>
          {picked.name} is above the project maximum. Runs from this spawner will fail until it is made smaller.
        </InlineStatus>
      )}
      {picked && value !== null && !loading && <RunnerSummary runner={picked} />}
    </div>
  );
}

/** The Where section of the spawner form: its heading, its line and `RunnerWhere` as a radio group named by the heading. */
export function RunnerWhereSection(props: Omit<RunnerWhereProps, 'aria-labelledby'>) {
  const headingId = useId();
  return (
    <section className={styles.section} aria-labelledby={headingId}>
      <div className={styles.sectionHead}>
        <h3 id={headingId} className={styles.sectionTitle}>
          Where
        </h3>
        <p className={styles.help}>The runner each run starts on</p>
      </div>
      <RunnerWhere {...props} aria-labelledby={headingId} />
    </section>
  );
}
