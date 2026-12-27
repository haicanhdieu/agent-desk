import { PACKAGE_MANAGER_SITES, type RunnerNetworkAccess } from '@agentdesk/contracts';
import type { PodAccess, PodAccessRun } from '@agentdesk/plugin-sdk';
import { fillPathTemplate, grantHosts } from '../broker/grant';
import type { AlwaysReachable, NetworkPolicy } from '../gateway/policy';
import type { ResolvedRunner } from './resolve';

export const NO_NETWORK: RunnerNetworkAccess = { level: 'none', allowedRules: [], allowPackageManagers: false };

/** A run whose runner was deleted gets None. */
export function networkAccessOfRunner(runner: ResolvedRunner | null): RunnerNetworkAccess {
  return runner?.networkAccess ?? NO_NETWORK;
}

export interface ReachPart {
  partKey: string;
  access: PodAccess;
  via: 'broker' | 'direct';
}

/** A route path as `compileGrant` fills it; null when the run cannot fill it. */
function filledPath(template: string, run: PodAccessRun): string | null {
  const wild = template.endsWith('/**');
  const filled = fillPathTemplate(wild ? template.slice(0, -3) : template, run);
  return filled === null || !wild ? filled : `${filled}/**`;
}

/** Hosts, ports and filled paths of the parts' routes. Drops every credential, value and env name. */
export function alwaysReachable(parts: readonly ReachPart[], run: PodAccessRun): AlwaysReachable[] {
  const entries = new Map<string, { host: string; port: number; via: ReachPart['via']; paths: Set<string> }>();
  for (const { access, via } of parts) {
    for (const route of access.routes) {
      const paths = route.paths.flatMap((template) => filledPath(template, run) ?? []);
      if (paths.length === 0) continue;
      for (const hostPort of grantHosts([route])) {
        const at = hostPort.lastIndexOf(':');
        const key = `${via} ${hostPort}`;
        const entry = entries.get(key) ?? {
          host: hostPort.slice(0, at),
          port: Number(hostPort.slice(at + 1)),
          via,
          paths: new Set<string>(),
        };
        for (const path of paths) entry.paths.add(path);
        entries.set(key, entry);
      }
    }
  }
  return [...entries.values()].map(({ host, port, via, paths }) => ({ host, port, paths: [...paths], via }));
}

/** Null at Full: today's pod. */
export function networkPolicyOf(access: RunnerNetworkAccess, always: readonly AlwaysReachable[]): NetworkPolicy | null {
  if (access.level === 'full') return null;
  const rules =
    access.level === 'limited'
      ? [...access.allowedRules, ...(access.allowPackageManagers ? PACKAGE_MANAGER_SITES : [])]
      : [];
  return { version: 1, rules, always };
}
