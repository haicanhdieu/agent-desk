import type {
  AllocationRowInput,
  AllocationValidationError,
  ResourceVector,
  ValidateOrgAllocationsInput,
  ValidateProjectAllocationsInput,
  ValidateRunnerSizeInput,
} from './types';

interface ParentLimits {
  maximum: ResourceVector;
  guaranteed: ResourceVector;
}

type Dim = 'cpu' | 'memory';
const DIMS: readonly Dim[] = ['cpu', 'memory'];
const key = (d: Dim): 'cpuMillicores' | 'memoryMiB' => (d === 'cpu' ? 'cpuMillicores' : 'memoryMiB');

/**
 * Shared rules for one level of rows against its parent (null parent = pool unset).
 * Returns every error; the caller saves nothing when the list is not empty.
 */
function validateRows(
  rows: AllocationRowInput[],
  current: AllocationRowInput[],
  parent: ParentLimits | null,
): AllocationValidationError[] {
  const errors: AllocationValidationError[] = [];
  const before = new Map(current.map((c) => [c.rowId, c]));
  const merged = new Map(before);
  for (const r of rows) merged.set(r.rowId, r);

  // BR-25: while a dimension's guarantees are still over the parent's budget after the save, a maximum that is left as
  // it was is not re-checked against the (lowered) parent maximum, so a save that only lowers a row is accepted. Once
  // the save brings the sum within the budget, BR-6 applies to every maximum. BR-6 always holds for a raised maximum.
  const stillOver = (d: Dim) =>
    parent !== null &&
    [...merged.values()].reduce((total, c) => total + c.limits[d].guaranteed, 0) > parent.guaranteed[key(d)];

  for (const r of rows) {
    if (r.version !== undefined && r.currentVersion !== undefined && r.version !== r.currentVersion) {
      errors.push({ rowId: r.rowId, field: 'version', code: 'stale_version' });
    }
    for (const d of DIMS) {
      const { guaranteed, maximum } = r.limits[d];
      if (guaranteed > maximum) {
        errors.push({ rowId: r.rowId, field: `${d}.guaranteed`, code: 'maximum_below_guaranteed' });
      }
      if (parent === null) {
        if (guaranteed > 0) errors.push({ rowId: r.rowId, field: `${d}.guaranteed`, code: 'pool_unset' });
      } else if (
        maximum > parent.maximum[key(d)] &&
        !(stillOver(d) && maximum <= (before.get(r.rowId)?.limits[d].maximum ?? 0))
      ) {
        errors.push({ rowId: r.rowId, field: `${d}.maximum`, code: 'over_parent_maximum' });
      }
    }
  }

  if (parent === null) return errors;

  // Sums count every row of the parent, edited or not (BR-7).
  for (const d of DIMS) {
    const budget = parent.guaranteed[key(d)];
    const sum = (map: Map<string, AllocationRowInput>) =>
      [...map.values()].reduce((total, r) => total + r.limits[d].guaranteed, 0);
    if (sum(merged) <= budget) continue;
    // BR-25: when already over, a save that raises no guarantee is accepted.
    const wasOver = sum(before) > budget;
    for (const r of rows) {
      const previous = before.get(r.rowId)?.limits[d].guaranteed ?? 0;
      if (r.limits[d].guaranteed > previous) {
        errors.push({
          rowId: r.rowId,
          field: `${d}.guaranteed`,
          code: wasOver ? 'not_reducing' : 'over_parent_guarantee',
        });
      }
    }
  }
  return errors;
}

export function validateOrgAllocations(input: ValidateOrgAllocationsInput): AllocationValidationError[] {
  const { rows, current, pool } = input;
  // BR-26: with the total unset, only 0 guarantees can be saved. The pool is the whole guarantee budget.
  const parent: ParentLimits | null = pool === null ? null : { maximum: pool, guaranteed: pool };
  return validateRows(rows, current, parent);
}

export function validateProjectAllocations(input: ValidateProjectAllocationsInput): AllocationValidationError[] {
  const { orgId, org, rows, current } = input;
  const errors: AllocationValidationError[] = [];
  const own = rows.filter((r) => r.parentId === orgId);
  for (const r of rows) {
    if (r.parentId !== orgId) errors.push({ rowId: r.rowId, field: 'parentId', code: 'unknown_parent' });
  }
  const parent: ParentLimits = {
    maximum: { cpuMillicores: org.cpu.maximum, memoryMiB: org.memory.maximum },
    guaranteed: { cpuMillicores: org.cpu.guaranteed, memoryMiB: org.memory.guaranteed },
  };
  errors.push(
    ...validateRows(
      own,
      current.filter((c) => c.parentId === orgId),
      parent,
    ),
  );
  return errors;
}

export function validateRunnerSize(input: ValidateRunnerSizeInput): AllocationValidationError[] {
  const { runner, projectMax } = input;
  const errors: AllocationValidationError[] = [];
  const dims = [
    { field: 'cpuMillicores', size: runner.cpuMillicores, max: projectMax.cpuMillicores },
    { field: 'memoryMiB', size: runner.memoryMiB, max: projectMax.memoryMiB },
  ] as const;
  for (const d of dims) {
    if (d.size <= 0) errors.push({ rowId: 'runner', field: d.field, code: 'runner_zero' });
    // A maximum of 0 means no limits set yet; admission treats it the same way (not "too big").
    else if (d.max > 0 && d.size > d.max) errors.push({ rowId: 'runner', field: d.field, code: 'runner_over_maximum' });
  }
  return errors;
}
