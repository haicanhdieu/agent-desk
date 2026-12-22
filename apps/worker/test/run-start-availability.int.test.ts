import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import pg from 'pg';
import { eq } from 'drizzle-orm';
import { ApplicationFailure } from '@temporalio/common';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import {
  BUILTIN_AGENT_PACKAGES,
  FakeKubeGateway,
  FakePluginAvailability,
  MemorySecretStore,
  createAgentRegistry,
  parseConfig,
  runJobName,
  type Config,
} from '@agentdesk/core';
import { createDb, runs, withOrg, type Db } from '@agentdesk/db';
import { startPg, type TestPg } from '@agentdesk/db/testing';
import type { RunContext } from '../src/activities/run.activities';
import { createRunActivities, type RunActivityDeps } from '../src/activities/run.activities.impl';
import { PostedComments, runPluginHost } from './helpers/activity-deps';

const ORG = '66666666-6666-4666-8666-666666666666';
const AGENT = '77777777-7777-4777-8777-777777777777';
const CRED = 'sk-ant-oat01-CREDENTIAL-VALUE-xyz';
const TICKET_URL = 'https://example.test/dev/demo/issues/7';

let pgx: TestPg;
let db: Db;
let dir: string;
let projectId: string;
let kube: FakeKubeGateway;
let config: Config;
const secrets = new MemorySecretStore();
const log = { warn: () => undefined };

/** Counts the questions the run start asks, so a case can show the check is made once, at the start. */
class CountingAvailability extends FakePluginAvailability {
  asked = 0;
  override async isEnabled(orgId: string, pluginId: string): Promise<boolean> {
    this.asked += 1;
    return super.isEnabled(orgId, pluginId);
  }
}

async function asOwner<T>(fn: (c: pg.Client) => Promise<T>): Promise<T> {
  const c = new pg.Client({ connectionString: pgx.ownerUrl });
  await c.connect();
  try {
    await c.query('begin');
    await c.query(`select set_config('app.org_id', $1, true)`, [ORG]);
    const out = await fn(c);
    await c.query('commit');
    return out;
  } finally {
    await c.end();
  }
}

async function seedRun(): Promise<string> {
  return asOwner(async (c) => {
    const r = await c.query<{ id: string }>(
      `insert into runs (org_id, project_id, agent_id, command, skill_name, ticket_ref, ticket_kind, ticket_number,
         checkout_ref, args, status, trigger_source, ticket_url)
       values ($1, $2, $3, 'fix', 'fix', '7', 'issue', 7, 'main', 'x', 'starting', 'manual', '${TICKET_URL}')
       returning id`,
      [ORG, projectId, AGENT],
    );
    const id = r.rows[0]?.id;
    if (!id) throw new Error('seed failed');
    return id;
  });
}

function acts(availability: FakePluginAvailability, over: Partial<RunActivityDeps> = {}) {
  const d: RunActivityDeps = {
    db,
    kube,
    host: runPluginHost({ db, secrets, clock: { now: () => new Date() }, store: new PostedComments() }),
    secrets,
    signaller: { signalRun: async () => undefined },
    clock: { now: () => new Date() },
    config,
    timing: { pollMs: 50, heartbeatMs: 200 },
    agents: createAgentRegistry({
      enabled: BUILTIN_AGENT_PACKAGES.map((p) => `${p.manifest.id}-agent`),
      packages: BUILTIN_AGENT_PACKAGES,
      log,
    }),
    availability,
    ...over,
  };
  return createRunActivities(d);
}

const row = (runId: string) =>
  withOrg(db, ORG, async (tx) => (await tx.select().from(runs).where(eq(runs.id, runId)))[0]);

const ctxOf = (runId: string): Promise<RunContext> => acts(new FakePluginAvailability()).loadRun(ORG, runId);

const jobOf = (runId: string) => kube.getRunPod(runJobName(runId));

beforeAll(async () => {
  pgx = await startPg();
  db = createDb(pgx.appUrl);
  dir = await mkdtemp(join(tmpdir(), 'run-start-avail-'));
  kube = new FakeKubeGateway(join(dir, 'kube'), { turnMs: 150 });
  config = parseConfig({
    NODE_ENV: 'test',
    PUBLIC_ORIGIN: 'http://localhost:5173',
    DATABASE_APP_URL: 'x',
    DATABASE_OWNER_URL: 'x',
    DATABASE_ADMIN_URL: 'x',
    TEMPORAL_ADDRESS: 'x',
    TEMPORAL_NAMESPACE: 'default',
    BETTER_AUTH_SECRET: 'x'.repeat(32),
    RUNNER_IMAGE: 'agentdesk/runner-claude:test',
    PROVIDER_PLUGINS: 'fake-code,fake-board',
    FAKE_STATE_DIR: join(dir, 'fake'),
    RUN_CREDENTIAL_BROKER: 'off',
  });
  const c = new pg.Client({ connectionString: pgx.ownerUrl });
  await c.connect();
  await c.query(`insert into organization (id, name, slug, created_at) values ($1, 'Acme', 'acme', now())`, [ORG]);
  await c.end();
  projectId = await asOwner(async (cl) => {
    const proj = await cl.query<{ id: string }>(
      `insert into projects (org_id, name, repo_path, code_connection_id, board_connection_id, max_concurrent_runs,
         timeout_seconds)
       values ($1, 'demo', '', null, null, 3, 900) returning id`,
      [ORG],
    );
    const conn = await cl.query<{ id: string }>(
      `insert into connections (org_id, provider, capabilities, external_id, account_name, owner_project_id)
       values ($1, 'fake', '{"code":true,"board":true}', $2, 'dev', $3) returning id`,
      [ORG, `fake-${ORG}`, proj.rows[0]?.id],
    );
    await cl.query(
      `update projects set repo_path = 'dev/demo', board_path = 'dev/demo', code_connection_id = $2,
         board_connection_id = $2 where id = $1`,
      [proj.rows[0]?.id, conn.rows[0]?.id],
    );
    const pid = proj.rows[0]?.id ?? '';
    await cl.query(
      `insert into agents (id, org_id, project_id, name, provider, model, credential_secret_name, credential_type, max_turns)
       values ($1, $2, $3, 'claude', 'claude', 'sonnet', $4, 'oauth_token', 25)`,
      [AGENT, ORG, pid, `org-${ORG}-agent-${AGENT}`],
    );
    return pid;
  });
  await secrets.put(`org-${ORG}-agent-${AGENT}`, { type: 'oauth_token', value: CRED });
}, 180_000);

afterAll(async () => {
  await kube?.killAll();
  await db?.close();
  await pgx?.stop();
  if (dir) await rm(dir, { recursive: true, force: true });
});

describe('run start availability', () => {
  it('an agent plugin disabled at the platform fails a new run with plugin_disabled and starts no Job', async () => {
    const runId = await seedRun();
    const ctx = await ctxOf(runId);
    const availability = new FakePluginAvailability();
    await availability.setPlatform('claude-agent', false, 'admin');
    const err = await acts(availability)
      .createRunSecretAndJob(ctx)
      .catch((e: unknown) => e);
    expect(err).toBeInstanceOf(ApplicationFailure);
    expect(err).toMatchObject({ type: 'PluginDisabled', nonRetryable: true, message: 'plugin disabled' });
    expect((await row(runId))?.failureCode).toBe('plugin_disabled');
    expect(await jobOf(runId)).toBeNull();
    expect(await kube.readSecret(runJobName(runId))).toBeNull();
  });

  it('an agent plugin disabled for the org fails a new run with plugin_disabled and starts no Job', async () => {
    const runId = await seedRun();
    const ctx = await ctxOf(runId);
    const availability = new FakePluginAvailability();
    await availability.setOrg(ORG, 'claude-agent', false, 'admin');
    const err = await acts(availability)
      .createRunSecretAndJob(ctx)
      .catch((e: unknown) => e);
    expect(err).toMatchObject({ type: 'PluginDisabled', nonRetryable: true });
    expect((await row(runId))?.failureCode).toBe('plugin_disabled');
    expect(await jobOf(runId)).toBeNull();
  });

  it('a worker built without an availability check fails a new run closed with plugin_disabled and starts no Job', async () => {
    const runId = await seedRun();
    const ctx = await ctxOf(runId);
    const err = await acts(new FakePluginAvailability(), { availability: undefined as never })
      .createRunSecretAndJob(ctx)
      .catch((e: unknown) => e);
    expect(err).toMatchObject({ type: 'PluginDisabled', nonRetryable: true });
    expect(await jobOf(runId)).toBeNull();
  });

  it('an enabled agent plugin starts the run normally', async () => {
    const runId = await seedRun();
    const ctx = await ctxOf(runId);
    const a = acts(new FakePluginAvailability());
    await a.createRunSecretAndJob(ctx);
    expect(await jobOf(runId)).not.toBeNull();
    expect((await row(runId))?.failureCode).toBeNull();
    await a.deleteJob(ctx);
  });

  it('a resume after the plugin was disabled still starts the Job', async () => {
    const runId = await seedRun();
    const ctx = await ctxOf(runId);
    const availability = new FakePluginAvailability();
    const a = acts(availability);
    await a.createRunSecretAndJob(ctx);
    await a.deleteJob(ctx);
    await availability.setPlatform('claude-agent', false, 'admin');
    await a.createRunSecretAndJob(ctx, { resume: true });
    expect(await jobOf(runId)).not.toBeNull();
    expect((await row(runId))?.failureCode).toBeNull();
    await a.deleteJob(ctx);
  });

  it('disabling the plugin while a run is live does not touch it', async () => {
    const runId = await seedRun();
    const ctx = await ctxOf(runId);
    const availability = new CountingAvailability();
    const a = acts(availability);
    await a.createRunSecretAndJob(ctx);
    const askedAtStart = availability.asked;
    await availability.setPlatform('claude-agent', false, 'admin');
    await a.refreshWorkspaceToken(ctx);
    expect(await jobOf(runId)).not.toBeNull();
    expect(availability.asked).toBe(askedAtStart);
    expect((await row(runId))?.failureCode).toBeNull();
    await a.deleteJob(ctx);
  });
});
