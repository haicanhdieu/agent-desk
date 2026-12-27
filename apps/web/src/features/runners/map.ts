import type { RunnerDto, RunnerNetworkAccess, RunnerSize } from '@agentdesk/contracts';
import type { NetworkDraft, RunnerListItem, RunnerWhereOption } from '@/components';
import type { RunnerGeneralView } from '@/screens';
import { formatCores, formatGb } from '../resources/format';

/** "Used by 5 spawners", "Used by 1 spawner" or "Not used yet". */
export function runnerUseText(rules: number): string {
  return rules === 0 ? 'Not used yet' : rules === 1 ? 'Used by 1 spawner' : `Used by ${rules} spawners`;
}

/** "4 cores · 8 GB", "1 core · 2 GB". */
export function runnerSizeText(size: RunnerSize): string {
  const cores = formatCores(size.cpuMillicores);
  return `${cores} ${cores === '1' ? 'core' : 'cores'} · ${formatGb(size.memoryMiB)} GB`;
}

const count = (n: number, one: string, many: string) => `${n} ${n === 1 ? one : many}`;

/** "2 variables · 1 secret · setup v2" or "… · no setup script". */
function contentsText(dto: RunnerDto): string {
  const { version } = dto.setupState;
  return [
    count(dto.variables, 'variable', 'variables'),
    count(dto.secrets, 'secret', 'secrets'),
    version === null ? 'no setup script' : `setup v${version}`,
  ].join(' · ');
}

/** One list row. The "Used by" words are worked out here only: General reads the same text. */
export function toRunnerListItem(dto: RunnerDto, href: string): RunnerListItem {
  return {
    id: dto.id,
    name: dto.name,
    isDefault: dto.isDefault,
    aboveMaximum: dto.aboveMaximum,
    size: runnerSizeText(dto.effectiveSize),
    contents: contentsText(dto),
    usage: runnerUseText(dto.usage.rules),
    href,
  };
}

/** The General tab. The project maximum is the route's to add: it depends on what the reader may see. */
export function toRunnerGeneral(dto: RunnerDto): RunnerGeneralView {
  return {
    id: dto.id,
    name: dto.name,
    description: dto.description ?? '',
    isDefault: dto.isDefault,
    size: dto.effectiveSize,
    maximum: null,
    usage: runnerUseText(dto.usage.rules),
  };
}

/** The Network access form of the saved setting: one rule per line. */
export function toNetworkDraft(access: RunnerNetworkAccess): NetworkDraft {
  return { level: access.level, rules: access.allowedRules.join('\n'), packageManagers: access.allowPackageManagers };
}

/** The runners as the spawner form's Where offers them, in the order given (the default first). */
export function toRunnerWhereOptions(runners: RunnerDto[]): RunnerWhereOption[] {
  return runners.map((r) => ({
    id: r.id,
    name: r.name,
    ...(r.description !== null && { description: r.description }),
    size: runnerSizeText(r.effectiveSize),
    aboveMaximum: r.aboveMaximum,
    variables: r.variables,
    secrets: r.secrets,
    setupVersion: r.setupState.version,
    isDefault: r.isDefault,
  }));
}
