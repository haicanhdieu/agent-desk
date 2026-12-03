import type {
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
