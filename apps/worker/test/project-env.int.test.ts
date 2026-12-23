import pg from 'pg';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { ApplicationFailure } from '@temporalio/common';
import { MemorySecretStore, projectEnvSecretName, type SecretStore } from '@agentdesk/core';
import { createDb, type Db } from '@agentdesk/db';
import { startPg, type TestPg } from '@agentdesk/db/testing';
import {
  PROJECT_ENV_READ_CONCURRENCY,
  loadProjectEnv,
  refuseForbiddenExposed,
  setupOnlyKey,
} from '../src/activities/project-env';

const ORG_A = '77777777-7777-4777-8777-777777777771';
const ORG_B = '77777777-7777-4777-8777-777777777772';

let pgx: TestPg;
let db: Db;

/** MemorySecretStore that records reads and concurrency; a gate can hold reads in flight. */
class SpyStore extends MemorySecretStore {
  reads: string[] = [];
  inFlight = 0;
  maxInFlight = 0;
  gate: Promise<void> | null = null;
  failWith: Error | null = null;
  override async get(name: string): Promise<Record<string, string> | null> {
    this.reads.push(name);
    this.inFlight++;
    this.maxInFlight = Math.max(this.maxInFlight, this.inFlight);
    try {
      if (this.gate) await this.gate;
      if (this.failWith) throw this.failWith;
      return await super.get(name);
    } finally {
      this.inFlight--;
    }
  }
}

async function owner<T>(orgId: string, fn: (c: pg.Client) => Promise<T>): Promise<T> {
  const c = new pg.Client({ connectionString: pgx.ownerUrl });
  await c.connect();
  try {
    await c.query('begin');
    await c.query(`select set_config('app.org_id', $1, true)`, [orgId]);
    const out = await fn(c);
    await c.query('commit');
    return out;
  } finally {
    await c.end();
  }
}

async function seedProject(orgId: string): Promise<string> {
  return owner(orgId, async (c) => {
    const r = await c.query<{ id: string }>(
      `insert into projects (org_id, name, repo_path, code_connection_id, board_connection_id)
       values ($1, $2, '', null, null) returning id`,
      [orgId, `p-${Math.random()}`],
    );
    const projectId = r.rows[0]?.id ?? '';
    const k = await c.query<{ id: string }>(
      `insert into connections (org_id, provider, capabilities, external_id, account_name, owner_project_id)
       values ($1, 'fake', '{"code":true,"board":true}', $2, 'dev', $3) returning id`,
      [orgId, `fake-${orgId}`, projectId],
    );
    await c.query(
      `update projects set repo_path = $3, board_path = $3, code_connection_id = $2, board_connection_id = $2
       where id = $1`,
      [projectId, k.rows[0]?.id, `dev/demo-${Math.random()}`],
    );
    return projectId;
  });
}

async function addEntry(
  orgId: string,
  projectId: string,
  name: string,
  kind: 'plain' | 'secret',
  value: string | null,
  runnerId: string | null = null,
  mode: 'gateway' | 'setup_only' | 'exposed' = 'exposed',
  gateway: unknown = null,
): Promise<string> {
  return owner(orgId, async (c) => {
    const r = await c.query<{ id: string }>(
      `insert into project_env_vars (org_id, project_id, runner_id, name, kind, value, size_bytes, updated_by, mode, gateway)
       values ($1, $2, $6, $3, $4, $5, 1, 'u', $7, $8) returning id`,
      [
        orgId,
        projectId,
        name,
        kind,
        value,
        runnerId,
        kind === 'secret' ? mode : null,
        gateway === null ? null : JSON.stringify(gateway),
      ],
    );
    return r.rows[0]?.id ?? '';
  });
}

async function addRunner(orgId: string, projectId: string, name: string, isDefault = false): Promise<string> {
  return owner(orgId, async (c) => {
    const r = await c.query<{ id: string }>(
      `insert into runners (org_id, project_id, name, is_default) values ($1, $2, $3, $4) returning id`,
      [orgId, projectId, name, isDefault],
    );
    return r.rows[0]?.id ?? '';
  });
}

async function addSecret(store: SecretStore, orgId: string, projectId: string, name: string, value: string) {
  const id = await addEntry(orgId, projectId, name, 'secret', null);
  await store.put(projectEnvSecretName(orgId, id), { value });
  return id;
}

beforeAll(async () => {
  pgx = await startPg();
  db = createDb(pgx.appUrl);
  for (const org of [ORG_A, ORG_B]) {
    await owner(org, async (c) => {
      await c.query(`insert into organization (id, name, slug, created_at) values ($1, $2, $2, now())`, [
        org,
        `o-${org.slice(-1)}`,
      ]);
    });
  }
});

afterAll(async () => {
  await pgx.stop();
});

describe('loadProjectEnv', () => {
  it('reads the entries of the given runner only; another runner of the project is absent (BR-3)', async () => {
    const p = await seedProject(ORG_A);
    const large = await addRunner(ORG_A, p, 'Large', true);
    const small = await addRunner(ORG_A, p, 'Small');
    const store = new SpyStore();
    await addEntry(ORG_A, p, 'LARGE_PLAIN', 'plain', 'l', large);
    await addEntry(ORG_A, p, 'SMALL_PLAIN', 'plain', 's', small);
    const largeSecret = await addEntry(ORG_A, p, 'LARGE_SECRET', 'secret', null, large);
    await store.put(projectEnvSecretName(ORG_A, largeSecret), { value: 'lv' });
    const smallSecret = await addEntry(ORG_A, p, 'SMALL_SECRET', 'secret', null, small);
    await store.put(projectEnvSecretName(ORG_A, smallSecret), { value: 'sv' });
    const out = await loadProjectEnv(db, store, { orgId: ORG_A, projectId: p, runnerId: large });
    expect(out.plain).toEqual([{ name: 'LARGE_PLAIN', value: 'l' }]);
    expect(out.secrets).toEqual({ LARGE_SECRET: 'lv' });
    expect(store.reads).toEqual([projectEnvSecretName(ORG_A, largeSecret)]);
  });

  it('returns an empty result for a project without entries', async () => {
    const p = await seedProject(ORG_A);
    expect(await loadProjectEnv(db, new SpyStore(), { orgId: ORG_A, projectId: p, runnerId: null })).toEqual({
      plain: [],
      secrets: {},
      setupOnly: {},
      gateway: [],
    });
  });

  it('returns plain values verbatim and secret values by name', async () => {
    const p = await seedProject(ORG_A);
    const store = new SpyStore();
    await addEntry(ORG_A, p, 'SPACED', 'plain', '  a b  ');
    await addEntry(ORG_A, p, 'EMPTY', 'plain', '');
    await addSecret(store, ORG_A, p, 'TOKEN', 's3cr3t value ');
    const out = await loadProjectEnv(db, store, { orgId: ORG_A, projectId: p, runnerId: null });
    expect([...out.plain].sort((a, b) => a.name.localeCompare(b.name))).toEqual([
      { name: 'EMPTY', value: '' },
      { name: 'SPACED', value: '  a b  ' },
    ]);
    expect(out.secrets).toEqual({ TOKEN: 's3cr3t value ' });
  });

  it('keeps secrets named like Object.prototype members as own keys', async () => {
    const p = await seedProject(ORG_A);
    const store = new SpyStore();
    for (const name of ['__proto__', 'toString', 'constructor', 'valueOf']) {
      await addSecret(store, ORG_A, p, name, `v-${name}`);
    }
    const out = await loadProjectEnv(db, store, { orgId: ORG_A, projectId: p, runnerId: null });
    expect(Object.keys(out.secrets).sort()).toEqual(['__proto__', 'constructor', 'toString', 'valueOf']);
    expect(Object.hasOwn(out.secrets, '__proto__')).toBe(true);
    expect(Object.getOwnPropertyDescriptor(out.secrets, '__proto__')?.value).toBe('v-__proto__');
    expect(Object.getPrototypeOf(out.secrets)).toBe(Object.prototype);
  });

  it('reads at most the concurrency limit of secrets at once', async () => {
    const p = await seedProject(ORG_A);
    const store = new SpyStore();
    for (let i = 0; i < 25; i++) await addSecret(store, ORG_A, p, `S_${i}`, `v${i}`);
    let release: () => void = () => {};
    store.gate = new Promise<void>((r) => (release = r));
    const pending = loadProjectEnv(db, store, { orgId: ORG_A, projectId: p, runnerId: null });
    await expect.poll(() => store.inFlight).toBe(PROJECT_ENV_READ_CONCURRENCY);
    release();
    const out = await pending;
    expect(Object.keys(out.secrets)).toHaveLength(25);
    expect(store.maxInFlight).toBe(PROJECT_ENV_READ_CONCURRENCY);
    expect(store.reads).toHaveLength(25);
  });

  it('never reads an orphan Secret, another project, or another org', async () => {
    const p = await seedProject(ORG_A);
    const other = await seedProject(ORG_A);
    const otherOrg = await seedProject(ORG_B);
    const store = new SpyStore();
    const mine = await addSecret(store, ORG_A, p, 'MINE', 'm');
    const sibling = await addSecret(store, ORG_A, other, 'SIBLING', 'x');
    const foreign = await addSecret(store, ORG_B, otherOrg, 'FOREIGN', 'y');
    await store.put(projectEnvSecretName(ORG_A, '00000000-0000-4000-8000-000000000000'), { value: 'orphan' });
    const out = await loadProjectEnv(db, store, { orgId: ORG_A, projectId: p, runnerId: null });
    expect(out.secrets).toEqual({ MINE: 'm' });
    expect(store.reads).toEqual([projectEnvSecretName(ORG_A, mine)]);
    expect(store.reads).not.toContain(projectEnvSecretName(ORG_A, sibling));
    expect(store.reads).not.toContain(projectEnvSecretName(ORG_B, foreign));
  });

  it('does not return another org rows even with that org project id', async () => {
    const otherOrg = await seedProject(ORG_B);
    await addEntry(ORG_B, otherOrg, 'B_PLAIN', 'plain', 'b');
    const out = await loadProjectEnv(db, new SpyStore(), { orgId: ORG_A, projectId: otherOrg, runnerId: null });
    expect(out).toEqual({ plain: [], secrets: {}, setupOnly: {}, gateway: [] });
  });

  it('fails non-retryably naming only the variable when the Secret is missing', async () => {
    const p = await seedProject(ORG_A);
    const store = new SpyStore();
    await addEntry(ORG_A, p, 'GONE', 'secret', null);
    const err = await loadProjectEnv(db, store, { orgId: ORG_A, projectId: p, runnerId: null }).catch(
      (e: unknown) => e,
    );
    expect(err).toBeInstanceOf(ApplicationFailure);
    expect((err as ApplicationFailure).nonRetryable).toBe(true);
    expect((err as ApplicationFailure).message).toContain('GONE');
  });

  it('fails non-retryably when the Secret has no value key', async () => {
    const p = await seedProject(ORG_A);
    const store = new SpyStore();
    const id = await addEntry(ORG_A, p, 'NOKEY', 'secret', null);
    await store.put(projectEnvSecretName(ORG_A, id), { other: 'leaky-value' });
    const err = await loadProjectEnv(db, store, { orgId: ORG_A, projectId: p, runnerId: null }).catch(
      (e: unknown) => e,
    );
    expect((err as ApplicationFailure).nonRetryable).toBe(true);
    expect((err as ApplicationFailure).message).toContain('NOKEY');
    expect((err as ApplicationFailure).message).not.toContain('leaky-value');
  });

  it('fails retryably with no value in the message on a store read error', async () => {
    const p = await seedProject(ORG_A);
    const store = new SpyStore();
    await addSecret(store, ORG_A, p, 'TOKEN', 'topsecret');
    store.failWith = new Error('boom topsecret');
    const err = await loadProjectEnv(db, store, { orgId: ORG_A, projectId: p, runnerId: null }).catch(
      (e: unknown) => e,
    );
    expect(err).toBeInstanceOf(Error);
    expect((err as { nonRetryable?: boolean }).nonRetryable).not.toBe(true);
    expect((err as Error).message).not.toContain('topsecret');
  });
});

const GW = { hosts: ['api.example.com'], attach: { kind: 'header', name: 'Authorization', scheme: 'Bearer' } };

async function setPolicy(orgId: string, policy: 'allowed' | 'owner_only' | 'forbidden'): Promise<void> {
  await owner(orgId, (c) =>
    c.query(
      `insert into org_secret_policies (org_id, exposed_secrets) values ($1, $2)
       on conflict (org_id) do update set exposed_secrets = excluded.exposed_secrets`,
      [orgId, policy],
    ),
  );
}

describe('loadProjectEnv by mode', () => {
  it('sorts the secrets by mode: Exposed in secrets, Setup only apart, Gateway with its spec and id', async () => {
    const p = await seedProject(ORG_A);
    const store = new SpyStore();
    const exposed = await addEntry(ORG_A, p, 'E_EXPOSED', 'secret', null, null, 'exposed');
    const setup = await addEntry(ORG_A, p, 'E_SETUP', 'secret', null, null, 'setup_only');
    const gw = await addEntry(ORG_A, p, 'E_GW', 'secret', null, null, 'gateway', GW);
    for (const [id, v] of [
      [exposed, 'ev'],
      [setup, 'sv'],
      [gw, 'gv'],
    ] as const) {
      await store.put(projectEnvSecretName(ORG_A, id), { value: v });
    }
    const out = await loadProjectEnv(db, store, { orgId: ORG_A, projectId: p, runnerId: null });
    expect(out.secrets).toEqual({ E_EXPOSED: 'ev' });
    expect(out.setupOnly).toEqual({ E_SETUP: 'sv' });
    expect(out.gateway).toEqual([{ id: gw, name: 'E_GW', value: 'gv', spec: GW }]);
  });

  it('names the Setup only key apart from the variable name', () => {
    expect(setupOnlyKey('E_SETUP')).not.toBe('E_SETUP');
    expect(setupOnlyKey('E_SETUP')).toMatch(/^[-._a-zA-Z0-9]+$/);
  });
});

describe('refuseForbiddenExposed', () => {
  const ref = (p: string, runnerId: string | null = null) => ({ orgId: ORG_A, projectId: p, runnerId });

  it('refuses under Forbidden, naming the Exposed variables and never a value', async () => {
    const p = await seedProject(ORG_A);
    await addEntry(ORG_A, p, 'E_ONE', 'secret', null, null, 'exposed');
    await addEntry(ORG_A, p, 'E_TWO', 'secret', null, null, 'exposed');
    await addEntry(ORG_A, p, 'E_SETUP', 'secret', null, null, 'setup_only');
    await setPolicy(ORG_A, 'forbidden');
    const err = await refuseForbiddenExposed(db, ref(p)).catch((e: unknown) => e);
    expect(err).toBeInstanceOf(ApplicationFailure);
    expect((err as ApplicationFailure).nonRetryable).toBe(true);
    expect((err as ApplicationFailure).message).toBe(
      'Exposed secrets are turned off for this organization: E_ONE, E_TWO',
    );
    await setPolicy(ORG_A, 'allowed');
  });

  it('passes under Forbidden when the runner has no Exposed secret', async () => {
    const p = await seedProject(ORG_A);
    await addEntry(ORG_A, p, 'E_SETUP', 'secret', null, null, 'setup_only');
    await addEntry(ORG_A, p, 'E_GW', 'secret', null, null, 'gateway', GW);
    await setPolicy(ORG_A, 'forbidden');
    await expect(refuseForbiddenExposed(db, ref(p))).resolves.toBeUndefined();
    await setPolicy(ORG_A, 'allowed');
  });

  it('passes under Allowed and Owner only with an Exposed secret (BR-37)', async () => {
    const p = await seedProject(ORG_A);
    await addEntry(ORG_A, p, 'E_ONE', 'secret', null, null, 'exposed');
    await setPolicy(ORG_A, 'owner_only');
    await expect(refuseForbiddenExposed(db, ref(p))).resolves.toBeUndefined();
    await setPolicy(ORG_A, 'allowed');
    await expect(refuseForbiddenExposed(db, ref(p))).resolves.toBeUndefined();
  });

  it('checks only the given runner, and only the names the filter picks', async () => {
    const p = await seedProject(ORG_A);
    const a = await addRunner(ORG_A, p, 'A', true);
    const b = await addRunner(ORG_A, p, 'B');
    await addEntry(ORG_A, p, 'E_ONE', 'secret', null, a, 'exposed');
    await addEntry(ORG_A, p, 'E_TWO', 'secret', null, b, 'exposed');
    await setPolicy(ORG_A, 'forbidden');
    await expect(refuseForbiddenExposed(db, ref(p, a), (n) => n === 'E_TWO')).resolves.toBeUndefined();
    const err = await refuseForbiddenExposed(db, ref(p, b)).catch((e: unknown) => e);
    expect((err as Error).message).toContain('E_TWO');
    expect((err as Error).message).not.toContain('E_ONE');
    await setPolicy(ORG_A, 'allowed');
  });

  it('reads only its own org policy (org A forbidden does not refuse org B)', async () => {
    const pb = await seedProject(ORG_B);
    await owner(ORG_B, async (c) => {
      await c.query(
        `insert into project_env_vars (org_id, project_id, name, kind, size_bytes, updated_by, mode)
         values ($1, $2, 'B_EXPOSED', 'secret', 1, 'u', 'exposed')`,
        [ORG_B, pb],
      );
    });
    await setPolicy(ORG_A, 'forbidden');
    await expect(refuseForbiddenExposed(db, { orgId: ORG_B, projectId: pb, runnerId: null })).resolves.toBeUndefined();
    await setPolicy(ORG_A, 'allowed');
  });
});
