import { useState, type ReactNode } from 'react';
import type { ResourceFigures } from '@agentdesk/contracts';
import { Banner, Button, Icon, Skeleton, Toast, ToastRegion } from '@/ds';
import {
  AllocationTable,
  CapacityNote,
  EmptyState,
  PageHeader,
  ResourceSummary,
  ReviewChangesDialog,
  SettingsSection,
  type AllocationTableProps,
  type AllocationTableRow,
  type AllocationValue,
  type ResourceSummaryProps,
  type ReviewChange,
  type ReviewChangesDialogProps,
} from '@/components';
import styles from './Screens.module.css';

type AllocationErrors = AllocationTableProps['errors'][string];

export interface PlatformCapacityReadyState {
  kind: 'ready';
  summary: { figures: ResourceFigures | null; state: ResourceSummaryProps['state']; onRetry: () => void };
  /** One row per organization, with its saved limits. */
  rows: AllocationTableRow[];
  /** Edited rows by organization id, not saved yet. */
  staged: Record<string, AllocationValue>;
  errors: Record<string, AllocationErrors>;
  footer: AllocationTableProps['footer'];
  /** No update permission: the table shows values only and there is no Review changes button. */
  readOnly: boolean;
  /** The operator has not set the platform total. */
  platformUnset: boolean;
  /** The total is below the guarantees given out. */
  overAllocated: boolean;
  saving: boolean;
  /** Another admin saved first: the entries are kept until the page is reloaded. */
  stale?: { onReload: () => void };
  /** A save that failed as a whole: nothing was applied. */
  formError?: { title: string; detail?: string };
  /** The outcome of the last save, as a dismissible toast. */
  notice?: { title: string; detail?: string; onDismiss: () => void };
}

export type PlatformCapacityState =
  | { kind: 'loading' }
  | { kind: 'error'; requestId?: string; onRetry: () => void }
  | { kind: 'forbidden' }
  | PlatformCapacityReadyState;

export interface PlatformCapacityProps {
  state: PlatformCapacityState;
  /** The review step, open: the changed rows only and the budget across every row. */
  review?: { changes: ReviewChange[]; budget: ReviewChangesDialogProps['budget'] };
  onChange: (orgId: string, limits: AllocationValue) => void;
  onReview: () => void;
  onDiscard: () => void;
  onConfirm: () => void;
  onCancelReview: () => void;
}

const PAGE = 'Capacity';

/** The platform admin's Capacity page: the pool, and every organization's limits in one table saved together. Values are text, never HTML. */
export function PlatformCapacity({
  state,
  review,
  onChange,
  onReview,
  onDiscard,
  onConfirm,
  onCancelReview,
}: PlatformCapacityProps) {
  // A cell holds text that is not a number: Review waits until it is fixed, so it never reviews the old number.
  const [badText, setBadText] = useState(false);
  if (state.kind === 'forbidden') {
    return (
      <main className={styles.emptyNotice}>
        <div className={styles.emptyNoticeCol}>
          <h1>You don&apos;t have access</h1>
          <p className="muted">Only platform admins can see platform capacity.</p>
        </div>
      </main>
    );
  }

  if (state.kind === 'loading') {
    return (
      <main className={styles.shellMain} aria-busy="true">
        <PageHeader title={PAGE} />
        <SettingsSection title="Platform capacity">
          <ResourceSummary figures={null} state="loading" onRetry={() => undefined} />
        </SettingsSection>
        <SettingsSection title="Organizations">
          <Skeleton variant="block" height={44} />
          <Skeleton variant="block" height={44} />
          <Skeleton variant="block" height={44} />
        </SettingsSection>
      </main>
    );
  }

  if (state.kind === 'error') {
    return (
      <main className={styles.shellMain}>
        <PageHeader title={PAGE} />
        <Banner
          tone="err"
          icon={<Icon name="warning" size={16} />}
          live="assertive"
          title="Couldn't load capacity"
          actions={<Button onClick={state.onRetry}>Retry</Button>}
        >
          {state.requestId && <span className={styles.requestId}>Request ID: {state.requestId}</span>}
        </Banner>
      </main>
    );
  }

  const {
    summary,
    rows,
    staged,
    errors,
    footer,
    readOnly,
    platformUnset,
    overAllocated,
    saving,
    stale,
    formError,
    notice,
  } = state;
  const edited = Object.keys(staged).length;

  const banners: ReactNode[] = [];
  if (formError) {
    banners.push(
      <Banner key="form" tone="err" icon={<Icon name="warning" size={16} />} live="assertive" title={formError.title}>
        {formError.detail}
      </Banner>,
    );
  }
  if (stale) {
    banners.push(
      <Banner
        key="stale"
        tone="warn"
        icon={<Icon name="warning" size={16} />}
        centered
        actions={<Button onClick={stale.onReload}>Reload</Button>}
      >
        Another admin changed these limits. Reload to see them. Your entries are kept until you reload.
      </Banner>,
    );
  }
  if (platformUnset) {
    banners.push(
      <Banner key="unset" tone="warn" icon={<Icon name="warning" size={16} />}>
        Platform capacity is not set. Set it in the environment before giving any organization a guarantee.
      </Banner>,
    );
  }
  if (overAllocated) {
    banners.push(
      <Banner key="over" tone="err" icon={<Icon name="warning" size={16} />}>
        Platform capacity is below what organizations are guaranteed. Running runs keep going. You can save only changes
        that do not raise any guarantee.
      </Banner>,
    );
  }

  return (
    <>
      <main className={styles.shellMain}>
        <PageHeader
          title={PAGE}
          banner={banners.length > 0 ? <div className={styles.stack8}>{banners}</div> : undefined}
        />
        <SettingsSection title="Platform capacity">
          <ResourceSummary figures={summary.figures} state={summary.state} onRetry={summary.onRetry} />
        </SettingsSection>
        <SettingsSection title="Organizations" description="Maximum is the most an organization can borrow up to.">
          {rows.length === 0 ? (
            <EmptyState
              title="No organizations yet"
              body="Create an organization first. Its capacity limits start at 0 and 0."
            />
          ) : (
            <AllocationTable
              rows={rows}
              editable={!readOnly}
              staged={staged}
              errors={errors}
              footer={footer}
              onChange={onChange}
              onInvalidChange={setBadText}
            />
          )}
          {!readOnly && rows.length > 0 && (
            <div className={styles.stack8}>
              <CapacityNote kind="applies" />
              <div className={styles.actionsEnd}>
                {edited > 0 && (
                  <span className="muted">{`${edited} ${edited === 1 ? 'organization' : 'organizations'} edited`}</span>
                )}
                {edited > 0 && (
                  <Button variant="ghost" onClick={onDiscard} disabled={saving}>
                    Discard changes
                  </Button>
                )}
                <Button
                  variant="primary"
                  disabled={edited === 0 || saving || badText}
                  aria-busy={saving || undefined}
                  onClick={onReview}
                >
                  {saving ? 'Saving…' : 'Review changes'}
                </Button>
              </div>
            </div>
          )}
        </SettingsSection>
      </main>
      {review && (
        <ReviewChangesDialog
          changes={review.changes}
          budget={review.budget}
          onConfirm={onConfirm}
          onCancel={onCancelReview}
        />
      )}
      {notice && (
        <ToastRegion>
          <Toast tone="ok" role="status" title={notice.title} detail={notice.detail} onDismiss={notice.onDismiss} />
        </ToastRegion>
      )}
    </>
  );
}
