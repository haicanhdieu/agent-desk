import { infiniteQueryOptions, keepPreviousData, queryOptions } from '@tanstack/react-query';
import { api } from '../api';
import { membersListKey } from '../members/queries';

export const MEMBER_PICKER_PAGE_SIZE = 20;

const connectionKey = (org: string, connectionId: string) => ['org', org, 'connections', connectionId] as const;

export const userMappingsKey = (org: string, connectionId: string) =>
  [...connectionKey(org, connectionId), 'user-mappings'] as const;

/** One page of a connection's mappings. Another page of the same connection keeps the old rows on screen while it loads. */
export const userMappingsQuery = (org: string, connectionId: string, q: { page: number; pageSize: number }) =>
  queryOptions({
    queryKey: [...userMappingsKey(org, connectionId), q.page, q.pageSize] as const,
    queryFn: () => api.connections.userMappingsList({ params: { connectionId }, query: q }),
    placeholderData: (previous, previousQuery) =>
      previousQuery?.queryKey[3] === connectionId ? keepPreviousData(previous) : undefined,
  });

/** The connection's own directory of people, server-searched (at most 50). Short lived: it is the provider's view. */
export const providerUsersQuery = (org: string, connectionId: string, search: string) =>
  queryOptions({
    queryKey: [...connectionKey(org, connectionId), 'provider-users', search] as const,
    queryFn: () => api.connections.providerUsers({ params: { connectionId }, query: search === '' ? {} : { search } }),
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
