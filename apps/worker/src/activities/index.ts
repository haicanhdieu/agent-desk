import {
  poolFromConfig,
  resourceGateWorkflowId,
  runPodConfigFrom,
  setupTestReservation,
  sweepOutbox,
  type Config,
  type PluginHost,
  type PriceSourceRegistry,
  type ReplyUpdater,
  type WorkflowStarter,
} from '@agentdesk/core';
import type { Db } from '@agentdesk/db';
import { checkBrokerHealth } from './broker-health.activity';
import { restoreGate } from './gate-restore.activity';
import { pausePollSchedule, pollOnce, resumePollSchedule, type PollDeps, type PollScheduleOps } from './poll.activity';
import { fireSpawner } from './spawner.activity';
import { syncModelPrices } from './price-sync.activity';
import { reconcile, startLostWebhookChecks, type ReconcileLogger, type ReconcileTemporal } from './reconcile.activity';
import { setRunStatus, type SetRunStatusInput } from './run-status.activity';
import { createRunActivities, type RunActivityDeps } from './run.activities.impl';
import type { ProjectSlotInput, RequestSlotInput } from './run.activities';
import { createSetupTestActivities } from './setup-test.activities.impl';
import { requestSetupTestSlot } from './setup-test-slot.activity';
import { requestProjectSlot, requestSlot, type GateSignaller } from './slot.activity';
import type { Activities } from './types';
import {
  dbWebhookCheckSources,
  listConnectionsNeedingCheck,
  listUncheckedWebhookPaths,
  registerWebhookPathActivity,
  type WebhookCheckDeps,
  type WebhookCheckLists,
  type WebhookCheckStarter,
} from './webhook-check.activity';

export interface ActivityDeps extends Omit<RunActivityDeps, 'db' | 'config'> {
  config: RunActivityDeps['config'] & Pick<Config, 'POLL_MAX_BACKOFF_SECONDS' | 'PUBLIC_ORIGIN'>;
  db: Db;
  starter: WorkflowStarter & ReplyUpdater & WebhookCheckStarter;
  gate: GateSignaller;
  temporal: ReconcileTemporal;
  pollSchedules: PollScheduleOps;
  /** The plugin host the intake routes through. */
  host: PluginHost;
  priceSources: PriceSourceRegistry;
  log?: ReconcileLogger;
}

/** Activities bound to their dependencies (the Nest providers, resolved in main.ts). */
export function createActivities(deps: ActivityDeps): Activities {
  const pollDeps: PollDeps = {
    db: deps.db,
    host: deps.host,
    starter: deps.starter,
    clock: deps.clock,
    config: deps.config,
    schedules: deps.pollSchedules,
    ...(deps.log ? { log: deps.log } : {}),
  };
  const webhookCheckDeps: WebhookCheckDeps = {
    db: deps.db,
    host: deps.host,
    publicOrigin: deps.config.PUBLIC_ORIGIN,
    clock: deps.clock,
    // Reason codes only; the registration never hands over text from the provider.
    log: { info: (fields, msg) => deps.log?.info?.(msg, { ...fields }) },
  };
  const sweepLog = deps.log && {
    warn: (obj: object, msg: string) => deps.log?.warn(msg, Object.fromEntries(Object.entries(obj))),
  };
  const webhookCheckLists: WebhookCheckLists = { db: deps.db, registry: deps.host.registry };
  return {
    ...createRunActivities(deps),
    ...createSetupTestActivities({
      db: deps.db,
      kube: deps.kube,
      secrets: deps.secrets,
      host: deps.host,
      clock: deps.clock,
      config: deps.config,
      ...(deps.timing ? { timing: deps.timing } : {}),
      ...(deps.grants ? { grants: deps.grants } : {}),
      ...(deps.grantReader ? { grantReader: deps.grantReader } : {}),
      ...(deps.agents ? { agents: deps.agents } : {}),
    }),
    requestSetupTestSlot: (ref) =>
      requestSetupTestSlot(
        { db: deps.db, gate: deps.gate, config: deps.config, ...(deps.log ? { log: deps.log } : {}) },
        ref,
      ),
    checkBrokerHealth: () => checkBrokerHealth({ config: deps.config }),
    setRunStatus: (input: SetRunStatusInput) => setRunStatus(deps.db, input),
    // One activity name for both gates: a run whose history started before the resource gate recorded `requestSlot`
    // with a `limit` (and no `vector`), and replays and later calls must keep that type. It asks its own project gate.
    requestSlot: (input: RequestSlotInput | ProjectSlotInput) =>
      'vector' in input ? requestSlot(deps.gate, input, deps.log) : requestProjectSlot(deps.gate, input, deps.log),
    pollOnce: (input) => pollOnce(pollDeps, input),
    fireSpawner: (input) =>
      fireSpawner(
        {
          db: deps.db,
          host: deps.host,
          starter: deps.starter,
          pod: runPodConfigFrom(deps.config),
          ...(deps.log ? { log: deps.log } : {}),
        },
        input,
      ),
    pausePollSchedule: (input) => pausePollSchedule(pollDeps, input),
    resumePollSchedule: (input) => resumePollSchedule(pollDeps, input),
    listUncheckedWebhookPaths: (input) => listUncheckedWebhookPaths(webhookCheckLists, input),
    registerWebhookPathActivity: (input) => registerWebhookPathActivity(webhookCheckDeps, input),
    listConnectionsNeedingCheck: (input) => listConnectionsNeedingCheck(webhookCheckLists, input),
    startLostWebhookChecks: () =>
      startLostWebhookChecks({
        db: deps.db,
        starter: deps.starter,
        sources: dbWebhookCheckSources(deps.host.registry),
      }),
    sweepOutbox: () =>
      sweepOutbox({
        db: deps.db,
        starter: deps.starter,
        host: deps.host,
        pod: runPodConfigFrom(deps.config),
        botLogin: deps.config.BOT_NAME,
        ...(sweepLog ? { log: sweepLog } : {}),
      }),
    syncModelPrices: () =>
      syncModelPrices({
        db: deps.db,
        registry: deps.priceSources,
        ...(deps.agents ? { agents: deps.agents } : {}),
        clock: deps.clock,
        log: {
          warn: (msg, meta) => deps.log?.warn(msg, meta),
          error: (msg, meta) => deps.log?.error?.(msg, meta),
        },
      }),
    readPlatformPool: async () => poolFromConfig(deps.config),
    restoreGateState: () =>
      restoreGate({
        db: deps.db,
        setupTestSize: setupTestReservation(runPodConfigFrom(deps.config)),
        gate: { signal: (name, ...args) => deps.gate.getHandle(resourceGateWorkflowId).signal(name, ...args) },
      }),
    reconcile: async (): Promise<void> => {
      await reconcile({
        db: deps.db,
        kube: deps.kube,
        temporal: deps.temporal,
        setupTest: {
          setupTimeoutSeconds: deps.config.RUN_SETUP_TIMEOUT_SECONDS,
        },
        clock: deps.clock,
        ...(deps.grants ? { grants: deps.grants } : {}),
        ...(deps.log ? { log: deps.log } : {}),
      });
    },
  };
}
