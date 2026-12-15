import { Button, Skeleton } from '@/ds';
import { PageHeader } from '@/components/PageHeader';
import { RouteLoadError } from '@/components/RouteStates';
import { PluginManagement, type PluginManagementProps } from '../components/PluginManagement';
import type { PluginSettingView } from '../mocks/pluginFixtures';
import styles from '@/screens/Screens.module.css';

export type OrgPluginsView =
  | { kind: 'loading' }
  | { kind: 'error'; title: string; requestId?: string; onRetry: () => void }
  | { kind: 'forbidden' }
  | { kind: 'ready'; rows: PluginSettingView[] };

export interface OrgPluginsProps extends Pick<
  PluginManagementProps,
  'busyId' | 'notice' | 'disableConfirm' | 'onToggle'
> {
  view: OrgPluginsView;
  /** The viewer holds plugin-setting:read but not plugin-setting:update: the switches are disabled. */
  readOnly?: boolean;
}

/** The organization Plugins page: which of the platform's plugins this organization's projects can use. */
export function OrgPlugins({ view, readOnly, ...body }: OrgPluginsProps) {
  if (view.kind === 'forbidden') {
    return (
      <main id="main" className={styles.emptyNotice}>
        <div className={styles.emptyNoticeCol}>
          <h1>You don&apos;t have access</h1>
          <p className="muted">This page is for organization admins.</p>
          <Button href="/projects">Go to projects</Button>
        </div>
      </main>
    );
  }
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
          <PageHeader title="Plugins" />
          <PluginManagement scope="org" readOnly={readOnly} rows={view.rows} {...body} />
        </>
      )}
    </main>
  );
}
