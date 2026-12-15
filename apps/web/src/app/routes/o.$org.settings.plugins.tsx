import { useState } from 'react';
import { useSuspenseQuery } from '@tanstack/react-query';
import { can } from '@agentdesk/contracts';
import { ApiError } from '@agentdesk/contracts/client';
import { createFileRoute } from '@tanstack/react-router';
import { orgAccessQuery, toAccess } from '@/features/access/queries';
import { orgsQuery } from '@/features/auth/session';
import { useOrgPlugins, useSetOrgPlugin } from '@/features/orgSettings/plugins';
import type { PluginSettingView } from '@/mocks/pluginFixtures';
import { OrgPlugins, type OrgPluginsProps } from '@/screens/OrgPlugins';

export const Route = createFileRoute('/o/$org/settings/plugins')({
  staticData: { chrome: { mode: 'standard', scope: 'org', item: 'plugins', crumb: 'Plugins' } },
  // No route guard: the page shows its own forbidden view without `plugin-setting:read` at org level (a project grant
  // never gives it); switching needs `:update`.
  component: PluginsPage,
});

type Notice = NonNullable<OrgPluginsProps['notice']>;

// The banner names the failed write ("Could not enable OpenCode"); the request id sits under it.
const noticeOf = (e: unknown, row: PluginSettingView, enabled: boolean): Notice => ({
  title: `Could not ${enabled ? 'enable' : 'disable'} ${row.displayName}`,
  ...(e instanceof ApiError && e.requestId !== undefined && { requestId: e.requestId }),
});

function PluginsPage() {
  const { org } = Route.useParams();
  const { data: orgs } = useSuspenseQuery(orgsQuery);
  const orgId = orgs.find((o) => o.slug === org)?.id ?? '';
  // Keyed on the org: nothing of the previous org's page survives a switch.
  return <PluginsContent key={org} org={org} orgId={orgId} />;
}

function PluginsContent({ org, orgId }: { org: string; orgId: string }) {
  const { data: accessDto } = useSuspenseQuery(orgAccessQuery(org));
  const access = toAccess(accessDto);
  const list = useOrgPlugins(orgId);
  const set = useSetOrgPlugin(orgId);
  const [disabling, setDisabling] = useState<PluginSettingView | null>(null);
  const [notice, setNotice] = useState<Notice | undefined>();

  const write = async (row: PluginSettingView, enabled: boolean) => {
    if (set.isPending) return;
    setNotice(undefined);
    try {
      await set.mutateAsync({ id: row.id, enabled });
    } catch (e) {
      setNotice(noticeOf(e, row, enabled));
    }
    setDisabling(null);
  };

  let view: OrgPluginsProps['view'];
  if (!can(access, 'plugin-setting:read') || (list.error instanceof ApiError && list.error.status === 403)) {
    view = { kind: 'forbidden' };
  } else if (list.isError) {
    view = {
      kind: 'error',
      title: list.error instanceof ApiError ? list.error.title : 'Something went wrong',
      ...(list.error instanceof ApiError && list.error.requestId !== undefined && { requestId: list.error.requestId }),
      onRetry: () => void list.refetch(),
    };
  } else if (list.data === undefined) {
    view = { kind: 'loading' };
  } else {
    view = { kind: 'ready', rows: list.data };
  }

  return (
    <OrgPlugins
      view={view}
      readOnly={!can(access, 'plugin-setting:update')}
      {...(set.isPending && { busyId: set.variables.id })}
      {...(notice && { notice })}
      onToggle={(row) => {
        if (row.enabled) {
          setNotice(undefined);
          setDisabling(row);
        } else {
          void write(row, true);
        }
      }}
      {...(disabling && {
        disableConfirm: {
          row: disabling,
          busy: set.isPending,
          onConfirm: () => void write(disabling, false),
          onCancel: () => {
            if (!set.isPending) setDisabling(null);
          },
        },
      })}
    />
  );
}
