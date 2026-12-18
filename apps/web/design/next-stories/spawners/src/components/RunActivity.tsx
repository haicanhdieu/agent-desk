import { Banner, Button, Icon, Skeleton, type IconName } from '@/ds';
import type { ActivityGroupView, ActivityItemStatus, ActivityItemView, RunActivityView } from '../mocks';
import { SOURCE_LABEL } from '@/components/CurrentTaskChip';
import { Note } from './RunFacts';
import { Section } from '@/components/Section';
import styles from './RunActivity.module.css';

/** A class from the CSS module; an absent class (the module is typed as optional keys) is no class. */
const tone = (name: string): string => styles[name] ?? '';

const STATUS: Record<ActivityItemStatus, { label: string; icon: IconName; tone: string }> = {
  running: { label: 'Running', icon: 'clock', tone: tone('run') },
  completed: { label: 'Completed', icon: 'check', tone: tone('ok') },
  failed: { label: 'Failed', icon: 'x', tone: tone('fail') },
  cancelled: { label: 'Cancelled', icon: 'pause', tone: tone('off') },
};

const UNSUPPORTED = 'Not reported by this provider';

function times(item: ActivityItemView): string | null {
  if (!item.startedAt) return null;
  return item.endedAt ? `${item.startedAt} to ${item.endedAt}` : `since ${item.startedAt}`;
}

function Group({ title, name, group }: { title: string; name: string; group: ActivityGroupView }) {
  const items = group.supported ? group.items : [];
  const active = items.filter((i) => i.status === 'running').length;
  return (
    <div className={styles.group}>
      <div className={styles.groupHead}>
        <span>{title}</span>
        {group.supported && items.length > 0 && name === 'subagents' && (
          <span role="status">
            {items.length} {items.length === 1 ? 'subagent' : 'subagents'}, {active} active
          </span>
        )}
      </div>
      {!group.supported ? (
        <span className={styles.empty}>{group.legacy ? 'No activity reported yet' : UNSUPPORTED}</span>
      ) : items.length === 0 ? (
        <span className={styles.empty}>None yet</span>
      ) : (
        <ul className={styles.list} aria-label={title}>
          {items.map((item) => {
            const s = STATUS[item.status];
            const when = times(item);
            return (
              <li key={item.id} className={styles.item}>
                <span className={`${styles.glyph} ${s.tone}`} aria-hidden="true">
                  <Icon name={s.icon} size={13} />
                </span>
                <span className={styles.itemText} title={item.text}>
                  {item.text}
                </span>
                <span className={styles.itemMeta}>
                  {s.label}
                  {when && ` · ${when}`}
                </span>
              </li>
            );
          })}
        </ul>
      )}
    </div>
  );
}

export interface RunActivityProps {
  activity: RunActivityView;
  /** The run is still going: the Current task line shows; a finished or paused run shows history only. */
  live: boolean;
  onRetry?(): void;
}

/** The side panel's Activity section: what the agent works on, its subagents, tasks and background jobs. */
export function RunActivity({ activity, live, onRetry }: RunActivityProps) {
  if (activity.state === 'loading') {
    return (
      <Section title="Activity">
        <div aria-busy="true" role="status" aria-label="Loading activity">
          <Skeleton variant="text" lines={4} />
        </div>
      </Section>
    );
  }
  if (activity.state === 'error') {
    return (
      <Section title="Activity">
        <Banner
          tone="err"
          title="Could not load activity"
          actions={
            <Button size="sm" onClick={onRetry}>
              Retry
            </Button>
          }
        >
          {activity.message}
          {activity.requestId !== '' && ` Request ${activity.requestId}`}
        </Banner>
      </Section>
    );
  }
  const kinds = [activity.subagents, activity.tasks, activity.background];
  const empty = !activity.currentTask && kinds.every((g) => g.supported && g.items.length === 0);
  return (
    <Section title="Activity">
      {activity.stale && <Note>May be out of date while reconnecting</Note>}
      {activity.currentTask && live && (
        <div className={styles.current}>
          <span className={styles.src}>Current task · {SOURCE_LABEL[activity.currentTask.source]}</span>
          <span className={styles.currentText}>{activity.currentTask.text}</span>
        </div>
      )}
      {empty ? (
        <span className={styles.empty}>No activity reported yet</span>
      ) : (
        <>
          <Group title="Subagents" name="subagents" group={activity.subagents} />
          <Group title="Tasks" name="tasks" group={activity.tasks} />
          <Group title="Background" name="background" group={activity.background} />
        </>
      )}
      {activity.capReached && <Note>More items are not shown</Note>}
    </Section>
  );
}
