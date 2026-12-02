import { useState, type ReactNode } from 'react';
import type { ResourceFigures } from '@agentdesk/contracts';
import { Banner, Button, Icon, Skeleton, Toast, ToastRegion } from '@/ds';
import {
  AllocationTable,
  CapacityNote,
  EmptyState,
  PageHeader,
  ResourceSummary,
  SettingsSection,
  type AllocationTableProps,
  type AllocationTableRow,
  type AllocationValue,
  type ResourceSummaryProps,
} from '@/components';
import styles from './Screens.module.css';

type AllocationErrors = AllocationTableProps['errors'][string];

export interface OrgResourcesReadyState {
  kind: 'ready';
  summary: { figures: ResourceFigures | null; state: ResourceSummaryProps['state']; onRetry: () => void };
  /** One row per project, with its saved limits. */
  rows: AllocationTableRow[];
  /** Edited rows by project id, not saved yet. */
  staged: Record<string, AllocationValue>;
  errors: Record<string, AllocationErrors>;
  footer: AllocationTableProps['footer'];
  /** No update permission: the table shows values only and there is no Save changes button. */
  readOnly: boolean;
  /** The operator has not set the platform total: project rows are disabled. */
  platformUnset: boolean;
  /** The org has 0 and 0: project rows are disabled until a platform admin sets its limits. */
  noLimits: boolean;
  /** Running now has reached the org's maximum. */
  atCapacity: boolean;
  /** The limits were lowered below what is reserved. */
  overReserved: boolean;
  saving: boolean;
  /** Another admin saved first: the entries are kept until the page is reloaded. */
  stale?: { onReload: () => void };
  /** A save that failed as a whole: nothing was applied. */
  formError?: { title: string; detail?: string };
  /** The outcome of the last save, as a dismissible toast. */
  notice?: { title: string; detail?: string; onDismiss: () => void };
}

export type OrgResourcesState =
  | { kind: 'loading' }
  | { kind: 'error'; requestId?: string; onRetry: () => void }
  | { kind: 'forbidden' }
  | OrgResourcesReadyState;

export interface OrgResourcesProps {
  state: OrgResourcesState;
  onChange: (projectId: string, limits: AllocationValue) => void;
  onSave: () => void;
  onDiscard: () => void;
}

const PAGE = 'Resources';

/** The org's Resources page: its own figures, and the limits of each project, saved with no review step. Values are text, never HTML. */
export function OrgResources({ state, onChange, onSave, onDiscard }: OrgResourcesProps) {
  // A cell holds text that is not a number: Save waits until it is fixed, so it never saves the old number.
  const [badText, setBadText] = useState(false);
  if (state.kind === 'forbidden') {
    return (
      <main className={styles.emptyNotice}>
        <div className={styles.emptyNoticeCol}>
          <h1>You don&apos;t have access</h1>
          <p className="muted">Ask an owner of this organization to give you access.</p>
        </div>
      </main>
    );
  }

  if (state.kind === 'loading') {
    return (
      <main className={styles.shellMain} aria-busy="true">
        <PageHeader title={PAGE} />
        <SettingsSection title="Organization capacity">
          <ResourceSummary figures={null} state="loading" onRetry={() => undefined} />
        </SettingsSection>
        <SettingsSection title="Projects">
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
          title="Couldn't load resources"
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
    noLimits,
    atCapacity,
    overReserved,
    saving,
    stale,
    formError,
    notice,
  } = state;
  const edited = Object.keys(staged).length;
  // Platform first: with no total nothing is allocated below it.
  const disabledHint = platformUnset
    ? 'Project limits can be set once the platform capacity is set.'
    : noLimits
      ? "Project limits can be set once a platform admin sets this organization's limits."
      : undefined;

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
        Platform capacity is not set. Runs wait until the operator sets it.
      </Banner>,
    );
  }
  if (noLimits && !platformUnset) {
    banners.push(
      <Banner key="none" tone="off" icon={<Icon name="info" size={16} />}>
        No limits set yet. Runs in this organization wait until a platform admin sets its limits.
      </Banner>,
    );
  }
  if (atCapacity) {
    banners.push(
      <Banner
        key="full"
        tone="warn"
        icon={<Icon name="warning" size={16} />}
        title="This organization is at its maximum."
      >
        New runs wait until a run ends or a platform admin raises the maximum.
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
        <SettingsSection title="Organization capacity">
          <ResourceSummary figures={summary.figures} state={summary.state} onRetry={summary.onRetry} />
          {overReserved && <CapacityNote kind="applies" />}
        </SettingsSection>
        <SettingsSection title="Projects" description="Without limits, a project uses the organization maximum.">
          {rows.length === 0 ? (
            <EmptyState
              title="No projects yet"
              body="Projects appear here once they are created. Each starts with no limits of its own and uses the organization maximum."
            />
          ) : (
            <AllocationTable
              rows={rows}
              editable={!readOnly}
              staged={staged}
              errors={errors}
              footer={footer}
              {...(disabledHint && { disabledHint })}
              onChange={onChange}
              onInvalidChange={setBadText}
            />
          )}
          {!readOnly && rows.length > 0 && (
            <div className={styles.actionsEnd}>
              {edited > 0 && (
                <Button variant="ghost" onClick={onDiscard} disabled={saving}>
                  Discard changes
                </Button>
              )}
              <Button
                variant="primary"
                disabled={edited === 0 || saving || Boolean(disabledHint) || badText}
                aria-busy={saving || undefined}
                onClick={onSave}
              >
                {saving ? 'Saving…' : 'Save changes'}
              </Button>
            </div>
          )}
        </SettingsSection>
      </main>
      {notice && (
        <ToastRegion>
          <Toast tone="ok" role="status" title={notice.title} detail={notice.detail} onDismiss={notice.onDismiss} />
        </ToastRegion>
      )}
    </>
  );
}
