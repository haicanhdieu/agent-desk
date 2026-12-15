import { BUILTIN_LOGIN_PACKAGES, LoginRegistry, type SecretStore } from '@agentdesk/core';
import { createDb } from '@agentdesk/db';
import { afterEach, describe, expect, it } from 'vitest';
import { parseConfig } from '../config/config.schema';
import { AuthFacade } from './auth-facade';

const CLOSED = 'postgres://smoke:smoke@127.0.0.1:1/smoke';
const config = parseConfig({
  PUBLIC_ORIGIN: 'http://localhost:3000',
  DATABASE_APP_URL: CLOSED,
  DATABASE_OWNER_URL: CLOSED,
  DATABASE_ADMIN_URL: CLOSED,
  TEMPORAL_ADDRESS: '127.0.0.1:1',
  TEMPORAL_NAMESPACE: 'smoke',
  BETTER_AUTH_SECRET: 'smoke-test-secret-smoke-test-secret',
  RUNNER_IMAGE: 'smoke-runner',
  NODE_ENV: 'development',
});
const secrets: SecretStore = {
  get: () => Promise.resolve(null),
  put: () => Promise.resolve(),
  delete: () => Promise.resolve(),
} as unknown as SecretStore;

const dbs: Array<ReturnType<typeof createDb>> = [];
afterEach(async () => {
  await Promise.all(dbs.splice(0).map((d) => d.close()));
});

describe('AuthFacade.create with the database unreachable', () => {
  it('starts with no methods instead of failing, so the liveness probe can answer', async () => {
    const db = createDb(CLOSED);
    dbs.push(db);
    const errors: unknown[] = [];
    const facade = await AuthFacade.create({
      config,
      db,
      secrets,
      registry: new LoginRegistry(BUILTIN_LOGIN_PACKAGES),
      fetch: (input, init) => globalThis.fetch(input, init),
      clock: () => Date.now(),
      onRefreshError: (e) => errors.push(e),
    });
    expect(facade.methods()).toEqual([]);
    // Not read yet: the first-run setup must not be offered on a guess.
    expect(facade.setupRequired()).toBe(false);
    // The first refresh tries the database again (the boot gate keeps requests out until it answers).
    await facade.refreshIfChanged();
    expect(errors).toHaveLength(1);
  });
});
