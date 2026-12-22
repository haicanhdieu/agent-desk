import { afterEach, describe, expect, it, vi } from 'vitest';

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
}));
vi.mock('../src/activities', () => ({ createActivities: vi.fn(() => ({})) }));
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
});
