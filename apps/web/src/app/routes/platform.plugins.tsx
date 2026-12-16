import { useState } from 'react';
import { ApiError } from '@agentdesk/contracts/client';
import { createFileRoute } from '@tanstack/react-router';
import { usePlatformPlugins, useSetPlatformPlugin } from '@/features/platform/plugins';
import type { PluginSettingView } from '@/mocks/pluginFixtures';
import { PlatformPlugins, type PlatformPluginsProps } from '@/screens/PlatformPlugins';

// Who may open the platform area. The shell has already refused anyone who is not a platform admin; a 403 from the
// list (rights lost since) shows the same forbidden state. UI only: the API is the authority.
export const Route = createFileRoute('/platform/plugins')({
  staticData: { chrome: { mode: 'standard', scope: 'platform', item: 'platformPlugins' } },
  component: PlatformPluginsPage,
});

type Notice = NonNullable<PlatformPluginsProps['notice']>;

// The banner names the failed write ("Could not disable Codex"); the request id sits under it.
const noticeOf = (e: unknown, row: PluginSettingView, enabled: boolean): Notice => ({
  title: `Could not ${enabled ? 'enable' : 'disable'} ${row.displayName}`,
  ...(e instanceof ApiError && e.requestId !== undefined && { requestId: e.requestId }),
});

function PlatformPluginsPage() {
  const list = usePlatformPlugins();
  const set = useSetPlatformPlugin();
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

  let view: PlatformPluginsProps['view'];
  if (list.error instanceof ApiError && list.error.status === 403) {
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
    <PlatformPlugins
      view={view}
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
