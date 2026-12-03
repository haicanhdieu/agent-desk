import type { HttpHandler } from 'msw';
import {
  pageWindow,
  type OrgResourceAllocationsResponse,
  type PageQuery,
  type PlatformOrgAllocationRow,
  type PlatformResourceAllocationsResponse,
  type ProjectAllocationRow,
  type PutOrgResourceAllocationsRequest,
  type PutPlatformResourceAllocationsRequest,
} from '@agentdesk/contracts';
import {
  orgResourceFixtures,
  platformAllocationFixtures,
  projectAllocationFixtures,
  projectResourceFixtures,
  resourcePoolFixtures,
} from '../dto/resources';
import { mockDb } from './db';
import { jsonResponse, problemResponse, Problem, notFound, routeHandler, type RouteKey } from './http';

// The resource allocation mock: the default answers of the seven `resources.*` routes (kept in memory, so a save shows
// after a reload until the store resets) and the named scenarios the stories, tests and mocked e2e specs switch to.

export const RESOURCES_SCENARIOS = [
  'resourcesLoading',
  'resourcesEmpty',
  'resourcesError',
  'resourcesReadOnly',
  'resourcesForbidden',
  'resourcesUnsetTotal',
  'resourcesOverAllocated',
  'resourcesNullReserved',
] as const;

export type ResourcesScenario = (typeof RESOURCES_SCENARIOS)[number];

export function parseResourcesScenario(raw: string | null): ResourcesScenario | undefined {
  return RESOURCES_SCENARIOS.find((s) => s === raw);
}

let platformRows: PlatformOrgAllocationRow[] = structuredClone(platformAllocationFixtures.rows);
let projectRows: ProjectAllocationRow[] = structuredClone(projectAllocationFixtures.rows);

mockDb.onReset(() => {
  platformRows = structuredClone(platformAllocationFixtures.rows);
  projectRows = structuredClone(projectAllocationFixtures.rows);
});

type Limits = PlatformOrgAllocationRow['limits'];

const conflictProblem = (code: string, title: string) => new Problem({ status: 409, title, type: code });

/** The API's checks that need no other row: a Maximum is never below its Guaranteed. */
function checkLimits(limits: Limits): void {
  if (limits.cpu.maximum < limits.cpu.guaranteed || limits.memory.maximum < limits.memory.guaranteed) {
    throw conflictProblem('maximum_below_guaranteed', 'Guaranteed is larger than Maximum');
  }
}

export function listPlatformAllocations(query: PageQuery): PlatformResourceAllocationsResponse {
  const { limit, offset } = pageWindow(query);
  return {
    items: structuredClone(platformRows.slice(offset, offset + limit)),
    page: query.page,
    pageSize: query.pageSize,
    total: platformRows.length,
  };
}

/** All or nothing, as the API: an unknown org is 404, a stale version or a bad pair is 409, and then nothing is saved. */
export function savePlatformAllocations(
  body: PutPlatformResourceAllocationsRequest,
): PlatformResourceAllocationsResponse {
  const targets = body.rows.map((entry) => {
    const row = platformRows.find((r) => r.orgId === entry.orgId);
    if (!row) throw notFound('Organization');
    return { row, entry };
  });
  for (const { row, entry } of targets) {
    if (row.version !== entry.version) throw conflictProblem('stale_version', 'Another admin changed these limits');
    checkLimits(entry.limits);
  }
  for (const { row, entry } of targets) {
    row.limits = structuredClone(entry.limits);
    row.version += 1;
  }
  return listPlatformAllocations({ page: 1, pageSize: Math.max(platformRows.length, 1) });
}

export function listProjectAllocations(): OrgResourceAllocationsResponse {
  return structuredClone(projectRows);
}

export function saveProjectAllocations(body: PutOrgResourceAllocationsRequest): OrgResourceAllocationsResponse {
  const targets = body.rows.map((entry) => {
    const row = projectRows.find((r) => r.projectId === entry.projectId);
    if (!row) throw notFound('Project');
    return { row, entry };
  });
  for (const { entry } of targets) checkLimits(entry.limits);
  for (const { row, entry } of targets) row.limits = structuredClone(entry.limits);
  return listProjectAllocations();
}

type Answer = () => unknown;

const READ_KEYS = [
  'resources.platformResourceAllocationsList',
  'resources.platformResourcePool',
  'resources.orgResources',
  'resources.orgResourceAllocationsList',
  'resources.projectResources',
] as const satisfies readonly RouteKey[];
const WRITE_KEYS = [
  'resources.platformResourceAllocationsUpdate',
  'resources.orgResourceAllocationsUpdate',
] as const satisfies readonly RouteKey[];

const answering = (key: RouteKey, answer: Answer) => routeHandler(key, async () => jsonResponse(answer()));
const refusing = (key: RouteKey, status: number, title: string, type: string) =>
  routeHandler(key, async () => problemResponse({ status, title, type }));
const forbidden = (key: RouteKey) => refusing(key, 403, 'Forbidden', 'forbidden');

const wholePage = (rows: PlatformOrgAllocationRow[]): PlatformResourceAllocationsResponse => ({
  items: rows,
  page: 1,
  pageSize: Math.max(rows.length, 1),
  total: rows.length,
});

/** The handlers a scenario puts in front of the defaults (register them with `server.use`). */
export function resourcesScenarioHandlers(name: ResourcesScenario): HttpHandler[] {
  switch (name) {
    case 'resourcesLoading':
      return READ_KEYS.map((key) => routeHandler(key, () => new Promise<Response>(() => undefined)));
    case 'resourcesEmpty':
      return [
        answering('resources.platformResourceAllocationsList', () => wholePage(platformAllocationFixtures.noLimits)),
        answering('resources.orgResources', () => orgResourceFixtures.empty),
        answering('resources.orgResourceAllocationsList', () => projectAllocationFixtures.noLimits),
        answering('resources.projectResources', () => projectResourceFixtures.empty),
      ];
    case 'resourcesError':
      return READ_KEYS.map((key) => refusing(key, 500, 'Internal server error', 'internal'));
    case 'resourcesReadOnly':
      return WRITE_KEYS.map(forbidden);
    case 'resourcesForbidden':
      return [...READ_KEYS, ...WRITE_KEYS].map(forbidden);
    case 'resourcesUnsetTotal':
      return [
        answering('resources.platformResourcePool', () => resourcePoolFixtures.unset),
        answering('resources.orgResources', () => orgResourceFixtures.platformUnset),
        answering('resources.projectResources', () => projectResourceFixtures.platformUnset),
      ];
    case 'resourcesOverAllocated':
      return [answering('resources.platformResourcePool', () => resourcePoolFixtures.overAllocated)];
    case 'resourcesNullReserved':
      return [
        answering('resources.platformResourceAllocationsList', () =>
          wholePage(platformAllocationFixtures.nullReserved),
        ),
        answering('resources.orgResources', () => orgResourceFixtures.nullReserved),
        answering('resources.orgResourceAllocationsList', () => projectAllocationFixtures.nullReserved),
        answering('resources.projectResources', () => projectResourceFixtures.nullReserved),
      ];
  }
}
