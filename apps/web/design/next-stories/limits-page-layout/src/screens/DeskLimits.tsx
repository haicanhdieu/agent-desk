import type { ReactNode } from 'react';
import { Banner, Button, Dialog, Icon } from '../ds';
import { PageHeader } from '@/components';
import { LimitsCapacityCard, type LimitsCapacityCardProps } from '../components/LimitsCapacityCard';
import { LimitsCard } from '../components/LimitsCard';
import { LimitsPane, type LimitsCardId, type LimitsPaneProps } from '../components/LimitsPane';
import { limitRows, type LimitValues } from './limitsWords';
import styles from '@/screens/Screens.module.css';

export interface LimitsArrival {
  /** The state of the run whose "Change time limit" led here. */
  from: 'paused' | 'timed_out';
  runHref: string;
}

export interface DeskLimitsProps {
  /** The limits as saved. */
  limits: LimitValues;
  capacity?: (LimitsCapacityCardProps & { platformUnset?: boolean }) | undefined;
  /** The first item of the page (the setup warning of the shell). */
  lead?: ReactNode;
  /** Absent for a person who may look but not change. */
  onEdit?: ((card: LimitsCardId) => void) | undefined;
  arrival?: LimitsArrival | undefined;
  /** The one open Edit pane. */
  pane?: LimitsPaneProps | undefined;
  /** Set while the person is asked whether to drop unsaved changes. */
  discard?: { onKeep(): void; onDiscard(): void } | undefined;
}

const CARDS = [
  { id: 'fresh', title: 'New runs', description: 'what a ticket may start' },
  { id: 'live', title: 'Live runs', description: 'how long a run may hold its runner, the machine it works in' },
  {
    id: 'saved',
    title: 'Saved sessions',
    description: "how long you can come back to a run's saved files and conversation",
    footnote: 'Failed, cancelled and timed out runs keep no session.',
  },
] as const;

const ARRIVAL = {
  paused: {
    title: 'Resume gives this run its old time limit again',
    body: 'A new limit counts for runs created after you save. Keep going, if you choose it, works for this run too.',
  },
  timed_out: {
    title: "This run timed out before its agent started, so it can't be resumed",
    body: 'A new limit counts for runs created after you save. Post the command again to start one.',
  },
} as const;

/** The Limits page: the saved values on four cards, changed in one Edit pane at a time. */
export function DeskLimits({ limits, capacity, lead, onEdit, arrival, pane, discard }: DeskLimitsProps) {
  const note = arrival && (
    <Banner
      tone="off"
      icon={<Icon name="info" size={16} />}
      title={ARRIVAL[arrival.from].title}
      actions={
        <Button size="sm" href={arrival.runHref}>
          Back to the run
        </Button>
      }
    >
      {ARRIVAL[arrival.from].body}
    </Banner>
  );
  return (
    <main id="main" className={styles.shellSplitMain} data-pane-open={pane !== undefined || undefined}>
      <div className={`${styles.agentSettingsMain} ${styles.shellSplitCol}`}>
        <PageHeader
          title="Limits"
          meta={
            <span className={`muted ${styles.helpLine13}`}>
              How runs start, how long they stay live and how long their sessions are kept. Applies to every agent in this
              project.
            </span>
          }
        />
        <div className={styles.agentPanel}>
          <div className={styles.agentScroll} role="region" aria-label="Limits" tabIndex={0}>
            <div className={`${styles.agentPanelBody} ${styles.agentPanelBodyUncapped}`}>
              {capacity?.platformUnset && (
                <Banner tone="warn" icon={<Icon name="warning" size={16} />}>
                  Platform capacity is not set. Runs wait until the operator sets it.
                </Banner>
              )}
              {lead}
              {CARDS.map((card) => (
                <LimitsCard
                  key={card.id}
                  title={card.title}
                  description={card.description}
                  rows={limitRows(card.id, limits)}
                  footnote={'footnote' in card ? card.footnote : undefined}
                  onEdit={onEdit && (() => onEdit(card.id))}
                  highlighted={card.id === 'live' && arrival !== undefined}
                  note={card.id === 'live' ? note : undefined}
                />
              ))}
              {capacity && (
                <LimitsCapacityCard summary={capacity.summary} resourcesHref={capacity.resourcesHref} />
              )}
            </div>
          </div>
        </div>
      </div>
      {pane && <LimitsPane key={pane.card} {...pane} />}
      {/* Beside the pane, not inside the panel: below 1024px an open pane hides the panel. */}
      {discard && (
        <Dialog
          open
          title="Discard changes?"
          onClose={discard.onKeep}
          footer={
            <>
              <Button variant="ghost" onClick={discard.onKeep}>
                Keep editing
              </Button>
              <Button variant="danger" onClick={discard.onDiscard}>
                Discard
              </Button>
            </>
          }
        >
          <p>What you changed is not saved.</p>
        </Dialog>
      )}
    </main>
  );
}
