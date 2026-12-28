import { Banner, Button, Skeleton } from '@/ds';
import { Pagination, type PaginationProps } from '@/components/Pagination';
import { Note } from '@/components/RunFacts';
import { Section } from '@/components/Section';
import { NETWORK_PROFILE_LABELS, NETWORK_PROFILES, type NetworkProfile } from './networkProfiles';
import styles from './RunBlockedSites.module.css';

export interface BlockedSiteView {
  host: string;
  /** `path`: only some paths of the site were refused. */
  kind: 'host' | 'path';
  /** The phases that blocked it. None for a site stored before profiles: `kind` then gives the mark. */
  profiles?: { profile: NetworkProfile; kind: 'host' | 'path' }[];
}

/** ", Setup, Agent run (some paths)": the phases in profile order, or the old mark when there are none. */
function markOf({ kind, profiles = [] }: BlockedSiteView) {
  if (profiles.length === 0) return kind === 'path' ? ', some paths' : '';
  return NETWORK_PROFILES.flatMap((name) => profiles.filter((p) => p.profile === name))
    .map((p) => `, ${NETWORK_PROFILE_LABELS[p.profile]}${p.kind === 'path' ? ' (some paths)' : ''}`)
    .join('');
}

export interface RunBlockedSitesProps {
  /** `blockedSiteCount` of the run: it shows the section and its heading before the list is loaded. */
  count: number;
  state: { kind: 'loading' } | { kind: 'error'; requestId?: string } | { kind: 'ready'; sites: BlockedSiteView[] };
  onRetry?(): void;
  /** The pages of the list; `total` is the count. */
  pagination: Omit<PaginationProps, 'label' | 'total'>;
  /** Start expanded. */
  defaultOpen?: boolean;
}

/** The sites a run was not allowed to reach. Hidden while there are none. Site names are untrusted: plain text. */
export function RunBlockedSites({ count, state, onRetry, pagination, defaultOpen = true }: RunBlockedSitesProps) {
  if (count === 0) return null;
  return (
    <Section
      title="Blocked sites"
      collapsible
      defaultOpen={defaultOpen}
      aside={
        <span className="faint num">
          {count} {count === 1 ? 'site' : 'sites'}
        </span>
      }
    >
      <div className={styles.body}>
        <Note>This run was not allowed to reach these sites.</Note>
        {state.kind === 'loading' && (
          <div aria-busy="true">
            <Skeleton variant="text" lines={4} />
          </div>
        )}
        {state.kind === 'error' && (
          <Banner
            tone="err"
            title="Could not load the blocked sites"
            actions={
              <Button size="sm" onClick={onRetry}>
                Retry
              </Button>
            }
            actionsPlacement="below"
          >
            {state.requestId && <span>Request ID: {state.requestId}</span>}
          </Banner>
        )}
        {state.kind === 'ready' && (
          <>
            <div className={styles.scroll} tabIndex={0} role="region" aria-label="Blocked sites list">
              <ul className={styles.list} aria-label="Blocked sites">
                {state.sites.map((site) => (
                  <li key={site.host} className={styles.item}>
                    <span className={styles.host} title={site.host}>
                      {site.host}
                    </span>
                    <span className={styles.mark}>{markOf(site)}</span>
                  </li>
                ))}
              </ul>
            </div>
            <Pagination {...pagination} total={count} label="Blocked sites pages" />
          </>
        )}
      </div>
    </Section>
  );
}
