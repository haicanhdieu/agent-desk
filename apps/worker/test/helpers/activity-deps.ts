import {
  MemorySecretStore,
  createAdapterRegistry,
  createPluginHost,
  createProviderRegistry,
  parseConfig,
  stubProviderPackage,
  type Clock,
  type KubeGateway,
  type PluginHost,
} from '@agentdesk/core';
import { createDb, type Db } from '@agentdesk/db';
import { createActivities } from '../../src/activities';

export const unused = async (): Promise<never> => {
  throw new Error('unused');
};

export const kube: KubeGateway = {
  ensureSecret: unused,
  replaceSecretData: unused,
  readSecret: async () => null,
  deleteSecret: unused,
  ensureJob: unused,
  getRunPod: async () => null,
  streamLogs: () => ({ [Symbol.asyncIterator]: () => ({ next: unused }) }),
  exec: unused,
  deleteJob: unused,
  listRunJobs: async () => [],
  listSetupTestJobs: async () => [],
  listRunSecrets: async () => [],
  listSetupTestSecrets: async () => [],
  ensureVolumeClaim: unused,
  deleteVolumeClaim: unused,
  listRunVolumeClaims: async () => [],
};

export interface Recorded {
  gate: unknown[][];
  /** Signals sent through `gate.getHandle(...).signal`, as `[workflowId, name, ...args]`. */
  handleSignals: unknown[][];
  schedules: string[];
}

export const newRecorded = (): Recorded => ({ gate: [], handleSignals: [], schedules: [] });

/** A plugin host over a stub `fake` provider with no runtime: tests that never reach the intake just need one to exist. */
export function stubPluginHost(db: Db, clock: Clock): PluginHost {
  const log = { warn: () => undefined };
  return createPluginHost({
    db,
    secrets: new MemorySecretStore(),
    registry: createProviderRegistry({
      enabled: ['fake-code', 'fake-board'],
      packages: [stubProviderPackage({ id: 'fake' })],
      deps: () => ({
        config: {},
        fetch: globalThis.fetch,
        now: () => new Date(),
        publicOrigin: 'http://localhost',
        log,
      }),
      log,
    }),
    clock,
    log,
  });
}

export function build(warnings?: string[], rec: Recorded = newRecorded(), db?: Db) {
  const config = parseConfig({
    NODE_ENV: 'test',
    PUBLIC_ORIGIN: 'http://localhost:5173',
    DATABASE_APP_URL: 'x',
    DATABASE_OWNER_URL: 'x',
    DATABASE_ADMIN_URL: 'x',
    TEMPORAL_ADDRESS: 'x',
    TEMPORAL_NAMESPACE: 'default',
    BETTER_AUTH_SECRET: 'x'.repeat(32),
    RUNNER_IMAGE: 'img',
    ENABLE_FAKE_PROVIDER: 'true',
    FAKE_STATE_DIR: 'unused',
  });
  const clock = { now: () => new Date('2026-01-01T00:00:00Z') };
  // The default pool is lazy: nothing reads the database unless a test passes a real one.
  const pool = db ?? createDb('postgres://nobody@127.0.0.1:1/none');
  return createActivities({
    db: pool,
    kube,
    adapters: createAdapterRegistry(config, clock),
    host: stubPluginHost(pool, clock),
    secrets: { get: async () => null, put: async () => undefined, delete: async () => undefined },
    signaller: { signalRun: async () => undefined },
    clock,
    priceSources: { source: () => undefined },
    config,
    starter: { start: unused, getHandle: () => ({ executeUpdate: unused }) },
    gate: {
      signalWithStart: async (...args: unknown[]) => {
        rec.gate.push(args);
        // requestSlot ignores the returned handle (it queries `getHandle`); there is no real one to build here.
        return undefined as never;
      },
      // requestSlot reads the gate's state after signalling; an empty settled gate says the run is not queued.
      getHandle: (workflowId: string) =>
        ({
          query: async () => ({ queue: [], failed: {}, settled: true }),
          signal: async (name: string, ...args: unknown[]) => void rec.handleSignals.push([workflowId, name, ...args]),
        }) as never,
    },
    temporal: {
      isWorkflowOpen: async () => false,
      listOpenGateProjectIds: async () => [],
      resourceGateRuns: async () => [],
      releaseResourceSlot: async () => undefined,
      gateRuns: async () => [],
      releaseSlot: async () => undefined,
    },
    pollSchedules: {
      pause: async (projectId, note) => void rec.schedules.push(`pause:${projectId}:${note}`),
      unpause: async () => undefined,
      remove: async () => undefined,
      startResume: async (input) => void rec.schedules.push(`resume:${input.projectId}:${input.until}`),
    },
    ...(warnings ? { log: { warn: (msg: string) => void warnings.push(msg), error: () => undefined } } : {}),
  });
}
