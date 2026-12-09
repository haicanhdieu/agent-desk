import type { ReactNode } from 'react';
import { Banner, Button, Dialog, Icon, LabelChip, Skeleton, Toast, ToastRegion } from '@/ds';
import { DataTable, EmptyState, PageHeader, Pagination, RouteLoadError, type PaginationProps } from '@/components';
import {
  ProviderUserMappingRow,
  providerUserColumns,
  type ProviderUserMappingRowView,
} from '@/components/ProviderUserMappingRow';
import styles from './Screens.module.css';

export interface ProviderUsersProps {
  /** `notWorking`: the connection cannot list users (reconnect it first). */
  state: 'loading' | 'error' | 'forbidden' | 'notWorking' | 'ready';
  /** The provider's logo key and display name ("github", "GitHub"). */
  provider: { kind: string; name: string };
  /** The organization's name, as the title row says it. */
  org: string;
  mappings: ProviderUserMappingRowView[];
  /** The paging of the list; leave out when it fits one page. */
  page?: PaginationProps;
  /** `connection-user-mapping:create` / `:delete`. Hiding is cosmetic; the API authorises. */
  canCreate: boolean;
  canDelete: boolean;
  /** The row whose removal is in flight. */
  busyMappingId?: string | null;
  requestId?: string;
  /** The Connections page: "Open Connections" on the not-working state. */
  connectionsHref?: string;
  /** "Go to projects" on the no-access page. */
  projectsHref?: string;
  onAdd: () => void;
  onRemove: (row: ProviderUserMappingRowView) => void;
  onRetry: () => void;
  /** The remove confirm. While its request is in flight (`busy`) it cannot be closed or repeated. */
  removeConfirm?: {
    login: string;
    busy?: boolean;
    /** The removal failed as a whole; `requestId` is the support reference. */
    error?: { requestId?: string };
    onConfirm: () => void;
    onCancel: () => void;
  };
  /** The outcome of the last action, as a dismissible toast. */
  notice?: { tone: 'ok' | 'error'; title: string; onDismiss: () => void };
  /** The Add mapping dialog (an `AddMappingDialog`). */
  children?: ReactNode;
}

const noop = () => {};

/** The Provider users page of one connection: who each provider account is in Agent Desk. Logins and names are text. */
export function ProviderUsers({
  state,
  provider,
  org,
  mappings,
  page,
  canCreate,
  canDelete,
  busyMappingId = null,
  requestId,
  connectionsHref,
  projectsHref,
  onAdd,
  onRemove,
  onRetry,
  removeConfirm,
  notice,
  children,
}: ProviderUsersProps) {
  const layer = (
    <>
      {children}
      {removeConfirm && (
        <Dialog
          open
          title={`Remove the mapping for @${removeConfirm.login}?`}
          width={480}
          onClose={removeConfirm.busy ? noop : removeConfirm.onCancel}
          footer={
            <>
              <Button variant="ghost" disabled={removeConfirm.busy === true} onClick={removeConfirm.onCancel}>
                Cancel
              </Button>
              <Button
                variant="solid-danger"
                disabled={removeConfirm.busy === true}
                aria-busy={removeConfirm.busy === true || undefined}
                onClick={removeConfirm.onConfirm}
              >
                {removeConfirm.busy ? 'Removing…' : 'Remove'}
              </Button>
            </>
          }
        >
          {removeConfirm.error && (
            <Banner
              tone="err"
              icon={<Icon name="warning" size={16} />}
              live="assertive"
              title="Could not remove the mapping"
            >
              {removeConfirm.error.requestId && <span> Request ID: {removeConfirm.error.requestId}</span>}
            </Banner>
          )}
          <p className="muted">Comments from this {provider.name} account stop starting runs.</p>
        </Dialog>
      )}
      {notice && (
        <ToastRegion>
          <Toast
            tone={notice.tone === 'ok' ? 'ok' : 'err'}
            role="status"
            title={notice.title}
            onDismiss={notice.onDismiss}
          />
        </ToastRegion>
      )}
    </>
  );

  if (state === 'forbidden') {
    return (
      <>
        <main id="main" className={styles.emptyNotice}>
          <div className={styles.emptyNoticeCol}>
            <h1>You don&apos;t have access</h1>
            <p className="muted">Ask an owner of this organization to give you access.</p>
            {projectsHref !== undefined && (
              <div className={styles.welcomeActions}>
                <Button variant="primary" href={projectsHref}>
                  Go to projects
                </Button>
              </div>
            )}
          </div>
        </main>
        {layer}
      </>
    );
  }

  const addButton = canCreate && state !== 'error' && state !== 'notWorking' && (
    <Button variant="primary" disabled={state === 'loading'} onClick={onAdd}>
      Add mapping
    </Button>
  );

  return (
    <>
      <main id="main" className={styles.shellMain}>
        <PageHeader
          title="Provider users"
          meta={
            <>
              <LabelChip name={`${provider.name} · ${org}`} />{' '}
              <span className="muted">
                Who each {provider.name} account is in Agent Desk. A comment from a mapped account starts runs as that
                person.
              </span>
            </>
          }
          {...(addButton ? { actions: addButton } : {})}
        />
        {state === 'loading' && (
          <div className={styles.membersLoading} aria-busy="true" role="status" aria-label="Loading">
            <span aria-hidden="true">
              <Skeleton variant="block" height={40} width="100%" />
            </span>
            <span className={styles.membersLoadingRows} aria-hidden="true">
              {[0, 1, 2, 3].map((i) => (
                <Skeleton key={i} variant="block" height={56} width="100%" />
              ))}
            </span>
          </div>
        )}
        {state === 'error' && <RouteLoadError title="Internal server error" requestId={requestId} onRetry={onRetry} />}
        {state === 'notWorking' && (
          <>
            <Banner
              tone="warn"
              icon={<Icon name="warning" size={16} />}
              live="polite"
              centered
              title={`${provider.name} no longer accepts this connection.`}
              actions={
                connectionsHref !== undefined ? <Button href={connectionsHref}>Open Connections</Button> : undefined
              }
            >
              This connection cannot list users. Reconnect it first.
            </Banner>
            <EmptyState
              headingLevel={2}
              title="Provider users are unavailable"
              body="Mappings come back as soon as the connection works again."
            />
          </>
        )}
        {state === 'ready' &&
          (mappings.length === 0 ? (
            <EmptyState
              headingLevel={2}
              title="No provider users mapped yet"
              body={`Comments from unmapped accounts start no runs. Map a ${provider.name} account to one of your people to let it start runs as them.`}
              action={
                canCreate ? (
                  <Button variant="primary" onClick={onAdd}>
                    Add mapping
                  </Button>
                ) : undefined
              }
            />
          ) : (
            <>
              <DataTable columns={providerUserColumns(provider.name)} busy={page?.busy}>
                {mappings.map((row) => (
                  <ProviderUserMappingRow
                    key={row.id}
                    row={row}
                    providerKind={provider.kind}
                    providerName={provider.name}
                    canDelete={canDelete}
                    busy={busyMappingId === row.id}
                    onRemove={onRemove}
                  />
                ))}
              </DataTable>
              {page && <Pagination {...page} />}
            </>
          ))}
      </main>
      {layer}
    </>
  );
}
