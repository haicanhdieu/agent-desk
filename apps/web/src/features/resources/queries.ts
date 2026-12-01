import { queryOptions } from '@tanstack/react-query';
import type {
  OrgResourceAllocationsResponse,
  OrgResources,
  PlatformOrgAllocationRow,
  PlatformResourcePool,
} from '@agentdesk/contracts';
import { api } from '../api';

/**
 * The resource screens' query keys. Everything of the platform sits under `['platform', 'resources']` and everything of
 * an org under `['org', slug, 'resources']`, so one prefix invalidation reaches the figures and the tables.
 */
export const resourcesKeys = {
  platform: () => ['platform', 'resources'] as const,
  platformAllocations: () => ['platform', 'resources', 'allocations'] as const,
  platformPool: () => ['platform', 'resources', 'pool'] as const,
  org: (org: string) => ['org', org, 'resources'] as const,
  orgAllocations: (org: string) => ['org', org, 'resources', 'allocations'] as const,
};

/** The API pages the allocation list at 100. */
const PAGE_SIZE = 100;
/** A stop for the page loop if the API's `total` never gets reached. */
const MAX_PAGES = 50;

/** Every org's limits and running figures (`GET /api/platform/resource-allocations`), read page by page until `total`. */
export const platformAllocationsQuery = () =>
  queryOptions({
    queryKey: resourcesKeys.platformAllocations(),
    queryFn: async (): Promise<PlatformOrgAllocationRow[]> => {
      const items: PlatformOrgAllocationRow[] = [];
      for (let page = 1; page <= MAX_PAGES; page++) {
        const res = await api.resources.platformResourceAllocationsList({ query: { page, pageSize: PAGE_SIZE } });
        items.push(...res.items);
        if (res.items.length === 0 || items.length >= res.total) break;
      }
      return items;
    },
  });

/** The platform pool (`GET /api/platform/resource-pool`): the env total and what the orgs are guaranteed. */
export const platformPoolQuery = () =>
  queryOptions({
    queryKey: resourcesKeys.platformPool(),
    queryFn: (): Promise<PlatformResourcePool> => api.resources.platformResourcePool(),
  });

/** One org's figures (`GET /api/orgs/:orgId/resources`). Run status events invalidate it. */
export const orgResourcesQuery = (org: string, orgId: string) =>
  queryOptions({
    queryKey: resourcesKeys.org(org),
    queryFn: (): Promise<OrgResources> => api.resources.orgResources({ params: { orgId } }),
  });

/** The limits and running figures of every project of an org (`GET /api/orgs/:orgId/resource-allocations`). */
export const orgAllocationsQuery = (org: string, orgId: string) =>
  queryOptions({
    queryKey: resourcesKeys.orgAllocations(org),
    queryFn: (): Promise<OrgResourceAllocationsResponse> =>
      api.resources.orgResourceAllocationsList({ params: { orgId } }),
  });
