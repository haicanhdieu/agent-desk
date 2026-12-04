import type {
  OrgResources,
  PlatformOrgAllocationRow,
  PlatformResourcePool,
  ProjectAllocationRow,
  ProjectResources,
  ResourceFigures,
} from '@agentdesk/contracts';
import type { ApiError } from '@agentdesk/contracts/client';
import type { AllocationTableProps, AllocationTableRow, AllocationValue, ReviewChange, RowBounds } from '@/components';
import { formatCores, formatGb } from './format';

type AllocationErrors = AllocationTableProps['errors'][string];
type AllocationField = keyof AllocationErrors;
type Dimension = 'cpu' | 'memory';

const DIMENSIONS: readonly Dimension[] = ['cpu', 'memory'];

/** The limits a row is checked against: its parent's Maximum and the guarantee budget it shares with its siblings. */
export type ParentLimits = AllocationValue;

/** The words of the field errors, which name the parent level. */
export interface ErrorCopy {
  overMaximum: string;
  overGuarantee: string;
  notReducing: string;
}

export const PLATFORM_ERROR_COPY: ErrorCopy = {
  overMaximum: 'Maximum is larger than the platform capacity',
  overGuarantee: 'Guarantees add up to more than the platform capacity',
  notReducing: 'Platform capacity is below what organizations are guaranteed. Lower a guarantee instead of raising it.',
};

export const ORG_ERROR_COPY: ErrorCopy = {
  overMaximum: "Maximum is larger than this organization's maximum",
  overGuarantee: "Guarantees add up to more than this organization's guarantee",
  notReducing:
    "This organization's guarantee is below what its projects are guaranteed. Lower a guarantee instead of raising it.",
};

const MAXIMUM_BELOW_GUARANTEED = 'Guaranteed is larger than Maximum';
const POOL_UNSET = 'Set the platform capacity first';

// Rows

export function toOrgRow(dto: PlatformOrgAllocationRow): AllocationTableRow {
  return { id: dto.orgId, name: dto.orgName, limits: dto.limits, reserved: dto.reserved, borrowed: dto.borrowed };
}

export function toProjectRow(dto: ProjectAllocationRow): AllocationTableRow {
  return {
    id: dto.projectId,
    name: dto.projectName,
    limits: dto.limits,
    reserved: dto.figures.reserved,
    borrowed: dto.figures.borrowed,
  };
}

export function sameLimits(a: AllocationValue, b: AllocationValue): boolean {
  return DIMENSIONS.every((d) => a[d].guaranteed === b[d].guaranteed && a[d].maximum === b[d].maximum);
}

/** `staged` with one row's entry set; an entry equal to the saved limits is no change and is dropped. */
export function stageRow(
  staged: Record<string, AllocationValue>,
  rows: readonly AllocationTableRow[],
  id: string,
  value: AllocationValue,
): Record<string, AllocationValue> {
  const next = { ...staged };
  const saved = rows.find((r) => r.id === id);
  if (saved && sameLimits(saved.limits, value)) delete next[id];
  else next[id] = value;
  return next;
}

/** The ids of the rows whose entry differs from what is saved, in table order. */
export function changedIds(rows: readonly AllocationTableRow[], staged: Record<string, AllocationValue>): string[] {
  return rows.flatMap((r) => {
    const entry = staged[r.id];
    return entry && !sameLimits(r.limits, entry) ? [r.id] : [];
  });
}

export function reviewChanges(
  rows: readonly AllocationTableRow[],
  staged: Record<string, AllocationValue>,
): ReviewChange[] {
  const changed = new Set(changedIds(rows, staged));
  return rows.flatMap((r) => {
    const after = staged[r.id];
    return changed.has(r.id) && after ? [{ id: r.id, name: r.name, before: r.limits, after }] : [];
  });
}

// Figures

const text = (cpu: number, memory: number) => `${formatCores(cpu)} CPU · ${formatGb(memory)} GB`;

/** The budget line of a table: every row's guarantee (an edited row as edited) against the total. */
export function budgetOf(
  rows: readonly AllocationTableRow[],
  staged: Record<string, AllocationValue>,
  total: { cpu: number; memory: number },
): { used: string; total: string } {
  const sum = (d: Dimension) => rows.reduce((n, r) => n + (staged[r.id] ?? r.limits)[d].guaranteed, 0);
  return { used: text(sum('cpu'), sum('memory')), total: text(total.cpu, total.memory) };
}

/** Per row and resource: the parent's Maximum, and the parent's guarantee left after the siblings (edits counted). */
export function rowBounds(
  rows: readonly AllocationTableRow[],
  staged: Record<string, AllocationValue>,
  parent: ParentLimits | null,
): Record<string, RowBounds> {
  const sum = (d: Dimension) => rows.reduce((n, r) => n + (staged[r.id] ?? r.limits)[d].guaranteed, 0);
  const totals = { cpu: sum('cpu'), memory: sum('memory') };
  const bound = (row: AllocationTableRow, d: Dimension) => {
    if (parent === null) return { ceiling: 0, guaranteeLeft: 0 };
    const own = (staged[row.id] ?? row.limits)[d].guaranteed;
    return { ceiling: parent[d].maximum, guaranteeLeft: Math.max(0, parent[d].guaranteed - (totals[d] - own)) };
  };
  return Object.fromEntries(rows.map((row) => [row.id, { cpu: bound(row, 'cpu'), memory: bound(row, 'memory') }]));
}

/** The pool's two env totals; the operator has not set the total when either is missing. */
export function poolTotal(pool: PlatformResourcePool): { cpu: number; memory: number } | null {
  const { cpu, memory } = pool.figures;
  return cpu.maximum === null || memory.maximum === null ? null : { cpu: cpu.maximum, memory: memory.maximum };
}

/** The pool as the summary card reads it (an unset total shows as "Not set" and the card does not read the figures). */
export function poolFigures(pool: PlatformResourcePool): ResourceFigures {
  const { cpu, memory } = pool.figures;
  return { cpu: { ...cpu, maximum: cpu.maximum ?? 0 }, memory: { ...memory, maximum: memory.maximum ?? 0 } };
}

/** The operator has not set the platform total; the API sends only this flag, never the pool numbers. */
export function isPlatformUnset(figures: OrgResources | ProjectResources): boolean {
  return figures.platformUnset;
}

/** The org has no limits yet: Guaranteed and Maximum are 0 for both CPU and memory. */
export function hasNoLimits(figures: OrgResources): boolean {
  return DIMENSIONS.every((d) => figures[d].guaranteed === 0 && figures[d].maximum === 0);
}

/** The limits were lowered below what is reserved. */
export function isOverReserved(figures: OrgResources): boolean {
  return DIMENSIONS.some((d) => {
    const { reserved, maximum } = figures[d];
    return reserved !== null && reserved > maximum;
  });
}

/** Running now has reached the Maximum, and nothing is over it. */
export function isAtCapacity(figures: OrgResources): boolean {
  if (isOverReserved(figures)) return false;
  return DIMENSIONS.some((d) => {
    const { reserved, maximum } = figures[d];
    return maximum > 0 && reserved !== null && reserved >= maximum;
  });
}

// Checks before a save. The API checks the same rules and is the authority; these show the errors without a round trip.

const fieldOf = (d: Dimension, kind: 'guaranteed' | 'maximum'): AllocationField =>
  `${d}${kind === 'guaranteed' ? 'Guaranteed' : 'Maximum'}`;

/**
 * The inline errors of the edited rows against their parent (`null`: the platform total is not set). The budget counts
 * every row of the parent, edited or not; while the rows are already over it, only a change that raises no guarantee
 * is accepted.
 */
export function validateAllocations(
  rows: readonly AllocationTableRow[],
  staged: Record<string, AllocationValue>,
  parent: ParentLimits | null,
  copy: ErrorCopy,
): Record<string, AllocationErrors> {
  const errors: Record<string, AllocationErrors> = {};
  const put = (id: string, field: AllocationField, message: string) => {
    const row = (errors[id] ??= {});
    row[field] ??= message;
  };
  const edited = rows.filter((r) => changedIds(rows, staged).includes(r.id));
  // BR-25: while the guarantees are still over the budget after the save, a maximum left as it was is not re-checked
  // against the lowered parent maximum, so a save that only lowers a row is accepted. Once the save brings the sum
  // within the budget, BR-6 applies to every maximum. A raised maximum is always refused (BR-6).
  const stillOver = (d: Dimension) =>
    parent !== null && rows.reduce((n, r) => n + (staged[r.id] ?? r.limits)[d].guaranteed, 0) > parent[d].guaranteed;

  for (const row of edited) {
    const entry = staged[row.id];
    if (!entry) continue;
    for (const d of DIMENSIONS) {
      if (parent === null) {
        if (entry[d].guaranteed > 0) put(row.id, fieldOf(d, 'guaranteed'), POOL_UNSET);
      } else if (entry[d].maximum > parent[d].maximum && !(stillOver(d) && entry[d].maximum <= row.limits[d].maximum)) {
        put(row.id, fieldOf(d, 'maximum'), copy.overMaximum);
      }
    }
  }

  if (parent !== null) {
    for (const d of DIMENSIONS) {
      const budget = parent[d].guaranteed;
      const saved = rows.reduce((n, r) => n + r.limits[d].guaranteed, 0);
      const merged = rows.reduce((n, r) => n + (staged[r.id] ?? r.limits)[d].guaranteed, 0);
      if (merged <= budget) continue;
      for (const row of edited) {
        const entry = staged[row.id];
        if (entry && entry[d].guaranteed > row.limits[d].guaranteed) {
          put(row.id, fieldOf(d, 'guaranteed'), saved > budget ? copy.notReducing : copy.overGuarantee);
        }
      }
    }
  }

  for (const row of edited) {
    const entry = staged[row.id];
    if (!entry) continue;
    for (const d of DIMENSIONS) {
      if (entry[d].guaranteed > entry[d].maximum) put(row.id, fieldOf(d, 'guaranteed'), MAXIMUM_BELOW_GUARANTEED);
    }
  }
  return errors;
}

export function hasErrors(errors: Record<string, AllocationErrors>): boolean {
  return Object.values(errors).some((e) => Object.keys(e).length > 0);
}

// The API's 409

export interface ConflictOutcome {
  /** Another admin saved first. */
  stale: boolean;
  /** The field errors the API named, by row id. */
  errors: Record<string, AllocationErrors>;
}

/** `urn:agentdesk:problem:stale_version` and `stale_version` both give `stale_version`. */
const codeOf = (value: string) => value.split(':').at(-1) ?? value;

const POINTER = /^\/rows\/(\d+)\/limits\/(cpu|memory)\/(guaranteed|maximum)$/;

function messageOf(code: string, copy: ErrorCopy): string | undefined {
  switch (code) {
    case 'maximum_below_guaranteed':
      return MAXIMUM_BELOW_GUARANTEED;
    case 'over_parent_maximum':
      return copy.overMaximum;
    case 'over_parent_guarantee':
      return copy.overGuarantee;
    case 'not_reducing':
      return copy.notReducing;
    case 'pool_unset':
      return POOL_UNSET;
    default:
      return undefined;
  }
}

/**
 * What a 409 of a save means. `ids` are the ids of the rows in the order the request sent them: the API points at a row
 * by its index.
 */
export function conflictOutcome(error: ApiError, ids: readonly string[], copy: ErrorCopy): ConflictOutcome {
  const stale =
    codeOf(error.type) === 'stale_version' || (error.errors ?? []).some((e) => codeOf(e.detail) === 'stale_version');
  const errors: Record<string, AllocationErrors> = {};
  for (const e of error.errors ?? []) {
    const match = POINTER.exec(e.pointer);
    const message = messageOf(codeOf(e.detail), copy);
    const id = match?.[1] === undefined ? undefined : ids[Number(match[1])];
    if (!match || message === undefined || id === undefined) continue;
    const field = fieldOf(match[2] === 'cpu' ? 'cpu' : 'memory', match[3] === 'guaranteed' ? 'guaranteed' : 'maximum');
    const row = (errors[id] ??= {});
    row[field] ??= message;
  }
  return { stale, errors };
}
