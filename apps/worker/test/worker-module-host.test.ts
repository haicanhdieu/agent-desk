import 'reflect-metadata';
import { describe, expect, it } from 'vitest';
import {
  FakePluginAvailability,
  MemorySecretStore,
  createProviderRegistry,
  stubProviderPackage,
  type PluginHost,
} from '@agentdesk/core';
import type { Db } from '@agentdesk/db';
import {
  DB,
  PLUGIN_AVAILABILITY,
  PLUGIN_HOST,
  PROVIDER_REGISTRY,
  SECRET_STORE,
  WorkerModule,
} from '../src/worker.module';

const ORG = '00000000-0000-4000-8000-0000000000a1';
const log = { warn: () => undefined };

interface ProviderDef {
  provide: symbol;
  inject?: symbol[];
  useFactory: (...args: unknown[]) => unknown;
}

/** Builds the PLUGIN_HOST the way Nest does: the factory gets the providers named in its `inject` list. */
function buildHost(availability: FakePluginAvailability): PluginHost {
  const defs = Reflect.getMetadata('providers', WorkerModule) as ProviderDef[];
  const def = defs.find((p) => p.provide === PLUGIN_HOST);
  if (!def) throw new Error('PLUGIN_HOST is not provided by the worker module');
  const registry = createProviderRegistry({
    enabled: ['fake-code', 'fake-board'],
    // The host only binds in these cases; the runtime parts are never called, so empty ones stand in.
    packages: [stubProviderPackage({ id: 'fake', runtime: { board: {}, code: {} } as never })],
    deps: () => ({
      config: {},
      fetch: globalThis.fetch,
      now: () => new Date(),
      publicOrigin: 'http://localhost',
      log,
    }),
    log,
  });
  const provided = new Map<symbol, unknown>([
    [DB, {} as Db], // bind with `credential: false` never touches the database
    [SECRET_STORE, new MemorySecretStore()],
    [PROVIDER_REGISTRY, registry],
    [PLUGIN_AVAILABILITY, availability],
  ]);
  return def.useFactory(...(def.inject ?? []).map((token) => provided.get(token))) as PluginHost;
}

const row = {
  id: '00000000-0000-4000-8000-0000000000c1',
  orgId: ORG,
  provider: 'fake',
  externalId: 'x',
  config: {},
  status: 'connected' as const,
  capabilities: { code: true, board: true },
  ownerProjectId: null,
};

describe('worker module plugin host', () => {
  it('BR-15: binds a connector disabled for the org like a removed plugin, so poll and comment intake cannot use it', async () => {
    const availability = new FakePluginAvailability();
    await availability.setOrg(ORG, 'fake-board', false, 'test');
    await availability.setOrg(ORG, 'fake-code', false, 'test');
    const bound = await buildHost(availability).bind(row, { credential: false });
    expect(bound.provider).toBeNull();
    expect(() => bound.board()).toThrow();
  });

  it('binds an enabled connector', async () => {
    const bound = await buildHost(new FakePluginAvailability()).bind(row, { credential: false });
    expect(bound.provider).not.toBeNull();
  });
});
