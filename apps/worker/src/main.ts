// Tracing first: it registers the OTel provider before anything else loads (no-op unless configured).
import { tracing } from './tracing';
import 'reflect-metadata';
import { fileURLToPath } from 'node:url';
import { NestFactory } from '@nestjs/core';
import { log as activityLog } from '@temporalio/activity';
import { Client, Connection } from '@temporalio/client';
import { NativeConnection, Worker } from '@temporalio/worker';
import {
  TASK_QUEUE,
  BROKER_NETWORK_POLICY_NAME,
  RUN_NETWORK_POLICY_NAME,
  applyRunNetworkPolicy,
  assertBrokerConfig,
  createGrantBackend,
  GrantReader,
  GrantWriter,
  poolFromConfig,
  temporalConnectionOptions,
  systemClock,
  type AgentRegistry,
  type Config,
  type KubeGateway,
  type PluginAvailability,
  type PluginHost,
  type PriceSourceRegistry,
  type SecretStore,
} from '@agentdesk/core';
import type { Db } from '@agentdesk/db';
import { createActivities } from './activities';
import { createCommentCollector, httpCollectRequest, lookupAddresses } from './activities/comment-collector';
import { pollScheduleOps } from './activities/poll-ops';
import { temporalOps } from './activities/temporal-ops';
import { ensureResourceGate } from './resource-gate-boot';
import { ensureSchedules } from './schedules';
import {
  AGENT_REGISTRY,
  CONFIG,
  DB,
  KUBE,
  PLUGIN_AVAILABILITY,
  PLUGIN_HOST,
  PRICE_SOURCES,
  SECRET_STORE,
  WorkerModule,
} from './worker.module';

async function main(): Promise<void> {
  const app = await NestFactory.createApplicationContext(WorkerModule);
  const config = app.get<Config>(CONFIG);
  const db = app.get<Db>(DB);

  // A broker that is on needs its URLs and pod selector: refuse to start rather than send runs to nowhere.
  assertBrokerConfig(config);

  if (config.RUN_CREDENTIAL_BROKER === 'on' && config.BROKER_COLLECT_URL === undefined) {
    console.warn('worker: BROKER_COLLECT_URL is not set, so comment ids the broker sees are not collected');
  }

  // Before anything can start a run: a run pod must never come up unfenced (ADR 0107). A failure stops the worker.
  const fence = await applyRunNetworkPolicy(config);
  console.log(
    `worker: run network policy ${fence} (RUN_NETWORK_POLICY=${config.RUN_NETWORK_POLICY}; policies ${RUN_NETWORK_POLICY_NAME}, ${BROKER_NETWORK_POLICY_NAME})`,
  );

  // TLS, a client certificate and an API key as configured (ADR 0113); production refuses none of them by default.
  const temporal = temporalConnectionOptions(config);
  const connection = await Connection.connect(temporal);
  const nativeConnection = await NativeConnection.connect(temporal);
  try {
    const client = new Client({ connection, namespace: config.TEMPORAL_NAMESPACE, plugins: tracing.plugins });
    await ensureSchedules(client);
    await ensureResourceGate(client, poolFromConfig(config));
    const ops = temporalOps(client);
    // The grant store (Secrets the broker reads) exists only with the broker on; off builds no kube client.
    const grantBackend = config.RUN_CREDENTIAL_BROKER === 'on' ? createGrantBackend(config) : undefined;
    const worker = await Worker.create({
      connection: nativeConnection,
      namespace: config.TEMPORAL_NAMESPACE,
      taskQueue: TASK_QUEUE,
      plugins: tracing.plugins,
      workflowsPath: fileURLToPath(new URL('./workflows/index.ts', import.meta.url)),
      activities: createActivities({
        db,
        starter: client.workflow,
        gate: client.workflow,
        kube: app.get<KubeGateway>(KUBE),
        host: app.get<PluginHost>(PLUGIN_HOST),
        // Always set in production: a new run's agent plugin is checked against it.
        agents: app.get<AgentRegistry>(AGENT_REGISTRY),
        availability: app.get<PluginAvailability>(PLUGIN_AVAILABILITY),
        secrets: app.get<SecretStore>(SECRET_STORE),
        signaller: ops,
        temporal: ops,
        pollSchedules: pollScheduleOps(client),
        priceSources: app.get<PriceSourceRegistry>(PRICE_SOURCES),
        clock: systemClock,
        config,
        ...(grantBackend && {
          grants: new GrantWriter(grantBackend),
          grantReader: new GrantReader(grantBackend, {
            ttlMs: config.BROKER_GRANT_CACHE_SECONDS * 1000,
            clock: systemClock,
          }),
        }),
        // Only a worker with the broker on and an address for it collects the comment ids and change request links the broker saw.
        ...(grantBackend &&
          config.BROKER_COLLECT_URL !== undefined && {
            commentCollector: createCommentCollector({
              url: config.BROKER_COLLECT_URL,
              lookup: lookupAddresses,
              request: httpCollectRequest,
              log: { warn: (msg, meta) => activityLog.warn(msg, meta) },
            }),
          }),
        // Activity-context logger (carries workflow/activity ids); messages never include error text.
        log: {
          warn: (msg, meta) => activityLog.warn(msg, meta),
          error: (msg, meta) => activityLog.error(msg, meta),
        },
      }),
    });
    // The Temporal worker owns SIGINT/SIGTERM and drains in-flight activities; teardown happens only after it resolves.
    await worker.run();
  } finally {
    await nativeConnection.close();
    await connection.close();
    await app.close();
    await tracing.shutdown();
  }
}

main().catch((err: unknown) => {
  console.error('worker: failed', err instanceof Error ? err.message : err);
  process.exit(1);
});
