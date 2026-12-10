import { infiniteQueryOptions, keepPreviousData, queryOptions } from '@tanstack/react-query';
import { api } from '../api';
import { membersListKey } from '../members/queries';
import { projectConnectionsKey } from './queries';

export const MEMBER_PICKER_PAGE_SIZE = 20;

const connectionKey = (org: string, projectId: string, connectionId: string) =>
  [...projectConnectionsKey(org, projectId), connectionId] as const;

export const userMappingsKey = (org: string, projectId: string, connectionId: string) =>
  [...connectionKey(org, projectId, connectionId), 'user-mappings'] as const;

/** One page of a connection's mappings. Another page of the same connection keeps the old rows on screen while it loads. */
export const userMappingsQuery = (
  org: string,
  projectId: string,
  connectionId: string,
  q: { page: number; pageSize: number },
) =>
  queryOptions({
    queryKey: [...userMappingsKey(org, projectId, connectionId), q.page, q.pageSize] as const,
    queryFn: () => api.projectConnections.userMappingsList({ params: { projectId, connectionId }, query: q }),
    // The previous page stays on screen while the next one loads, but never another connection's rows.
    placeholderData: (previous, previousQuery) =>
      previousQuery?.queryKey[4] === connectionId ? keepPreviousData(previous) : undefined,
  });

/** The connection's own directory of people, server-searched (at most 50). Short lived: it is the provider's view. */
export const providerUsersQuery = (org: string, projectId: string, connectionId: string, search: string) =>
  queryOptions({
    queryKey: [...connectionKey(org, projectId, connectionId), 'provider-users', search] as const,
    queryFn: () =>
      api.projectConnections.providerUsers({
        params: { projectId, connectionId },
        query: search === '' ? {} : { search },
      }),
    gcTime: 30_000,
    staleTime: 10_000,
    retry: false,
    // The previous search stays on screen (state "searching") while the next one loads.
    placeholderData: keepPreviousData,
  });

/** The Add mapping dialog's second step: the org's members, searched by `q` (pass it trimmed), a page at a time. */
export const mappingMembersQuery = (org: string, orgId: string, q: string) =>
  infiniteQueryOptions({
    queryKey: [...membersListKey(org), 'infinite', { forMapping: true, q }] as const,
    queryFn: ({ pageParam }) =>
      api.members.list({
        params: { orgId },
        query: { ...(q !== '' && { q }), page: pageParam, pageSize: MEMBER_PICKER_PAGE_SIZE },
      }),
    initialPageParam: 1,
    getNextPageParam: (last, all) => (all.length * last.pageSize < last.total ? all.length + 1 : undefined),
    placeholderData: keepPreviousData,
    staleTime: 30_000,
  });
