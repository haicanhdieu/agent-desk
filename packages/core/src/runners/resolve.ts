import { and, eq, isNull } from 'drizzle-orm';
import type { RunnerNetworkProfiles, RunnerSize } from '@agentdesk/contracts';
import { runners, runs, type Tx } from '@agentdesk/db';
import { runPodReservation, type RunPodConfig } from '../kube/job-spec';
import { readNetworkProfiles, type OldNetworkColumns } from './network-profiles';

/** The runner a run is on, as the intake and the worker read it. `size` null means the platform default. */
export type ResolvedRunner = {
  id: string;
  name: string;
  size: RunnerSize | null;
  networkProfiles: RunnerNetworkProfiles;
};

const columns = {
  id: runners.id,
  name: runners.name,
  size: runners.size,
  networkLevel: runners.networkLevel,
  allowedRules: runners.allowedRules,
  allowPackageManagers: runners.allowPackageManagers,
};

type RunnerRow = Pick<ResolvedRunner, 'id' | 'name' | 'size'> & OldNetworkColumns;

async function resolved(tx: Tx, projectId: string, row: RunnerRow | undefined): Promise<ResolvedRunner | null> {
  if (!row) return null;
  const networkProfiles = (await readNetworkProfiles(tx, projectId, [row])).get(row.id);
  if (!networkProfiles) throw new Error('the network profiles of a runner were not read');
  return { id: row.id, name: row.name, size: row.size, networkProfiles };
}

/** The project's default runner; null only when the project has no runner row. */
export async function defaultRunner(tx: Tx, projectId: string): Promise<ResolvedRunner | null> {
  const [row] = await tx
    .select(columns)
    .from(runners)
    .where(and(eq(runners.projectId, projectId), eq(runners.isDefault, true)))
    .limit(1);
  return resolved(tx, projectId, row);
}

/**
 * The runner a new run records: the picked runner of this project, else the default. A runner outside the project
 * throws (fail closed, as the agent check): no run starts.
 */
export async function intakeRunner(
  tx: Tx,
  input: { projectId: string; runnerId: string | null },
): Promise<ResolvedRunner | null> {
  if (input.runnerId === null) return defaultRunner(tx, input.projectId);
  const [row] = await tx
    .select(columns)
    .from(runners)
    .where(and(eq(runners.id, input.runnerId), eq(runners.projectId, input.projectId)))
    .limit(1);
  if (!row) throw new Error('no runner to run on: the rule runner is not in this project');
  return resolved(tx, input.projectId, row);
}

/**
 * The run's runner by `runner_id`. A run with no runner recorded (`runner_name` null) takes the current default,
 * recorded once. A run whose runner was deleted (`runner_id` null, name kept) has none.
 */
export async function runRunner(
  tx: Tx,
  run: { id: string; projectId: string; runnerId: string | null; runnerName: string | null },
): Promise<ResolvedRunner | null> {
  if (run.runnerId !== null) {
    const [row] = await tx
      .select(columns)
      .from(runners)
      .where(and(eq(runners.id, run.runnerId), eq(runners.projectId, run.projectId)))
      .limit(1);
    return resolved(tx, run.projectId, row);
  }
  if (run.runnerName !== null) return null;
  const current = await defaultRunner(tx, run.projectId);
  if (!current) return null;
  const updated = await tx
    .update(runs)
    .set({ runnerId: current.id, runnerName: current.name })
    .where(and(eq(runs.id, run.id), isNull(runs.runnerName)))
    .returning({ runnerId: runs.runnerId });
  if (updated.length > 0) return current;
  // Another call recorded it first: that one wins.
  const [recorded] = await tx.select({ runnerId: runs.runnerId }).from(runs).where(eq(runs.id, run.id)).limit(1);
  if (!recorded?.runnerId) return null;
  return runRunner(tx, { ...run, runnerId: recorded.runnerId, runnerName: current.name });
}

/** The size a run's pod gets and the gate reserves: the runner's size, or the platform pod limits when it has none. */
export function effectiveRunnerSize(size: RunnerSize | null, pod: RunPodConfig): RunnerSize {
  return runPodReservation({ runnerSize: size, pod });
}
