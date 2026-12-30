import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import pg from 'pg';
import { z } from 'zod';
import { eq } from 'drizzle-orm';
import type { V1Job } from '@kubernetes/client-node';
import { ApplicationFailure } from '@temporalio/common';
import { MockActivityEnvironment } from '@temporalio/testing';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import {
  BROKER_CA_KEY,
  BROKER_PROXY_URL_KEY,
  FakeKubeGateway,
  MemorySecretStore,
  NETWORK_POLICY_KEY,
  credentialSecretData,
  credentialSecretName,
  cpuQuantityToMillicores,
  createPluginHost,
  createProviderRegistry,
  decodeGrantSecret,
  gatewaySharedVolume,
  grantSecretName,
  hashProxyKey,
  memoryQuantityToMiB,
  parseConfig,
  projectEnvSecretName,
  setupTestJobName,
  stubProviderPackage,
  type Config,
  type PluginHost,
  type KubeGateway,
  type RunPod,
} from '@agentdesk/core';
import { createDb, setupTestEvents, setupTests, withOrg, type Db } from '@agentdesk/db';
import { startPg, type TestPg } from '@agentdesk/db/testing';
import { memoryGrants } from './helpers/activity-deps';
import { requestSetupTestSlot, SETUP_TEST_NOT_FOUND } from '../src/activities/setup-test-slot.activity';
import type { GateSignaller } from '../src/activities/slot.activity';
import { POD_PENDING_TIMEOUT } from '../src/activities/run.activities';
import type { SetupTestRef } from '../src/activities/setup-test.activities';
import { createSetupTestActivities, type SetupTestActivityDeps } from '../src/activities/setup-test.activities.impl';
import { setupOnlyKey } from '../src/activities/project-env';

const ORG = '44444444-4444-4444-8444-444444444444';
const SCRIPT = 'echo "super-secret-script-body"\nmake setup';
const CLONE_TOKEN = 'fake-workspace-token';
let pgx: TestPg;
let db: Db;
let dir: string;
let projectId: string;
let codeConnectionId: string;
let defaultRunnerId: string;
let kube: FakeKubeGateway;
let config: Config;
const secrets = new MemorySecretStore();

/** What the stub code part declares for pod access (null: none). */
let podAccessOf: ((i: { workspaceToken: string }) => unknown) | null = null;

/** What the stub code connection was asked to mint for. */
const mints: { connectionId: string; repoPath: string }[] = [];
/** What a board part that defines only `podEnv` (no `podAccess`) answers; null: the stub has no board part. */
let podEnvMarkers: Record<string, string> | null = null;

/** A real plugin host over a stub `fake` provider whose code connection mints `CLONE_TOKEN`. */
function stubHost(): PluginHost {
  const markerEnv = podEnvMarkers;
  const log = { warn: () => undefined };
  type Runtime = NonNullable<Parameters<typeof stubProviderPackage>[0]['runtime']>;
  const code = {
    mintWorkspaceToken: async (ctx: { connectionId: string }, i: { repoPath: string }) => {
      mints.push({ connectionId: ctx.connectionId, repoPath: i.repoPath });
      return { token: CLONE_TOKEN, expiresAt: new Date(Date.now() + 3_600_000).toISOString() };
    },
    repoUrl: async (_ctx: unknown, i: { repoPath: string }) => `https://fake.invalid/${i.repoPath}.git`,
    gitCredentialUsername: () => 'x-access-token',
    cliTokenEnvName: () => 'GH_TOKEN',
    cliName: () => 'gh',
    ...(podAccessOf
      ? { podAccess: async (_ctx: unknown, i: { workspaceToken: string }) => podAccessOf?.(i) ?? null }
      : {}),
  } as unknown as Runtime['code'];
  return createPluginHost({
    db,
    secrets,
    registry: createProviderRegistry({
      enabled: ['fake-code', 'fake-board'],
      packages: [
        stubProviderPackage({
          id: 'fake',
          runtime: {
            code,
            ...(markerEnv ? { board: { podEnv: async () => markerEnv } as unknown as Runtime['board'] } : {}),
          },
        }),
      ],
      deps: () => ({
        config: {},
        fetch: globalThis.fetch,
        now: () => new Date(),
        publicOrigin: 'http://localhost',
        log,
      }),
      log,
    }),
    clock: { now: () => new Date() },
    log,
  });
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

async function asOrg<T>(org: string, fn: (c: pg.Client) => Promise<T>): Promise<T> {
  const c = new pg.Client({ connectionString: pgx.ownerUrl });
  await c.connect();
  try {
    await c.query('begin');
    await c.query(`select set_config('app.org_id', $1, true)`, [org]);
    const out = await fn(c);
    await c.query('commit');
    return out;
  } finally {
    await c.end();
  }
}

/**
 * A queued test; with no `runnerId` the rollout trigger puts it on the project's default runner. As the API does, it
 * saves the agent asked for: by default the project's default agent (none when there is none); null saves none.
 */
async function seedTest(
  script: string | null = SCRIPT,
  status = 'queued',
  runnerId: string | null = null,
  agent: { id: string } | 'default' | null = 'default',
): Promise<SetupTestRef> {
  const id = await asOwner(async (c) => {
    const r = await c.query<{ id: string }>(
      `insert into setup_tests (org_id, project_id, runner_id, status, script_sha256, script_body, started_by,
         agent_id, agent_name, agent_kind)
       select $1, $2, $5, $3, 'sha', $4, 'user-1', a.id, a.name, a.provider
       from (select 1) one
       left join agents a on a.project_id = $2 and (a.id = $6 or ($7 and a.is_default))
       returning id`,
      [ORG, projectId, status, script, runnerId, agent === 'default' ? null : (agent?.id ?? null), agent === 'default'],
    );
    const v = r.rows[0]?.id;
    if (!v) throw new Error('seed failed');
    return v;
  });
  return { orgId: ORG, setupTestId: id };
}

/** An agent of the test project. */
async function seedAgent(name: string, provider: string, isDefault: boolean): Promise<{ id: string }> {
  return asOwner(async (c) => {
    const r = await c.query<{ id: string }>(
      `insert into agents (org_id, project_id, name, provider, model, max_turns, is_default)
       values ($1, $2, $3, $4, '', 30, $5) returning id`,
      [ORG, projectId, name, provider, isDefault],
    );
    const id = r.rows[0]?.id;
    if (!id) throw new Error('seed failed');
    return { id };
  });
}

function deps(over: Partial<SetupTestActivityDeps> = {}): SetupTestActivityDeps {
  return {
    db,
    kube,
    secrets,
    host: stubHost(),
    clock: { now: () => new Date() },
    config,
    timing: { pollMs: 50, heartbeatMs: 200 },
    ...over,
  };
}

function wrapKube(over: Partial<KubeGateway>): KubeGateway {
  return {
    ensureSecret: (n, d, l) => kube.ensureSecret(n, d, l),
    replaceSecretData: (n, d) => kube.replaceSecretData(n, d),
    readSecret: (n) => kube.readSecret(n),
    deleteSecret: (n) => kube.deleteSecret(n),
    ensureJob: (j) => kube.ensureJob(j),
    keepsPodResources: (j) => kube.keepsPodResources(j),
    getRunPod: (n) => kube.getRunPod(n),
    setJobDeadline: (n, s) => kube.setJobDeadline(n, s),
    streamLogs: (n, s, c) => kube.streamLogs(n, s, c),
    exec: (n, c, o) => kube.exec(n, c, o),
    deleteJob: (n) => kube.deleteJob(n),
    listRunJobs: () => kube.listRunJobs(),
    listSetupTestJobs: () => kube.listSetupTestJobs(),
    listRunSecrets: () => kube.listRunSecrets(),
    listSetupTestSecrets: () => kube.listSetupTestSecrets(),
    ensureVolumeClaim: (n, s, l) => kube.ensureVolumeClaim(n, s, l),
    deleteVolumeClaim: (n) => kube.deleteVolumeClaim(n),
    listRunVolumeClaims: () => kube.listRunVolumeClaims(),
    ...over,
  };
}

/** A gateway whose pod logs `lines`, then ends with `exitCode` (null: the pod keeps running after the stream ends). */
function scriptedKube(lines: string[], exitCode: number | null = 1, secret: Record<string, string> | null = null) {
  const calls = { streams: 0 };
  const pod = (name: string): RunPod => ({
    name,
    phase: exitCode === null ? 'Running' : 'Failed',
    pendingSince: null,
    reason: null,
    exitCode,
  });
  const gw = wrapKube({
    getRunPod: async (n) => pod(n),
    readSecret: async () => secret,
    async *streamLogs() {
      calls.streams += 1;
      for (const l of lines) yield l;
    },
  });
  return { gw, calls };
}

const load = (ref: SetupTestRef) =>
  withOrg(db, ORG, async (tx) => {
    const [test] = await tx.select().from(setupTests).where(eq(setupTests.id, ref.setupTestId));
    const events = await tx
      .select()
      .from(setupTestEvents)
      .where(eq(setupTestEvents.setupTestId, ref.setupTestId))
      .orderBy(setupTestEvents.seq);
    return { test, events };
  });

const kinds = (events: { type: string; payload: Record<string, unknown> }[]): unknown[] =>
  events.filter((e) => e.type === 'lifecycle').map((e) => e.payload.kind);

function follow(d: SetupTestActivityDeps, ref: SetupTestRef, heartbeatDetails?: unknown) {
  const env = new MockActivityEnvironment(heartbeatDetails === undefined ? {} : { heartbeatDetails });
  const beats: unknown[] = [];
  env.on('heartbeat', (b: unknown) => beats.push(b));
  const acts = createSetupTestActivities(d);
  return { env, beats, promise: env.run(acts.followSetupTestLogs, ref) };
}

const SHA = 'a'.repeat(40);
const GOOD_LINES = [
  `agentdesk: checkout ${SHA}`,
  'agentdesk: plugins begin',
  'plugin| fetching marketplace',
  'agentdesk: plugin installed superpowers@claude-plugins-official',
  'agentdesk: plugin skipped evil@unapproved (store not approved)',
  'agentdesk: plugin failed broken@claude-plugins-official',
  'agentdesk: plugins end',
  'agentdesk: setup begin',
  'setup| installing deps',
  'agentdesk: setup passed',
  'agentdesk: session started',
];

beforeAll(async () => {
  pgx = await startPg();
  db = createDb(pgx.appUrl);
  dir = await mkdtemp(join(tmpdir(), 'setup-test-acts-'));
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
    // The cases below read the legacy dev path (no broker); "createSetupTestJob credential broker" turns it on.
    RUN_CREDENTIAL_BROKER: 'off',
  });
  const c = new pg.Client({ connectionString: pgx.ownerUrl });
  await c.connect();
  await c.query(`insert into organization (id, name, slug, created_at) values ($1, 'Acme', 'acme', now())`, [ORG]);
  await c.end();
  projectId = await asOwner(async (cl) => {
    const proj = await cl.query<{ id: string }>(
      `insert into projects (org_id, name, repo_path, default_branch, code_connection_id, board_connection_id,
         max_concurrent_runs)
       values ($1, 'demo', '', 'trunk', null, null, 3) returning id`,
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
    codeConnectionId = conn.rows[0]?.id ?? '';
    const runner = await cl.query<{ id: string }>(
      `insert into runners (org_id, project_id, name, is_default) values ($1, $2, 'Default', true) returning id`,
      [ORG, proj.rows[0]?.id],
    );
    defaultRunnerId = runner.rows[0]?.id ?? '';
    return proj.rows[0]?.id ?? '';
  });
}, 180_000);

afterAll(async () => {
  await kube?.killAll();
  await db?.close();
  await pgx?.stop();
  if (dir) await rm(dir, { recursive: true, force: true });
});

describe('createSetupTestJob', () => {
  it('test pod env has no agent credential; the Secret holds the repo URL and the workspace token only', async () => {
    const ref = await seedTest();
    const acts = createSetupTestActivities(deps());
    await acts.createSetupTestJob(ref);
    // Idempotent: a retry does not start a second pod.
    await Promise.all([acts.createSetupTestJob(ref), acts.createSetupTestJob(ref)]);
    const name = setupTestJobName(ref.setupTestId);
    expect(await kube.readSecret(name)).toEqual({
      REPO_CLONE_URL: 'https://fake.invalid/dev/demo.git',
      'workspace-token': CLONE_TOKEN,
    });
    expect((await kube.processIds()).filter((p) => p.jobName === name)).toHaveLength(1);
    const env = await kube.podEnv(name);
    expect(env).toBeDefined();
    expect(env).not.toHaveProperty('CLAUDE_CODE_OAUTH_TOKEN');
    expect(env).not.toHaveProperty('ANTHROPIC_API_KEY');
    expect(env).toMatchObject({ RUN_MODE: 'setup_test', CHECKOUT_REF: 'trunk', SETUP_SCRIPT: SCRIPT });
    expect(await kube.listSetupTestSecrets()).toContainEqual({
      secretName: name,
      setupTestId: ref.setupTestId,
      orgId: ORG,
      projectId,
    });
    const { test, events } = await load(ref);
    expect(test?.status).toBe('running');
    expect(events.filter((e) => e.type === 'status').map((e) => e.payload.status)).toEqual(['running']);
    // The script and the token never land in the database events.
    expect(JSON.stringify(events)).not.toContain('super-secret-script-body');
    expect(JSON.stringify(events)).not.toContain(CLONE_TOKEN);
    await acts.finalizeSetupTest(ref);
  });

  it.each([
    { saved: 'codex', main: 'claude' },
    { saved: 'opencode', main: 'claude' },
    { saved: 'claude', main: 'codex' },
  ])('the test pod runs the plugin step of the saved agent ($saved, default $main)', async ({ saved, main }) => {
    try {
      await seedAgent('Main', main, true);
      const other = await seedAgent('Other', saved, false);
      const ref = await seedTest(SCRIPT, 'queued', null, other);
      const acts = createSetupTestActivities(deps());
      await acts.createSetupTestJob(ref);
      const env = await kube.podEnv(setupTestJobName(ref.setupTestId));
      expect(env?.AGENT).toBe(saved);
      // Only the kind: a setup test gets no model, address or credential of the agent.
      expect(env).not.toHaveProperty('AGENT_MODEL');
      expect(env).not.toHaveProperty('CLAUDE_CODE_OAUTH_TOKEN');
      await acts.finalizeSetupTest(ref);
    } finally {
      await asOwner((c) => c.query('delete from agents where project_id = $1', [projectId]));
    }
  });

  it("a test with no saved agent keeps the image's agent, whatever the default is now", async () => {
    try {
      await seedAgent('Main', 'codex', true);
      const ref = await seedTest(SCRIPT, 'queued', null, null);
      const acts = createSetupTestActivities(deps());
      await acts.createSetupTestJob(ref);
      expect(await kube.podEnv(setupTestJobName(ref.setupTestId))).not.toHaveProperty('AGENT');
      await acts.finalizeSetupTest(ref);
    } finally {
      await asOwner((c) => c.query('delete from agents where project_id = $1', [projectId]));
    }
  });

  it('a test whose saved agent was deleted fails non-retryably and creates nothing', async () => {
    try {
      await seedAgent('Main', 'claude', true);
      const other = await seedAgent('Other', 'codex', false);
      const ref = await seedTest(SCRIPT, 'queued', null, other);
      await asOwner((c) => c.query('delete from agents where id = $1', [other.id]));
      const acts = createSetupTestActivities(deps());
      await expect(acts.createSetupTestJob(ref)).rejects.toMatchObject({
        message: 'the agent of this setup test was deleted',
        nonRetryable: true,
      });
      expect(await kube.readSecret(setupTestJobName(ref.setupTestId))).toBeNull();
      expect(await kube.getRunPod(setupTestJobName(ref.setupTestId))).toBeNull();
    } finally {
      await asOwner((c) => c.query('delete from agents where project_id = $1', [projectId]));
    }
  });

  it('mints the workspace token through the code connection of the project', async () => {
    mints.length = 0;
    const ref = await seedTest();
    const acts = createSetupTestActivities(deps());
    await acts.createSetupTestJob(ref);
    expect(mints).toEqual([{ connectionId: codeConnectionId, repoPath: 'dev/demo' }]);
    await acts.finalizeSetupTest(ref);
  });

  it('a project whose code connection is gone fails non-retryably before any Secret is made', async () => {
    const ref = await seedTest();
    const host = stubHost();
    const missing = { ...host, load: async () => null };
    const err = await createSetupTestActivities(deps({ host: missing }))
      .createSetupTestJob(ref)
      .catch((e: unknown) => e);
    expect(err).toBeInstanceOf(ApplicationFailure);
    expect((err as ApplicationFailure).nonRetryable).toBe(true);
    expect(await kube.readSecret(setupTestJobName(ref.setupTestId))).toBeNull();
  });

  it('does nothing for a test that already ended', async () => {
    const ref = await seedTest(SCRIPT, 'ended');
    const acts = createSetupTestActivities(deps());
    expect(await acts.createSetupTestJob(ref)).toBeUndefined();
    expect(await kube.getRunPod(setupTestJobName(ref.setupTestId))).toBeNull();
    expect(await kube.readSecret(setupTestJobName(ref.setupTestId))).toBeNull();
  });

  it('a missing test fails non-retryably; a Job failure removes the Secret and leaks no script text', async () => {
    const acts = createSetupTestActivities(deps());
    const missing = await acts
      .createSetupTestJob({ orgId: ORG, setupTestId: '99999999-9999-4999-8999-999999999999' })
      .catch((e: unknown) => e);
    expect(missing).toBeInstanceOf(ApplicationFailure);
    expect((missing as ApplicationFailure).nonRetryable).toBe(true);

    const ref = await seedTest();
    const failing = wrapKube({
      ensureJob: async () => {
        throw new Error(`apply failed for ${SCRIPT} with ${CLONE_TOKEN}`);
      },
    });
    const err = await createSetupTestActivities(deps({ kube: failing }))
      .createSetupTestJob(ref)
      .catch((e: unknown) => e);
    expect(err).toBeInstanceOf(ApplicationFailure);
    const message = (err as ApplicationFailure).message;
    expect(message).not.toContain('super-secret-script-body');
    expect(message).not.toContain(CLONE_TOKEN);
    expect(await kube.readSecret(setupTestJobName(ref.setupTestId))).toBeNull();
  });

  it('a project without a default branch fails non-retryably and creates nothing', async () => {
    const ref = await seedTest();
    const setBranch = (branch: string | null) =>
      asOwner((c) => c.query('update projects set default_branch = $1 where id = $2', [branch, projectId]));
    await setBranch(null);
    try {
      const err = await createSetupTestActivities(deps())
        .createSetupTestJob(ref)
        .catch((e: unknown) => e);
      expect(err).toBeInstanceOf(ApplicationFailure);
      expect((err as ApplicationFailure).nonRetryable).toBe(true);
      expect((err as ApplicationFailure).message).toContain('no default branch');
    } finally {
      await setBranch('trunk');
    }
    expect(await kube.readSecret(setupTestJobName(ref.setupTestId))).toBeNull();
    expect(await kube.getRunPod(setupTestJobName(ref.setupTestId))).toBeNull();
  });

  it('a project with no repository connected fails non-retryably and creates nothing', async () => {
    const ref = await seedTest();
    const [before] = (
      await asOwner((c) =>
        c.query<{ repo_path: string; code_connection_id: string }>(
          'select repo_path, code_connection_id from projects where id = $1',
          [projectId],
        ),
      )
    ).rows;
    await asOwner((c) =>
      c.query("update projects set repo_path = '', code_connection_id = null where id = $1", [projectId]),
    );
    try {
      const err = await createSetupTestActivities(deps())
        .createSetupTestJob(ref)
        .catch((e: unknown) => e);
      expect(err).toBeInstanceOf(ApplicationFailure);
      expect((err as ApplicationFailure).nonRetryable).toBe(true);
      expect((err as ApplicationFailure).message).toBe('no repository connected');
    } finally {
      await asOwner((c) =>
        c.query('update projects set repo_path = $1, code_connection_id = $2 where id = $3', [
          before?.repo_path,
          before?.code_connection_id,
          projectId,
        ]),
      );
    }
    expect(await kube.readSecret(setupTestJobName(ref.setupTestId))).toBeNull();
    expect(await kube.getRunPod(setupTestJobName(ref.setupTestId))).toBeNull();
  });
});

describe('createSetupTestJob credential broker', () => {
  const TOKEN_ACCESS = (i: { workspaceToken: string }) => ({
    credentials: [{ id: 'workspace', value: i.workspaceToken }],
    routes: [
      {
        credentialId: 'workspace',
        hosts: ['code.test'],
        methods: ['GET'],
        paths: ['/api/{repoPath}/**'],
        attach: { kind: 'header', name: 'authorization', prefix: 'Bearer' },
      },
    ],
    env: [{ name: 'GH_TOKEN', credentialId: 'workspace', placeholderPrefix: 'ghs_' }],
  });
  let g = memoryGrants();
  const brokerDeps = (on = true) =>
    deps({
      config: on ? { ...config, RUN_CREDENTIAL_BROKER: 'on', BROKER_PROXY_URL: 'http://broker.test:3128' } : config,
      grants: g.grants,
      grantReader: g.grantReader,
    });
  const grantOf = async (id: string) => {
    const data = await g.backend.get(grantSecretName(ORG, 'setup-test', id));
    return data === null ? null : decodeGrantSecret(data);
  };

  beforeEach(() => {
    g = memoryGrants();
    podAccessOf = TOKEN_ACCESS;
  });
  afterEach(() => {
    podAccessOf = null;
  });

  it('writes the setup-test grant before the Job and removes it at the end', async () => {
    const ref = await seedTest();
    let atJob: unknown = null;
    const acts = createSetupTestActivities({
      ...brokerDeps(),
      kube: wrapKube({
        ensureJob: async (j) => {
          atJob = await grantOf(ref.setupTestId);
          return kube.ensureJob(j);
        },
      }),
    });
    await acts.createSetupTestJob(ref);
    expect(atJob).not.toBeNull();
    const grant = await grantOf(ref.setupTestId);
    expect(grant).toMatchObject({ orgId: ORG, projectId, subject: 'setup-test', subjectId: ref.setupTestId });
    expect(grant?.values).toEqual({ 'code:workspace': CLONE_TOKEN });
    expect(await g.backend.list()).toEqual([
      expect.objectContaining({ name: `org-${ORG}-grant-setup-${ref.setupTestId}` }),
    ]);
    await acts.finalizeSetupTest(ref);
    expect(await grantOf(ref.setupTestId)).toBeNull();
    expect(await g.backend.list()).toEqual([]);
  });

  it('puts placeholders only in the setup-test Secret and the pod env', async () => {
    const ref = await seedTest();
    const acts = createSetupTestActivities(brokerDeps());
    await acts.createSetupTestJob(ref);
    const name = setupTestJobName(ref.setupTestId);
    const grant = await grantOf(ref.setupTestId);
    const secret = (await kube.readSecret(name)) ?? {};
    const env = (await kube.podEnv(name)) ?? {};
    expect(JSON.stringify(secret)).not.toContain(CLONE_TOKEN);
    expect(JSON.stringify(env)).not.toContain(CLONE_TOKEN);
    expect(secret['workspace-token']).toBe(grant?.placeholders['code:workspace']);
    expect(env.GH_TOKEN).toBe(grant?.placeholders['code:workspace']);
    const proxy = new URL(secret[BROKER_PROXY_URL_KEY] ?? '');
    expect(decodeURIComponent(proxy.username)).toBe(`org-${ORG}-grant-setup-${ref.setupTestId}`);
    expect(hashProxyKey(decodeURIComponent(proxy.password))).toBe(grant?.proxyKeySha256);
    expect(secret[BROKER_CA_KEY]).toBe(grant?.ca.certPem);
    expect(env).toHaveProperty('HTTPS_PROXY');
    await acts.finalizeSetupTest(ref);
  });

  it('gives the pod its code host and the opened ranges, and no real value (BR-4, BR-5)', async () => {
    const ref = await seedTest();
    const on = brokerDeps();
    const acts = createSetupTestActivities({
      ...on,
      config: { ...on.config, RUN_EGRESS_ALLOW_CIDRS: ['10.9.0.0/16'] },
    });
    await acts.createSetupTestJob(ref);
    const env = (await kube.podEnv(setupTestJobName(ref.setupTestId))) ?? {};
    expect(env.AGENTDESK_BROKER_HOSTS).toBe('code.test:443');
    expect(env.AGENTDESK_EGRESS_ALLOW_CIDRS).toBe('10.9.0.0/16');
    expect(JSON.stringify(env)).not.toContain(CLONE_TOKEN);
    await acts.finalizeSetupTest(ref);
  });

  it('a provider without podAccess fails closed: a placeholder, no grant, no real token (BR-40)', async () => {
    podAccessOf = null;
    const ref = await seedTest();
    const acts = createSetupTestActivities(brokerDeps());
    await acts.createSetupTestJob(ref);
    const name = setupTestJobName(ref.setupTestId);
    const secret = (await kube.readSecret(name)) ?? {};
    expect(secret['workspace-token']).toMatch(/agentdesk-placeholder-/);
    expect(JSON.stringify({ secret, env: await kube.podEnv(name) })).not.toContain(CLONE_TOKEN);
    expect(await g.backend.list()).toEqual([]);
    await acts.finalizeSetupTest(ref);
  });

  it('a plugin part that defines only podEnv puts neither marker name nor value in the setup-test Secret or pod (BR-40)', async () => {
    podAccessOf = null;
    podEnvMarkers = { MARKER_VARIABLE: 'marker-value-abcdefghij' };
    try {
      const ref = await seedTest();
      const acts = createSetupTestActivities(brokerDeps());
      await acts.createSetupTestJob(ref);
      const name = setupTestJobName(ref.setupTestId);
      const seenBy = JSON.stringify({ secret: await kube.readSecret(name), env: await kube.podEnv(name) });
      expect(seenBy).not.toContain('MARKER_VARIABLE');
      expect(seenBy).not.toContain('marker-value');
      await acts.finalizeSetupTest(ref);
    } finally {
      podEnvMarkers = null;
    }
  });

  it('a provider that declares podAccess but answers null for this test never gets the real token (R2-2)', async () => {
    podAccessOf = () => null;
    const ref = await seedTest();
    const acts = createSetupTestActivities(brokerDeps());
    await acts.createSetupTestJob(ref);
    const secret = (await kube.readSecret(setupTestJobName(ref.setupTestId))) ?? {};
    expect(secret['workspace-token']).toMatch(/agentdesk-placeholder-/);
    expect(JSON.stringify(secret)).not.toContain(CLONE_TOKEN);
    await acts.finalizeSetupTest(ref);
  });

  it('with the broker off there is no grant and the Job is the one it was', async () => {
    const ref = await seedTest();
    const acts = createSetupTestActivities(brokerDeps(false));
    await acts.createSetupTestJob(ref);
    const name = setupTestJobName(ref.setupTestId);
    expect(await kube.readSecret(name)).toEqual({
      REPO_CLONE_URL: 'https://fake.invalid/dev/demo.git',
      'workspace-token': CLONE_TOKEN,
    });
    expect(await kube.podEnv(name)).not.toHaveProperty('HTTPS_PROXY');
    expect(await g.backend.list()).toEqual([]);
    await acts.finalizeSetupTest(ref);
  });

  it('a Job-create failure removes the grant too', async () => {
    const ref = await seedTest();
    const acts = createSetupTestActivities({
      ...brokerDeps(),
      kube: wrapKube({
        ensureJob: async () => {
          throw new Error('boom');
        },
      }),
    });
    await expect(acts.createSetupTestJob(ref)).rejects.toBeDefined();
    expect(await g.backend.list()).toEqual([]);
  });

  it('a grant value printed by the script is redacted from the stored setup log', async () => {
    const ref = await seedTest();
    const d = brokerDeps();
    await createSetupTestActivities(d).createSetupTestJob(ref);
    const { gw } = scriptedKube([`setup| token ${CLONE_TOKEN}`, ...GOOD_LINES], 1);
    await follow({ ...d, kube: gw }, ref).promise;
    const { events } = await load(ref);
    expect(JSON.stringify(events)).not.toContain(CLONE_TOKEN);
    expect(JSON.stringify(events)).toContain('***');
    await createSetupTestActivities(d).finalizeSetupTest(ref);
  });
});

describe('createSetupTestJob project env', () => {
  const PLAIN = 'plain-value-123';
  const SECRET_A = 'project-secret-aaaa-1111';
  const jobs: unknown[] = [];
  const rowIds: string[] = [];
  const capturing = () =>
    wrapKube({
      ensureJob: async (j) => {
        jobs.push(j);
        return kube.ensureJob(j);
      },
    });

  async function setEntry(
    name: string,
    kind: 'plain' | 'secret',
    value: string,
    runnerId: string = defaultRunnerId,
    mode: 'gateway' | 'setup_only' | 'exposed' = 'exposed',
  ): Promise<void> {
    const id = await asOwner(async (c) => {
      const r = await c.query<{ id: string }>(
        `insert into project_env_vars (org_id, project_id, runner_id, name, kind, value, size_bytes, updated_by, mode, gateway)
         values ($1, $2, $6, $3, $4, $5, 10, 'tester', $7, $8) returning id`,
        [
          ORG,
          projectId,
          name,
          kind,
          kind === 'plain' ? value : null,
          runnerId,
          kind === 'secret' ? mode : null,
          mode === 'gateway'
            ? JSON.stringify({ hosts: ['api.example.com'], attach: { kind: 'header', name: 'Authorization' } })
            : null,
        ],
      );
      return r.rows[0]?.id ?? '';
    });
    rowIds.push(id);
    if (kind === 'secret') await secrets.put(projectEnvSecretName(ORG, id), { value });
  }

  afterEach(async () => {
    await asOwner((c) => c.query('delete from project_env_vars where project_id = $1', [projectId]));
    for (const id of rowIds) await secrets.delete(projectEnvSecretName(ORG, id));
    rowIds.length = 0;
    jobs.length = 0;
  });

  it('a plain entry is a literal env and a secret entry is a Secret key behind a secretKeyRef', async () => {
    await setEntry('E2E_PLAIN', 'plain', PLAIN);
    await setEntry('E2E_SECRET', 'secret', SECRET_A);
    const ref = await seedTest('echo "$E2E_SECRET"');
    const acts = createSetupTestActivities(deps({ kube: capturing() }));
    await acts.createSetupTestJob(ref);
    const name = setupTestJobName(ref.setupTestId);
    expect(await kube.readSecret(name)).toMatchObject({ E2E_SECRET: SECRET_A });
    expect(await kube.podEnv(name)).toMatchObject({ E2E_PLAIN: PLAIN, E2E_SECRET: SECRET_A });
    const json = JSON.stringify(jobs);
    expect(json).toContain(PLAIN);
    expect(json).toContain('"secretKeyRef"');
    expect(json).not.toContain(SECRET_A);
    await acts.finalizeSetupTest(ref);
  });

  it('a Secret left by an earlier attempt keeps an existing secret value, adds a missing key and leaves platform keys', async () => {
    await setEntry('E2E_SECRET', 'secret', SECRET_A);
    await setEntry('E2E_LATE', 'secret', 'late-secret-value');
    const ref = await seedTest('echo "$E2E_SECRET $E2E_LATE"');
    const name = setupTestJobName(ref.setupTestId);
    await kube.ensureSecret(name, { STALE_KEY: 'stale-value-1', E2E_SECRET: 'old-secret-value-9' }, {});
    const acts = createSetupTestActivities(deps({ kube: capturing() }));
    await acts.createSetupTestJob(ref);
    const secret = await kube.readSecret(name);
    expect(secret).toMatchObject({
      STALE_KEY: 'stale-value-1',
      E2E_SECRET: 'old-secret-value-9',
      E2E_LATE: 'late-secret-value',
    });
    // Platform keys of the left Secret are untouched: the project step never writes them.
    expect(Object.keys(secret ?? {}).sort()).toEqual(['E2E_LATE', 'E2E_SECRET', 'STALE_KEY']);
    expect(await kube.podEnv(name)).toMatchObject({ E2E_SECRET: 'old-secret-value-9', E2E_LATE: 'late-secret-value' });
    await acts.finalizeSetupTest(ref);
  });

  it('a project secret the script does not name is not given to the setup test', async () => {
    await setEntry('E2E_SECRET', 'secret', SECRET_A);
    await setEntry('E2E_OTHER', 'secret', 'other-secret-value');
    const ref = await seedTest('echo "$E2E_SECRET"\nmake setup');
    const acts = createSetupTestActivities(deps({ kube: capturing() }));
    await acts.createSetupTestJob(ref);
    const name = setupTestJobName(ref.setupTestId);
    const secret = await kube.readSecret(name);
    expect(secret).toMatchObject({ E2E_SECRET: SECRET_A });
    expect(Object.keys(secret ?? {})).not.toContain('E2E_OTHER');
    expect(Object.keys((await kube.podEnv(name)) ?? {})).not.toContain('E2E_OTHER');
    expect(JSON.stringify(jobs)).not.toContain('E2E_OTHER');
    await acts.finalizeSetupTest(ref);
  });

  const setPolicy = (policy: 'allowed' | 'owner_only' | 'forbidden') =>
    asOwner((c) =>
      c.query(
        `insert into org_secret_policies (org_id, exposed_secrets) values ($1, $2)
         on conflict (org_id) do update set exposed_secrets = excluded.exposed_secrets`,
        [ORG, policy],
      ),
    );

  describe('secret modes', () => {
    afterEach(async () => {
      await asOwner((c) => c.query('delete from org_secret_policies where org_id = $1', [ORG]));
    });

    it('Forbidden refuses a test whose script names an Exposed secret, before any Secret or Job', async () => {
      await setEntry('E2E_SECRET', 'secret', SECRET_A);
      await setPolicy('forbidden');
      const ref = await seedTest('echo "$E2E_SECRET"');
      const err = await createSetupTestActivities(deps({ kube: capturing() }))
        .createSetupTestJob(ref)
        .catch((e: unknown) => e);
      expect(err).toBeInstanceOf(ApplicationFailure);
      expect((err as ApplicationFailure).nonRetryable).toBe(true);
      expect((err as Error).message).toBe('Exposed secrets are turned off for this organization: E2E_SECRET');
      expect(jobs).toHaveLength(0);
      expect(await kube.readSecret(setupTestJobName(ref.setupTestId))).toBeNull();
    });

    it('a Forbidden refusal leaves the test failed with the reason in its log, and finalize keeps it', async () => {
      await setEntry('E2E_SECRET', 'secret', SECRET_A);
      await setPolicy('forbidden');
      const ref = await seedTest('echo "$E2E_SECRET"');
      const acts = createSetupTestActivities(deps());
      await expect(acts.createSetupTestJob(ref)).rejects.toThrow('Exposed secrets are turned off');
      await acts.finalizeSetupTest(ref);
      const { test, events } = await load(ref);
      expect(test?.status).toBe('failed');
      expect(test?.finishedAt).not.toBeNull();
      expect(events.filter((e) => e.type === 'lifecycle').map((e) => e.payload)).toEqual([
        expect.objectContaining({
          kind: 'setup_output',
          text: 'Exposed secrets are turned off for this organization: E2E_SECRET',
        }),
      ]);
      expect(JSON.stringify(events)).not.toContain(SECRET_A);
    });

    it('Forbidden does not refuse a test whose script does not name the Exposed secret', async () => {
      await setEntry('E2E_SECRET', 'secret', SECRET_A);
      await setPolicy('forbidden');
      const ref = await seedTest('make setup');
      const acts = createSetupTestActivities(deps({ kube: capturing() }));
      await acts.createSetupTestJob(ref);
      expect(jobs).toHaveLength(1);
      expect(JSON.stringify(await kube.readSecret(setupTestJobName(ref.setupTestId)))).not.toContain(SECRET_A);
      await acts.finalizeSetupTest(ref);
    });

    it('a Setup only secret the script names reaches the setup container only', async () => {
      await setEntry('E2E_SETUP', 'secret', 'setup-only-value-1', defaultRunnerId, 'setup_only');
      await setEntry('E2E_UNNAMED', 'secret', 'unnamed-value-2', defaultRunnerId, 'setup_only');
      await setPolicy('forbidden');
      const ref = await seedTest('echo "$E2E_SETUP"');
      const acts = createSetupTestActivities(deps({ kube: capturing() }));
      await acts.createSetupTestJob(ref);
      const pod = (jobs[0] as V1Job).spec?.template.spec;
      const names = (c: { env?: { name: string }[] } | undefined) => (c?.env ?? []).map((e) => e.name);
      expect(names(pod?.initContainers?.[0])).toContain('E2E_SETUP');
      expect(names(pod?.initContainers?.[0])).not.toContain('E2E_UNNAMED');
      expect(names(pod?.containers[0])).not.toContain('E2E_SETUP');
      const secret = (await kube.readSecret(setupTestJobName(ref.setupTestId))) ?? {};
      expect(secret[setupOnlyKey('E2E_SETUP')]).toBe('setup-only-value-1');
      expect(JSON.stringify(secret)).not.toContain('unnamed-value-2');
      expect(JSON.stringify(jobs)).not.toContain('setup-only-value-1');
      await acts.finalizeSetupTest(ref);
    });

    it.each([
      { provider: 'claude', script: 'make setup', secret: false, installs: true },
      { provider: 'codex', script: 'make setup', secret: false, installs: true },
      { provider: 'opencode', script: 'make setup', secret: false, installs: false },
      // The script names no secret: the runner's whole Setup only set decides.
      { provider: 'claude', script: 'make setup', secret: true, installs: false },
      { provider: 'claude', script: null, secret: false, installs: false },
    ])(
      'plugins in setup (#743): $provider, script $script, Setup only secret $secret -> $installs',
      async ({ provider, script, secret, installs }) => {
        if (secret) {
          await setEntry('E2E_UNNAMED', 'secret', 'unnamed-value-2', defaultRunnerId, 'setup_only');
        }
        await seedAgent('Main', installs ? 'opencode' : 'claude', true);
        const saved = await seedAgent('Saved', provider, false);
        try {
          const ref = await seedTest(script, 'queued', null, saved);
          const acts = createSetupTestActivities(deps({ kube: capturing() }));
          await acts.createSetupTestJob(ref);
          const pod = (jobs[0] as V1Job).spec?.template.spec;
          const told = [...(pod?.initContainers ?? []), ...(pod?.containers ?? [])].map((c) =>
            (c.env ?? []).some((e) => e.name === 'AGENTDESK_PLUGINS_IN_SETUP'),
          );
          // A scriptless test has one container; with a script both containers hear the same.
          expect(told).toEqual(script === null ? [false] : [installs, installs]);
          await acts.finalizeSetupTest(ref);
        } finally {
          await asOwner((c) => c.query('delete from agents where project_id = $1', [projectId]));
        }
      },
    );

    it('a Gateway secret is not given to a setup test', async () => {
      await setEntry('E2E_GW', 'secret', 'gateway-value-3', defaultRunnerId, 'gateway');
      await setEntry('E2E_API_GW', 'secret', 'gateway-value-4', defaultRunnerId, 'gateway');
      await setEntry('E2E_UNNAMED_GW', 'secret', 'gateway-value-5', defaultRunnerId, 'gateway');
      const ref = await seedTest('echo "$E2E_GW $E2E_API_GW"');
      const acts = createSetupTestActivities(deps({ kube: capturing() }));
      await acts.createSetupTestJob(ref);
      expect(JSON.stringify(await kube.readSecret(setupTestJobName(ref.setupTestId)))).not.toContain('gateway-value-3');
      const pod = (jobs[0] as V1Job).spec?.template.spec;
      const refs = [...(pod?.initContainers ?? []), ...(pod?.containers ?? [])]
        .flatMap((c) => c.env ?? [])
        .map((e) => e.name);
      expect(refs).not.toContain('E2E_GW');
      // The log names the excluded secrets the script uses, once, even when the activity runs again.
      await acts.createSetupTestJob(ref);
      const notes = await asOwner(async (c) => {
        const r = await c.query<{ payload: unknown }>(
          `select payload from setup_test_events where setup_test_id = $1 and type = 'lifecycle'`,
          [ref.setupTestId],
        );
        return r.rows.map((row) => row.payload);
      });
      expect(notes).toEqual([
        {
          kind: 'setup_output',
          line: 0,
          text: 'Setup tests do not get Gateway secrets, so these are not set here: E2E_API_GW, E2E_GW. A run sets a placeholder for each.',
          truncated: false,
        },
      ]);
      await acts.finalizeSetupTest(ref);
    });
  });

  it('an empty project gives the same Secret and no extra env as before', async () => {
    const ref = await seedTest();
    const acts = createSetupTestActivities(deps({ kube: capturing() }));
    await acts.createSetupTestJob(ref);
    expect(await kube.readSecret(setupTestJobName(ref.setupTestId))).toEqual({
      REPO_CLONE_URL: 'https://fake.invalid/dev/demo.git',
      'workspace-token': CLONE_TOKEN,
    });
    const refs = JSON.stringify(jobs).match(/"key":"[^"]+"/g) ?? [];
    expect(new Set(refs)).toEqual(new Set(['"key":"REPO_CLONE_URL"', '"key":"workspace-token"']));
    await acts.finalizeSetupTest(ref);
  });

  async function seedRunner(name: string, size: { cpuMillicores: number; memoryMiB: number } | null = null) {
    return asOwner(async (c) => {
      const r = await c.query<{ id: string }>(
        `insert into runners (org_id, project_id, name, size) values ($1, $2, $3, $4) returning id`,
        [ORG, projectId, name, size ? JSON.stringify(size) : null],
      );
      return r.rows[0]?.id ?? '';
    });
  }

  it("the test gets the env of its own runner; another runner's variables and secrets never reach it (BR-38)", async () => {
    const other = await seedRunner('Other');
    try {
      await setEntry('E2E_PLAIN', 'plain', PLAIN, other);
      await setEntry('E2E_SECRET', 'secret', SECRET_A, other);
      await setEntry('DEFAULT_PLAIN', 'plain', 'dp');
      await setEntry('DEFAULT_SECRET', 'secret', 'default-secret-value');
      const ref = await seedTest('echo "$E2E_SECRET $DEFAULT_SECRET"', 'queued', other);
      const acts = createSetupTestActivities(deps());
      await acts.createSetupTestJob(ref);
      const name = setupTestJobName(ref.setupTestId);
      expect(await kube.readSecret(name)).toMatchObject({ E2E_SECRET: SECRET_A });
      expect(Object.keys((await kube.readSecret(name)) ?? {})).not.toContain('DEFAULT_SECRET');
      const podEnv = (await kube.podEnv(name)) ?? {};
      expect(podEnv).toMatchObject({ E2E_PLAIN: PLAIN });
      expect(Object.keys(podEnv)).not.toContain('DEFAULT_PLAIN');
      expect(Object.keys(podEnv)).not.toContain('DEFAULT_SECRET');
      await acts.finalizeSetupTest(ref);
    } finally {
      await asOwner((c) => c.query('delete from runners where id = $1', [other]));
    }
  });

  it('a runner sized above the platform default gets its own size as pod limits (BR-24)', async () => {
    const big = await seedRunner('Big', { cpuMillicores: 16000, memoryMiB: 65536 });
    try {
      const ref = await seedTest(SCRIPT, 'queued', big);
      const acts = createSetupTestActivities(deps({ kube: capturing() }));
      await acts.createSetupTestJob(ref);
      const limits = (jobs[0] as V1Job).spec?.template.spec?.containers[0]?.resources?.limits;
      expect({
        cpuMillicores: cpuQuantityToMillicores(String(limits?.cpu)),
        memoryMiB: memoryQuantityToMiB(String(limits?.memory)),
      }).toEqual({ cpuMillicores: 16000, memoryMiB: 65536 });
      await acts.finalizeSetupTest(ref);
    } finally {
      await asOwner((c) => c.query('delete from runners where id = $1', [big]));
    }
  });

  it('a test whose runner was deleted fails non-retryably and creates nothing (BR-36)', async () => {
    const gone = await seedRunner('Gone');
    const ref = await seedTest(SCRIPT, 'queued', gone);
    await asOwner((c) => c.query('delete from runners where id = $1', [gone]));
    const err = await createSetupTestActivities(deps())
      .createSetupTestJob(ref)
      .catch((e: unknown) => e);
    expect(err).toBeInstanceOf(ApplicationFailure);
    expect((err as ApplicationFailure).nonRetryable).toBe(true);
    expect(await kube.readSecret(setupTestJobName(ref.setupTestId))).toBeNull();
    expect(await kube.getRunPod(setupTestJobName(ref.setupTestId))).toBeNull();
  });

  it('a printed secret value is *** in the stored setup log and events', async () => {
    await setEntry('E2E_SECRET', 'secret', SECRET_A);
    const ref = await seedTest('echo "$E2E_SECRET"');
    const acts = createSetupTestActivities(deps());
    await acts.createSetupTestJob(ref);
    const printing = wrapKube({
      async *streamLogs() {
        yield 'agentdesk: setup begin';
        yield `setup| value is ${SECRET_A}`;
        yield 'agentdesk: setup passed';
        yield 'agentdesk: session started';
      },
      getRunPod: async (n) => ({ name: n, phase: 'Running', pendingSince: null, reason: null, exitCode: null }),
    });
    await follow(deps({ kube: printing }), ref).promise;
    const dump = JSON.stringify(await load(ref));
    expect(dump).toContain('***');
    expect(dump).not.toContain(SECRET_A);
    await acts.finalizeSetupTest(ref);
  });

  it('a project secret named like a platform key fails non-retryably naming the variable only', async () => {
    await setEntry('REPO_CLONE_URL', 'secret', SECRET_A);
    const ref = await seedTest('echo "$REPO_CLONE_URL"');
    const err = await createSetupTestActivities(deps())
      .createSetupTestJob(ref)
      .catch((e: unknown) => e);
    expect(err).toBeInstanceOf(ApplicationFailure);
    expect((err as ApplicationFailure).nonRetryable).toBe(true);
    expect((err as Error).message).toContain('REPO_CLONE_URL');
    expect((err as Error).message).not.toContain(SECRET_A);
    expect((err as Error).message).not.toContain(CLONE_TOKEN);
    expect(await kube.readSecret(setupTestJobName(ref.setupTestId))).toBeNull();
  });

  it('secrets named __proto__ and toString reach the test Secret, not a platform clash', async () => {
    await setEntry('__proto__', 'secret', SECRET_A);
    await setEntry('toString', 'secret', 'other-secret-bbbb-2222');
    const ref = await seedTest('echo "$__proto__ $toString"');
    // Captured at the gateway call: the fake gateway's own Secret file schema is not what is under test.
    let data: Record<string, string> = {};
    const acts = createSetupTestActivities(
      deps({
        kube: wrapKube({
          ensureSecret: async (n, d, l) => {
            data = d;
            return kube.ensureSecret(n, d, l);
          },
        }),
      }),
    );
    await acts.createSetupTestJob(ref);
    expect(Object.getOwnPropertyDescriptor(data, '__proto__')?.value).toBe(SECRET_A);
    expect(data.toString).toBe('other-secret-bbbb-2222');
    await acts.finalizeSetupTest(ref);
  });

  it('a plain entry named like a platform env fails non-retryably and leaves no Secret', async () => {
    await setEntry('RUN_MODE', 'plain', 'x');
    const ref = await seedTest();
    const err = await createSetupTestActivities(deps())
      .createSetupTestJob(ref)
      .catch((e: unknown) => e);
    expect(err).toBeInstanceOf(ApplicationFailure);
    expect((err as ApplicationFailure).nonRetryable).toBe(true);
    expect((err as Error).message).toContain('RUN_MODE');
    expect(await kube.readSecret(setupTestJobName(ref.setupTestId))).toBeNull();
  });

  it('a Job-create failure removes the Secret and leaks no value', async () => {
    await setEntry('E2E_PLAIN', 'plain', PLAIN);
    await setEntry('E2E_SECRET', 'secret', SECRET_A);
    const ref = await seedTest();
    const failing = wrapKube({
      ensureJob: async () => {
        throw new Error(`apply failed ${SECRET_A} ${PLAIN}`);
      },
    });
    const err = await createSetupTestActivities(deps({ kube: failing }))
      .createSetupTestJob(ref)
      .catch((e: unknown) => e);
    expect(err).toBeInstanceOf(ApplicationFailure);
    expect((err as Error).message).not.toContain(SECRET_A);
    expect(await kube.readSecret(setupTestJobName(ref.setupTestId))).toBeNull();
  });

  it('a secret whose store value is missing fails non-retryably naming the variable only', async () => {
    await setEntry('E2E_SECRET', 'secret', SECRET_A);
    await secrets.delete(projectEnvSecretName(ORG, rowIds[0] ?? ''));
    const ref = await seedTest();
    const err = await createSetupTestActivities(deps())
      .createSetupTestJob(ref)
      .catch((e: unknown) => e);
    expect(err).toBeInstanceOf(ApplicationFailure);
    expect((err as ApplicationFailure).nonRetryable).toBe(true);
    expect((err as Error).message).toContain('E2E_SECRET');
    expect(await kube.readSecret(setupTestJobName(ref.setupTestId))).toBeNull();
  });
});

describe('followSetupTestLogs', () => {
  it('records plugins and checkout', async () => {
    const ref = await seedTest();
    const { gw } = scriptedKube(GOOD_LINES, null);
    const out = await follow(deps({ kube: gw }), ref).promise;
    expect(out).toEqual({ status: 'passed' });
    const { test, events } = await load(ref);
    expect(test).toMatchObject({
      status: 'passed',
      exitCode: null,
      checkoutSha: SHA,
      plugins: {
        installed: ['superpowers@claude-plugins-official'],
        skipped: ['evil@unapproved'],
        failed: ['broken@claude-plugins-official'],
      },
    });
    expect(test?.finishedAt).toBeInstanceOf(Date);
    expect(kinds(events)).toEqual([
      'checkout',
      'plugins_begin',
      'plugin_output',
      'plugin_installed',
      'plugin_skipped',
      'plugin_failed',
      'plugins_end',
      'setup_begin',
      'setup_output',
      'setup_passed',
    ]);
    expect(events.filter((e) => e.type === 'status').map((e) => e.payload.status)).toEqual(['passed']);
    expect(events.map((e) => e.seq)).toEqual(events.map((_, i) => i + 1));
  });

  it('passes on a real fake pod (no script: setup skipped) and returns without waiting for the pod to exit', async () => {
    const ref = await seedTest(null);
    const acts = createSetupTestActivities(deps());
    await acts.createSetupTestJob(ref);
    const out = await follow(deps(), ref).promise;
    expect(out).toEqual({ status: 'passed' });
    // The idle shell is still running.
    expect((await kube.getRunPod(setupTestJobName(ref.setupTestId)))?.exitCode).toBeNull();
    expect(kinds((await load(ref)).events)).toContain('setup_skipped');
    await acts.finalizeSetupTest(ref);
  });

  it('failed setup records exit code', async () => {
    const ref = await seedTest('echo hi --fake-setup-fail');
    const acts = createSetupTestActivities(deps());
    await acts.createSetupTestJob(ref);
    const out = await follow(deps(), ref).promise;
    expect(out).toEqual({ status: 'failed' });
    const { test } = await load(ref);
    expect(test).toMatchObject({ status: 'failed', exitCode: 1 });
    expect(test?.finishedAt).toBeInstanceOf(Date);
    await acts.finalizeSetupTest(ref);
  });

  it('a timed out setup is failed with no exit code', async () => {
    const ref = await seedTest();
    const { gw } = scriptedKube(
      [
        `agentdesk: checkout ${SHA}`,
        'agentdesk: setup begin',
        'agentdesk: setup timed out',
        'agentdesk: session started',
      ],
      null,
    );
    expect(await follow(deps({ kube: gw }), ref).promise).toEqual({ status: 'failed' });
    expect((await load(ref)).test).toMatchObject({ status: 'failed', exitCode: null });
  });

  it('a forged "setup passed" written straight to the pod log loses to the real result that follows it', async () => {
    const ref = await seedTest();
    const { gw } = scriptedKube(
      [
        'agentdesk: setup begin',
        'setup| running',
        'agentdesk: setup passed', // written by the script to /proc/1/fd/1, so it has no "setup| " prefix
        'setup| still running',
        'agentdesk: setup failed exit=1',
        'agentdesk: session started',
      ],
      null,
    );
    expect(await follow(deps({ kube: gw }), ref).promise).toEqual({ status: 'failed' });
    expect((await load(ref)).test).toMatchObject({ status: 'failed', exitCode: 1 });
  });

  it('a forged "session started" before any result marker does not end the follow early', async () => {
    const ref = await seedTest();
    const { gw } = scriptedKube(
      [
        'agentdesk: setup begin',
        'agentdesk: session started', // forged
        'setup| running',
        'agentdesk: setup failed exit=3',
        'agentdesk: session started',
      ],
      null,
    );
    expect(await follow(deps({ kube: gw }), ref).promise).toEqual({ status: 'failed' });
    expect((await load(ref)).test).toMatchObject({ status: 'failed', exitCode: 3 });
  });

  it('a pod that exits after its result marker but before "session started" records the last result', async () => {
    const ref = await seedTest();
    const { gw } = scriptedKube(
      ['agentdesk: setup begin', 'agentdesk: setup passed', 'agentdesk: setup failed exit=2'],
      1,
    );
    expect(await follow(deps({ kube: gw }), ref).promise).toEqual({ status: 'failed' });
    expect((await load(ref)).test).toMatchObject({ status: 'failed', exitCode: 2 });
  });

  it('a pod that exits before any result marker leaves the status alone (finalize ends it)', async () => {
    const ref = await seedTest(SCRIPT, 'running');
    const { gw } = scriptedKube([`agentdesk: checkout ${SHA}`, 'agentdesk: setup begin', 'setup| partial'], 137);
    expect(await follow(deps({ kube: gw }), ref).promise).toBeNull();
    const before = await load(ref);
    expect(before.test).toMatchObject({ status: 'running', finishedAt: null });
    expect(before.events.filter((e) => e.type === 'status')).toEqual([]);
    expect(kinds(before.events)).toEqual(['checkout', 'setup_begin', 'setup_output']); // partial output was flushed
    await createSetupTestActivities(deps({ kube: gw })).finalizeSetupTest(ref);
    expect((await load(ref)).test?.status).toBe('ended');
  });

  it('re-attaches when the log stream drops while the pod still runs', async () => {
    const ref = await seedTest();
    let attaches = 0;
    const base = scriptedKube([], null).gw;
    const gw = wrapKube({
      getRunPod: (n) => base.getRunPod(n),
      readSecret: async () => null,
      async *streamLogs() {
        attaches += 1;
        yield `agentdesk: checkout ${SHA}`;
        yield 'agentdesk: setup begin';
        if (attaches > 1) {
          yield 'agentdesk: setup passed';
          yield 'agentdesk: session started';
        }
      },
    });
    expect(await follow(deps({ kube: gw }), ref).promise).toEqual({ status: 'passed' });
    expect(attaches).toBe(2);
    const { test, events } = await load(ref);
    expect(test?.checkoutSha).toBe(SHA);
    expect(kinds(events)).toEqual(['checkout', 'setup_begin', 'setup_passed']); // no duplicates across passes
  });

  it('stores no secret value: output and markers are redacted before they reach an event', async () => {
    const ref = await seedTest();
    const url = 'https://x-access-token:ghs_SUPERSECRETTOKEN123@example.test/dev/demo.git';
    const { gw } = scriptedKube(
      [
        'agentdesk: setup begin',
        `setup| cloning ${url}`,
        'setup| token is ghs_SUPERSECRETTOKEN123 and ghs_SUPERSEC',
        'agentdesk: setup passed',
        'agentdesk: session started',
      ],
      null,
      { REPO_CLONE_URL: url, GH_TOKEN: 'ghs_SUPERSECRETTOKEN123' },
    );
    await follow(deps({ kube: gw }), ref).promise;
    const dump = JSON.stringify(await load(ref));
    expect(dump).not.toContain('ghs_SUPERSECRETTOKEN123');
    expect(dump).not.toContain('SUPERSECRETTOKEN');
    expect(dump).toContain('cloning');
  });

  it('replay and retry add no duplicate events', async () => {
    const ref = await seedTest();
    const { gw } = scriptedKube(GOOD_LINES, null);
    await follow(deps({ kube: gw }), ref).promise;
    const first = await load(ref);
    // The same log read again from the start (a retry that lost its heartbeat, with the result row reset).
    await asOwner((c) =>
      c.query(`update setup_tests set status = 'running', finished_at = null where id = $1`, [ref.setupTestId]),
    );
    await follow(deps({ kube: gw }), ref).promise;
    const second = await load(ref);
    expect(kinds(second.events)).toEqual(kinds(first.events));
    expect(second.events.filter((e) => e.type === 'lifecycle')).toHaveLength(
      first.events.filter((e) => e.type === 'lifecycle').length,
    );
    expect(second.test?.status).toBe('passed');
    // Two concurrent followers (a retry racing its predecessor) also stay unique.
    const ref2 = await seedTest();
    await Promise.all([follow(deps({ kube: gw }), ref2).promise, follow(deps({ kube: gw }), ref2).promise]);
    const { events } = await load(ref2);
    expect(kinds(events).filter((k) => k === 'setup_passed')).toHaveLength(1);
    expect(events.filter((e) => e.type === 'status')).toHaveLength(1);
    expect(events.map((e) => e.seq)).toEqual(events.map((_, i) => i + 1));
  });

  it('resumes after the last durable line from its heartbeat, taking the summary from stored events', async () => {
    const ref = await seedTest();
    const { gw } = scriptedKube(GOOD_LINES, null);
    const first = follow(deps({ kube: gw }), ref);
    await first.promise;
    expect(first.beats.length).toBeGreaterThan(0);
    expect(first.beats.at(-1)).toMatchObject({ lastLine: GOOD_LINES.indexOf('agentdesk: session started') + 1 });
    const before = (await load(ref)).events.filter((e) => e.type === 'lifecycle');
    // The attempt died after line 7 ("plugins end") became durable but before the result was written.
    await asOwner((c) =>
      c.query(
        `update setup_tests set status = 'running', finished_at = null, checkout_sha = null,
           plugins = '{"installed":[],"skipped":[],"failed":[]}' where id = $1`,
        [ref.setupTestId],
      ),
    );
    const out = await follow(deps({ kube: gw }), ref, { lastLine: 7 }).promise;
    expect(out).toEqual({ status: 'passed' });
    const { test, events } = await load(ref);
    expect(events.filter((e) => e.type === 'lifecycle')).toHaveLength(before.length);
    expect(test?.checkoutSha).toBe(SHA); // line 1 was skipped on this attempt; the summary comes from storage
    expect(test?.plugins.installed).toEqual(['superpowers@claude-plugins-official']);
  });

  it('returns the stored result at once when the test already has one', async () => {
    const ref = await seedTest(SCRIPT, 'failed');
    const { gw, calls } = scriptedKube([], null);
    expect(await follow(deps({ kube: gw }), ref).promise).toEqual({ status: 'failed' });
    expect(calls.streams).toBe(0);
  });

  it('window passes with the cluster unreachable: a non-retryable failure (nothing kept)', async () => {
    const ref = await seedTest();
    let t = Date.now();
    const gw = wrapKube({
      getRunPod: async () => {
        throw new TypeError('fetch failed', { cause: { code: 'ECONNRESET' } });
      },
      readSecret: async () => null,
    });
    const err = await follow(
      deps({
        kube: gw,
        clock: { now: () => new Date((t += 70_000)) },
        timing: { pollMs: 10, heartbeatMs: 200, reconnectWindowMs: 60_000 },
      }),
      ref,
    ).promise.catch((e: unknown) => e);
    expect(err).toBeInstanceOf(ApplicationFailure);
    expect((err as ApplicationFailure).nonRetryable).toBe(true);
    expect((err as ApplicationFailure).message).toContain('lost contact with the cluster');
  });

  it('a pod that never starts fails non-retryably after the pending limit', async () => {
    const ref = await seedTest();
    const gw = wrapKube({
      getRunPod: async () => null,
      readSecret: async () => null,
    });
    const err = await follow(
      deps({ kube: gw, timing: { pollMs: 10, heartbeatMs: 200, pendingLimitMs: 50 } }),
      ref,
    ).promise.catch((e: unknown) => e);
    expect(err).toBeInstanceOf(ApplicationFailure);
    expect((err as ApplicationFailure).nonRetryable).toBe(true);
    expect((err as ApplicationFailure).type).toBe(POD_PENDING_TIMEOUT); // same typed failure as the run path
  });

  it('a missing test fails non-retryably', async () => {
    const err = await follow(deps(), { orgId: ORG, setupTestId: '99999999-9999-4999-8999-999999999999' }).promise.catch(
      (e: unknown) => e,
    );
    expect(err).toBeInstanceOf(ApplicationFailure);
    expect((err as ApplicationFailure).nonRetryable).toBe(true);
    expect((err as ApplicationFailure).message).toBe('setup test not found');
  });

  it('a test that already ended without a result returns null and never reads the pod log', async () => {
    const ref = await seedTest(SCRIPT, 'ended');
    await asOwner((c) => c.query('update setup_tests set ended_at = now() where id = $1', [ref.setupTestId]));
    const gw = wrapKube({
      streamLogs: () => {
        throw new Error('must not stream');
      },
    });
    expect(await follow(deps({ kube: gw }), ref).promise).toBeNull();
  });
});

describe('finalizeSetupTest', () => {
  it('finalize clears script_body, removes the Job and Secret and ends a test with no result', async () => {
    const ref = await seedTest();
    const acts = createSetupTestActivities(deps());
    await acts.createSetupTestJob(ref);
    const name = setupTestJobName(ref.setupTestId);
    expect(await kube.getRunPod(name)).not.toBeNull();
    await acts.finalizeSetupTest(ref);
    await acts.finalizeSetupTest(ref); // idempotent
    expect(await kube.getRunPod(name)).toBeNull();
    expect(await kube.readSecret(name)).toBeNull();
    const { test, events } = await load(ref);
    expect(test?.scriptBody).toBeNull();
    expect(test?.status).toBe('ended');
    expect(test?.endedAt).toBeInstanceOf(Date);
    expect(events.filter((e) => e.type === 'status').map((e) => e.payload.status)).toEqual(['running', 'ended']);
  });

  it('keeps a recorded result and works when nothing was ever created', async () => {
    const ref = await seedTest(SCRIPT, 'passed');
    await createSetupTestActivities(deps()).finalizeSetupTest(ref);
    const { test, events } = await load(ref);
    expect(test).toMatchObject({ status: 'passed', scriptBody: null });
    expect(test?.endedAt).toBeInstanceOf(Date);
    expect(events.filter((e) => e.type === 'status')).toEqual([]);
    // A missing test is not an error either.
    await createSetupTestActivities(deps()).finalizeSetupTest({
      orgId: ORG,
      setupTestId: '99999999-9999-4999-8999-999999999999',
    });
  });
});

describe('requestSetupTestSlot', () => {
  /** A gate client that records the request and answers with a settled gate where `failed` says the test never fits. */
  function gate(failed: Record<string, 'run_exceeds_allocation'> = {}) {
    const sent: { workflowId: string; signalArgs: unknown[] }[] = [];
    const client: GateSignaller = {
      signalWithStart: async (_workflow: unknown, options: { workflowId: string; signalArgs?: unknown[] }) => {
        sent.push({ workflowId: options.workflowId, signalArgs: options.signalArgs ?? [] });
        return undefined as never;
      },
      getHandle: () => ({ query: async () => ({ queue: [], leases: [], failed, settled: true }) }) as never,
    };
    return { client, sent };
  }

  it('a setup test that is gone fails non-retryably with the not-found type and asks the gate for nothing', async () => {
    const { client, sent } = gate();
    const err = await requestSetupTestSlot(
      { db, gate: client, config },
      { orgId: ORG, setupTestId: '99999999-9999-4999-8999-999999999999' },
    ).catch((e: unknown) => e);
    expect(err).toBeInstanceOf(ApplicationFailure);
    expect((err as ApplicationFailure).type).toBe(SETUP_TEST_NOT_FOUND);
    expect((err as ApplicationFailure).nonRetryable).toBe(true);
    expect(sent).toEqual([]);
  });

  it('a setup test whose workflow was closed before it started (ended_at set) is treated as gone and asks the gate for nothing', async () => {
    const ref = await seedTest();
    await asOwner((c) => c.query('update setup_tests set ended_at = now() where id = $1', [ref.setupTestId]));
    const { client, sent } = gate();
    const err = await requestSetupTestSlot({ db, gate: client, config }, ref).catch((e: unknown) => e);
    expect((err as ApplicationFailure).type).toBe(SETUP_TEST_NOT_FOUND);
    expect(sent).toEqual([]);
  });

  it("another org's setup test asked with this org's id is not found and asks the gate for nothing", async () => {
    const orgB = '55555555-5555-4555-8555-555555555555';
    const idB = await asOrg(orgB, async (c) => {
      await c.query(`insert into organization (id, name, slug, created_at) values ($1, 'Beta', 'beta', now())`, [orgB]);
      const proj = await c.query<{ id: string }>(
        `insert into projects (org_id, name, repo_path, default_branch, max_concurrent_runs)
         values ($1, 'b', '', 'main', 1) returning id`,
        [orgB],
      );
      const t = await c.query<{ id: string }>(
        `insert into setup_tests (org_id, project_id, status, script_sha256, started_by)
         values ($1, $2, 'queued', 'sha', 'u') returning id`,
        [orgB, proj.rows[0]?.id],
      );
      return t.rows[0]?.id ?? '';
    });
    const { client, sent } = gate();
    const err = await requestSetupTestSlot({ db, gate: client, config }, { orgId: ORG, setupTestId: idB }).catch(
      (e: unknown) => e,
    );
    expect((err as ApplicationFailure).type).toBe(SETUP_TEST_NOT_FOUND);
    expect(sent).toEqual([]);
  });

  it('allocation rows of another project and of another org are not in the seed', async () => {
    const ref = await seedTest();
    const orgC = '66666666-6666-4666-8666-666666666666';
    await asOrg(orgC, async (c) => {
      await c.query(`insert into organization (id, name, slug, created_at) values ($1, 'Gamma', 'gamma', now())`, [
        orgC,
      ]);
      await c.query(
        `insert into platform_org_allocations (target_org_id, dimension, guaranteed, maximum)
         values ($1, 'cpu', 1, 9999), ($1, 'memory', 1, 9999)`,
        [orgC],
      );
    });
    await asOwner(async (c) => {
      const other = await c.query<{ id: string }>(
        `insert into projects (org_id, name, repo_path, default_branch, max_concurrent_runs)
         values ($1, 'other', '', 'main', 1) returning id`,
        [ORG],
      );
      await c.query(
        `insert into resource_allocations (org_id, project_id, dimension, guaranteed, maximum)
         values ($1, $2, 'cpu', 1, 7777), ($1, $2, 'memory', 1, 7777)`,
        [ORG, other.rows[0]?.id],
      );
    });
    const { client, sent } = gate({ [ref.setupTestId]: 'run_exceeds_allocation' });
    await requestSetupTestSlot({ db, gate: client, config }, ref);
    const seed = sent[0]?.signalArgs[1];
    expect(seed).toMatchObject({ project: null, org: { cpu: { maximum: 0 }, memory: { maximum: 0 } } });
    expect(JSON.stringify(seed)).not.toMatch(/7777|9999/);
  });

  it('a project with no allocation rows is seeded with no project limits and zero org limits', async () => {
    const ref = await seedTest();
    const { client, sent } = gate({ [ref.setupTestId]: 'run_exceeds_allocation' });
    const result = await requestSetupTestSlot({ db, gate: client, config }, ref);
    expect(result.failCode).toBe('run_exceeds_allocation');
    const seed = sent[0]?.signalArgs[1];
    expect(seed).toMatchObject({ project: null, org: { cpu: { maximum: 0 }, memory: { maximum: 0 } } });
    expect(seed).not.toHaveProperty('orgVersion');
    expect(seed).not.toHaveProperty('projectVersion');
  });

  it('asks the gate for a 2Gi slot under the setup test id, seeded with its project and org limits', async () => {
    const ref = await seedTest();
    await asOwner(async (c) => {
      await c.query(
        `insert into resource_allocations (org_id, project_id, dimension, guaranteed, maximum)
         values ($1, $2, 'cpu', 500, 4000), ($1, $2, 'memory', 1024, 8192)`,
        [ORG, projectId],
      );
      await c.query(
        `insert into platform_org_allocations (target_org_id, dimension, guaranteed, maximum)
         values ($1, 'cpu', 1000, 6000), ($1, 'memory', 2048, 16384)`,
        [ORG],
      );
    });
    try {
      const { client, sent } = gate();
      const result = await requestSetupTestSlot({ db, gate: client, config }, ref);
      expect(result).toEqual({ queued: false, reason: null, failCode: null });
      expect(sent).toHaveLength(1);
      const [payload, seed] = sent[0]?.signalArgs ?? [];
      expect(payload).toMatchObject({
        runId: ref.setupTestId,
        workflowId: `setup-test-${ref.setupTestId}`,
        orgId: ORG,
        projectId,
        kind: 'new',
        vector: { memoryMiB: 2048 },
      });
      expect(seed).toMatchObject({
        project: { cpu: { guaranteed: 500, maximum: 4000 }, memory: { guaranteed: 1024, maximum: 8192 } },
        org: { cpu: { guaranteed: 1000, maximum: 6000 }, memory: { guaranteed: 2048, maximum: 16384 } },
      });
      expect(seed).toHaveProperty('orgVersion');
      expect(seed).toHaveProperty('projectVersion');
    } finally {
      await asOwner(async (c) => {
        await c.query('delete from resource_allocations where org_id = $1', [ORG]);
        await c.query('delete from platform_org_allocations where target_org_id = $1', [ORG]);
      });
    }
  });

  async function runnerWithSize(size: { cpuMillicores: number; memoryMiB: number } | null): Promise<string> {
    return asOwner(async (c) => {
      const r = await c.query<{ id: string }>(
        `insert into runners (org_id, project_id, name, size) values ($1, $2, $3, $4) returning id`,
        [ORG, projectId, `sized-${Math.random()}`, size ? JSON.stringify(size) : null],
      );
      return r.rows[0]?.id ?? '';
    });
  }

  it("asks the gate for the runner's own size, and keeps that size when the runner is resized later", async () => {
    const runner = await runnerWithSize({ cpuMillicores: 1000, memoryMiB: 1024 });
    try {
      const ref = await seedTest(SCRIPT, 'queued', runner);
      const { client, sent } = gate();
      await requestSetupTestSlot({ db, gate: client, config }, ref);
      await asOwner((c) =>
        c.query(`update runners set size = '{"cpuMillicores":8000,"memoryMiB":16384}' where id = $1`, [runner]),
      );
      await requestSetupTestSlot({ db, gate: client, config }, ref);
      const vectors = sent.map((s) => (s.signalArgs[0] as { vector: unknown }).vector);
      expect(vectors).toEqual([
        { cpuMillicores: 1000, memoryMiB: 1024 },
        { cpuMillicores: 1000, memoryMiB: 1024 },
      ]);
    } finally {
      await asOwner((c) => c.query('delete from runners where id = $1', [runner]));
    }
  });

  it('when another attempt records a size first, asks the gate for the stored size', async () => {
    const runner = await runnerWithSize({ cpuMillicores: 1000, memoryMiB: 1024 });
    try {
      const ref = await seedTest(SCRIPT, 'queued', runner);
      // Stands in for a concurrent attempt: it records another size, and this attempt's own write then changes 0 rows.
      await asOwner(async (c) => {
        await c.query(`create function test_race_record() returns trigger language plpgsql as $f$
          begin
            if pg_trigger_depth() = 1 then
              update setup_tests set reserved_cpu_millicores = 500, reserved_memory_mib = 512 where id = old.id;
              return null;
            end if;
            return new;
          end $f$`);
        await c.query(
          'create trigger test_race_record before update on setup_tests for each row execute function test_race_record()',
        );
      });
      try {
        const { client, sent } = gate();
        await requestSetupTestSlot({ db, gate: client, config }, ref);
        expect(sent.map((s) => (s.signalArgs[0] as { vector: unknown }).vector)).toEqual([
          { cpuMillicores: 500, memoryMiB: 512 },
        ]);
      } finally {
        await asOwner(async (c) => {
          await c.query('drop trigger if exists test_race_record on setup_tests');
          await c.query('drop function if exists test_race_record()');
        });
      }
    } finally {
      await asOwner((c) => c.query('delete from runners where id = $1', [runner]));
    }
  });

  it('a runner with no size, or a deleted runner, asks for the setup test default', async () => {
    const plain = await runnerWithSize(null);
    const gone = await runnerWithSize({ cpuMillicores: 1000, memoryMiB: 1024 });
    try {
      const a = await seedTest(SCRIPT, 'queued', plain);
      const b = await seedTest(SCRIPT, 'queued', gone);
      await asOwner((c) => c.query('delete from runners where id = $1', [gone]));
      const { client, sent } = gate();
      await requestSetupTestSlot({ db, gate: client, config }, a);
      await requestSetupTestSlot({ db, gate: client, config }, b);
      const vectors = sent.map((s) => (s.signalArgs[0] as { vector: { memoryMiB: number } }).vector.memoryMiB);
      expect(vectors).toEqual([2048, 2048]);
    } finally {
      await asOwner((c) => c.query('delete from runners where id = $1', [plain]));
    }
  });

  it('the pod is created at the size the gate granted, not the runner size at pod creation', async () => {
    const runner = await runnerWithSize({ cpuMillicores: 1000, memoryMiB: 1024 });
    try {
      const ref = await seedTest(SCRIPT, 'queued', runner);
      await requestSetupTestSlot({ db, gate: gate().client, config }, ref);
      await asOwner((c) =>
        c.query(`update runners set size = '{"cpuMillicores":8000,"memoryMiB":16384}' where id = $1`, [runner]),
      );
      const created: unknown[] = [];
      const acts = createSetupTestActivities(
        deps({
          kube: wrapKube({
            ensureJob: async (j) => {
              created.push(j);
              return kube.ensureJob(j);
            },
          }),
        }),
      );
      await acts.createSetupTestJob(ref);
      const limits = (created[0] as V1Job).spec?.template.spec?.containers[0]?.resources?.limits;
      expect({
        cpuMillicores: cpuQuantityToMillicores(String(limits?.cpu)),
        memoryMiB: memoryQuantityToMiB(String(limits?.memory)),
      }).toEqual({ cpuMillicores: 1000, memoryMiB: 1024 });
      await acts.finalizeSetupTest(ref);
    } finally {
      await asOwner((c) => c.query('delete from runners where id = $1', [runner]));
    }
  });
});

describe('createSetupTestJob personal tokens', () => {
  const production = (over: Partial<Config> = {}): Config => ({
    ...config,
    NODE_ENV: 'production',
    RUN_CREDENTIAL_BROKER: 'on',
    BROKER_PROXY_URL: 'http://broker.test:3128',
    ...over,
  });
  const withPersonMethod = (): PluginHost => {
    const base = stubHost();
    return {
      ...base,
      load: async (orgId, connectionId) => {
        const bound = await base.load(orgId, connectionId);
        if (!bound?.provider) return bound;
        const manifest = {
          ...bound.provider.manifest,
          connect: [{ ...bound.provider.manifest.connect[0], id: 'pat', personCredential: true }],
        } as unknown as NonNullable<typeof bound.provider>['manifest'];
        return { ...bound, provider: { ...bound.provider, manifest } };
      },
    };
  };
  const setMethod = (method: string | null) =>
    asOwner((c) =>
      c.query('update connections set config = $2::jsonb where id = $1', [
        codeConnectionId,
        JSON.stringify(method === null ? {} : { method }),
      ]),
    );
  let g = memoryGrants();
  const prodDeps = (host: PluginHost, over: Partial<Config> = {}) =>
    deps({ host, config: production(over), grants: g.grants, grantReader: g.grantReader });
  beforeEach(() => {
    g = memoryGrants();
    podAccessOf = (i) => ({
      credentials: [{ id: 'workspace', value: i.workspaceToken }],
      routes: [
        {
          credentialId: 'workspace',
          hosts: ['code.test'],
          methods: ['GET'],
          paths: ['/api/{repoPath}/**'],
          attach: { kind: 'header', name: 'authorization', prefix: 'Bearer' },
        },
      ],
      env: [{ name: 'GH_TOKEN', credentialId: 'workspace', placeholderPrefix: 'ghs_' }],
    });
  });
  afterEach(async () => {
    podAccessOf = null;
    await setMethod(null);
  });

  it.each([
    ['a recorded person-credential method', 'pat'],
    ['no recorded method', null],
  ])('starts a setup test in production with %s, with no extra setting', async (_label, method) => {
    await setMethod(method);
    const ref = await seedTest();
    const acts = createSetupTestActivities(prodDeps(withPersonMethod()));
    await acts.createSetupTestJob(ref);
    // The broker keeps the minted token in the grant; the pod's Secret holds the placeholder.
    const data = await g.backend.get(grantSecretName(ORG, 'setup-test', ref.setupTestId));
    const grant = data === null ? null : decodeGrantSecret(data);
    const secret = (await kube.readSecret(setupTestJobName(ref.setupTestId))) ?? {};
    expect(grant?.values['code:workspace']).toBe(CLONE_TOKEN);
    expect(secret['workspace-token']).not.toBe(CLONE_TOKEN);
    expect(secret['workspace-token']).toBe(grant?.placeholders['code:workspace']);
    await acts.finalizeSetupTest(ref);
  });
});

describe("a setup test takes its runner's network access", () => {
  const NOT_STARTED = 'The setup test did not start: the network limit could not be set up.';
  const AGENT_KEY = 'sk-ant-agent-key-123456';
  const GATEWAY_VALUE = 'gateway-value-network-1';
  const ids: string[] = [];
  let g = memoryGrants();

  const on = (over: Partial<SetupTestActivityDeps> = {}) =>
    deps({
      config: { ...config, RUN_CREDENTIAL_BROKER: 'on', BROKER_PROXY_URL: 'http://broker.test:3128' },
      grants: g.grants,
      grantReader: g.grantReader,
      ...over,
    });

  beforeEach(() => {
    g = memoryGrants();
    podAccessOf = (i) => ({
      credentials: [{ id: 'workspace', value: i.workspaceToken }],
      routes: [
        {
          credentialId: 'workspace',
          hosts: ['code.test'],
          methods: ['GET'],
          paths: ['/api/{repoPath}/**'],
          attach: { kind: 'header', name: 'authorization', prefix: 'Bearer' },
        },
      ],
      env: [{ name: 'GH_TOKEN', credentialId: 'workspace', placeholderPrefix: 'ghs_' }],
    });
  });
  afterEach(async () => {
    podAccessOf = null;
    await asOwner(async (c) => {
      await c.query(
        `update runners set network_level = 'full', allowed_rules = '{}', allow_package_managers = true where id = $1`,
        [defaultRunnerId],
      );
      await c.query('delete from agents where project_id = $1', [projectId]);
      await c.query('delete from project_env_vars where project_id = $1', [projectId]);
      await c.query('delete from runner_network_profiles where project_id = $1', [projectId]);
    });
    for (const name of ids.splice(0)) await secrets.delete(name);
  });

  type Level = 'full' | 'limited' | 'none';

  /** One saved profile row of the default runner. */
  const saveProfile = (profile: 'setup' | 'agent', level: Level, rules: string[] = ['allowed.test']) =>
    asOwner((c) =>
      c.query(
        `insert into runner_network_profiles
           (org_id, project_id, runner_id, profile_code, level, allowed_rules, allow_package_managers)
         values ($1, $2, $3, $4, $5, $6, false)
         on conflict (runner_id, profile_code) do update set level = excluded.level,
           allowed_rules = excluded.allowed_rules`,
        [ORG, projectId, defaultRunnerId, profile, level, rules],
      ),
    );

  /** Setup at `level`; Agent run Full, which a setup test must never take. */
  const setNetwork = async (level: Level) => {
    await saveProfile('setup', level);
    await saveProfile('agent', 'full');
  };

  async function addAgent(credential: boolean): Promise<void> {
    const id = await asOwner(async (c) => {
      const r = await c.query<{ id: string }>(
        `insert into agents (org_id, project_id, name, provider, model, max_turns, is_default)
         values ($1, $2, 'Main', 'claude', '', 30, true) returning id`,
        [ORG, projectId],
      );
      return r.rows[0]?.id ?? '';
    });
    if (!credential) return;
    const name = credentialSecretName(ORG, id);
    await secrets.put(name, credentialSecretData('api_key', AGENT_KEY, null));
    ids.push(name);
  }

  async function addGatewaySecret(): Promise<void> {
    const id = await asOwner(async (c) => {
      const r = await c.query<{ id: string }>(
        `insert into project_env_vars (org_id, project_id, runner_id, name, kind, size_bytes, updated_by, mode, gateway)
         values ($1, $2, $3, 'E2E_GW', 'secret', 10, 'tester', 'gateway', $4) returning id`,
        [
          ORG,
          projectId,
          defaultRunnerId,
          JSON.stringify({ hosts: ['gw.example.com'], attach: { kind: 'header', name: 'Authorization' } }),
        ],
      );
      return r.rows[0]?.id ?? '';
    });
    const name = projectEnvSecretName(ORG, id);
    await secrets.put(name, { value: GATEWAY_VALUE });
    ids.push(name);
  }

  const ProfilePolicy = z.object({
    rules: z.array(z.string()),
    always: z.array(z.object({ host: z.string(), port: z.number(), paths: z.array(z.string()), via: z.string() })),
  });
  const Policy = z.object({
    version: z.literal(2),
    profiles: z.strictObject({ setup: ProfilePolicy.optional(), agent: ProfilePolicy.optional() }),
  });
  const policyOf = async (ref: SetupTestRef): Promise<z.infer<typeof Policy> | null> => {
    const raw = (await kube.readSecret(setupTestJobName(ref.setupTestId)))?.[NETWORK_POLICY_KEY];
    return raw === undefined ? null : Policy.parse(JSON.parse(raw));
  };

  const recording = (jobs: V1Job[], over: Partial<KubeGateway> = {}): KubeGateway =>
    wrapKube({
      ensureJob: async (j) => {
        jobs.push(j);
        await kube.ensureJob(j);
      },
      ...over,
    });

  const hasGateway = (job: V1Job | undefined): boolean =>
    job?.spec?.template.spec?.initContainers?.some((c) => c.name === 'gateway') ?? false;

  const containersOf = (job: V1Job | undefined) =>
    [...(job?.spec?.template.spec?.initContainers ?? []), ...(job?.spec?.template.spec?.containers ?? [])].filter(
      (c) => c.name === 'setup' || c.name === 'agent',
    );
  /** Each of the pod's own containers with the gateway folders it mounts. */
  const gatewayMounts = (job: V1Job | undefined): Record<string, string[]> =>
    Object.fromEntries(
      containersOf(job).map((c) => [
        c.name,
        [...new Set((c.volumeMounts ?? []).map((m) => m.name).filter((n) => n.startsWith('gateway-shared-')))],
      ]),
    );

  const podFile = (ref: SetupTestRef, file: string) => join(dir, 'kube', setupTestJobName(ref.setupTestId), file);
  const podLog = (ref: SetupTestRef) => readFile(podFile(ref, 'log'), 'utf8').catch(() => '');
  const until = async <T>(read: () => Promise<T | null>): Promise<T> => {
    for (;;) {
      const value = await read();
      if (value !== null) return value;
      await new Promise((resolve) => setTimeout(resolve, 50));
    }
  };

  const SITES = ['setup.e2e.test', 'agent.e2e.test'];
  /** The sites the gateway does not block, called now by the running pod. `tag` keeps its calls apart. */
  const reached = async (ref: SetupTestRef, tag: string): Promise<string[]> => {
    const calls = SITES.map((site) => ({ name: `${tag}-${site}`, method: 'GET', url: `https://${site}/` }));
    await writeFile(podFile(ref, 'broker-calls'), Buffer.from(JSON.stringify(calls)).toString('base64'));
    const bodies = await until(async () => {
      const found = [...(await podLog(ref)).matchAll(/^agentdesk: broker-call (\S+) (\S+) (\S*)$/gm)];
      const byName = new Map(found.map((m) => [m[1], Buffer.from(m[3] ?? '', 'base64').toString('utf8')]));
      return calls.every((c) => byName.has(c.name)) ? calls.map((c) => byName.get(c.name) ?? '') : null;
    });
    return SITES.filter((_, i) => !bodies[i]?.startsWith('Network access blocked'));
  };

  it('both containers follow Setup', async () => {
    await saveProfile('setup', 'limited', ['setup.e2e.test']);
    await saveProfile('agent', 'full');
    const ref = await seedTest('echo ok # --fake-setup-hold');
    const jobs: V1Job[] = [];
    const acts = createSetupTestActivities(on({ kube: recording(jobs) }));
    await acts.createSetupTestJob(ref);
    expect(Object.keys((await policyOf(ref))?.profiles ?? {})).toEqual(['setup']);
    expect(gatewayMounts(jobs[0])).toEqual({
      setup: [gatewaySharedVolume('setup')],
      agent: [gatewaySharedVolume('setup')],
    });
    expect(await reached(ref, 'in-setup')).toEqual(['setup.e2e.test']);
    await writeFile(podFile(ref, 'release-setup'), '');
    await until(async () => ((await podLog(ref)).includes('agentdesk: session started') ? true : null));
    expect(await reached(ref, 'in-agent')).toEqual(['setup.e2e.test']);
    await acts.finalizeSetupTest(ref);
  }, 60_000);

  it('Setup Full with Agent run None is a Full pod', async () => {
    await saveProfile('setup', 'full');
    await saveProfile('agent', 'none');
    const ref = await seedTest('make setup');
    const jobs: V1Job[] = [];
    const acts = createSetupTestActivities(on({ kube: recording(jobs) }));
    await acts.createSetupTestJob(ref);
    expect(await policyOf(ref)).toBeNull();
    expect(hasGateway(jobs[0])).toBe(false);
    expect(gatewayMounts(jobs[0])).toEqual({ setup: [], agent: [] });
    await acts.finalizeSetupTest(ref);
  });

  it('a test with no script has one container, under Setup', async () => {
    await saveProfile('setup', 'limited');
    await saveProfile('agent', 'none');
    const ref = await seedTest(null);
    const jobs: V1Job[] = [];
    const acts = createSetupTestActivities(on({ kube: recording(jobs) }));
    await acts.createSetupTestJob(ref);
    expect(gatewayMounts(jobs[0])).toEqual({ agent: [gatewaySharedVolume('setup')] });
    const profiles = (await policyOf(ref))?.profiles ?? {};
    expect(Object.keys(profiles)).toEqual(['setup']);
    expect(profiles.setup?.rules).toEqual(['allowed.test']);
    await acts.finalizeSetupTest(ref);
  });

  it('a Secret that does not fit is refused with the same reason', async () => {
    const LIMIT = 1_048_576;
    const rules = Array.from({ length: Math.ceil(LIMIT / 1000) }, (_, i) => `h${i}.test/`.padEnd(1000, 'a'));
    await saveProfile('setup', 'limited', rules);
    const ref = await seedTest('make setup');
    const jobs: V1Job[] = [];
    const acts = createSetupTestActivities(on({ kube: recording(jobs) }));
    await expect(acts.createSetupTestJob(ref)).rejects.toMatchObject({
      type: 'NetworkLimitRefused',
      nonRetryable: true,
    });
    expect((await load(ref)).test?.status).toBe('failed');
    expect(await outputOf(ref)).toEqual([NOT_STARTED]);
    expect(jobs).toEqual([]);
    expect(await kube.readSecret(setupTestJobName(ref.setupTestId))).toBeNull();
    expect(await g.backend.list()).toEqual([]);
  });

  it("a setup test reaches the runner's Gateway sites without the secret", async () => {
    await setNetwork('limited');
    await addAgent(true);
    await addGatewaySecret();
    const ref = await seedTest('make setup');
    const jobs: V1Job[] = [];
    const acts = createSetupTestActivities(on({ kube: recording(jobs) }));
    await acts.createSetupTestJob(ref);
    const policy = await policyOf(ref);
    const setup = policy?.profiles.setup;
    expect(setup?.rules).toEqual(['allowed.test']);
    expect(setup?.always.map(({ host, via }) => ({ host, via }))).toEqual([
      { host: 'code.test', via: 'broker' },
      { host: 'api.anthropic.com', via: 'direct' },
      { host: 'gw.example.com', via: 'direct' },
    ]);
    expect(setup?.always.at(-1)).toMatchObject({ port: 443, paths: ['/', '/**'] });
    expect(hasGateway(jobs[0])).toBe(true);
    const data = await g.backend.get(grantSecretName(ORG, 'setup-test', ref.setupTestId));
    const grant = data === null ? null : decodeGrantSecret(data);
    expect(grant?.routes.flatMap((r) => r.hosts)).toEqual(['code.test']);
    const everything = JSON.stringify([grant, await kube.readSecret(setupTestJobName(ref.setupTestId)), jobs]);
    expect(everything).not.toContain(GATEWAY_VALUE);
    expect(everything).not.toContain('E2E_GW');
    expect(everything).not.toContain(AGENT_KEY);
    await acts.finalizeSetupTest(ref);
  });

  it('the policy opens the model API of the saved agent, not of the default one', async () => {
    await setNetwork('limited');
    await addAgent(true);
    const other = await seedAgent('Other', 'codex', false);
    const name = credentialSecretName(ORG, other.id);
    await secrets.put(name, credentialSecretData('api_key', 'sk-openai-agent-key-123456', null));
    ids.push(name);
    const ref = await seedTest('make setup', 'queued', null, other);
    const acts = createSetupTestActivities(on());
    await acts.createSetupTestJob(ref);
    const hosts = (await policyOf(ref))?.profiles.setup?.always.map((a) => a.host);
    expect(hosts).toContain('api.openai.com');
    expect(hosts).not.toContain('api.anthropic.com');
    await acts.finalizeSetupTest(ref);
  });

  it.each(['missing', 'without a credential'])('no usable default agent: the agent is %s', async (why) => {
    await setNetwork('limited');
    if (why === 'without a credential') await addAgent(false);
    const ref = await seedTest('make setup');
    const acts = createSetupTestActivities(on());
    await acts.createSetupTestJob(ref);
    expect((await policyOf(ref))?.profiles.setup?.always.map((a) => a.host)).toEqual(['code.test']);
    expect((await load(ref)).test?.status).toBe('running');
    await acts.finalizeSetupTest(ref);
  });

  it('it takes the profile saved when it starts', async () => {
    const acts = createSetupTestActivities(on());
    const start = async (ref: SetupTestRef) => {
      await acts.createSetupTestJob(ref);
      const policy = await policyOf(ref);
      await acts.finalizeSetupTest(ref);
      return policy?.profiles.setup?.rules ?? null;
    };
    await setNetwork('full');
    const queued = await seedTest('make setup');
    await setNetwork('limited');
    expect(await start(queued)).toEqual(['allowed.test']);
    await setNetwork('none');
    expect(await start(await seedTest('make setup'))).toEqual([]);
    await setNetwork('full');
    expect(await start(await seedTest('make setup'))).toBeNull();
  });

  it('a retry at Full leaves no policy of an earlier attempt', async () => {
    await setNetwork('full');
    const ref = await seedTest('make setup');
    const name = setupTestJobName(ref.setupTestId);
    // What a Limited attempt that died before its Job leaves behind.
    await kube.ensureSecret(
      name,
      { [NETWORK_POLICY_KEY]: '{"version":2,"profiles":{"setup":{"rules":[],"always":[]}}}' },
      {},
    );
    const acts = createSetupTestActivities(on());
    await acts.createSetupTestJob(ref);
    expect((await kube.readSecret(name))?.[NETWORK_POLICY_KEY]).toBe('');
    await acts.finalizeSetupTest(ref);
  });

  it('a locked test whose code plugin declares no pod access still gets its gateway', async () => {
    await setNetwork('none');
    podAccessOf = null;
    const ref = await seedTest('make setup');
    const jobs: V1Job[] = [];
    const acts = createSetupTestActivities(on({ kube: recording(jobs) }));
    await acts.createSetupTestJob(ref);
    expect(await policyOf(ref)).toEqual({ version: 2, profiles: { setup: { rules: [], always: [] } } });
    expect(hasGateway(jobs[0])).toBe(true);
    await acts.finalizeSetupTest(ref);
  });

  const outputOf = async (ref: SetupTestRef): Promise<unknown[]> =>
    (await load(ref)).events.filter((e) => e.payload.kind === 'setup_output').map((e) => e.payload.text);

  it.each(['the cluster drops the shared limit', 'the broker is off'])(
    'a setup test that cannot be limited fails with the reason: %s',
    async (why) => {
      await setNetwork('limited');
      const ref = await seedTest('make setup');
      const jobs: V1Job[] = [];
      const acts = createSetupTestActivities(
        why === 'the broker is off'
          ? deps({ kube: recording(jobs) })
          : on({ kube: recording(jobs, { keepsPodResources: async () => false }) }),
      );
      await expect(acts.createSetupTestJob(ref)).rejects.toMatchObject({
        type: 'NetworkLimitRefused',
        nonRetryable: true,
      });
      await acts.finalizeSetupTest(ref);
      expect((await load(ref)).test?.status).toBe('failed');
      expect(await outputOf(ref)).toEqual([NOT_STARTED]);
      expect(jobs).toEqual([]);
      expect(await g.backend.list()).toEqual([]);
    },
  );

  /** A locked pod (its Secret holds a policy) whose gateway log is `gatewayLog`. */
  const lockedKube = (
    lines: string[],
    pod: Partial<RunPod>,
    gatewayLog: (signal: AbortSignal) => AsyncIterable<string> = async function* () {},
    over: Partial<KubeGateway> = {},
  ): KubeGateway =>
    wrapKube({
      getRunPod: async (name) => ({
        name,
        phase: 'Running',
        pendingSince: null,
        reason: null,
        exitCode: null,
        ...pod,
      }),
      readSecret: async () => ({ [NETWORK_POLICY_KEY]: '{"version":2,"profiles":{"setup":{"rules":[],"always":[]}}}' }),
      streamLogs: (_name, signal, container) =>
        container === 'gateway'
          ? gatewayLog(signal)
          : (async function* () {
              yield* lines;
            })(),
      ...over,
    });

  it.each([
    { what: 'room', pod: { phase: 'Failed', exitCode: 84, lock: { lastStepAt: null } } },
    { what: 'gateway', pod: { phase: 'Pending', lock: { lastStepAt: null, failed: 'gateway' } } },
  ] as const)('a failed $what fails the setup test with the reason', async ({ pod }) => {
    await setNetwork('limited');
    const ref = await seedTest('make setup');
    expect(await follow(on({ kube: lockedKube([], pod) }), ref).promise).toEqual({ status: 'failed' });
    expect((await load(ref)).test?.status).toBe('failed');
    expect(await outputOf(ref)).toEqual([NOT_STARTED]);
  });

  it('a pod that lost its limit is deleted and its test fails with the reason', async () => {
    await setNetwork('limited');
    const ref = await seedTest('make setup');
    const deleted: string[] = [];
    const kubeDropped = lockedKube([], { lock: { lastStepAt: null, limitDropped: true } }, undefined, {
      deleteJob: async (name) => void deleted.push(name),
    });
    await expect(follow(on({ kube: kubeDropped }), ref).promise).rejects.toMatchObject({
      type: 'NetworkLimitRefused',
    });
    expect((await load(ref)).test?.status).toBe('failed');
    expect(await outputOf(ref)).toEqual([NOT_STARTED]);
    expect(deleted).toEqual([setupTestJobName(ref.setupTestId)]);
  });

  const blockedLine = (host: string): string => JSON.stringify({ blocked: { host, kind: 'site' } });
  const blockedHosts = async (ref: SetupTestRef): Promise<unknown[]> =>
    (await load(ref)).events.filter((e) => e.payload.kind === 'blocked_site').map((e) => e.payload.host);

  it('the log names every blocked site', async () => {
    await setNetwork('limited');
    const ref = await seedTest('make setup');
    const hosts = Array.from({ length: 1000 }, (_, i) => `site-${i}.test`);
    const noisy = [
      'agentdesk: setup begin',
      ...Array.from({ length: 2000 }, (_, i) => `setup| ${i} ${'x'.repeat(1000)}`),
      'agentdesk: setup passed',
      'agentdesk: session started',
    ];
    const gw = lockedKube(noisy, {}, async function* () {
      yield* hosts.map(blockedLine);
    });
    await follow(on({ kube: gw }), ref).promise;
    await asOwner((c) =>
      c.query(`update setup_tests set status = 'running', finished_at = null where id = $1`, [ref.setupTestId]),
    );
    await follow(on({ kube: gw }), ref).promise;
    const { events } = await load(ref);
    expect(events.some((e) => e.payload.truncated === true)).toBe(true);
    expect(await blockedHosts(ref)).toEqual(hosts);
  }, 120_000);

  it('its log names a blocked site without a phase', async () => {
    await setNetwork('limited');
    const ref = await seedTest('make setup');
    const gw = lockedKube(GOOD_LINES, {}, async function* () {
      yield JSON.stringify({ blocked: { host: 'phase.test', kind: 'site', profile: 'setup' } });
    });
    await follow(on({ kube: gw }), ref).promise;
    const blocked = (await load(ref)).events.filter((e) => e.payload.kind === 'blocked_site');
    expect(blocked.map((e) => e.payload)).toEqual([
      { kind: 'blocked_site', host: 'phase.test', scope: 'site', text: 'Network access blocked phase.test.' },
    ]);
  });

  it('names a blocked host that the network policy also names', async () => {
    await setNetwork('limited');
    const ref = await seedTest('make setup');
    const policy = JSON.stringify({ version: 2, profiles: { setup: { rules: ['allowed.test'], always: [] } } });
    const gw = lockedKube(
      GOOD_LINES,
      {},
      async function* () {
        yield blockedLine('allowed.test');
      },
      { readSecret: async () => ({ [NETWORK_POLICY_KEY]: policy }) },
    );
    await follow(on({ kube: gw }), ref).promise;
    expect(await blockedHosts(ref)).toEqual(['allowed.test']);
  });

  it('stores the blocked sites of a pod that still runs before the result', async () => {
    await setNetwork('limited');
    const ref = await seedTest('make setup');
    let open = false;
    const gw = lockedKube(GOOD_LINES, {}, async function* (signal) {
      open = true;
      yield blockedLine('held.test');
      await new Promise<void>((resolve) => signal.addEventListener('abort', () => resolve(), { once: true }));
      open = false;
    });
    expect(await follow(on({ kube: gw }), ref).promise).toEqual({ status: 'passed' });
    expect(open).toBe(false);
    const { events } = await load(ref);
    const at = (match: (p: Record<string, unknown>) => boolean) => events.findIndex((e) => match(e.payload));
    expect(at((p) => p.kind === 'blocked_site')).toBeGreaterThanOrEqual(0);
    expect(at((p) => p.kind === 'blocked_site')).toBeLessThan(at((p) => p.status === 'passed'));
  });
});
