import { Banner, Button, Dialog, Icon, Skeleton } from '@/ds';
import { DataTable, EmptyState, PageHeader, RouteLoadError } from '../components';
import { LoginMethodDialog, type LoginMethodDialogProps } from '../components/LoginMethodDialog';
import { LoginMethodRow, loginMethodColumns } from '@/components/LoginMethodRow';
import type { LoginMethodView, LoginPluginView } from '@/features/platform/loginMethodViews';
import styles from '@/screens/Screens.module.css';

export type PlatformLoginMethodsView =
  | { kind: 'loading' }
  | { kind: 'error'; title: string; requestId?: string; onRetry: () => void }
  | { kind: 'forbidden' }
  | { kind: 'ready'; rows: LoginMethodView[]; busyId?: string };

export interface PlatformLoginMethodsProps {
  view: PlatformLoginMethodsView;
  /** Plugin names for the Type column. */
  plugins: LoginPluginView[];
  onAdd: () => void;
  onEdit: (row: LoginMethodView) => void;
  onToggle: (row: LoginMethodView) => void;
  onRemove: (row: LoginMethodView) => void;
  /** A refused or failed row action (for example the last enabled method), shown above the list. */
  notice?: { title: string; detail?: string; requestId?: string };
  /** The add or edit dialog. */
  dialog?: Omit<LoginMethodDialogProps, 'variant'>;
  /** The remove confirm. While its request is in flight (`busy`) it cannot be closed or repeated. */
  removeConfirm?: { row: LoginMethodView; busy: boolean; onConfirm: () => void; onCancel: () => void };
}

const noop = () => {};

/** The Login methods page: which sign-in methods the login page offers. Names are admin-entered text, never HTML. */
export function PlatformLoginMethods({
  view,
  plugins,
  onAdd,
  onEdit,
  onToggle,
  onRemove,
  notice,
  dialog,
  removeConfirm,
}: PlatformLoginMethodsProps) {
  if (view.kind === 'forbidden') {
    return (
      <main id="main" className={styles.emptyNotice}>
        <div className={styles.emptyNoticeCol}>
          <h1>You don&apos;t have access</h1>
          <p className="muted">This area is for platform admins.</p>
          <Button href="/projects">Go to projects</Button>
        </div>
      </main>
    );
  }
  const addButton = (
    <Button variant="primary" icon="plus" onClick={onAdd}>
      Add login method
    </Button>
  );
  const nameOf = (id: string) => plugins.find((p) => p.id === id)?.displayName ?? id;
  return (
    <main id="main" className={styles.shellMain}>
      {view.kind === 'loading' && (
        <div className={styles.platformLoading} aria-busy="true" role="status" aria-label="Loading">
          <span aria-hidden="true">
            <Skeleton variant="block" height={28} width={160} />
          </span>
          <span className={styles.membersLoadingRows} aria-hidden="true">
            {[0, 1, 2].map((i) => (
              <Skeleton key={i} variant="block" height={30} width="100%" />
            ))}
          </span>
        </div>
      )}
      {view.kind === 'error' && <RouteLoadError title={view.title} requestId={view.requestId} onRetry={view.onRetry} />}
      {view.kind === 'ready' && (
        <>
          <PageHeader title="Login methods" actions={view.rows.length > 0 ? addButton : undefined} />
          {notice && (
            <Banner tone="err" live="assertive" icon={<Icon name="warning" size={18} />} title={notice.title}>
              {notice.detail}
              {notice.requestId !== undefined && <span> Request ID: {notice.requestId}</span>}
            </Banner>
          )}
          {view.rows.length === 0 ? (
            <EmptyState headingLevel={2} title="No login methods yet" action={addButton} />
          ) : (
            <DataTable columns={loginMethodColumns}>
              {view.rows.map((row) => (
                <LoginMethodRow
                  key={row.id}
                  row={row}
                  pluginName={nameOf(row.pluginId)}
                  busy={view.busyId === row.id}
                  onEdit={onEdit}
                  onToggle={onToggle}
                  onRemove={onRemove}
                />
              ))}
            </DataTable>
          )}
        </>
      )}
      {dialog && <LoginMethodDialog {...dialog} variant="dialog" />}
      {removeConfirm && (
        <Dialog
          open
          title={`Remove ${removeConfirm.row.name}?`}
          width={480}
          onClose={removeConfirm.busy ? noop : removeConfirm.onCancel}
          footer={
            <>
              <Button variant="ghost" disabled={removeConfirm.busy} onClick={removeConfirm.onCancel}>
                Cancel
              </Button>
              <Button
                variant="solid-danger"
                disabled={removeConfirm.busy}
                aria-busy={removeConfirm.busy}
                onClick={removeConfirm.onConfirm}
              >
                {removeConfirm.busy ? 'Removing…' : 'Remove'}
              </Button>
            </>
          }
        >
          <p className="muted">
            The button leaves the login page and the stored secret is deleted. People who signed in only with it cannot
            sign in by it again.
          </p>
        </Dialog>
      )}
    </main>
  );
}
