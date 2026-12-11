import { afterEach, describe, expect, it, vi } from 'vitest';

const order: string[] = [];
const pool = { cpuMillicores: 4000, memoryMiB: 8192 };
const config = { TEMPORAL_ADDRESS: 'temporal:7233', TEMPORAL_NAMESPACE: 'default' };

const mocks = vi.hoisted(() => ({
  ensureResourceGate: vi.fn(),
  ensureSchedules: vi.fn(),
  ensureWebhookChecks: vi.fn(),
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
vi.mock('../src/webhook-check-boot', () => ({ ensureWebhookChecks: mocks.ensureWebhookChecks }));
vi.mock('../src/worker.module', () => ({
  WorkerModule: class {},
  CONFIG: 'CONFIG',
  DB: 'DB',
  KUBE: 'KUBE',
  PLUGIN_HOST: 'PLUGIN_HOST',
  SECRET_STORE: 'SECRET_STORE',
  PRICE_SOURCES: 'PRICE_SOURCES',
}));

afterEach(() => {
  vi.resetModules();
  order.length = 0;
});

describe('worker boot', () => {
  it('starts the resource gate with the configured pool before the worker is created', async () => {
    mocks.poolFromConfig.mockReturnValue(pool);
    mocks.ensureSchedules.mockImplementation(async () => void order.push('schedules'));
    mocks.ensureResourceGate.mockImplementation(async () => void order.push('gate'));
    mocks.ensureWebhookChecks.mockImplementation(async () => void order.push('webhook-checks'));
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
    expect(mocks.ensureWebhookChecks).not.toHaveBeenCalled();
    expect(order).toEqual(['schedules', 'gate', 'worker']);
  });
});
