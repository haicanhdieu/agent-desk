import { AppLink, LabelChip } from '@/ds';
import { LimitsCard } from '@/components/LimitsCard';
import { ResourceSummary, type ResourceSummaryProps } from '@/components/ResourceSummary';
import styles from './LimitsCapacityCard.module.css';

export interface LimitsCapacityCardProps {
  /** The project's figures and the state of that read. */
  summary: ResourceSummaryProps;
  /** The organization's Resources page, only for a person who may change the capacity there. */
  resourcesHref?: string | undefined;
}

/** What all live runs of the project may use together. Nobody changes it on this page. */
export function LimitsCapacityCard({ summary, resourcesHref }: LimitsCapacityCardProps) {
  return (
    <LimitsCard
      title="Capacity"
      description="what all live runs may use together"
      rows={[]}
      mark={<LabelChip name="Set by your organization" />}
    >
      <ResourceSummary {...summary} detailed />
      {summary.state !== 'unset' && (
        <div className={styles.foot}>
          <span>
            {summary.state === 'ready' &&
              'Counts what runs reserve, not what they use. Runs wait for room and start by themselves.'}
          </span>
          {resourcesHref ? (
            <AppLink href={resourcesHref}>Change in organization Resources</AppLink>
          ) : (
            <span>Ask an organization admin to change it.</span>
          )}
        </div>
      )}
    </LimitsCard>
  );
}
