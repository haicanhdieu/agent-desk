import type { ConnectionDto, ProviderDto } from '@agentdesk/contracts';
import { ProviderId } from '@agentdesk/contracts';
import { ApiError } from '@agentdesk/contracts/client';
import { useQuery } from '@tanstack/react-query';
import { createFileRoute, Outlet, useChildMatches, useNavigate } from '@tanstack/react-router';
import { useEffect, useRef, useState } from 'react';
import { z } from 'zod';
import { ConnectDialog, type ConnectStart } from '@/components/ConnectDialog';
import { Banner, Icon, useToast } from '@/ds';
import { requirePermission, useCan } from '@/features/access/guards';
import { connectFieldErrors, fieldErrorsFromProblem } from '@/features/connections/connect.form';
import { useConnectForm, useReconnect, useStartConnect } from '@/features/connections/mutations';
import { connectionsQuery, providersQuery } from '@/features/connections/queries';
import { OrgConnections, type OrgConnectionsProps } from '@/screens/OrgConnections';

/** What the provider's redirect leaves in the address: `connected` or `connectError`, each a provider id. */
const ConnectionsSearch = z.object({
  connected: ProviderId.optional().catch(undefined),
  connectError: ProviderId.optional().catch(undefined),
});

export const Route = createFileRoute('/o/$org/settings/connections')({
  staticData: { chrome: { mode: 'standard', scope: 'org', item: 'connections', crumb: 'Connections' } },
  // Read rights are checked before the page loads; the page keeps its own no-access state as a second line.
  beforeLoad: ({ context: { queryClient }, params }) => requirePermission(queryClient, params.org, 'connection:read'),
  validateSearch: ConnectionsSearch,
  component: ConnectionsLayout,
});

const isForbidden = (e: unknown) => e instanceof ApiError && e.status === 403;
const requestIdOf = (e: unknown) => (e instanceof ApiError ? (e.requestId ?? null) : null);

interface DialogTarget {
  provider: ProviderDto;
  /** Set when the dialog reconnects this connection instead of making a new one. */
  connection?: ConnectionDto;
}

/** A connection's own page (Provider users) is a child of this route: it takes the place of the list. */
function ConnectionsLayout() {
  const nested = useChildMatches({ select: (matches) => matches.length > 0 });
  return nested ? <Outlet /> : <ConnectionsRoute />;
}

function ConnectionsRoute() {
  const { org } = Route.useParams();
  const navigate = useNavigate();
  const canMap = useCan(org, 'connection-user-mapping:read');
  const search = Route.useSearch();
  const toast = useToast();
  const canConnect = useCan(org, 'connection:create');
  const providers = useQuery(providersQuery(org));
  const connections = useQuery(connectionsQuery(org));
  const connectForm = useConnectForm(org);
  const startConnect = useStartConnect(org);
  const reconnect = useReconnect(org);
  const [target, setTarget] = useState<DialogTarget | null>(null);
  const [fieldErrors, setFieldErrors] = useState<Record<string, string>>({});
  const [formError, setFormError] = useState<{ requestId: string | null } | null>(null);

  const failed = [providers, connections].find((q) => q.isError);
  const ready = providers.data !== undefined && connections.data !== undefined;

  // Back from the provider: the heading takes focus once the page is there, and the banner says what happened.
  const returned = search.connected ?? search.connectError;
  const focused = useRef(false);
  useEffect(() => {
    if (returned === undefined || !ready || focused.current) return;
    focused.current = true;
    document.querySelector<HTMLElement>('main h1')?.focus();
  }, [returned, ready]);
  const returnedName = providers.data?.find((p) => p.id === returned)?.displayName ?? returned;

  let state: OrgConnectionsProps['state'];
  // A 403 on either list is the no-access page, the same as the route guard's.
  if (isForbidden(failed?.error)) state = 'forbidden';
  else if (failed !== undefined) state = 'error';
  else state = ready ? 'ready' : 'loading';

  const close = () => {
    setTarget(null);
    setFieldErrors({});
    setFormError(null);
  };
  const open = (next: DialogTarget) => {
    setFieldErrors({});
    setFormError(null);
    setTarget(next);
  };
  const failure = (e: unknown) => {
    const fields = fieldErrorsFromProblem(e);
    setFieldErrors(fields);
    setFormError(Object.keys(fields).length > 0 ? null : { requestId: requestIdOf(e) });
  };
  const connected = (provider: ProviderDto) => {
    close();
    toast.show({ tone: 'ok', title: `Connected ${provider.displayName}.` });
  };

  const saving = connectForm.isPending || reconnect.isPending || startConnect.isPending || startConnect.isSuccess;

  const submit = (method: string, fields: Record<string, string>) => {
    if (target === null || saving) return;
    const { provider, connection } = target;
    const body = { method, fields };
    const errors = connectFieldErrors(provider, body);
    setFormError(null);
    setFieldErrors(errors);
    if (Object.keys(errors).length > 0) return;
    if (connection) {
      reconnect.mutate(
        { connectionId: connection.id, body },
        { onSuccess: () => connected(provider), onError: failure },
      );
    } else {
      connectForm.mutate({ provider: provider.id, body }, { onSuccess: () => connected(provider), onError: failure });
    }
  };

  const redirect = ({ method }: ConnectStart) => {
    if (target === null || saving) return;
    const { provider, connection } = target;
    setFormError(null);
    if (connection) {
      // A legacy connection can be repaired in place: the API answers `connected` instead of a redirect.
      reconnect.mutate(
        { connectionId: connection.id, body: { method } },
        {
          onSuccess: (res) => {
            if (res.kind === 'connected') connected(provider);
          },
          onError: failure,
        },
      );
    } else startConnect.mutate({ provider: provider.id, method }, { onError: failure });
  };

  const initialMethod =
    target?.connection?.method != null && target.provider.connect.some((m) => m.id === target.connection?.method?.id)
      ? target.connection.method.id
      : undefined;

  return (
    <>
      {returned !== undefined && ready && (
        <ReturnBanner failed={search.connectError !== undefined} name={returnedName ?? returned} />
      )}
      <OrgConnections
        state={state}
        providers={providers.data ?? []}
        connections={connections.data ?? []}
        canConnect={canConnect}
        requestId={requestIdOf(failed?.error) ?? undefined}
        onRetry={() => {
          if (providers.isError) void providers.refetch();
          if (connections.isError) void connections.refetch();
        }}
        onConnect={(provider) => open({ provider })}
        onReconnect={(connection) => {
          const provider = providers.data?.find((p) => p.id === connection.provider);
          if (provider) open({ provider, connection });
        }}
        onProviderUsers={
          canMap
            ? (connection) =>
                void navigate({
                  to: '/o/$org/settings/connections/$connection/people',
                  params: { org, connection: connection.id },
                })
            : undefined
        }
        connectingProviderId={startConnect.isPending || startConnect.isSuccess ? target?.provider.id : undefined}
        projectsHref={`/o/${encodeURIComponent(org)}/projects`}
      >
        {target !== null && (
          <ConnectDialog
            provider={target.provider}
            open
            saving={saving}
            fieldErrors={fieldErrors}
            formError={formError}
            onSubmit={submit}
            onStart={redirect}
            onClose={close}
            {...(initialMethod !== undefined && { initialMethod })}
          />
        )}
      </OrgConnections>
    </>
  );
}

function ReturnBanner({ failed, name }: { failed: boolean; name: string }) {
  return failed ? (
    <Banner tone="err" icon={<Icon name="warning" size={16} />} live="assertive" title={`Could not connect ${name}.`}>
      Try again, or pick another way to connect.
    </Banner>
  ) : (
    <Banner tone="ok" icon={<Icon name="check" size={16} />} live="polite" title={`Connected ${name}.`} />
  );
}
