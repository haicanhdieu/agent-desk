import { Banner, Button, Icon, Skeleton, type IconName } from '@/ds';
import type { ActivityGroupView, ActivityItemStatus, ActivityItemView, RunActivityView } from '../mocks';
import { SOURCE_LABEL } from '@/components/CurrentTaskChip';
import { Note } from '@/components/RunFacts';
import { Section } from '@/components/Section';
import styles from './RunActivity.module.css';

type ActivityKind = 'subagent' | 'task' | 'background';

const STATUS: Record<ActivityItemStatus, { label: string }> = {
  running: { label: 'Running' },
  completed: { label: 'Completed' },
  failed: { label: 'Failed' },
  cancelled: { label: 'Cancelled' },
};

const KIND_ICON: Record<ActivityKind, IconName> = { subagent: 'bot', task: 'rule', background: 'terminal' };

interface FlatItem {
  item: ActivityItemView;
  kind: ActivityKind;
}

/** Every reported item of every kind in one list, latest start first; items with no start time keep their order last. */
function flatten(activity: Extract<RunActivityView, { state: 'ready' }>): FlatItem[] {
  const groups: [ActivityKind, ActivityGroupView][] = [
    ['subagent', activity.subagents],
    ['task', activity.tasks],
    ['background', activity.background],
  ];
  const all = groups.flatMap(([kind, g]) => (g.supported ? g.items.map((item) => ({ item, kind })) : []));
  return all
    .map((f, n) => ({ f, n }))
    .sort((a, b) => (b.f.item.startedMs ?? -Infinity) - (a.f.item.startedMs ?? -Infinity) || a.n - b.n)
    .map(({ f }) => f);
}

function times(item: ActivityItemView): string | null {
  if (!item.startedAt) return null;
  return item.endedAt ? `${item.startedAt} to ${item.endedAt}` : `since ${item.startedAt}`;
}

function ActivityList({ items }: { items: FlatItem[] }) {
  return (
    <ul className={styles.list} aria-label="Activity">
      {items.map(({ item, kind }) => {
        const when = times(item);
        const running = item.status === 'running';
        return (
          <li
            key={`${kind}:${item.id}`}
            className={`${styles.item} ${running ? styles.running : styles.done}`}
            data-kind={kind}
            data-status={item.status}
          >
            <span className={styles.glyph} aria-hidden="true">
              <Icon name={KIND_ICON[kind]} size={13} />
            </span>
            <span className={styles.itemText} title={item.text}>
              {item.text}
            </span>
            <span className={styles.itemMeta}>
              {STATUS[item.status].label}
              {when && ` · ${when}`}
            </span>
          </li>
        );
      })}
    </ul>
  );
}

export interface RunActivityProps {
  activity: RunActivityView;
  /** The run is still going: the Current task line shows; a finished or paused run shows history only. */
  live: boolean;
  onRetry?(): void;
  /** Whether the section starts expanded. */
  defaultOpen?: boolean;
}

/** The side panel's Activity section: what the agent works on, its subagents, tasks and background jobs. */
export function RunActivity({ activity, live, onRetry, defaultOpen = true }: RunActivityProps) {
  if (activity.state === 'loading') {
    return (
      <Section title="Activity" collapsible defaultOpen={defaultOpen}>
        <div aria-busy="true" role="status" aria-label="Loading activity">
          <Skeleton variant="text" lines={4} />
        </div>
      </Section>
    );
  }
  if (activity.state === 'error') {
    return (
      <Section title="Activity" collapsible defaultOpen={defaultOpen}>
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
  const items = flatten(activity);
  const empty = !activity.currentTask && items.length === 0;
  // An agent that reports no kind at all says so; a run from before the feature (`legacy`) does not.
  const unreported = [activity.tasks, activity.subagents, activity.background].every((g) => !g.supported && !g.legacy);
  const subagents = activity.subagents.supported ? activity.subagents.items : [];
  const active = subagents.filter((i) => i.status === 'running').length;
  return (
    <Section title="Activity" collapsible defaultOpen={defaultOpen}>
      <div className={styles.body}>
        {activity.stale && <Note>May be out of date while reconnecting</Note>}
        {activity.currentTask && live && (
          <div className={styles.current}>
            <span className={styles.src}>Current task · {SOURCE_LABEL[activity.currentTask.source]}</span>
            <span className={styles.currentText}>{activity.currentTask.text}</span>
          </div>
        )}
        {subagents.length > 0 && (
          <span role="status" className={styles.empty}>
            {subagents.length} {subagents.length === 1 ? 'subagent' : 'subagents'}, {active} active
          </span>
        )}
        {empty && (
          <span className={styles.empty}>
            {unreported ? 'Activity is not reported by this agent' : 'No activity reported yet'}
          </span>
        )}
        {items.length > 0 && <ActivityList items={items} />}
        {activity.capReached && <Note>More items are not shown</Note>}
      </div>
    </Section>
  );
}
