import { afterEach, describe, expect, it, vi } from 'vitest';
import { GrantReader, GrantWriter } from '@agentdesk/core';

const order: string[] = [];
const pool = { cpuMillicores: 4000, memoryMiB: 8192 };
const config: Record<string, unknown> = { TEMPORAL_ADDRESS: 'temporal:7233', TEMPORAL_NAMESPACE: 'default' };

const mocks = vi.hoisted(() => ({
  ensureResourceGate: vi.fn(),
  ensureSchedules: vi.fn(),
  workerCreate: vi.fn(),
  workerRun: vi.fn(),
  poolFromConfig: vi.fn(),
  appClose: vi.fn(),
  clientCtor: vi.fn(),
  createActivities: vi.fn((_deps: unknown) => ({})),
  createGrantBackend: vi.fn((_c: unknown) => ({ tag: 'backend' })),
}));

vi.mock('../src/tracing', () => ({
  tracing: { plugins: [], shutdown: vi.fn(async () => undefined) },
}));
vi.mock('@nestjs/core', () => ({
  NestFactory: {
    createApplicationContext: vi.fn(async () => ({
      get: (token: unknown) => (token === 'CONFIG' ? config : {}),
      close: mocks.appClose,
    })),
  },
}));
vi.mock('@temporalio/activity', () => ({ log: { warn: vi.fn(), error: vi.fn() } }));
vi.mock('@temporalio/client', () => ({
  Connection: { connect: vi.fn(async () => ({ close: vi.fn(async () => undefined) })) },
  Client: vi.fn(function (this: { workflow: object }, opts: unknown) {
    mocks.clientCtor(opts);
    this.workflow = {};
  }),
}));
vi.mock('@temporalio/worker', () => ({
  NativeConnection: { connect: vi.fn(async () => ({ close: vi.fn(async () => undefined) })) },
  Worker: { create: mocks.workerCreate },
}));
vi.mock('@agentdesk/core', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@agentdesk/core')>()),
  poolFromConfig: mocks.poolFromConfig,
  createGrantBackend: mocks.createGrantBackend,
}));
vi.mock('../src/activities', () => ({ createActivities: mocks.createActivities }));
vi.mock('../src/activities/poll-ops', () => ({ pollScheduleOps: vi.fn(() => ({})) }));
vi.mock('../src/activities/temporal-ops', () => ({ temporalOps: vi.fn(() => ({})) }));
vi.mock('../src/resource-gate-boot', () => ({ ensureResourceGate: mocks.ensureResourceGate }));
vi.mock('../src/schedules', () => ({ ensureSchedules: mocks.ensureSchedules }));
vi.mock('../src/worker.module', () => ({
  WorkerModule: class {},
  CONFIG: 'CONFIG',
  DB: 'DB',
  KUBE: 'KUBE',
  PLUGIN_HOST: 'PLUGIN_HOST',
  AGENT_REGISTRY: 'AGENT_REGISTRY',
  PLUGIN_AVAILABILITY: 'PLUGIN_AVAILABILITY',
  SECRET_STORE: 'SECRET_STORE',
  PRICE_SOURCES: 'PRICE_SOURCES',
}));

afterEach(() => {
  vi.resetModules();
  vi.restoreAllMocks();
  for (const k of Object.keys(config)) if (k !== 'TEMPORAL_ADDRESS' && k !== 'TEMPORAL_NAMESPACE') delete config[k];
  order.length = 0;
});

describe('worker boot', () => {
  it('starts the resource gate with the configured pool before the worker is created', async () => {
    Object.assign(config, { RUN_CREDENTIAL_BROKER: 'off', KUBE_MODE: 'fake' });
    mocks.poolFromConfig.mockReturnValue(pool);
    mocks.ensureSchedules.mockImplementation(async () => void order.push('schedules'));
    mocks.ensureResourceGate.mockImplementation(async () => void order.push('gate'));
    mocks.workerCreate.mockImplementation(async () => {
      order.push('worker');
      return { run: mocks.workerRun };
    });
    mocks.workerRun.mockResolvedValue(undefined);

    await import('../src/main');
    await vi.waitFor(() => expect(mocks.workerRun).toHaveBeenCalled());

    expect(mocks.poolFromConfig).toHaveBeenCalledWith(config);
    expect(mocks.ensureResourceGate).toHaveBeenCalledTimes(1);
    expect(mocks.ensureResourceGate).toHaveBeenCalledWith(expect.objectContaining({ workflow: {} }), pool);
    expect(order).toEqual(['schedules', 'gate', 'worker']);
  });

  it('refuses to start when the broker is on without its URLs and selector', async () => {
    Object.assign(config, { RUN_CREDENTIAL_BROKER: 'on', KUBE_MODE: 'incluster', RUN_NETWORK_POLICY: 'external' });
    const fail = vi.spyOn(console, 'error').mockImplementation(() => undefined);
    const exit = vi.spyOn(process, 'exit').mockImplementation((() => undefined) as never);

    await import('../src/main');
    await vi.waitFor(() => expect(exit).toHaveBeenCalledWith(1));

    expect(fail).toHaveBeenCalledWith(
      'worker: failed',
      expect.stringContaining(
        'RUN_CREDENTIAL_BROKER=on needs BROKER_PROXY_URL, BROKER_HEALTH_URL, BROKER_POD_SELECTOR',
      ),
    );
    expect(mocks.workerCreate).not.toHaveBeenCalled();
  });

  it('names both network policies in the start log', async () => {
    Object.assign(config, { RUN_CREDENTIAL_BROKER: 'off', KUBE_MODE: 'fake' });
    mocks.poolFromConfig.mockReturnValue(pool);
    mocks.workerCreate.mockResolvedValue({ run: mocks.workerRun });
    mocks.workerRun.mockResolvedValue(undefined);
    const log = vi.spyOn(console, 'log').mockImplementation(() => undefined);

    await import('../src/main');
    await vi.waitFor(() => expect(mocks.workerRun).toHaveBeenCalled());

    const line = log.mock.calls.map((c) => String(c[0])).find((l) => l.includes('network polic'));
    expect(line).toContain('agentdesk-run-pods');
    expect(line).toContain('agentdesk-broker');
  });

  it('passes the grant writer and reader into the activities when the broker is on', async () => {
    Object.assign(config, { RUN_CREDENTIAL_BROKER: 'on', KUBE_MODE: 'fake', BROKER_GRANT_CACHE_SECONDS: 7 });
    mocks.poolFromConfig.mockReturnValue(pool);
    mocks.workerCreate.mockResolvedValue({ run: mocks.workerRun });
    mocks.workerRun.mockResolvedValue(undefined);

    await import('../src/main');
    await vi.waitFor(() => expect(mocks.workerRun).toHaveBeenCalled());

    expect(mocks.createGrantBackend).toHaveBeenCalledWith(config);
    const deps = mocks.createActivities.mock.calls[0]?.[0] as { grants?: unknown; grantReader?: unknown };
    expect(deps.grants).toBeInstanceOf(GrantWriter);
    expect(deps.grantReader).toBeInstanceOf(GrantReader);
  });

  it.each([
    ['on', undefined, 1],
    ['on', 'http://broker.test:3129', 0],
    ['off', undefined, 0],
  ])(
    'broker %s with collect address %s warns %i time(s) that comments are not collected',
    async (broker, url, times) => {
      Object.assign(config, { RUN_CREDENTIAL_BROKER: broker, KUBE_MODE: 'fake', BROKER_COLLECT_URL: url });
      mocks.poolFromConfig.mockReturnValue(pool);
      mocks.workerCreate.mockResolvedValue({ run: mocks.workerRun });
      mocks.workerRun.mockResolvedValue(undefined);
      const warned = vi.spyOn(console, 'warn').mockImplementation(() => undefined);

      await import('../src/main');
      await vi.waitFor(() => expect(mocks.workerRun).toHaveBeenCalled());

      const lines = warned.mock.calls.map((c) => String(c[0])).filter((l) => l.includes('BROKER_COLLECT_URL'));
      expect(lines).toHaveLength(times);
    },
  );

  it.each([
    ['on', 'http://broker.test:3129', 'function'],
    ['on', undefined, 'undefined'],
    ['off', 'http://broker.test:3129', 'undefined'],
  ])('broker %s with collect address %s gives the activities a comment collector: %s', async (broker, url, kind) => {
    Object.assign(config, { RUN_CREDENTIAL_BROKER: broker, KUBE_MODE: 'fake', BROKER_COLLECT_URL: url });
    mocks.poolFromConfig.mockReturnValue(pool);
    mocks.workerCreate.mockResolvedValue({ run: mocks.workerRun });
    mocks.workerRun.mockResolvedValue(undefined);
    vi.spyOn(console, 'warn').mockImplementation(() => undefined);
    mocks.createActivities.mockClear();

    await import('../src/main');
    await vi.waitFor(() => expect(mocks.workerRun).toHaveBeenCalled());

    const deps = mocks.createActivities.mock.calls[0]?.[0] as { commentCollector?: { collect?: unknown } };
    expect(typeof deps.commentCollector?.collect).toBe(kind);
  });

  it('builds no grant store when the broker is off', async () => {
    Object.assign(config, { RUN_CREDENTIAL_BROKER: 'off', KUBE_MODE: 'fake' });
    mocks.poolFromConfig.mockReturnValue(pool);
    mocks.workerCreate.mockResolvedValue({ run: mocks.workerRun });
    mocks.workerRun.mockResolvedValue(undefined);

    await import('../src/main');
    await vi.waitFor(() => expect(mocks.workerRun).toHaveBeenCalled());

    expect(mocks.createGrantBackend).not.toHaveBeenCalled();
    const deps = mocks.createActivities.mock.calls[0]?.[0] as { grants?: unknown; grantReader?: unknown };
    expect(deps.grants).toBeUndefined();
    expect(deps.grantReader).toBeUndefined();
  });
});
