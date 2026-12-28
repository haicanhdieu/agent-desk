import { createHash, randomUUID } from 'node:crypto';
import { and, eq } from 'drizzle-orm';
import pg, { type QueryResultRow } from 'pg';
import { Logger } from '@nestjs/common';
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from 'vitest';
import { projectEnvSecretName } from '@agentdesk/core';
import { projectEnvVars, rules, runners, runs, setupScriptVersions, setupTests, withOrg, type Db } from '@agentdesk/db';
import {
  NetworkProfile,
  RUNNERS_MAX_PER_PROJECT,
  type Page,
  type ProjectDto,
  type RunnerDto,
  type RunnerNetworkAccess,
} from '@agentdesk/contracts';
import { duplicateRunner } from '../src/runners/runner-duplicate';
import { createTestApp, type TestApp } from './helpers/app';
import { createOrg, inviteAndLogin, userIdOf } from './helpers/auth';
import { expectContract } from './helpers/contract';
import { freshStateDir, installFake, makeProject } from './helpers/fixtures';
import { customRole, loginWithRole } from './helpers/project-env';
import {
  createRunner,
  defaultRunnerId,
  dropNetworkProfileRows,
  putRunnerNetwork,
  putRunnerSize,
} from './helpers/runners';

let t: TestApp;
let orgA: string;
let orgB: string;
let owner: string;
let bob: string;
let conn: string;

beforeAll(async () => {
  t = await createTestApp({ env: { FAKE_STATE_DIR: freshStateDir() }, wideFakeRepos: true });
  orgA = (await createOrg(t, 'Runners A', 'runners-a')).id;
  orgB = (await createOrg(t, 'Runners B', 'runners-b')).id;
  owner = await inviteAndLogin(t, orgA, 'rn-owner', 'owner', { type: 'org' });
  bob = await inviteAndLogin(t, orgB, 'rn-bob', 'owner', { type: 'org' });
  conn = await installFake(t, owner);
});
afterAll(async () => {
  await t.close();
});

const send = (method: 'GET' | 'POST' | 'PUT' | 'PATCH' | 'DELETE', url: string, cookie: string, payload?: object) =>
  t.app.inject({ method, url, headers: { cookie }, ...(payload === undefined ? {} : { payload }) });

/** A fresh project of org A (it is created with its Default runner). */
const newProject = async (): Promise<string> => (await makeProject(t, owner, conn)).projectId;

/** One statement as the app role inside the org's RLS scope. */
async function asOrg(orgId: string, text: string, params: unknown[] = []): Promise<{ rows: QueryResultRow[] }> {
  const client = await t.db.pool.connect();
  try {
    await client.query('begin');
    await client.query("select set_config('app.org_id', $1, true)", [orgId]);
    const res = await client.query(text, params);
    await client.query('commit');
    return res;
  } catch (err) {
    await client.query('rollback');
    throw err;
  } finally {
    client.release();
  }
}

async function setLimits(projectId: string, cpuMax: number, memMax: number): Promise<void> {
  for (const [dimension, maximum] of [
    ['cpu', cpuMax],
    ['memory', memMax],
  ] as const) {
    await t.db.pool.query(
      `insert into platform_org_allocations (target_org_id, dimension, guaranteed, maximum)
       values ($1, $2, 0, $3)
       on conflict (target_org_id, dimension) do update set maximum = excluded.maximum`,
      [orgA, dimension, maximum * 4],
    );
    await asOrg(
      orgA,
      `insert into resource_allocations (org_id, project_id, dimension, guaranteed, maximum)
       values ($1, $2, $3, 0, $4)
       on conflict (org_id, project_id, dimension) do update set maximum = excluded.maximum`,
      [orgA, projectId, dimension, maximum],
    );
  }
}

const mirrorOf = async (projectId: string) =>
  (
    await asOrg(orgA, 'select runner_cpu_millicores as cpu, runner_memory_mib as mem from projects where id = $1', [
      projectId,
    ])
  ).rows[0];

const listOf = async (projectId: string, cookie = owner): Promise<RunnerDto[]> =>
  (
    expectContract(
      'runners.list',
      await send('GET', `/api/projects/${projectId}/runners?pageSize=100`, cookie),
    ) as Page<RunnerDto>
  ).items;

const SIZE = { cpuMillicores: 1000, memoryMiB: 2048 };

async function seedRule(projectId: string, name: string, runnerId: string | null, enabled = true): Promise<string> {
  return withOrg(t.db, orgA, async (tx) => {
    const [row] = await tx
      .insert(rules)
      .values({
        orgId: orgA,
        projectId,
        name,
        command: name,
        triggerType: 'command',
        triggerConfig: { command: name, target: 'any', labelFilter: [] },
        prompt: 'p',
        runnerId,
        enabled,
      })
      .returning({ id: rules.id });
    if (!row) throw new Error('no rule');
    return row.id;
  });
}

async function seedRun(projectId: string, runnerId: string, status: string): Promise<void> {
  await withOrg(t.db, orgA, async (tx) => {
    await tx.insert(runs).values({
      orgId: orgA,
      projectId,
      runnerId,
      runnerName: 'x',
      command: 'fix',
      skillName: 'fix',
      ticketRef: `rn-${randomUUID().slice(0, 8)}`,
      ticketKind: 'issue',
      checkoutRef: 'refs/heads/main',
      triggerSource: 'webhook',
      status,
    });
  });
}

describe('runners list and get', () => {
  it('lists the default first, then by name ignoring case, with the platform default size', async () => {
    const p = await newProject();
    await createRunner(t, owner, p, { name: 'beta' });
    await createRunner(t, owner, p, { name: 'Alpha' });
    const items = await listOf(p);
    expect(items.map((r) => r.name)).toEqual(['Default', 'Alpha', 'beta']);
    expect(items[0]).toMatchObject({ isDefault: true, size: null, variables: 0, secrets: 0, projectId: p });
    expect(items[0]?.effectiveSize.cpuMillicores).toBeGreaterThan(0);
    expect(items.filter((r) => r.isDefault)).toHaveLength(1);
  });

  it('GET returns one runner with its own counts', async () => {
    const p = await newProject();
    const r = await createRunner(t, owner, p, { name: 'Counted', description: 'for builds' });
    await withOrg(t.db, orgA, async (tx) => {
      await tx.insert(projectEnvVars).values([
        {
          orgId: orgA,
          projectId: p,
          runnerId: r.id,
          name: 'A_VAR',
          kind: 'plain',
          value: 'v',
          sizeBytes: 6,
          updatedBy: 'x',
        },
        {
          orgId: orgA,
          projectId: p,
          runnerId: r.id,
          name: 'B_VAR',
          kind: 'plain',
          value: 'v',
          sizeBytes: 6,
          updatedBy: 'x',
        },
        {
          orgId: orgA,
          projectId: p,
          runnerId: r.id,
          name: 'S_VAR',
          kind: 'secret',
          value: null,
          sizeBytes: 5,
          updatedBy: 'x',
        },
      ]);
    });
    const got = expectContract('runners.get', await send('GET', `/api/runners/${r.id}`, owner)) as RunnerDto;
    expect(got).toMatchObject({ id: r.id, name: 'Counted', description: 'for builds', variables: 2, secrets: 1 });
    expect((await listOf(p)).find((x) => x.isDefault)).toMatchObject({ variables: 0, secrets: 0 });
  });

  it('usage.rules counts the spawners that name a runner, and Project default followers on the default runner only', async () => {
    const p = await newProject();
    const def = await defaultRunnerId(t, orgA, p);
    const other = await createRunner(t, owner, p, { name: 'Other' });
    await seedRule(p, 'on-default', null);
    await seedRule(p, 'on-other', other.id);
    await seedRule(p, 'on-other-off', other.id, false);
    const items = await listOf(p);
    expect(items.find((r) => r.id === def)?.usage.rules).toBe(1);
    expect(items.find((r) => r.id === other.id)?.usage.rules).toBe(2);
    await send('POST', `/api/runners/${other.id}/default`, owner);
    const moved = await listOf(p);
    expect(moved.find((r) => r.id === def)?.usage.rules).toBe(0);
    expect(moved.find((r) => r.id === other.id)?.usage.rules).toBe(3);
  });

  it('usage.blockingRuns counts runs that are not final or keep a session', async () => {
    const p = await newProject();
    const r = await createRunner(t, owner, p, { name: 'Busy' });
    await seedRun(p, r.id, 'running');
    await seedRun(p, r.id, 'failed');
    expect((await listOf(p)).find((x) => x.id === r.id)?.usage.blockingRuns).toBe(1);
  });

  it('aboveMaximum is true once the project maximum drops below the runner size', async () => {
    const p = await newProject();
    await setLimits(p, 4000, 8192);
    const r = await createRunner(t, owner, p, { name: 'Big' });
    expect((await putRunnerSize(t, owner, r.id, SIZE)).statusCode).toBe(200);
    expect((await listOf(p)).find((x) => x.id === r.id)?.aboveMaximum).toBe(false);
    await setLimits(p, 500, 8192);
    const after = (await listOf(p)).find((x) => x.id === r.id);
    expect(after).toMatchObject({ aboveMaximum: true, size: SIZE });
  });

  it('setupState is none, untested, passed, failed and changed from the runner script and last test', async () => {
    const p = await newProject();
    const r = await createRunner(t, owner, p, { name: 'Scripted' });
    const state = async () => (await listOf(p)).find((x) => x.id === r.id)?.setupState;
    expect(await state()).toEqual({ version: null, lastTest: null });
    const sha = (s: string) => createHash('sha256').update(s, 'utf8').digest('hex');
    const user = await userIdOf(t, 'rn-owner');
    const addScript = (version: number, body: string) =>
      withOrg(t.db, orgA, (tx) =>
        tx
          .insert(setupScriptVersions)
          .values({ orgId: orgA, projectId: p, runnerId: r.id, version, body, createdBy: user }),
      );
    const addTest = (status: string, script: string, exitCode: number | null, finished: boolean) =>
      withOrg(t.db, orgA, (tx) =>
        tx.insert(setupTests).values({
          orgId: orgA,
          projectId: p,
          runnerId: r.id,
          status,
          scriptSha256: sha(script),
          exitCode,
          finishedAt: finished ? new Date() : null,
          startedBy: user,
        }),
      );
    await addScript(1, 'echo one');
    expect(await state()).toEqual({ version: 1, lastTest: null });
    await addTest('passed', 'echo one', 0, true);
    expect((await state())?.lastTest).toMatchObject({ status: 'passed', exitCode: 0, matchesCurrentScript: true });
    await addTest('failed', 'echo one', 2, true);
    expect((await state())?.lastTest).toMatchObject({ status: 'failed', exitCode: 2, matchesCurrentScript: true });
    await addScript(2, 'echo two');
    expect(await state()).toMatchObject({ version: 2, lastTest: { status: 'failed', matchesCurrentScript: false } });
  });

  it('a caller with setup:read and no rule:read sees counts only, never spawner names', async () => {
    const p = await newProject();
    await seedRule(p, 'secret-spawner-name', null);
    const role = await customRole(t, orgA, ['setup:read']);
    const reader = await loginWithRole(t, orgA, 'rn-reader', role);
    const res = await send('GET', `/api/projects/${p}/runners`, reader);
    expect(res.statusCode).toBe(200);
    expect(res.body).not.toContain('secret-spawner-name');
    expect(res.json<Page<RunnerDto>>().items[0]?.usage.rules).toBe(1);
  });
});

describe('runners create', () => {
  it('a blank runner has no size, no entries and no script, and is not the default', async () => {
    const p = await newProject();
    const r = await createRunner(t, owner, p, { name: '  Fresh  ', description: 'd' });
    expect(r).toMatchObject({
      name: 'Fresh',
      description: 'd',
      isDefault: false,
      size: null,
      variables: 0,
      secrets: 0,
      setupState: { version: null, lastTest: null },
      usage: { rules: 0, blockingRuns: 0 },
    });
    const rows = await asOrg(orgA, 'select count(*)::int as n from project_env_vars where runner_id = $1', [r.id]);
    expect(rows.rows[0]?.['n']).toBe(0);
  });

  it('BR-8: a name another runner of the project has, in any case, is 409 on /name; another project may reuse it', async () => {
    const p = await newProject();
    await createRunner(t, owner, p, { name: 'Build' });
    const dup = await send('POST', `/api/projects/${p}/runners`, owner, { name: 'bUILD' });
    expect(dup.statusCode).toBe(409);
    expect(dup.json<{ errors: { pointer: string }[] }>().errors[0]?.pointer).toBe('/name');
    const clash = await send('POST', `/api/projects/${p}/runners`, owner, { name: 'default' });
    expect(clash.statusCode).toBe(409);
    const q = await newProject();
    expect((await send('POST', `/api/projects/${q}/runners`, owner, { name: 'Build' })).statusCode).toBe(201);
  });

  it('BR-10: the 21st runner is refused', async () => {
    const p = await newProject();
    for (let i = 1; i < RUNNERS_MAX_PER_PROJECT; i += 1) await createRunner(t, owner, p, { name: `r${i}` });
    expect(await listOf(p)).toHaveLength(RUNNERS_MAX_PER_PROJECT);
    const res = await send('POST', `/api/projects/${p}/runners`, owner, { name: 'one-too-many' });
    expect(res.statusCode).toBe(409);
    expect(await listOf(p)).toHaveLength(RUNNERS_MAX_PER_PROJECT);
  });

  it('BR-10: two creates racing for the 20th slot end with 20 runners', async () => {
    const p = await newProject();
    for (let i = 1; i < RUNNERS_MAX_PER_PROJECT - 1; i += 1) await createRunner(t, owner, p, { name: `r${i}` });
    const results = await Promise.all(
      ['race-a', 'race-b'].map((name) => send('POST', `/api/projects/${p}/runners`, owner, { name })),
    );
    expect(results.map((r) => r.statusCode).sort()).toEqual([201, 409]);
    expect(await listOf(p)).toHaveLength(RUNNERS_MAX_PER_PROJECT);
  });

  it('a project with no runner row gets its first runner as the default, keeping the project size', async () => {
    const p = await newProject();
    await asOrg(orgA, 'delete from runners where project_id = $1', [p]);
    await asOrg(orgA, 'update projects set runner_cpu_millicores = 1000, runner_memory_mib = 2048 where id = $1', [p]);
    const r = await createRunner(t, owner, p, { name: 'First' });
    expect(r).toMatchObject({ isDefault: true, size: SIZE });
  });

  it('project create seeds one Default runner with no size', async () => {
    const p = await newProject();
    const items = await listOf(p);
    expect(items).toHaveLength(1);
    expect(items[0]).toMatchObject({ name: 'Default', isDefault: true, size: null });
  });
});

describe('runners duplicate', () => {
  const PLAIN = 'dup-plain-value';
  const SECRET = 'dup-secret-value-xyz';

  /** A project whose Default runner has a size, a plain variable, two secrets and a script (seeded through the compat routes). */
  async function seedSource(): Promise<{ p: string; src: RunnerDto }> {
    const p = await newProject();
    const src = (await listOf(p))[0] as RunnerDto;
    expect(
      (await send('POST', `/api/projects/${p}/env-vars`, owner, { name: 'PLAIN_ONE', value: PLAIN })).statusCode,
    ).toBe(201);
    // Rows go straight into the table with a stored mode: the env routes only learn modes in a later task.
    for (const name of ['SECRET_ONE', 'SECRET_TWO']) {
      const id = randomUUID();
      await t.secrets.put(projectEnvSecretName(orgA, id), { value: `${SECRET}-${name}` });
      await withOrg(t.db, orgA, (tx) =>
        tx.insert(projectEnvVars).values({
          id,
          orgId: orgA,
          projectId: p,
          runnerId: src.id,
          name,
          kind: 'secret',
          mode: 'exposed',
          sizeBytes: SECRET.length,
          updatedBy: 'seed',
        }),
      );
    }
    expect((await putRunnerSize(t, owner, src.id, SIZE)).statusCode).toBe(200);
    await withOrg(t.db, orgA, (tx) =>
      tx.insert(setupScriptVersions).values({
        orgId: orgA,
        projectId: p,
        runnerId: src.id,
        version: 1,
        body: 'echo hi',
        createdBy: 'seed',
      }),
    );
    return { p, src };
  }

  const entriesOf = (runnerId: string) =>
    withOrg(t.db, orgA, (tx) =>
      tx
        .select({
          id: projectEnvVars.id,
          name: projectEnvVars.name,
          kind: projectEnvVars.kind,
          value: projectEnvVars.value,
        })
        .from(projectEnvVars)
        .where(eq(projectEnvVars.runnerId, runnerId)),
    );

  const envSecretNames = () => t.secrets.names().filter((n) => n.includes('-env-'));

  const GATEWAY = {
    hosts: ['api.example.com'],
    attach: { kind: 'header', name: 'Authorization', scheme: 'Bearer' },
  };

  /** Gives the source's secrets modes straight in the table (the env routes get modes in a later task). */
  async function setModes(runnerId: string): Promise<void> {
    const rows = await entriesOf(runnerId);
    const modeOf: Record<string, 'exposed' | 'setup_only'> = { SECRET_ONE: 'exposed', SECRET_TWO: 'setup_only' };
    for (const row of rows) {
      const mode = modeOf[row.name];
      if (row.kind !== 'secret' || mode === undefined) continue;
      await withOrg(t.db, orgA, (tx) => tx.update(projectEnvVars).set({ mode }).where(eq(projectEnvVars.id, row.id)));
    }
  }

  const modesOf = (runnerId: string) =>
    withOrg(t.db, orgA, (tx) =>
      tx
        .select({ name: projectEnvVars.name, mode: projectEnvVars.mode, gateway: projectEnvVars.gateway })
        .from(projectEnvVars)
        .where(and(eq(projectEnvVars.runnerId, runnerId), eq(projectEnvVars.kind, 'secret'))),
    );

  it('BR-41: list and detail count only Exposed secrets in exposedSecrets', async () => {
    const { p, src } = await seedSource();
    await setModes(src.id);
    const listed = (await listOf(p)).find((r) => r.id === src.id);
    expect(listed).toMatchObject({ secrets: 2, exposedSecrets: 1 });
    const detail = await send('GET', `/api/runners/${src.id}`, owner);
    expect(detail.statusCode).toBe(200);
    expect(expectContract('runners.get', detail)).toMatchObject({ secrets: 2, exposedSecrets: 1 });
  });

  it('BR-41: duplicate keeps each secret mode and gateway with its value', async () => {
    const { p, src } = await seedSource();
    await setModes(src.id);
    const gw = (await entriesOf(src.id)).find((e) => e.name === 'SECRET_TWO');
    await withOrg(t.db, orgA, (tx) =>
      tx
        .update(projectEnvVars)
        .set({ mode: 'gateway', gateway: GATEWAY })
        .where(eq(projectEnvVars.id, gw?.id ?? '')),
    );
    const dto = (await createRunner(t, owner, p, { name: 'Modes copy', sourceRunnerId: src.id })) as RunnerDto;
    expect(dto).toMatchObject({ secrets: 2, exposedSecrets: 1 });
    const byName = (rows: { name: string }[]) => [...rows].sort((a, b) => a.name.localeCompare(b.name));
    expect(byName(await modesOf(dto.id))).toEqual(byName(await modesOf(src.id)));
    expect((await modesOf(dto.id)).find((r) => r.name === 'SECRET_TWO')).toMatchObject({
      mode: 'gateway',
      gateway: GATEWAY,
    });
  });

  it('BR-41: under Forbidden the duplicate of a runner with an Exposed secret is 201 and keeps it', async () => {
    const { p, src } = await seedSource();
    await setModes(src.id);
    const put = await send('PUT', `/api/orgs/${orgA}/secret-policy`, owner, { policy: 'forbidden' });
    expect(put.statusCode).toBe(200);
    try {
      const res = await send('POST', `/api/projects/${p}/runners`, owner, {
        name: 'Forbidden copy',
        sourceRunnerId: src.id,
      });
      expect(res.statusCode).toBe(201);
      const dto = expectContract('runners.create', res) as RunnerDto;
      expect(dto.exposedSecrets).toBeGreaterThan(0);
      const copied = (await entriesOf(dto.id)).find((e) => e.name === 'SECRET_ONE');
      expect(await t.secrets.get(projectEnvSecretName(orgA, copied?.id ?? ''))).toEqual({
        value: `${SECRET}-SECRET_ONE`,
      });
    } finally {
      await send('PUT', `/api/orgs/${orgA}/secret-policy`, owner, { policy: 'allowed' });
    }
  });

  it('BR-41: under Owner only an admin who is not an owner duplicates a runner with an Exposed secret', async () => {
    const { p, src } = await seedSource();
    await setModes(src.id);
    const admin = await inviteAndLogin(t, orgA, `rn-admin-${randomUUID().slice(0, 6)}`, 'admin', { type: 'org' });
    const put = await send('PUT', `/api/orgs/${orgA}/secret-policy`, owner, { policy: 'owner_only' });
    expect(put.statusCode).toBe(200);
    try {
      const res = await send('POST', `/api/projects/${p}/runners`, admin, {
        name: 'Admin copy',
        sourceRunnerId: src.id,
      });
      expect(res.statusCode).toBe(201);
      expect((expectContract('runners.create', res) as RunnerDto).exposedSecrets).toBe(1);
    } finally {
      await send('PUT', `/api/orgs/${orgA}/secret-policy`, owner, { policy: 'allowed' });
    }
  });

  afterEach(() => {
    vi.restoreAllMocks();
  });

  it('BR-13: copies size, entries with new ids and Secrets with the same values, and script v1 "Copied from <name>"', async () => {
    const { p, src } = await seedSource();
    const res = await send('POST', `/api/projects/${p}/runners`, owner, {
      name: 'Copy',
      description: 'dup',
      sourceRunnerId: src.id,
    });
    expect(res.statusCode).toBe(201);
    const dto = expectContract('runners.create', res) as RunnerDto;
    expect(dto).toMatchObject({
      name: 'Copy',
      description: 'dup',
      isDefault: false,
      size: SIZE,
      variables: 1,
      secrets: 2,
    });
    expect(dto.setupState.version).toBe(1);
    const from = await entriesOf(src.id);
    const to = await entriesOf(dto.id);
    expect(to.map((e) => e.name).sort()).toEqual(from.map((e) => e.name).sort());
    for (const e of to) {
      expect(from.map((x) => x.id)).not.toContain(e.id);
      const original = from.find((x) => x.name === e.name);
      if (e.kind === 'secret') {
        expect(await t.secrets.get(projectEnvSecretName(orgA, e.id))).toEqual(
          await t.secrets.get(projectEnvSecretName(orgA, original?.id ?? '')),
        );
        expect(await t.secrets.get(projectEnvSecretName(orgA, e.id))).toEqual({ value: `${SECRET}-${e.name}` });
      } else {
        expect(e.value).toBe(PLAIN);
      }
    }
    const [script] = await withOrg(t.db, orgA, (tx) =>
      tx.select().from(setupScriptVersions).where(eq(setupScriptVersions.runnerId, dto.id)),
    );
    expect(script).toMatchObject({ version: 1, body: 'echo hi', note: 'Copied from Default' });
  });

  it('BR-13: a size above the maximum is copied and the copy reads aboveMaximum', async () => {
    const { p, src } = await seedSource();
    await setLimits(p, 500, 1024);
    const dto = (await createRunner(t, owner, p, { name: 'Big copy', sourceRunnerId: src.id })) as RunnerDto;
    expect(dto.size).toEqual(SIZE);
    expect(dto.aboveMaximum).toBe(true);
  });

  it('N7: no secret value reaches the response, the audit rows or the log lines', async () => {
    const { p, src } = await seedSource();
    const lines: string[] = [];
    for (const m of ['log', 'warn', 'error', 'debug', 'verbose'] as const) {
      vi.spyOn(Logger.prototype, m).mockImplementation((...a: unknown[]) => void lines.push(a.map(String).join(' ')));
    }
    const res = await send('POST', `/api/projects/${p}/runners`, owner, { name: 'Quiet', sourceRunnerId: src.id });
    expect(res.statusCode).toBe(201);
    expect(res.body).not.toContain(SECRET);
    const audit = await asOrg(orgA, 'select row_to_json(a)::text as j from audit_log a where org_id = $1', [orgA]);
    expect(audit.rows.map((r) => r['j']).join('\n')).not.toContain(SECRET);
    expect(lines.join('\n')).not.toContain(SECRET);
  });

  it('a source secret entry with no stored value is 409 naming it, and nothing is created', async () => {
    const { p, src } = await seedSource();
    const lost = (await entriesOf(src.id)).find((e) => e.name === 'SECRET_TWO');
    await t.secrets.delete(projectEnvSecretName(orgA, lost?.id ?? ''));
    const before = envSecretNames();
    const res = await send('POST', `/api/projects/${p}/runners`, owner, { name: 'Broken', sourceRunnerId: src.id });
    expect(res.statusCode).toBe(409);
    expect(res.body).toContain('SECRET_TWO');
    expect(await listOf(p)).toHaveLength(1);
    expect(envSecretNames().sort()).toEqual(before.sort());
  });

  it('T10: a store that fails part way leaves no runner, no entry and no orphan Secret', async () => {
    const { p, src } = await seedSource();
    const before = envSecretNames();
    const original = t.secrets.put.bind(t.secrets);
    let calls = 0;
    vi.spyOn(t.secrets, 'put').mockImplementation(async (name, data) => {
      calls += 1;
      if (calls === 2) throw new Error('store down');
      await original(name, data);
    });
    const res = await send('POST', `/api/projects/${p}/runners`, owner, { name: 'Halfway', sourceRunnerId: src.id });
    expect(res.statusCode).toBeGreaterThanOrEqual(500);
    expect(res.body).not.toContain(SECRET);
    expect(calls).toBe(2);
    expect(await listOf(p)).toHaveLength(1);
    expect(envSecretNames().sort()).toEqual(before.sort());
    const orphans = await asOrg(orgA, 'select count(*)::int as n from project_env_vars where project_id = $1', [p]);
    expect(orphans.rows[0]?.['n']).toBe(3);
  });

  /** A Db whose transaction number `failAt` (1 = the source read) runs for real, then throws: a lost commit response. */
  function dbLosingCommit(failAt: number): Db {
    let n = 0;
    const orm = new Proxy(t.db.orm, {
      get(target, prop, receiver) {
        if (prop !== 'transaction') return Reflect.get(target, prop, receiver);
        return async (...args: Parameters<typeof target.transaction>) => {
          n += 1;
          const result = await target.transaction(...args);
          if (n === failAt) throw new Error('connection lost');
          return result;
        };
      },
    });
    return { pool: t.db.pool, orm, close: () => t.db.close() };
  }

  const dupInput = (p: string, src: RunnerDto, name: string) => ({
    orgId: orgA,
    projectId: p,
    source: { id: src.id, name: src.name },
    name,
    description: null,
    createdBy: 'tester',
  });

  it('a lost commit response keeps the copied Secrets of the committed runner and rethrows the original error', async () => {
    const { p, src } = await seedSource();
    const before = envSecretNames();
    // Transaction 1 reads the source, 2 writes the copy: it commits, then the response is lost.
    await expect(
      duplicateRunner(
        { db: dbLosingCommit(2), secrets: t.secrets, log: new Logger('test') },
        dupInput(p, src, 'Lost commit'),
      ),
    ).rejects.toThrow('connection lost');
    const copy = (await listOf(p)).find((r) => r.name === 'Lost commit');
    expect(copy).toBeDefined();
    expect(envSecretNames()).toHaveLength(before.length + 2);
    for (const e of await entriesOf(copy?.id ?? '')) {
      if (e.kind === 'secret') expect(await t.secrets.get(projectEnvSecretName(orgA, e.id))).not.toBeNull();
    }
  });

  it('a failing copy-row check keeps the copied Secrets and rethrows the original error', async () => {
    const { p, src } = await seedSource();
    const before = envSecretNames();
    let n = 0;
    const orm = new Proxy(t.db.orm, {
      get(target, prop, receiver) {
        if (prop !== 'transaction') return Reflect.get(target, prop, receiver);
        return async (...args: Parameters<typeof target.transaction>) => {
          n += 1;
          // 2: the write fails before it runs; 3: the check that looks for a copied row fails as well.
          if (n >= 2) throw new Error(n === 2 ? 'write failed' : 'check failed');
          return target.transaction(...args);
        };
      },
    });
    const db: Db = { pool: t.db.pool, orm, close: () => t.db.close() };
    await expect(
      duplicateRunner({ db, secrets: t.secrets, log: new Logger('test') }, dupInput(p, src, 'Check fails')),
    ).rejects.toThrow('write failed');
    expect(n).toBe(3);
    expect(await listOf(p)).toHaveLength(1);
    expect(envSecretNames()).toHaveLength(before.length + 2);
  });

  it('a name taken at the end removes the copied Secrets', async () => {
    const { p, src } = await seedSource();
    const before = envSecretNames();
    const res = await send('POST', `/api/projects/${p}/runners`, owner, { name: 'DEFAULT', sourceRunnerId: src.id });
    expect(res.statusCode).toBe(409);
    expect(envSecretNames().sort()).toEqual(before.sort());
  });

  it('BR-10: the 21st runner by duplicate is refused and leaves no Secret behind', async () => {
    const { p, src } = await seedSource();
    for (let i = 1; i < RUNNERS_MAX_PER_PROJECT; i += 1) await createRunner(t, owner, p, { name: `r${i}` });
    const before = envSecretNames();
    const res = await send('POST', `/api/projects/${p}/runners`, owner, { name: 'too-many', sourceRunnerId: src.id });
    expect(res.statusCode).toBe(409);
    expect(await listOf(p)).toHaveLength(RUNNERS_MAX_PER_PROJECT);
    expect(envSecretNames().sort()).toEqual(before.sort());
  });

  it('a source of another project is 422 on /sourceRunnerId and nothing is read or copied', async () => {
    const { src } = await seedSource();
    const q = await newProject();
    const before = envSecretNames();
    const getSpy = vi.spyOn(t.secrets, 'get');
    const res = await send('POST', `/api/projects/${q}/runners`, owner, { name: 'Foreign', sourceRunnerId: src.id });
    expect(res.statusCode).toBe(422);
    expect(res.json<{ errors: { pointer: string }[] }>().errors[0]?.pointer).toBe('/sourceRunnerId');
    expect(getSpy).not.toHaveBeenCalled();
    expect(envSecretNames().sort()).toEqual(before.sort());
    expect(await listOf(q)).toHaveLength(1);
  });

  it('a source of another org is 422 and a missing one is 422', async () => {
    const { src } = await seedSource();
    const bobProject = (await makeProject(t, bob, await installFake(t, bob))).projectId;
    const foreign = await send('POST', `/api/projects/${bobProject}/runners`, bob, {
      name: 'Foreign',
      sourceRunnerId: src.id,
    });
    expect(foreign.statusCode).toBe(422);
    const missing = await send('POST', `/api/projects/${bobProject}/runners`, bob, {
      name: 'Missing',
      sourceRunnerId: randomUUID(),
    });
    expect(missing.statusCode).toBe(422);
  });

  it('403 without secret:update, with or without secrets on the source, and nothing is read', async () => {
    const { p, src } = await seedSource();
    const blank = await createRunner(t, owner, p, { name: 'No secrets' });
    const role = await customRole(t, orgA, ['setup:read', 'setup:update']);
    const noSecret = await loginWithRole(t, orgA, 'rn-dup-nosecret', role);
    const getSpy = vi.spyOn(t.secrets, 'get');
    for (const source of [src.id, blank.id]) {
      const res = await send('POST', `/api/projects/${p}/runners`, noSecret, {
        name: 'Denied',
        sourceRunnerId: source,
      });
      expect(res.statusCode).toBe(403);
    }
    expect(getSpy).not.toHaveBeenCalled();
    expect(await listOf(p)).toHaveLength(2);
  });

  it('403 without setup:update even with secret:update', async () => {
    const { p, src } = await seedSource();
    const role = await customRole(t, orgA, ['setup:read', 'secret:update']);
    const cookie = await loginWithRole(t, orgA, 'rn-dup-nosetup', role);
    const res = await send('POST', `/api/projects/${p}/runners`, cookie, { name: 'Denied', sourceRunnerId: src.id });
    expect(res.statusCode).toBe(403);
    expect(await listOf(p)).toHaveLength(1);
  });

  it('is allowed without project:update', async () => {
    const { p, src } = await seedSource();
    const role = await customRole(t, orgA, ['setup:read', 'setup:update', 'secret:update']);
    const cookie = await loginWithRole(t, orgA, 'rn-dup-allowed', role);
    const res = await send('POST', `/api/projects/${p}/runners`, cookie, { name: 'Allowed', sourceRunnerId: src.id });
    expect(res.statusCode).toBe(201);
    expect(res.json<RunnerDto>()).toMatchObject({ size: SIZE, secrets: 2 });
  });
});

describe('runners update', () => {
  it('renames and changes the description, and a taken name is 409 on /name', async () => {
    const p = await newProject();
    const a = await createRunner(t, owner, p, { name: 'One' });
    await createRunner(t, owner, p, { name: 'Two' });
    const ok = await send('PATCH', `/api/runners/${a.id}`, owner, { name: 'Uno', description: 'first' });
    expect(ok.statusCode).toBe(200);
    expect(expectContract('runners.update', ok)).toMatchObject({ name: 'Uno', description: 'first' });
    const cleared = await send('PATCH', `/api/runners/${a.id}`, owner, { description: null });
    expect((cleared.json() as RunnerDto).description).toBeNull();
    const taken = await send('PATCH', `/api/runners/${a.id}`, owner, { name: 'two' });
    expect(taken.statusCode).toBe(409);
    expect(taken.json<{ errors: { pointer: string }[] }>().errors[0]?.pointer).toBe('/name');
    // the same name in another case is the runner's own, allowed
    expect((await send('PATCH', `/api/runners/${a.id}`, owner, { name: 'UNO' })).statusCode).toBe(200);
  });
});

describe('runners size', () => {
  it('BR-11: a size above the project maximum is 409 runner_over_maximum on /size/<field> and nothing is saved', async () => {
    const p = await newProject();
    await setLimits(p, 2000, 4096);
    const r = await createRunner(t, owner, p, { name: 'Huge' });
    const res = await putRunnerSize(t, owner, r.id, { cpuMillicores: 5000, memoryMiB: 2048 });
    expect(res.statusCode).toBe(409);
    const body = res.json<{ type: string; errors: { pointer: string }[] }>();
    expect(body.type).toBe('runner_over_maximum');
    expect(body.errors.map((e) => e.pointer)).toEqual(['/size/cpuMillicores']);
    expect((await listOf(p)).find((x) => x.id === r.id)?.size).toBeNull();
  });

  it('a size below 1 millicore or 1 MiB is a 400 and nothing is saved', async () => {
    const p = await newProject();
    const r = await createRunner(t, owner, p, { name: 'Tiny' });
    expect((await putRunnerSize(t, owner, r.id, { cpuMillicores: 0, memoryMiB: 512 })).statusCode).toBe(400);
    expect((await putRunnerSize(t, owner, r.id, { cpuMillicores: 500, memoryMiB: 0 })).statusCode).toBe(400);
  });

  it('a size on a non-default runner leaves projects.runner_* and the project DTO alone', async () => {
    const p = await newProject();
    await setLimits(p, 4000, 8192);
    const r = await createRunner(t, owner, p, { name: 'Side' });
    const res = await putRunnerSize(t, owner, r.id, SIZE);
    expect(expectContract('runners.size', res)).toMatchObject({ size: SIZE, effectiveSize: SIZE });
    expect(await mirrorOf(p)).toEqual({ cpu: null, mem: null });
    const proj = (await send('GET', `/api/projects/${p}`, owner)).json<ProjectDto>();
    expect(proj.runnerSize).toBeNull();
  });

  it('a size on the default runner writes projects.runner_* and a null size clears both', async () => {
    const p = await newProject();
    await setLimits(p, 4000, 8192);
    const def = await defaultRunnerId(t, orgA, p);
    expect((await putRunnerSize(t, owner, def, SIZE)).statusCode).toBe(200);
    expect(await mirrorOf(p)).toEqual({ cpu: 1000, mem: 2048 });
    expect((await send('GET', `/api/projects/${p}`, owner)).json<ProjectDto>().runnerSize).toEqual(SIZE);
    const cleared = await putRunnerSize(t, owner, def, null);
    expect((cleared.json() as RunnerDto).size).toBeNull();
    expect(await mirrorOf(p)).toEqual({ cpu: null, mem: null });
  });

  it('a size change writes one audit row on the runner with numbers and names only; an unchanged size writes none', async () => {
    const p = await newProject();
    await setLimits(p, 4000, 8192);
    const r = await createRunner(t, owner, p, { name: 'Audited' });
    await putRunnerSize(t, owner, r.id, SIZE);
    await putRunnerSize(t, owner, r.id, SIZE);
    const rows = await asOrg(
      orgA,
      `select target_type, target_id, payload from audit_log where action = 'project.runner_size.updated' and $1 = any(project_ids)`,
      [p],
    );
    expect(rows.rows).toHaveLength(1);
    expect(rows.rows[0]).toMatchObject({
      target_type: 'runners',
      target_id: r.id,
      payload: { projectId: p, runnerId: r.id, runnerName: 'Audited', before: null, after: SIZE },
    });
  });
});

describe('runners make default', () => {
  it('moves the flag, writes the new default size to projects.runner_* and is idempotent', async () => {
    const p = await newProject();
    await setLimits(p, 4000, 8192);
    const def = await defaultRunnerId(t, orgA, p);
    const r = await createRunner(t, owner, p, { name: 'Next' });
    await putRunnerSize(t, owner, r.id, SIZE);
    expect(await mirrorOf(p)).toEqual({ cpu: null, mem: null });
    const res = await send('POST', `/api/runners/${r.id}/default`, owner);
    expect(expectContract('runners.setDefault', res)).toMatchObject({ id: r.id, isDefault: true });
    expect(await mirrorOf(p)).toEqual({ cpu: 1000, mem: 2048 });
    const items = await listOf(p);
    expect(items.find((x) => x.id === def)?.isDefault).toBe(false);
    expect(items.map((x) => x.name)[0]).toBe('Next');
    expect((await send('POST', `/api/runners/${r.id}/default`, owner)).statusCode).toBe(200);
    // back to the Default runner, whose size is null: both columns go null
    await send('POST', `/api/runners/${def}/default`, owner);
    expect(await mirrorOf(p)).toEqual({ cpu: null, mem: null });
  });

  it('BR-14: two parallel make-defaults end with exactly one default and projects.runner_* equal to it', async () => {
    const p = await newProject();
    await setLimits(p, 4000, 8192);
    const a = await createRunner(t, owner, p, { name: 'Racer A' });
    const b = await createRunner(t, owner, p, { name: 'Racer B' });
    await putRunnerSize(t, owner, a.id, { cpuMillicores: 500, memoryMiB: 512 });
    await putRunnerSize(t, owner, b.id, { cpuMillicores: 1500, memoryMiB: 1024 });
    const res = await Promise.all([a, b].map((r) => send('POST', `/api/runners/${r.id}/default`, owner)));
    expect(res.map((r) => r.statusCode)).toEqual([200, 200]);
    const items = await listOf(p);
    const defaults = items.filter((x) => x.isDefault);
    expect(defaults).toHaveLength(1);
    const winner = defaults[0];
    expect(await mirrorOf(p)).toEqual({ cpu: winner?.size?.cpuMillicores, mem: winner?.size?.memoryMiB });
  });

  it('BR-12: a runner above the maximum can be made default (200) and its size is copied', async () => {
    const p = await newProject();
    await setLimits(p, 4000, 8192);
    const r = await createRunner(t, owner, p, { name: 'Over' });
    await putRunnerSize(t, owner, r.id, SIZE);
    await setLimits(p, 500, 8192);
    const res = await send('POST', `/api/runners/${r.id}/default`, owner);
    expect(res.statusCode).toBe(200);
    expect(res.json()).toMatchObject({ isDefault: true, aboveMaximum: true });
    expect(await mirrorOf(p)).toEqual({ cpu: 1000, mem: 2048 });
  });
});

describe('runners delete', () => {
  it('BR-16: the default runner cannot be deleted (409)', async () => {
    const p = await newProject();
    const def = await defaultRunnerId(t, orgA, p);
    const res = await send('DELETE', `/api/runners/${def}`, owner);
    expect(res.statusCode).toBe(409);
    expect(await listOf(p)).toHaveLength(1);
  });

  it('BR-15: deletes a free runner (204) with its entries, and deletes its Secrets after the commit', async () => {
    const p = await newProject();
    const r = await createRunner(t, owner, p, { name: 'Doomed' });
    const entryId = randomUUID();
    await withOrg(t.db, orgA, async (tx) => {
      await tx.insert(projectEnvVars).values([
        {
          orgId: orgA,
          projectId: p,
          runnerId: r.id,
          name: 'PLAIN_ONE',
          kind: 'plain',
          value: 'v',
          sizeBytes: 9,
          updatedBy: 'x',
        },
        {
          id: entryId,
          orgId: orgA,
          projectId: p,
          runnerId: r.id,
          name: 'SECRET_ONE',
          kind: 'secret',
          value: null,
          sizeBytes: 10,
          updatedBy: 'x',
        },
      ]);
    });
    await t.secrets.put(projectEnvSecretName(orgA, entryId), { value: 'shh-value' });
    const res = await send('DELETE', `/api/runners/${r.id}`, owner);
    expect(res.statusCode).toBe(204);
    expect((await listOf(p)).map((x) => x.name)).toEqual(['Default']);
    const left = await asOrg(orgA, 'select count(*)::int as n from project_env_vars where runner_id = $1', [r.id]);
    expect(left.rows[0]?.['n']).toBe(0);
    expect(t.secrets.names()).not.toContain(projectEnvSecretName(orgA, entryId));
    expect((await send('GET', `/api/runners/${r.id}`, owner)).statusCode).toBe(404);
  });

  it('a failing store delete is logged by class only and the runner is still gone', async () => {
    const p = await newProject();
    const r = await createRunner(t, owner, p, { name: 'Doomed too' });
    const entryId = randomUUID();
    await withOrg(t.db, orgA, (tx) =>
      tx.insert(projectEnvVars).values({
        id: entryId,
        orgId: orgA,
        projectId: p,
        runnerId: r.id,
        name: 'SECRET_TWO',
        kind: 'secret',
        value: null,
        sizeBytes: 10,
        updatedBy: 'x',
      }),
    );
    const original = t.secrets.delete.bind(t.secrets);
    t.secrets.delete = () => Promise.reject(new Error('store down: sk-leak-123456'));
    try {
      const res = await send('DELETE', `/api/runners/${r.id}`, owner);
      expect(res.statusCode).toBe(204);
      expect(res.body).not.toContain('sk-leak');
    } finally {
      t.secrets.delete = original;
    }
    expect((await listOf(p)).map((x) => x.name)).toEqual(['Default']);
  });

  it('BR-17: a runner a spawner names, on or off, cannot be deleted; the message names up to 5', async () => {
    const p = await newProject();
    const r = await createRunner(t, owner, p, { name: 'Picked' });
    await seedRule(p, 'on-one', r.id, true);
    await seedRule(p, 'off-two', r.id, false);
    const res = await send('DELETE', `/api/runners/${r.id}`, owner);
    expect(res.statusCode).toBe(409);
    expect(res.json<{ detail?: string; title?: string }>().detail ?? res.body).toContain('2 spawners name it');
    for (const n of ['c', 'd', 'e', 'f', 'g']) await seedRule(p, `more-${n}`, r.id);
    const many = await send('DELETE', `/api/runners/${r.id}`, owner);
    expect(many.statusCode).toBe(409);
    expect(many.body).toContain('and 2 more');
    expect((await send('GET', `/api/runners/${r.id}`, owner)).statusCode).toBe(200);
  });

  it('BR-18: a runner with a run that is not final cannot be deleted; a finished run does not block', async () => {
    const p = await newProject();
    const r = await createRunner(t, owner, p, { name: 'Running' });
    await seedRun(p, r.id, 'failed');
    const done = await createRunner(t, owner, p, { name: 'Finished' });
    await seedRun(p, done.id, 'failed');
    await seedRun(p, r.id, 'running');
    expect((await send('DELETE', `/api/runners/${r.id}`, owner)).statusCode).toBe(409);
    expect((await send('DELETE', `/api/runners/${done.id}`, owner)).statusCode).toBe(204);
  });

  it('BR-19: finished runs keep their runner name after the delete', async () => {
    const p = await newProject();
    const r = await createRunner(t, owner, p, { name: 'Gone' });
    await withOrg(t.db, orgA, (tx) =>
      tx.insert(runs).values({
        orgId: orgA,
        projectId: p,
        runnerId: r.id,
        runnerName: 'Gone',
        command: 'fix',
        skillName: 'fix',
        ticketRef: 'keep-1',
        ticketKind: 'issue',
        checkoutRef: 'refs/heads/main',
        triggerSource: 'webhook',
        status: 'failed',
      }),
    );
    expect((await send('DELETE', `/api/runners/${r.id}`, owner)).statusCode).toBe(204);
    const row = await asOrg(
      orgA,
      `select runner_id, runner_name from runs where ticket_ref = 'keep-1' and project_id = $1`,
      [p],
    );
    expect(row.rows[0]).toEqual({ runner_id: null, runner_name: 'Gone' });
  });

  it('a spawner save racing the delete ends 409 and the runner is kept', async () => {
    const p = await newProject();
    const r = await createRunner(t, owner, p, { name: 'Raced' });
    const client = new pg.Client({ connectionString: t.pg.appUrl });
    await client.connect();
    try {
      await client.query('begin');
      await client.query("select set_config('app.org_id', $1, true)", [orgA]);
      await client.query(
        `insert into rules (org_id, project_id, name, command, trigger_type, trigger_config, prompt, runner_id)
         values ($1, $2, 'racing', 'racing', 'command', '{"command":"racing","target":"any","labelFilter":[]}'::jsonb, 'p', $3)`,
        [orgA, p, r.id],
      );
      const pending = send('DELETE', `/api/runners/${r.id}`, owner);
      await new Promise((resolve) => setTimeout(resolve, 300));
      await client.query('commit');
      expect((await pending).statusCode).toBe(409);
    } finally {
      await client.end();
    }
    expect((await send('GET', `/api/runners/${r.id}`, owner)).statusCode).toBe(200);
  });
});

describe('runners access', () => {
  it('admin of P1 is allowed on P1 and gets 404 for P2 and for a runner of P2, per route', async () => {
    const p1 = await newProject();
    const p2 = await newProject();
    const r1 = await createRunner(t, owner, p1, { name: 'P1 runner' });
    const r2 = await createRunner(t, owner, p2, { name: 'P2 runner' });
    const admin = await inviteAndLogin(t, orgA, 'rn-admin', 'admin', { type: 'project', projectIds: [p1] });
    expect((await send('GET', `/api/projects/${p1}/runners`, admin)).statusCode).toBe(200);
    expect((await send('GET', `/api/runners/${r1.id}`, admin)).statusCode).toBe(200);
    expect((await send('PATCH', `/api/runners/${r1.id}`, admin, { description: 'ok' })).statusCode).toBe(200);
    expect((await send('POST', `/api/projects/${p1}/runners`, admin, { name: 'Admin made' })).statusCode).toBe(201);
    expect((await send('POST', `/api/runners/${r1.id}/default`, admin)).statusCode).toBe(200);
    expect((await putRunnerSize(t, admin, r1.id, null)).statusCode).toBe(200);
    const denied: [string, string, object?][] = [
      ['GET', `/api/projects/${p2}/runners`],
      ['POST', `/api/projects/${p2}/runners`, { name: 'Nope' }],
      ['GET', `/api/runners/${r2.id}`],
      ['PATCH', `/api/runners/${r2.id}`, { name: 'Nope' }],
      ['PUT', `/api/runners/${r2.id}/size`, { size: null }],
      ['POST', `/api/runners/${r2.id}/default`],
      ['DELETE', `/api/runners/${r2.id}`],
    ];
    for (const [method, url, payload] of denied) {
      const res = await send(method as 'GET', url, admin, payload);
      expect(res.statusCode, `${method} ${url}`).toBe(404);
      expect(res.body).not.toContain('P2 runner');
    }
    expect(await listOf(p2)).toHaveLength(2);
    expect((await send('DELETE', `/api/runners/${r1.id}`, admin)).statusCode).toBe(409); // the default now
  });

  it('a member and a viewer get 403 on every runner route and nothing changes', async () => {
    const p = await newProject();
    const r = await createRunner(t, owner, p, { name: 'Guarded' });
    const member = await inviteAndLogin(t, orgA, 'rn-member', 'member', { type: 'org' });
    const viewer = await inviteAndLogin(t, orgA, 'rn-viewer', 'viewer', { type: 'org' });
    const calls: [string, string, object?][] = [
      ['GET', `/api/projects/${p}/runners`],
      ['POST', `/api/projects/${p}/runners`, { name: 'Nope' }],
      ['GET', `/api/runners/${r.id}`],
      ['PATCH', `/api/runners/${r.id}`, { name: 'Nope' }],
      ['PUT', `/api/runners/${r.id}/size`, { size: null }],
      ['POST', `/api/runners/${r.id}/default`],
      ['DELETE', `/api/runners/${r.id}`],
    ];
    for (const cookie of [member, viewer]) {
      for (const [method, url, payload] of calls) {
        expect((await send(method as 'GET', url, cookie, payload)).statusCode, `${method} ${url}`).toBe(403);
      }
    }
    expect((await listOf(p)).map((x) => x.name)).toEqual(['Default', 'Guarded']);
  });

  it('the size route needs project:update: setup:update alone gets 403 and the other runner routes work', async () => {
    const p = await newProject();
    const r = await createRunner(t, owner, p, { name: 'Split' });
    const role = await customRole(t, orgA, ['setup:read', 'setup:update']);
    const manager = await loginWithRole(t, orgA, 'rn-setup-only', role);
    expect((await putRunnerSize(t, manager, r.id, null)).statusCode).toBe(403);
    expect((await send('PATCH', `/api/runners/${r.id}`, manager, { description: 'x' })).statusCode).toBe(200);
    const reader = await loginWithRole(t, orgA, 'rn-read-only', await customRole(t, orgA, ['setup:read']));
    expect((await send('GET', `/api/runners/${r.id}`, reader)).statusCode).toBe(200);
    expect((await send('PATCH', `/api/runners/${r.id}`, reader, { description: 'y' })).statusCode).toBe(403);
    expect((await send('DELETE', `/api/runners/${r.id}`, reader)).statusCode).toBe(403);
  });

  it('org B gets 404 for org A runners and its own routes see only its own; signed out is 401', async () => {
    const p = await newProject();
    const r = await createRunner(t, owner, p, { name: 'Cross tenant' });
    for (const [method, url, payload] of [
      ['GET', `/api/runners/${r.id}`],
      ['PATCH', `/api/runners/${r.id}`, { name: 'Hijack' }],
      ['PUT', `/api/runners/${r.id}/size`, { size: null }],
      ['POST', `/api/runners/${r.id}/default`],
      ['DELETE', `/api/runners/${r.id}`],
      ['GET', `/api/projects/${p}/runners`],
      ['POST', `/api/projects/${p}/runners`, { name: 'Hijack' }],
    ] as [string, string, object?][]) {
      const res = await send(method as 'GET', url, bob, payload);
      expect(res.statusCode, `${method} ${url}`).toBe(404);
      expect(res.body).not.toContain('Cross tenant');
      const anon = await t.app.inject({ method: method as 'GET', url, ...(payload ? { payload } : {}) });
      expect(anon.statusCode, `anon ${method} ${url}`).toBe(401);
    }
    expect((await listOf(p)).map((x) => x.name)).toEqual(['Default', 'Cross tenant']);
    const stillThere = await withOrg(t.db, orgA, (tx) =>
      tx
        .select({ id: runners.id })
        .from(runners)
        .where(and(eq(runners.id, r.id))),
    );
    expect(stillThere).toHaveLength(1);
  });
});

describe('runners network access', () => {
  const NEW_DEFAULT: RunnerNetworkAccess = { level: 'limited', allowedRules: [], allowPackageManagers: true };
  const NONE: RunnerNetworkAccess = { level: 'none', allowedRules: ['example.com'], allowPackageManagers: false };
  const FULL: RunnerNetworkAccess = { level: 'full', allowedRules: [], allowPackageManagers: false };

  /** Every profile with the same value. */
  const both = (value: RunnerNetworkAccess) =>
    Object.fromEntries(NetworkProfile.options.map((profile) => [profile, value]));
  const otherThan = (profile: NetworkProfile) => NetworkProfile.options.filter((name) => name !== profile);

  const readRunner = async (runnerId: string): Promise<RunnerDto> =>
    expectContract('runners.get', await send('GET', `/api/runners/${runnerId}`, owner)) as RunnerDto;

  const save = async (runnerId: string, profile: NetworkProfile, body: RunnerNetworkAccess): Promise<RunnerDto> => {
    const res = await putRunnerNetwork(t, owner, runnerId, body, profile);
    expect(res.statusCode, res.body).toBe(200);
    return expectContract('runners.networkProfile', res) as RunnerDto;
  };

  const rowsOf = async (runnerId: string) =>
    (
      await asOrg(
        orgA,
        `select profile_code, level, allowed_rules, allow_package_managers from runner_network_profiles
         where runner_id = $1 order by profile_code`,
        [runnerId],
      )
    ).rows;
  const rowsAs = (values: Partial<Record<NetworkProfile, RunnerNetworkAccess>>) =>
    Object.entries(values)
      .sort(([a], [b]) => a.localeCompare(b))
      .map(([profile, value]) => ({
        profile_code: profile,
        level: value.level,
        allowed_rules: value.allowedRules,
        allow_package_managers: value.allowPackageManagers,
      }));

  const columnsOf = async (runnerId: string) =>
    (
      await asOrg(orgA, 'select network_level, allowed_rules, allow_package_managers from runners where id = $1', [
        runnerId,
      ])
    ).rows[0];

  /** A runner from before the release: only the old columns, holding `value`. */
  const makeOld = async (runnerId: string, value: RunnerNetworkAccess): Promise<void> => {
    await dropNetworkProfileRows(t, orgA, runnerId);
    await asOrg(
      orgA,
      'update runners set network_level = $2, allowed_rules = $3, allow_package_managers = $4 where id = $1',
      [runnerId, value.level, value.allowedRules, value.allowPackageManagers],
    );
  };

  const networkAudit = async (projectId: string) =>
    (
      await asOrg(
        orgA,
        `select actor_user_id, at, target_type, target_id, payload from audit_log
         where action = 'project.runner_network.updated' and $1 = any(project_ids) order by at, id`,
        [projectId],
      )
    ).rows;

  it('create, the Default runner and duplicate write one row per NetworkProfile.options', async () => {
    const p = await newProject();
    const made = await createRunner(t, owner, p, { name: 'New' });
    for (const id of [made.id, await defaultRunnerId(t, orgA, p)]) {
      expect(await rowsOf(id)).toEqual(rowsAs(both(NEW_DEFAULT)));
      expect((await readRunner(id)).networkProfiles).toEqual(both(NEW_DEFAULT));
      expect(await columnsOf(id)).toMatchObject({ network_level: 'limited' });
    }
    const values = Object.fromEntries(
      NetworkProfile.options.map((profile, i) => [profile, i === 0 ? NONE : FULL]),
    ) as Record<NetworkProfile, RunnerNetworkAccess>;
    for (const profile of NetworkProfile.options) await save(made.id, profile, values[profile]);
    const copy = await createRunner(t, owner, p, { name: 'Copy', sourceRunnerId: made.id });
    expect(copy.networkProfiles).toEqual(values);
    expect(await rowsOf(copy.id)).toEqual(rowsAs(values));
  });

  it('a duplicate of a runner from before the release gets its old values in both', async () => {
    const p = await newProject();
    const source = await createRunner(t, owner, p, { name: 'Old source' });
    await makeOld(source.id, NONE);
    const copy = await createRunner(t, owner, p, { name: 'Old copy', sourceRunnerId: source.id });
    expect(copy.networkProfiles).toEqual(both(NONE));
    expect(await rowsOf(copy.id)).toEqual(rowsAs(both(NONE)));
    expect(await rowsOf(source.id)).toEqual([]);
  });

  it('a runner with only the old columns shows them in both', async () => {
    const p = await newProject();
    const id = await defaultRunnerId(t, orgA, p);
    await makeOld(id, NONE);
    expect((await readRunner(id)).networkProfiles).toEqual(both(NONE));
    expect((await readRunner(id)).networkAccess).toEqual(NONE);
    expect((await listOf(p))[0]?.networkProfiles).toEqual(both(NONE));
  });

  it.each(NetworkProfile.options)('saves one profile and leaves the other: %s', async (profile) => {
    const p = await newProject();
    const id = await defaultRunnerId(t, orgA, p);
    const want = { ...both(NEW_DEFAULT), [profile]: NONE };
    expect((await save(id, profile, NONE)).networkProfiles).toEqual(want);
    expect((await readRunner(id)).networkProfiles).toEqual(want);
    expect(await rowsOf(id)).toEqual(rowsAs(want));
  });

  it.each(NetworkProfile.options)('the first save writes both rows and leaves the old columns: %s', async (profile) => {
    const p = await newProject();
    const id = await defaultRunnerId(t, orgA, p);
    await makeOld(id, NONE);
    const columns = await columnsOf(id);
    const want = { ...both(NONE), [profile]: FULL };
    expect((await save(id, profile, FULL)).networkProfiles).toEqual(want);
    expect(await rowsOf(id)).toEqual(rowsAs(want));
    expect(await columnsOf(id)).toEqual(columns);
  });

  it.each(NetworkProfile.options)(
    'a save never fills another missing profile from the columns: %s saved last',
    async (missing) => {
      const p = await newProject();
      const id = await defaultRunnerId(t, orgA, p);
      await asOrg(orgA, 'delete from runner_network_profiles where runner_id = $1 and profile_code = $2', [
        id,
        missing,
      ]);
      await asOrg(orgA, `update runners set network_level = 'full' where id = $1`, [id]);
      const none = { level: 'none', allowedRules: [], allowPackageManagers: false };
      expect((await readRunner(id)).networkProfiles[missing]).toEqual(none);
      for (const other of otherThan(missing)) {
        expect((await save(id, other, FULL)).networkProfiles[missing]).toEqual(none);
      }
      expect((await rowsOf(id)).map((row) => row['profile_code'] as string)).not.toContain(missing);
      await save(id, missing, NONE);
      expect(await rowsOf(id)).toEqual(rowsAs({ ...both(FULL), [missing]: NONE }));
    },
  );

  it('networkAccess equals Agent run', async () => {
    const p = await newProject();
    const id = await defaultRunnerId(t, orgA, p);
    const afterSetup = await save(id, 'setup', NONE);
    expect(afterSetup.networkAccess).toEqual(NEW_DEFAULT);
    const afterAgent = await save(id, 'agent', FULL);
    expect(afterAgent.networkAccess).toEqual(FULL);
    expect((await readRunner(id)).networkAccess).toEqual(FULL);
  });

  it('a bad or over-limit body changes neither profile', async () => {
    const p = await newProject();
    const id = await defaultRunnerId(t, orgA, p);
    const bad = [
      ['example.com', '*'],
      ['example.com', `example.com/${'a'.repeat(1000)}`],
      Array.from({ length: 501 }, (_, i) => `example.com/${i}`),
    ];
    for (const allowedRules of bad) {
      for (const profile of NetworkProfile.options) {
        const res = await putRunnerNetwork(t, owner, id, { ...NONE, allowedRules }, profile);
        expect(res.statusCode).toBe(400);
        expect(res.json<{ errors: { pointer: string }[] }>().errors[0]?.pointer).toMatch(/^\/allowedRules/);
      }
    }
    expect((await readRunner(id)).networkProfiles).toEqual(both(NEW_DEFAULT));
    expect(await rowsOf(id)).toEqual(rowsAs(both(NEW_DEFAULT)));
    expect(await networkAudit(p)).toEqual([]);
  });

  it('an unknown profile name is 400', async () => {
    const p = await newProject();
    const id = await defaultRunnerId(t, orgA, p);
    await makeOld(id, NONE);
    for (const name of ['post-run', 'Setup']) {
      expect((await putRunnerNetwork(t, owner, id, FULL, name)).statusCode, name).toBe(400);
    }
    expect(await rowsOf(id)).toEqual([]);
    expect(await networkAudit(p)).toEqual([]);
  });

  it('the old route answers 404 and stores nothing', async () => {
    const p = await newProject();
    const id = await defaultRunnerId(t, orgA, p);
    const columns = await columnsOf(id);
    const res = await send('PUT', `/api/runners/${id}/network-access`, owner, FULL);
    expect(res.statusCode).toBe(404);
    expect(await columnsOf(id)).toEqual(columns);
    expect(await rowsOf(id)).toEqual(rowsAs(both(NEW_DEFAULT)));
    expect(await networkAudit(p)).toEqual([]);
  });

  it('keeps the rules and the box across None and back', async () => {
    const p = await newProject();
    const id = await defaultRunnerId(t, orgA, p);
    expect((await save(id, 'agent', NONE)).networkAccess).toEqual(NONE);
    await save(id, 'agent', { ...NONE, level: 'limited' });
    expect((await readRunner(id)).networkAccess).toEqual({ ...NONE, level: 'limited' });
  });

  it('answers without blank and double lines', async () => {
    const p = await newProject();
    const id = await defaultRunnerId(t, orgA, p);
    const dto = await save(id, 'agent', {
      ...NEW_DEFAULT,
      allowedRules: ['example.com', '', '  ', ' Example.com ', 'a.test'],
    });
    expect(dto.networkAccess.allowedRules).toEqual(['example.com', 'a.test']);
    expect((await readRunner(id)).networkAccess).toEqual(dto.networkAccess);
  });

  it('accepts 500 rules of 1,000 characters', async () => {
    const p = await newProject();
    const id = await defaultRunnerId(t, orgA, p);
    const allowedRules = Array.from({ length: 500 }, (_, i) => `example.com/${i}/`.padEnd(1000, 'a'));
    const dto = await save(id, 'setup', { ...NEW_DEFAULT, allowedRules });
    expect(dto.networkProfiles.setup.allowedRules).toHaveLength(500);
  });

  it('a changed save adds one entry naming the profile, an unchanged save none', async () => {
    const p = await newProject();
    const r = await createRunner(t, owner, p, { name: 'Audited net' });
    const before = Date.now();
    await save(r.id, 'setup', NONE);
    await save(r.id, 'setup', { ...NONE, allowedRules: ['', 'example.com'] });
    await save(r.id, 'agent', NEW_DEFAULT);
    const rows = await networkAudit(p);
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({
      actor_user_id: await userIdOf(t, 'rn-owner'),
      target_type: 'runners',
      target_id: r.id,
      payload: {
        projectId: p,
        runnerId: r.id,
        runnerName: 'Audited net',
        networkProfile: 'setup',
        before: { networkLevel: 'limited', allowedRules: null, allowPackageManagers: true },
        after: { networkLevel: 'none', allowedRules: 'example.com', allowPackageManagers: false },
      },
    });
    expect((rows[0]?.['at'] as Date).getTime()).toBeGreaterThan(before - 60_000);
  });

  it('the request rows of the old and the new route are hidden, project and org', async () => {
    const p = await newProject();
    const r = await createRunner(t, owner, p, { name: 'Viewed net' });
    await save(r.id, 'setup', NONE);
    await save(r.id, 'setup', NONE);
    await save(r.id, 'agent', FULL);
    // Rows of before the release: a request row of the removed route, and an entry that names no profile.
    const insert = `insert into audit_log (org_id, actor_user_id, action, target_type, target_id, project_ids, payload)
      values ($1, $2, $3, 'runners', $4, array[$5]::uuid[], $6)`;
    const actor = await userIdOf(t, 'rn-owner');
    await asOrg(orgA, insert, [orgA, actor, 'PUT runners.networkAccess', r.id, p, {}]);
    const fields = { networkLevel: 'full', allowedRules: null, allowPackageManagers: true };
    await asOrg(orgA, insert, [
      orgA,
      actor,
      'project.runner_network.updated',
      r.id,
      p,
      { projectId: p, runnerId: r.id, runnerName: 'Viewed net', before: fields, after: fields },
    ]);
    // The request rows are still written (security.md: every mutating call).
    const requests = await asOrg(
      orgA,
      `select action from audit_log where action like 'PUT runners.%' and target_id = $1`,
      [r.id],
    );
    expect(requests.rows.map((row) => row['action'] as string).sort()).toEqual([
      'PUT runners.networkAccess',
      'PUT runners.networkProfile',
      'PUT runners.networkProfile',
      'PUT runners.networkProfile',
    ]);
    for (const url of [`/api/projects/${p}/audit?pageSize=100`, `/api/orgs/${orgA}/audit?pageSize=100`]) {
      const res = await send('GET', url, owner);
      expect(res.statusCode, res.body).toBe(200);
      const { items } = res.json<{
        items: { action: string; target: { id: string | null }; networkProfile: string | null }[];
      }>();
      const shown = items.filter((e) => e.target.id === r.id && /network/i.test(e.action));
      expect(shown.map((e) => e.action).sort(), url).toEqual([
        'project.runner_network.updated',
        'project.runner_network.updated',
        'project.runner_network.updated',
      ]);
      expect(shown.map((e) => e.networkProfile).sort(), url).toEqual(['agent', null, 'setup'].sort());
    }
  });

  it('two admins at once: different profiles are both kept', async () => {
    const p = await newProject();
    const id = await defaultRunnerId(t, orgA, p);
    await makeOld(id, NEW_DEFAULT);
    const admin = await inviteAndLogin(t, orgA, 'rn-net-second', 'admin', { type: 'project', projectIds: [p] });
    const results = await Promise.all([
      putRunnerNetwork(t, owner, id, NONE, 'setup'),
      putRunnerNetwork(t, admin, id, FULL, 'agent'),
    ]);
    expect(results.map((res) => res.statusCode)).toEqual([200, 200]);
    expect((await readRunner(id)).networkProfiles).toEqual({ setup: NONE, agent: FULL });
    expect(await networkAudit(p)).toHaveLength(2);
  });

  it('two admins at once: the same profile keeps the last save and audits both', async () => {
    for (let round = 0; round < 3; round += 1) {
      const p = await newProject();
      const id = await defaultRunnerId(t, orgA, p);
      const results = await Promise.all([
        putRunnerNetwork(t, owner, id, NONE, 'agent'),
        putRunnerNetwork(t, owner, id, FULL, 'agent'),
      ]);
      expect(results.map((res) => res.statusCode)).toEqual([200, 200]);
      type Side = { networkLevel: string };
      const entries = (await networkAudit(p)).map((row) => row['payload'] as { before: Side; after: Side });
      expect(entries).toHaveLength(2);
      // The old values form a chain: one replaced the new-runner value, the other replaced what that one stored.
      const first = entries.find((e) => e.before.networkLevel === 'limited');
      const last = entries.find((e) => e !== first);
      expect(last?.before).toEqual(first?.after);
      const stored = (await readRunner(id)).networkProfiles.agent;
      expect(stored.level).toBe(last?.after.networkLevel);
      const answered = results.map((res) => res.json<RunnerDto>().networkProfiles.agent);
      expect(answered).toContainEqual(stored);
    }
  });

  it('a list of runners loads its profiles in one query', async () => {
    const p = await newProject();
    await createRunner(t, owner, p, { name: 'Second' });
    await createRunner(t, owner, p, { name: 'Third' });
    const spy = vi.spyOn(pg.Client.prototype, 'query');
    try {
      expect(await listOf(p)).toHaveLength(3);
      const texts = spy.mock.calls.map(([query]) => {
        const q = query as unknown as string | { text: string };
        return typeof q === 'string' ? q : q.text;
      });
      expect(texts.filter((text) => text.includes('runner_network_profiles'))).toHaveLength(1);
    } finally {
      spy.mockRestore();
    }
  });

  it('lets owner and project admin read and save, and refuses member and viewer with 403', async () => {
    const p = await newProject();
    const id = await defaultRunnerId(t, orgA, p);
    const admin = await inviteAndLogin(t, orgA, 'rn-net-admin', 'admin', { type: 'project', projectIds: [p] });
    const member = await inviteAndLogin(t, orgA, 'rn-net-member', 'member', { type: 'org' });
    const viewer = await inviteAndLogin(t, orgA, 'rn-net-viewer', 'viewer', { type: 'org' });
    for (const cookie of [member, viewer]) {
      expect((await send('GET', `/api/runners/${id}`, cookie)).statusCode).toBe(403);
      expect((await putRunnerNetwork(t, cookie, id, NONE)).statusCode).toBe(403);
    }
    expect((await readRunner(id)).networkProfiles).toEqual(both(NEW_DEFAULT));
    for (const cookie of [owner, admin]) {
      expect((await send('GET', `/api/runners/${id}`, cookie)).statusCode).toBe(200);
      expect((await putRunnerNetwork(t, cookie, id, NONE)).statusCode).toBe(200);
    }
  });

  it('lets setup:read view the setting but not save it', async () => {
    const p = await newProject();
    const id = await defaultRunnerId(t, orgA, p);
    const reader = await loginWithRole(t, orgA, 'rn-net-reader', await customRole(t, orgA, ['setup:read']));
    const got = await send('GET', `/api/runners/${id}`, reader);
    expect(got.json<RunnerDto>().networkProfiles).toEqual(both(NEW_DEFAULT));
    expect((await putRunnerNetwork(t, reader, id, NONE)).statusCode).toBe(403);
    expect((await readRunner(id)).networkProfiles).toEqual(both(NEW_DEFAULT));
  });

  it("answers 404 for another project's or org's runner and 401 signed out, changing nothing", async () => {
    const p1 = await newProject();
    const p2 = await newProject();
    const id = await defaultRunnerId(t, orgA, p2);
    const admin = await inviteAndLogin(t, orgA, 'rn-net-p1', 'admin', { type: 'project', projectIds: [p1] });
    for (const cookie of [admin, bob]) {
      expect((await send('GET', `/api/runners/${id}`, cookie)).statusCode).toBe(404);
      expect((await putRunnerNetwork(t, cookie, id, NONE)).statusCode).toBe(404);
    }
    expect((await putRunnerNetwork(t, '', id, NONE)).statusCode).toBe(401);
    expect((await readRunner(id)).networkProfiles).toEqual(both(NEW_DEFAULT));
    expect(await networkAudit(p2)).toEqual([]);
  });
});
