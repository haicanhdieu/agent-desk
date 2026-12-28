import { and, eq, inArray } from 'drizzle-orm';
import { NetworkLevel, NetworkProfile, type RunnerNetworkAccess } from '@agentdesk/contracts';
import { runnerNetworkProfiles, type Tx } from '@agentdesk/db';
import { NO_NETWORK } from './network-policy';

/** What a runner row holds of the time before profiles. */
export interface OldNetworkColumns {
  networkLevel: string;
  allowedRules: string[];
  allowPackageManagers: boolean;
}

/** Limited, no rules, package managers on: every profile of a new runner. */
export const NEW_RUNNER_NETWORK: RunnerNetworkAccess = {
  level: 'limited',
  allowedRules: [],
  allowPackageManagers: true,
};

/** The profiles the old columns speak for. Fixed: a later profile never reads them. */
const COLUMN_PROFILES: readonly string[] = ['setup', 'agent'] satisfies NetworkProfile[];

/** The default of `names`; only a caller that asks for more names a wider `P`. */
const allProfiles = <P extends string>(): readonly P[] => NetworkProfile.options as readonly string[] as readonly P[];

const accessOfColumns = (old: OldNetworkColumns): RunnerNetworkAccess => ({
  level: NetworkLevel.parse(old.networkLevel),
  allowedRules: old.allowedRules,
  allowPackageManagers: old.allowPackageManagers,
});

/** The profiles of many runners of one project, by runner id, in one query. Call inside withOrg. */
export async function readNetworkProfiles<P extends string = NetworkProfile>(
  tx: Tx,
  projectId: string,
  runners: readonly (OldNetworkColumns & { id: string })[],
  names: readonly P[] = allProfiles<P>(),
): Promise<Map<string, Record<P, RunnerNetworkAccess>>> {
  // Every row, known profile or not: any one of them means the columns are stale.
  const rows = await tx
    .select()
    .from(runnerNetworkProfiles)
    .where(
      and(
        inArray(
          runnerNetworkProfiles.runnerId,
          runners.map((runner) => runner.id),
        ),
        eq(runnerNetworkProfiles.projectId, projectId),
      ),
    );
  return new Map(
    runners.map((runner) => {
      const own = rows.filter((row) => row.runnerId === runner.id);
      const read = (name: P): RunnerNetworkAccess => {
        if (own.length === 0) return COLUMN_PROFILES.includes(name) ? accessOfColumns(runner) : NO_NETWORK;
        const row = own.find((candidate) => candidate.profileCode === (name as string));
        if (!row) return NO_NETWORK;
        const { level, allowedRules, allowPackageManagers } = row;
        return { level: NetworkLevel.parse(level), allowedRules, allowPackageManagers };
      };
      // fromEntries loses the key type; the keys are exactly `names`.
      const profiles = Object.fromEntries(names.map((name) => [name, read(name)])) as Record<P, RunnerNetworkAccess>;
      return [runner.id, profiles];
    }),
  );
}

export async function hasNetworkProfileRows(tx: Tx, projectId: string, runnerId: string): Promise<boolean> {
  const rows = await tx
    .select({ runnerId: runnerNetworkProfiles.runnerId })
    .from(runnerNetworkProfiles)
    .where(and(eq(runnerNetworkProfiles.runnerId, runnerId), eq(runnerNetworkProfiles.projectId, projectId)))
    .limit(1);
  return rows.length > 0;
}

/** The rows the first save fills from the old columns: `setup` and `agent` only, whatever names are asked for. */
export function firstSaveRows<P extends string = NetworkProfile>(
  old: OldNetworkColumns,
  names: readonly P[] = allProfiles<P>(),
): Partial<Record<P, RunnerNetworkAccess>> {
  const filled = names.filter((name) => COLUMN_PROFILES.includes(name));
  // fromEntries loses the key type; the keys are some of `names`.
  return Object.fromEntries(filled.map((name) => [name, accessOfColumns(old)])) as Partial<
    Record<P, RunnerNetworkAccess>
  >;
}
