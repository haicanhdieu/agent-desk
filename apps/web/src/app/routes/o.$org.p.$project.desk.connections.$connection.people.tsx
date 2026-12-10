import {
  PROVIDER_REAUTH_REQUIRED_PROBLEM_TYPE,
  type CreateUserMappingRequest,
  type UserMappingDto,
} from '@agentdesk/contracts';
import { ApiError } from '@agentdesk/contracts/client';
import { useInfiniteQuery, useQuery, useQueryClient, useSuspenseQuery } from '@tanstack/react-query';
import { createFileRoute, useNavigate } from '@tanstack/react-router';
import { useEffect, useState } from 'react';
import {
  pageOfSearch,
  pageToSearch,
  useClampToLastPage,
  usePageSize,
  usePaginationProps,
  PageSearch,
} from '@/app/pagination';
import {
  AddMappingDialog,
  type AddMappingDialogProps,
  type PickerOption,
  type ProviderUserMappingRowView,
} from '@/components';
import type { ProviderUserOption } from '@/components/ProviderUserPicker';
import { useToast } from '@/ds';
import { requireProjectPermission, useCan } from '@/features/access/guards';
import { orgsQuery } from '@/features/auth/session';
import { projectConnectionsKey, projectConnectionsQuery, providersQuery } from '@/features/connections/queries';
import { useCreateUserMapping, useRemoveUserMapping } from '@/features/connections/userMappings.mutations';
import {
  mappingMembersQuery,
  providerUsersQuery,
  userMappingsQuery,
} from '@/features/connections/userMappings.queries';
import { PICKER_DEBOUNCE_MS } from '@/features/projectMembers/picker';
import type { MemberPickerState } from '@/mocks/types';
import { ProviderUsers, type ProviderUsersProps } from '@/screens/ProviderUsers';

export const Route = createFileRoute('/o/$org/p/$project/desk/connections/$connection/people')({
  staticData: { chrome: { mode: 'standard', scope: 'project', item: 'connections', crumb: 'Provider users' } },
  // Mappings need `connection-user-mapping:read` on this project; the page keeps its own no-access state as a second
  // line.
  beforeLoad: ({ context: { queryClient }, params }) =>
    requireProjectPermission(queryClient, params.org, 'connection-user-mapping:read', params.project),
  validateSearch: PageSearch,
  component: ProviderUsersPage,
});

const isStatus = (e: unknown, status: number) => e instanceof ApiError && e.status === status;
/** 409 `provider-reauthorization-required`: the provider refuses the connection until a person connects it again. */
const isReauth = (e: unknown) =>
  e instanceof ApiError &&
  e.status === 409 &&
  (e.type === PROVIDER_REAUTH_REQUIRED_PROBLEM_TYPE || e.type.endsWith(`:${PROVIDER_REAUTH_REQUIRED_PROBLEM_TYPE}`));
const requestIdOf = (e: unknown): string | undefined => (e instanceof ApiError ? e.requestId : undefined);
const codeOf = (e: ApiError): string | undefined => e.errors?.[0]?.detail;

/** The text after the typing has paused for a moment. */
function useDebounced(value: string): string {
  const [debounced, setDebounced] = useState(value);
  useEffect(() => {
    const timer = setTimeout(() => setDebounced(value), PICKER_DEBOUNCE_MS);
    return () => clearTimeout(timer);
  }, [value]);
  return debounced;
}

function ProviderUsersPage() {
  const { org, project, connection } = Route.useParams();
  const { data: orgs } = useSuspenseQuery(orgsQuery);
  const orgId = orgs.find((o) => o.slug === org)?.id;
  // Everything the page holds (an open dialog, a row being removed, cached placeholders) belongs to one org, one project
  // and one connection: a new one gets a fresh page.
  return (
    <ProviderUsersContent
      key={`${org}/${orgId ?? ''}/${project}/${connection}`}
      org={org}
      orgId={orgId}
      projectId={project}
      connection={connection}
    />
  );
}

interface ContentProps {
  org: string;
  orgId: string | undefined;
  projectId: string;
  connection: string;
}

function ProviderUsersContent({ org, orgId, projectId, connection }: ContentProps) {
  const search = Route.useSearch();
  const page = pageOfSearch(search);
  const navigate = useNavigate({ from: Route.fullPath });
  const [pageSize] = usePageSize();
  const { data: orgs } = useSuspenseQuery(orgsQuery);
  const orgName = orgs.find((o) => o.slug === org)?.name ?? org;
  const toast = useToast();
  const queryClient = useQueryClient();

  const target = { projectId };
  const canRead = useCan(org, 'connection-user-mapping:read', target);
  const canCreate = useCan(org, 'connection-user-mapping:create', target);
  const canDelete = useCan(org, 'connection-user-mapping:delete', target);

  const providers = useQuery({ ...providersQuery(org), enabled: canRead });
  const connections = useQuery({ ...projectConnectionsQuery(org, projectId), enabled: canRead });
  const list = useQuery({
    ...userMappingsQuery(org, projectId, connection, { page, pageSize }),
    enabled: canRead,
  });
  const remove = useRemoveUserMapping(org, projectId, connection);

  const [adding, setAdding] = useState(false);
  const [removing, setRemoving] = useState<ProviderUserMappingRowView | null>(null);
  const [removeError, setRemoveError] = useState<{ requestId?: string } | null>(null);
  // A save refused with 403: the rights were lost since the page opened.
  const [refused, setRefused] = useState(false);

  const go = (p: number, replace = false) =>
    void navigate({ search: (prev) => ({ ...prev, page: pageToSearch(p) }), replace });
  const data = list.data;
  useClampToLastPage(page, data?.pageSize ?? pageSize, data?.total ?? 0, (p) => go(p, true));
  const pagination = usePaginationProps({
    page: data?.page ?? page,
    pageSize: data?.pageSize ?? pageSize,
    total: data?.total ?? 0,
    busy: list.isPlaceholderData,
    go,
  });

  const found = connections.data?.find((c) => c.id === connection);
  const provider = providers.data?.find((p) => p.id === found?.provider);
  const failed = [list, connections, providers].find((q) => q.isError);

  let state: ProviderUsersProps['state'];
  if (!canRead || refused || isStatus(failed?.error, 403)) state = 'forbidden';
  else if (failed !== undefined || (connections.data !== undefined && found === undefined)) state = 'error';
  else if (data === undefined || connections.data === undefined || providers.data === undefined) state = 'loading';
  else if (found?.health !== 'working') state = 'notWorking';
  else state = 'ready';

  const providerView = { kind: found?.provider ?? '', name: provider?.displayName ?? found?.provider ?? '' };
  const rows: ProviderUserMappingRowView[] = (data?.items ?? []).map((m) => ({
    id: m.id,
    providerUserId: m.providerUserId,
    login: m.label,
    userName: m.user.name,
    userEmail: m.user.handle,
  }));
  const failure = failed?.error;
  const failureId = requestIdOf(failure);
  const connectionsHref = `/o/${encodeURIComponent(org)}/p/${encodeURIComponent(projectId)}/desk/connections`;

  const onConfirmRemove = async () => {
    if (removing === null || remove.isPending) return;
    try {
      await remove.mutateAsync({ mappingId: removing.id });
      toast.show({ tone: 'ok', title: `Removed the mapping for @${removing.login}.` });
      setRemoving(null);
      setRemoveError(null);
    } catch (e) {
      // The row is already gone: nothing to remove, and the list (read again by the mutation) shows what is true.
      if (isStatus(e, 404)) {
        setRemoving(null);
        setRemoveError(null);
      } else if (isStatus(e, 403)) {
        setRemoving(null);
        setRefused(true);
      } else {
        const requestId = requestIdOf(e);
        setRemoveError(requestId === undefined ? {} : { requestId });
      }
    }
  };

  return (
    <ProviderUsers
      state={state}
      provider={providerView}
      org={orgName}
      mappings={rows}
      {...(data !== undefined && data.total > data.pageSize && { page: pagination })}
      canCreate={canCreate}
      canDelete={canDelete}
      busyMappingId={remove.isPending ? (remove.variables?.mappingId ?? null) : null}
      {...(failureId !== undefined && { requestId: failureId })}
      connectionsHref={connectionsHref}
      projectsHref={`/o/${encodeURIComponent(org)}/projects`}
      onAdd={() => setAdding(true)}
      onRemove={(row) => {
        setRemoveError(null);
        setRemoving(row);
      }}
      onRetry={() => {
        for (const q of [list, connections, providers]) if (q.isError) void q.refetch();
        void queryClient.invalidateQueries({ queryKey: [...projectConnectionsKey(org, projectId), connection] });
      }}
      {...(removing !== null && {
        removeConfirm: {
          login: removing.login,
          busy: remove.isPending,
          ...(removeError !== null && { error: removeError }),
          onConfirm: () => void onConfirmRemove(),
          onCancel: () => {
            if (!remove.isPending) setRemoving(null);
          },
        },
      })}
    >
      {adding && orgId !== undefined && state === 'ready' && (
        <AddMapping
          org={org}
          orgId={orgId}
          projectId={projectId}
          connectionsHref={connectionsHref}
          orgName={orgName}
          connection={connection}
          provider={providerView.name}
          existing={data?.items ?? []}
          onSaved={(created) => {
            setAdding(false);
            toast.show({ tone: 'ok', title: `Mapped @${created.label} to ${created.user.name}.` });
          }}
          onGone={() => {
            setAdding(false);
            void queryClient.invalidateQueries({ queryKey: projectConnectionsKey(org, projectId) });
          }}
          onRefused={() => {
            setAdding(false);
            setRefused(true);
          }}
          onCancel={() => setAdding(false)}
        />
      )}
    </ProviderUsers>
  );
}

interface AddMappingProps {
  org: string;
  orgId: string;
  projectId: string;
  /** The project's Connections page: where a connection that needs the provider's approval again is fixed. */
  connectionsHref: string;
  orgName: string;
  connection: string;
  provider: string;
  /** The mappings on screen: they name the person an `already_mapped` answer is about. */
  existing: UserMappingDto[];
  onSaved: (created: UserMappingDto) => void;
  /** The connection is gone (404). */
  onGone: () => void;
  /** The rights were lost (403). */
  onRefused: () => void;
  onCancel: () => void;
}

const optionOf = (u: { providerUserId: string; login: string; displayName: string }): ProviderUserOption => ({
  providerUserId: u.providerUserId,
  login: u.login,
  displayName: u.displayName,
});

/** The Add mapping dialog with its data. Mounted per open, so every open starts empty and stops its reads on close. */
function AddMapping({
  org,
  orgId,
  projectId,
  connectionsHref,
  orgName,
  connection,
  provider,
  existing,
  onSaved,
  onGone,
  onRefused,
  onCancel,
}: AddMappingProps) {
  const queryClient = useQueryClient();
  const create = useCreateUserMapping(org, projectId, connection);

  // Step 1: the provider user, from the connection's directory or typed.
  const [providerText, setProviderText] = useState('');
  const providerSearch = useDebounced(providerText.trim());
  const [providerPicked, setProviderPicked] = useState<ProviderUserOption | null>(null);
  const [typedActive, setTypedActive] = useState(false);
  const [typedValue, setTypedValue] = useState('');
  const [lookingUp, setLookingUp] = useState(false);
  const directory = useQuery({
    ...providerUsersQuery(org, projectId, connection, providerSearch),
    enabled: !typedActive,
  });

  // Step 2: the org member.
  const [memberText, setMemberText] = useState('');
  const memberSearch = useDebounced(memberText.trim());
  const [memberPicked, setMemberPicked] = useState<PickerOption | null>(null);
  const members = useInfiniteQuery(mappingMembersQuery(org, orgId, memberSearch));

  const [errors, setErrors] = useState<AddMappingDialogProps['errors']>({});
  const [formError, setFormError] = useState<{ requestId?: string } | null>(null);
  const [savedRefusal, setSavedRefusal] = useState(false);

  const reauth = savedRefusal || (directory.isError && isReauth(directory.error));
  const catching = (text: string, debounced: string) => text.trim() !== debounced;

  const providerState: MemberPickerState = reauth
    ? { kind: 'idle' }
    : directory.isError && directory.data === undefined
      ? { kind: 'error', onRetry: () => void directory.refetch() }
      : directory.isPending
        ? { kind: 'loading' }
        : directory.isPlaceholderData || catching(providerText, providerSearch)
          ? { kind: 'searching' }
          : { kind: 'idle' };

  const retryMembers = () => void (members.isFetchNextPageError ? members.fetchNextPage() : members.refetch());
  const memberState: MemberPickerState =
    members.isError && members.data === undefined
      ? { kind: 'error', onRetry: retryMembers }
      : members.isPending
        ? { kind: 'loading' }
        : members.isFetchNextPageError
          ? { kind: 'loadMoreError', onRetry: retryMembers }
          : members.isFetchingNextPage
            ? { kind: 'loadingMore' }
            : members.isPlaceholderData || catching(memberText, memberSearch)
              ? { kind: 'searching' }
              : { kind: 'idle' };

  const fieldError = (field: 'providerUser' | 'user', text: string) =>
    setErrors((prev) => ({ ...prev, [field]: text }));
  const clear = (field: 'providerUser' | 'user') =>
    setErrors((prev) =>
      field === 'user'
        ? prev.providerUser === undefined
          ? {}
          : { providerUser: prev.providerUser }
        : prev.user === undefined
          ? {}
          : { user: prev.user },
    );
  const notFound = `No ${provider} user with that login or id.`;

  /** Typed login or id: found in the connection's directory it becomes the picked user; the save settles the rest. */
  const lookUp = async () => {
    const wanted = typedValue.trim();
    if (wanted === '' || lookingUp) return;
    setLookingUp(true);
    clear('providerUser');
    try {
      const result = await queryClient.fetchQuery(providerUsersQuery(org, projectId, connection, wanted));
      const lower = wanted.toLowerCase();
      const hit = result.items.find((u) => u.providerUserId === wanted || u.login.toLowerCase() === lower);
      // A value the directory search cannot find may still be an id (the search is by text): the typed value
      // stands, and the save asks the provider.
      setProviderPicked(
        hit === undefined ? { providerUserId: wanted, login: wanted, displayName: wanted } : optionOf(hit),
      );
      setTypedActive(false);
      if (hit !== undefined) setProviderText('');
    } catch (e) {
      if (isReauth(e)) setSavedRefusal(true);
      else {
        // The directory cannot be read: the typed value stands, and the save asks the provider.
        setProviderPicked({ providerUserId: wanted, login: wanted, displayName: wanted });
        setTypedActive(false);
      }
    } finally {
      setLookingUp(false);
    }
  };

  const submit = async () => {
    if (create.isPending) return;
    const providerUserId = typedActive ? typedValue.trim() : providerPicked?.providerUserId;
    if (providerUserId === undefined || memberPicked === null) return;
    const body: CreateUserMappingRequest = { providerUserId, userId: memberPicked.userId };
    setErrors({});
    setFormError(null);
    try {
      onSaved(await create.mutateAsync(body));
    } catch (e) {
      if (!(e instanceof ApiError)) {
        setFormError({});
      } else if (isReauth(e)) {
        setSavedRefusal(true);
      } else if (e.status === 404) {
        onGone();
      } else if (e.status === 403) {
        onRefused();
      } else if (e.status === 422 || e.status === 409) {
        const code = codeOf(e);
        if (code === 'user_not_member') fieldError('user', 'That person is not a member of this organization.');
        else if (code === 'provider_user_unmappable') {
          fieldError(
            'providerUser',
            'This account cannot be mapped. Bots, app accounts and deleted users have no usable id.',
          );
        } else if (code === 'provider_user_not_found') fieldError('providerUser', notFound);
        else if (code === 'already_mapped') {
          const who = existing.find((m) => m.providerUserId === providerUserId)?.user.name;
          fieldError(
            'providerUser',
            who === undefined
              ? `That ${provider} user is already mapped.`
              : `That ${provider} user is already mapped to ${who}.`,
          );
        } else setFormError(e.requestId === undefined ? {} : { requestId: e.requestId });
      } else {
        setFormError(e.requestId === undefined ? {} : { requestId: e.requestId });
      }
    }
  };

  const memberOptions: PickerOption[] = (members.data?.pages ?? []).flatMap((p) =>
    p.items.map((m) => ({ userId: m.userId, name: m.name, handle: m.handle })),
  );

  return (
    <AddMappingDialog
      provider={provider}
      orgName={orgName}
      providerUsers={{
        query: providerText,
        onQueryChange: (q) => {
          // Editing the field after a pick leaves nobody picked: the field must match what is submitted.
          if (providerPicked) setProviderPicked(null);
          clear('providerUser');
          setProviderText(q);
        },
        options: reauth ? [] : (directory.data?.items ?? []).map(optionOf),
        state: providerState,
        picked: providerPicked,
        onPick: (o) => {
          setProviderPicked(o);
          setProviderText('');
          clear('providerUser');
        },
      }}
      members={{
        query: memberText,
        onQueryChange: (q) => {
          if (memberPicked) setMemberPicked(null);
          clear('user');
          setMemberText(q);
        },
        options: memberOptions,
        total: members.data?.pages[0]?.total ?? 0,
        hasMore: members.hasNextPage,
        state: memberState,
        picked: memberPicked,
        onPick: (o) => {
          setMemberPicked(o);
          setMemberText('');
          clear('user');
        },
        onLoadMore: () => void members.fetchNextPage(),
      }}
      typed={{
        allowed: true,
        active: typedActive,
        value: typedValue,
        lookingUp,
        onChange: (v) => {
          setTypedValue(v);
          clear('providerUser');
        },
        onActiveChange: (active) => {
          setTypedActive(active);
          clear('providerUser');
          if (active) setProviderPicked(null);
        },
        onLookUp: () => void lookUp(),
      }}
      reauthorization={reauth ? { connectionsHref } : null}
      errors={errors}
      {...(formError !== null && { formError })}
      saving={create.isPending}
      onSubmit={() => void submit()}
      onCancel={onCancel}
    />
  );
}
