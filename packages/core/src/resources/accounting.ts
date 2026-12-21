import type {
  ResourceVector,
  DerivedConcurrencyInput,
  EffectiveProjectNodeInput,
  FiguresInput,
  ResourceFigures,
  TenantNode,
} from './types';

export function derivedMaxConcurrentRuns(input: DerivedConcurrencyInput): number | null {
  const { runner, projectMax, orgMax, poolMax } = input;
  // Effective maximum = min(project, org, pool); an unset pool does not bound it.
  const cpuMax = Math.min(projectMax.cpuMillicores, orgMax.cpuMillicores, poolMax?.cpuMillicores ?? Infinity);
  const memMax = Math.min(projectMax.memoryMiB, orgMax.memoryMiB, poolMax?.memoryMiB ?? Infinity);
  const counts: number[] = [];
  if (runner.cpuMillicores > 0) counts.push(Math.floor(cpuMax / runner.cpuMillicores));
  if (runner.memoryMiB > 0) counts.push(Math.floor(memMax / runner.memoryMiB));
  // A runner size that constrains no dimension leaves the count unlimited.
  return counts.length === 0 ? null : Math.min(...counts);
}

export function figures(input: FiguresInput): ResourceFigures {
  const { limits, reserved } = input;
  const dimension = (limit: { guaranteed: number; maximum: number }, used: number | null) => ({
    guaranteed: limit.guaranteed,
    maximum: limit.maximum,
    reserved: used,
    borrowed: used === null ? null : Math.max(0, used - limit.guaranteed),
    available: used === null ? null : Math.max(0, limit.maximum - used),
  });
  return {
    cpu: dimension(limits.cpu, reserved?.cpuMillicores ?? null),
    memory: dimension(limits.memory, reserved?.memoryMiB ?? null),
  };
}

export function effectiveProjectNode(input: EffectiveProjectNodeInput): TenantNode {
  const { project, org, reserved } = input;
  // BR-27: a project with no row has guaranteed 0 and inherits the org's maximum.
  const limits = project ?? {
    cpu: { guaranteed: 0, maximum: org.cpu.maximum },
    memory: { guaranteed: 0, maximum: org.memory.maximum },
  };
  return {
    guaranteed: { cpuMillicores: limits.cpu.guaranteed, memoryMiB: limits.memory.guaranteed },
    maximum: { cpuMillicores: limits.cpu.maximum, memoryMiB: limits.memory.maximum },
    reserved,
  };
}

export interface RunCapacityInput {
  projectMax: ResourceVector;
  orgMax: ResourceVector;
  /** Null when the platform pool is not set: the gate admits nothing then. */
  poolMax: ResourceVector | null;
  /** What the project's live runs hold. */
  used: ResourceVector;
  /** What every project of the org holds. */
  orgUsed: ResourceVector;
  /** What the whole pool holds; null when unknown (it then counts as the org's own). */
  poolUsed: ResourceVector | null;
  /** The active spawners and the size of the runner each one runs on. */
  spawners: { id: string; name: string; runner: ResourceVector }[];
}

export interface RunCapacity {
  total: ResourceVector;
  used: ResourceVector;
  free: { id: string; name: string; count: number }[];
}

const room = (max: number, used: number): number => Math.max(0, max - used);

/**
 * The project's CPU and RAM: the lower of the project and org maximums (never the pool's, whose figures are for
 * platform admins), what its live runs hold, and how many more runs each spawner could start. "Free" mirrors the
 * gate: the project, the org and the pool must each have room, and an unset pool has none.
 */
export function runCapacity(input: RunCapacityInput): RunCapacity {
  const { projectMax, orgMax, poolMax, used, orgUsed, spawners } = input;
  const poolUsed = input.poolUsed ?? orgUsed;
  const total = {
    cpuMillicores: Math.min(projectMax.cpuMillicores, orgMax.cpuMillicores),
    memoryMiB: Math.min(projectMax.memoryMiB, orgMax.memoryMiB),
  };
  const left =
    poolMax === null
      ? { cpuMillicores: 0, memoryMiB: 0 }
      : {
          cpuMillicores: Math.min(
            room(projectMax.cpuMillicores, used.cpuMillicores),
            room(orgMax.cpuMillicores, orgUsed.cpuMillicores),
            room(poolMax.cpuMillicores, poolUsed.cpuMillicores),
          ),
          memoryMiB: Math.min(
            room(projectMax.memoryMiB, used.memoryMiB),
            room(orgMax.memoryMiB, orgUsed.memoryMiB),
            room(poolMax.memoryMiB, poolUsed.memoryMiB),
          ),
        };
  return {
    total,
    used,
    free: spawners.map((s) => {
      // A runner holding nothing in both dimensions cannot be counted; it fits none.
      const fits = [
        ...(s.runner.cpuMillicores > 0 ? [Math.floor(left.cpuMillicores / s.runner.cpuMillicores)] : []),
        ...(s.runner.memoryMiB > 0 ? [Math.floor(left.memoryMiB / s.runner.memoryMiB)] : []),
      ];
      return { id: s.id, name: s.name, count: fits.length === 0 ? 0 : Math.min(...fits) };
    }),
  };
}
