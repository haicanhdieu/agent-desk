import {
  processSpawnerFiring,
  startRunWorkflow,
  type PluginHost,
  type ReplyUpdater,
  type RunPodConfig,
  type SpawnerFiringOutcome,
  type WorkflowStarter,
} from '@agentdesk/core';
import type { Db } from '@agentdesk/db';
import type { ReconcileLogger } from './reconcile.activity';

export interface FireSpawnerInput {
  orgId: string;
  projectId: string;
  spawnerId: string;
  /** The Schedule tick, ISO UTC; the intake writes it into the run's `trigger_config`. */
  scheduledFor: string;
}

export interface SpawnerActivities {
  fireSpawner(input: FireSpawnerInput): Promise<SpawnerFiringOutcome>;
}

export interface SpawnerDeps {
  db: Db;
  host: PluginHost;
  starter: WorkflowStarter & ReplyUpdater;
  /** The run pod limits (`RUN_POD_*`) the intake records a default-size run with. */
  pod: RunPodConfig;
  log?: ReconcileLogger;
}

/** One tick of a spawner's Schedule: the core intake decides whether it starts a run. */
export function fireSpawner(deps: SpawnerDeps, input: FireSpawnerInput): Promise<SpawnerFiringOutcome> {
  const log = deps.log && {
    warn: (obj: object, msg: string) => deps.log?.warn(msg, Object.fromEntries(Object.entries(obj))),
  };
  return processSpawnerFiring(
    {
      db: deps.db,
      host: deps.host,
      pod: deps.pod,
      startRun: async (orgId, runId) => void (await startRunWorkflow(deps.starter, deps.db, orgId, runId, log)),
      ...(log ? { log } : {}),
    },
    {
      orgId: input.orgId,
      projectId: input.projectId,
      spawnerId: input.spawnerId,
      scheduledFor: new Date(input.scheduledFor),
      source: 'schedule',
    },
  );
}
