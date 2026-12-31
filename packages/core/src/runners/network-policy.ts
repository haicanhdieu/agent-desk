import {
  NetworkProfile,
  PACKAGE_MANAGER_SITES,
  type RunnerNetworkAccess,
  type RunnerNetworkProfiles,
} from '@agentdesk/contracts';
import type { PodAccess, PodAccessRun } from '@agentdesk/plugin-sdk';
import { fillRoutePath, grantHosts } from '../broker/grant';
import type { AlwaysReachable, NetworkPolicy, ProfilePolicy } from '../gateway/policy';
import type { ResolvedRunner } from './resolve';

export const NO_NETWORK: RunnerNetworkAccess = { level: 'none', allowedRules: [], allowPackageManagers: false };

/** A run whose runner was deleted gets None in every profile. */
export function networkProfilesOfRunner(runner: ResolvedRunner | null): RunnerNetworkProfiles {
  return runner?.networkProfiles ?? { setup: NO_NETWORK, agent: NO_NETWORK };
}

/** Container name to the profile it is held by. */
export type ContainerProfiles = Partial<Record<'setup' | 'agent', NetworkProfile>>;

/** The containers whose profile is None or Limited; null when there is none (today's Full pod). */
export function lockedContainers(pod: ContainerProfiles, profiles: RunnerNetworkProfiles): ContainerProfiles | null {
  const locked: ContainerProfiles = {};
  for (const container of ['setup', 'agent'] as const) {
    const profile = pod[container];
    if (profile && profiles[profile].level !== 'full') locked[container] = profile;
  }
  return Object.keys(locked).length > 0 ? locked : null;
}

export interface ReachPart {
  partKey: string;
  access: PodAccess;
  via: 'broker' | 'direct';
}

/** Hosts, ports and filled paths of the parts' routes. Drops every credential, value and env name. */
export function alwaysReachable(parts: readonly ReachPart[], run: PodAccessRun): AlwaysReachable[] {
  const entries = new Map<string, { host: string; port: number; via: ReachPart['via']; paths: Set<string> }>();
  for (const { access, via } of parts) {
    for (const route of access.routes) {
      // The gateway only says what may leave the pod and reads no `*` in a template, so a `/*` route is everything below
      // its prefix there. The broker alone adds a credential, and on the one segment only.
      const paths = route.paths.flatMap((template) => fillRoutePath(template, run)?.replace(/\/\*$/, '/**') ?? []);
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

function profilePolicyOf(access: RunnerNetworkAccess, always: readonly AlwaysReachable[]): ProfilePolicy {
  const rules =
    access.level === 'limited'
      ? [...access.allowedRules, ...(access.allowPackageManagers ? PACKAGE_MANAGER_SITES : [])]
      : [];
  return { rules, always };
}

/** The policy of the profiles it is given, without the Full ones; null when none is left. */
export function networkPolicyOf(
  accesses: Partial<Record<NetworkProfile, RunnerNetworkAccess>>,
  always: readonly AlwaysReachable[],
): NetworkPolicy | null {
  const profiles: NetworkPolicy['profiles'] = {};
  for (const profile of NetworkProfile.options) {
    const access = accesses[profile];
    if (access && access.level !== 'full') profiles[profile] = profilePolicyOf(access, always);
  }
  return Object.keys(profiles).length > 0 ? { version: 2, profiles } : null;
}
