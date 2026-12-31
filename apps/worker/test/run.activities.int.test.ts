import { execFileSync } from 'node:child_process';
import { createHash, randomBytes, randomUUID, X509Certificate } from 'node:crypto';
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { createServer as createHttpServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import pg from 'pg';
import { z } from 'zod';
import { eq, sql } from 'drizzle-orm';
import { ApiException, type V1Job } from '@kubernetes/client-node';
import { ApplicationFailure, CancelledFailure } from '@temporalio/common';
import { MockActivityEnvironment } from '@temporalio/testing';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  BROKER_CA_KEY,
  BROKER_PROXY_URL_KEY,
  FakeKubeGateway,
  FileSecretStore,
  MemorySecretStore,
  NETWORK_POLICY_KEY,
  gatewaySharedVolume,
  ProviderReauthRequiredError,
  FakePluginAvailability,
  connectionSecretName,
  copyRoleTemplates,
  createPluginHost,
  createProviderRegistry,
  decodeGrantSecret,
  BUILTIN_AGENT_PACKAGES,
  BUILTIN_PROVIDER_PACKAGES,
  GrantReader,
  GrantWriter,
  createAgentRegistry,
  type AgentRegistry,
  grantSecretName,
  hashProxyKey,
  processTicketEvent,
  redact,
  runPodConfigFrom,
  settleWaitingPendingTriggers,
  startRunWorkflow,
  stubProviderPackage,
  cpuQuantityToMillicores,
  gateWorkflowId,
  memoryQuantityToMiB,
  parseConfig,
  projectEnvSecretName,
  runJobName,
  type Clock,
  type Config,
  type IntakeDeps,
  type IntakeTicketEvent,
  type KubeGateway,
  type PluginHost,
  type RunPod,
  type WorkflowStarter,
} from '@agentdesk/core';
import {
  agents,
  connections,
  createDb,
  listenRunStatus,
  pendingTriggers,
  projects,
  roleAssignments,
  roles,
  rules,
  runCommentClaims,
  runEvents,
  runs,
  runTranscriptEntries,
  runUsageEntries,
  runBlockedSites,
  setupScriptVersions,
  setupTestEvents,
  withOrg,
  type Db,
  runChangeRequests,
} from '@agentdesk/db';
import { makeProviderUserMapping, startPg, startPgAt, type TestPg } from '@agentdesk/db/testing';
import type { FollowPodLogsResult, RunActivities, RunContext } from '../src/activities/run.activities';
import { createRunActivities, type RunActivityDeps, type RunSignaller } from '../src/activities/run.activities.impl';
import { PostedComments, TEST_BROKER_NAMESPACE, memoryGrants, runPluginHost } from './helpers/activity-deps';
import { noteRefreshedSecret } from '../src/activities/follow-core';
import {
  followBlockedSites,
  runBlockedSiteSink,
  setupTestBlockedSiteSink,
  type BlockedSiteSink,
} from '../src/activities/blocked-sites';
import { storeCommentClaims, type CommentClaimSource } from '../src/activities/comment-claims';
import { setupOnlyKey } from '../src/activities/project-env';
import { createCommentCollector, type CommentCollector } from '../src/activities/comment-collector';
import { storeRunChangeRequests } from '../src/activities/run-change-requests';
import { appendRunEvent } from '../src/activities/run-events';
import { setRunStatus } from '../src/activities/run-status.activity';
import { reconcile, type ReconcileTemporal } from '../src/activities/reconcile.activity';

const ORG = '44444444-4444-4444-8444-444444444444';
const SETUP_LIMITS = { setupTimeoutSeconds: 600 };
// Volumes of earlier tests' runs may still be in the shared fake cluster, so their count is not pinned here
// (reconcile.int.test.ts pins volume behaviour).
const NO_SETUP_TEST_DELETES = {
  deletedSetupTestJobs: 0,
  deletedSetupTestSecrets: 0,
  deletedGrants: 0,
  deletedVolumes: expect.any(Number) as number,
  expiredRuns: 0,
};
const AGENT = '55555555-5555-4555-8555-555555555555';
const CRED = 'sk-ant-oat01-CREDENTIAL-VALUE-xyz';
const TICKET_URL = 'https://example.test/dev/demo/issues/7';
let pgx: TestPg;
let db: Db;
let dir: string;
let projectId: string;
let kube: FakeKubeGateway;
let config: Config;
let store: PostedComments;
const secrets = new MemorySecretStore();
const signals: { runId: string; signal: string; arg?: string }[] = [];
const signaller: RunSignaller = {
  signalRun: async (runId, signal, arg) => void signals.push({ runId, signal, ...(arg !== undefined ? { arg } : {}) }),
};

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
async function until<T>(fn: () => Promise<T | undefined | null | false>, ms = 15_000): Promise<T> {
  const end = Date.now() + ms;
  for (;;) {
    const v = await fn();
    if (v) return v;
    if (Date.now() > end) throw new Error('timed out');
    await sleep(25);
  }
}

async function asOwner<T>(fn: (c: pg.Client) => Promise<T>, orgId: string = ORG): Promise<T> {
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

async function seedRun(args: string, status = 'starting'): Promise<string> {
  return asOwner(async (c) => {
    const r = await c.query<{ id: string }>(
      `insert into runs (org_id, project_id, agent_id, command, trigger_type, trigger_config, skill_name, ticket_ref,
         ticket_kind, ticket_number, checkout_ref, args, status, trigger_source, ticket_url)
       values ($1, $2, $3, 'fix', 'command', '{"command":"fix"}'::jsonb, 'fix', '7', 'issue', 7, 'main', $4, $5,
         'manual', '${TICKET_URL}') returning id`,
      [ORG, projectId, AGENT, args, status],
    );
    const id = r.rows[0]?.id;
    if (!id) throw new Error('seed failed');
    return id;
  });
}

async function seedPromptRun(prompt: string, args: string, ruleId: string | null = null): Promise<string> {
  return asOwner(async (c) => {
    const r = await c.query<{ id: string }>(
      `insert into runs (org_id, project_id, agent_id, command, trigger_type, trigger_config, skill_name, prompt, rule_id,
         ticket_ref, ticket_kind, ticket_number, checkout_ref, args, status, trigger_source, ticket_url)
       values ($1, $2, $3, 'fix', 'command', '{"command":"fix"}'::jsonb, null, $4, $6, '#7', 'issue', 7, 'main', $5,
         'starting', 'manual', '${TICKET_URL}') returning id`,
      [ORG, projectId, AGENT, prompt, args, ruleId],
    );
    const id = r.rows[0]?.id;
    if (!id) throw new Error('seed failed');
    return id;
  });
}

/** A schedule or Run now run: no ticket, a skill or a custom prompt, the schedule prompt snapshot. */
async function seedTicketlessRun(opts: { skill: string | null; prompt: string | null }): Promise<string> {
  return asOwner(async (c) => {
    const r = await c.query<{ id: string }>(
      `insert into runs (org_id, project_id, agent_id, command, trigger_type, trigger_config, skill_name, prompt,
         ticket_ref, ticket_kind, ticket_number, checkout_ref, args, status, trigger_source, ticket_url)
       values ($1, $2, $3, null, 'schedule', '{"cron":"0 9 * * *","timeZone":"UTC"}'::jsonb, $4, $5,
         null, null, null, 'main', null, 'starting', 'schedule', null) returning id`,
      [ORG, projectId, AGENT, opts.skill, opts.prompt],
    );
    const id = r.rows[0]?.id;
    if (!id) throw new Error('seed failed');
    return id;
  });
}

/** What the stub plugin saw, by connection, and what its change-request lookup and tool list answer. */
const seen = {
  mints: [] as { connectionId: string; repoPath: string }[],
  boardComments: [] as { connectionId: string; boardPath: string; ref: string }[],
  changeRequestComments: [] as { connectionId: string; repoPath: string; ref: string }[],
  finds: [] as { connectionId: string; repoPath: string; branch: string }[],
};
let foundChangeRequests: Record<string, { ref: string; url: string }> = {};
let pluginRunnerTools: {
  name: string;
  version: string;
  tokenEnv: string;
  artifacts: { arch: 'amd64' | 'arm64'; url: string; sha256: string }[];
}[] = [];
let mintFailure: Error | null = null;
let pluginCli = 'gh';
/** What the stub board plugin hands the pod, by board connection id. */
let pluginBoardEnv: Record<string, Record<string, string>> = {};
/** Where the stub code plugin says a change request's head lives; null: the stub has no such method. */
let pluginSource: 'same_repo' | 'fork' | null = 'same_repo';
const sourceAsked: { connectionId: string; repoPath: string; ref: string }[] = [];

/** A real plugin host over the stub `fake` provider (see `runPluginHost`), recording what the run asked of it. */
function pluginHost(mint?: () => { token: string; expiresAt: string }): PluginHost {
  return runPluginHost({
    db,
    secrets,
    clock: { now: () => new Date() },
    store,
    mint: (connectionId, repoPath) => {
      if (mintFailure) throw mintFailure;
      seen.mints.push({ connectionId, repoPath });
      return mint?.() ?? { token: 'fake-workspace-token', expiresAt: new Date(Date.now() + 3_600_000).toISOString() };
    },
    findChangeRequest: (connectionId, repoPath, branch) => {
      seen.finds.push({ connectionId, repoPath, branch });
      return foundChangeRequests[branch] ?? null;
    },
    onBoardComment: (c) => seen.boardComments.push(c),
    onChangeRequestComment: (c) => seen.changeRequestComments.push(c),
    runnerTools: () => pluginRunnerTools,
    cliName: () => pluginCli,
    boardPodEnv: (connectionId) => pluginBoardEnv[connectionId] ?? {},
    changeRequestSource:
      pluginSource === null
        ? null
        : (connectionId, repoPath, ref) => {
            sourceAsked.push({ connectionId, repoPath, ref });
            return pluginSource ?? 'same_repo';
          },
  });
}

function deps(over: Partial<RunActivityDeps> = {}): RunActivityDeps {
  return {
    db,
    kube,
    host: pluginHost(),
    secrets,
    signaller,
    clock: { now: () => new Date() },
    config,
    timing: { pollMs: 50, heartbeatMs: 200 },
    availability: new FakePluginAvailability(),
    ...over,
  };
}

/** The shared fake gateway with some methods replaced. */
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

const ctxFor = async (runId: string): Promise<RunContext> => createRunActivities(deps()).loadRun(ORG, runId);

const load = (runId: string) =>
  withOrg(db, ORG, async (tx) => {
    const [run] = await tx.select().from(runs).where(eq(runs.id, runId));
    const events = await tx.select().from(runEvents).where(eq(runEvents.runId, runId)).orderBy(runEvents.seq);
    return { run, events };
  });

const statuses = async (runId: string): Promise<unknown[]> =>
  (await load(runId)).events.filter((e) => e.type === 'status').map((e) => e.payload.status);

/** Runs followPodLogs in an activity context, recording heartbeats. */
function follow(ctx: RunContext, d: RunActivityDeps, heartbeatDetails?: unknown, opts?: { resume?: boolean }) {
  const env = new MockActivityEnvironment(heartbeatDetails === undefined ? {} : { heartbeatDetails });
  const beats: unknown[] = [];
  env.on('heartbeat', (b: unknown) => beats.push(b));
  const acts = createRunActivities(d);
  const promise: Promise<FollowPodLogsResult> = env.run(acts.followPodLogs, ctx, opts);
  promise.catch(() => undefined);
  return { env, beats, promise };
}

const lastLineOf = (b: unknown): number =>
  typeof b === 'object' && b !== null && 'lastLine' in b && typeof b.lastLine === 'number' ? b.lastLine : -1;

beforeAll(async () => {
  pgx = await startPg();
  db = createDb(pgx.appUrl);
  dir = await mkdtemp(join(tmpdir(), 'run-acts-'));
  // The fake pod has no default path into an agent image: the stack's .env names the Claude plugin's runner dir (its
  // transcript adapter and session log builders), and the gateway forwards it to every pod.
  vi.stubEnv('FAKE_AGENT_RUNNER_DIR', fileURLToPath(new URL('../../../plugins/claude-agent/runner', import.meta.url)));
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
    // The tests below read the credential in the agent's env, the way a pod without the broker gets it (the dev-only
    // legacy path); the broker has its own tests ("credential broker grants").
    RUN_CREDENTIAL_BROKER: 'off',
  });
  store = new PostedComments();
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

describe('loadRun', () => {
  it('returns the run context the workflow needs', async () => {
    const runId = await seedRun('x', 'queued');
    expect(await ctxFor(runId)).toEqual({
      orgId: ORG,
      runId,
      projectId,
      agentId: AGENT,
      status: 'queued',
      timeoutSeconds: 900,
      maxConcurrentRuns: 3,
      idleEndSeconds: 300,
      autoResumeMax: 5,
      endingDeadlineSeconds: 90,
      leaseTtlSeconds: 300,
      allocation: {
        project: null,
        org: { cpu: { guaranteed: 0, maximum: 0 }, memory: { guaranteed: 0, maximum: 0 } },
        pool: null,
        runner: { cpuMillicores: 2000, memoryMiB: 2048 },
      },
    });
  });

  describe('allocation', () => {
    const setOrg = async (cpu: [number, number], memory: [number, number]) => {
      await asOwner(async (c) => {
        await c.query(`delete from platform_org_allocations where target_org_id = $1`, [ORG]);
        await c.query(
          `insert into platform_org_allocations (target_org_id, dimension, guaranteed, maximum)
           values ($1, 'cpu', $2, $3), ($1, 'memory', $4, $5)`,
          [ORG, cpu[0], cpu[1], memory[0], memory[1]],
        );
      });
    };
    const setProjectLimits = async (cpu: [number, number], memory: [number, number]) => {
      await asOwner(async (c) => {
        await c.query(`delete from resource_allocations where project_id = $1`, [projectId]);
        await c.query(
          `insert into resource_allocations (org_id, project_id, dimension, guaranteed, maximum)
           values ($1, $2, 'cpu', $3, $4), ($1, $2, 'memory', $5, $6)`,
          [ORG, projectId, cpu[0], cpu[1], memory[0], memory[1]],
        );
      });
    };
    afterEach(async () => {
      await asOwner(async (c) => {
        await c.query(`delete from platform_org_allocations where target_org_id = $1`, [ORG]);
        await c.query(`delete from resource_allocations where project_id = $1`, [projectId]);
        await c.query(`update projects set runner_cpu_millicores = null, runner_memory_mib = null where id = $1`, [
          projectId,
        ]);
      });
    });

    it('returns the runner size or the env default and 0/0 for an org with no row', async () => {
      const runId = await seedRun('x', 'queued');
      expect((await ctxFor(runId)).allocation).toEqual({
        project: null,
        org: { cpu: { guaranteed: 0, maximum: 0 }, memory: { guaranteed: 0, maximum: 0 } },
        pool: null,
        runner: { cpuMillicores: 2000, memoryMiB: 2048 },
      });
      await asOwner((c) =>
        c.query(`update projects set runner_cpu_millicores = 750, runner_memory_mib = 1536 where id = $1`, [projectId]),
      );
      expect((await ctxFor(runId)).allocation.runner).toEqual({ cpuMillicores: 750, memoryMiB: 1536 });
    });

    it('returns the platform pool from config', async () => {
      const runId = await seedRun('x', 'queued');
      const pooled = createRunActivities(
        deps({ config: { ...config, RESOURCE_POOL_CPU_MILLICORES: 16000, RESOURCE_POOL_MEMORY_MIB: 32768 } }),
      );
      expect((await pooled.loadRun(ORG, runId)).allocation.pool).toEqual({ cpuMillicores: 16000, memoryMiB: 32768 });
    });

    it('a project with no allocation row inherits the org maximum (BR-27)', async () => {
      await setOrg([1000, 8000], [1024, 16384]);
      const runId = await seedRun('x', 'queued');
      const { allocation } = await ctxFor(runId);
      expect(allocation.project).toBeNull();
      expect(allocation.org).toEqual({
        cpu: { guaranteed: 1000, maximum: 8000 },
        memory: { guaranteed: 1024, maximum: 16384 },
      });
    });

    it('returns the project limits when the project has rows', async () => {
      await setOrg([1000, 8000], [1024, 16384]);
      await setProjectLimits([500, 4000], [512, 8192]);
      const runId = await seedRun('x', 'queued');
      expect((await ctxFor(runId)).allocation.project).toEqual({
        cpu: { guaranteed: 500, maximum: 4000 },
        memory: { guaranteed: 512, maximum: 8192 },
      });
    });

    it('lowering a maximum below the runner size shows in the limits the gate fails the run on (BR-31)', async () => {
      await setOrg([0, 8000], [0, 16384]);
      await setProjectLimits([0, 1000], [0, 8192]);
      const runId = await seedRun('x', 'queued');
      const { allocation } = await ctxFor(runId);
      expect(allocation.project?.cpu.maximum).toBeLessThan(allocation.runner.cpuMillicores);
    });

    it('carries the newest updated_at (epoch ms) of the org and project rows as the limit versions (R2-1)', async () => {
      await setOrg([0, 8000], [0, 16384]);
      await setProjectLimits([0, 1000], [0, 8192]);
      await asOwner(async (c) => {
        await c.query(
          `update platform_org_allocations set updated_at = case dimension when 'cpu' then $2::timestamptz else $3::timestamptz end where target_org_id = $1`,
          [ORG, '2026-12-01T10:00:00.123Z', '2026-12-01T10:00:05.456Z'],
        );
        await c.query(
          `update resource_allocations set updated_at = case dimension when 'cpu' then $2::timestamptz else $3::timestamptz end where project_id = $1`,
          [projectId, '2026-12-02T11:00:00.789Z', '2026-12-02T11:00:09.012Z'],
        );
      });
      const runId = await seedRun('x', 'queued');
      const { allocation } = await ctxFor(runId);
      expect(allocation.orgVersion).toBe(Date.parse('2026-12-01T10:00:05.456Z'));
      expect(allocation.projectVersion).toBe(Date.parse('2026-12-02T11:00:09.012Z'));
    });

    it('has no limit versions when the org and project have no rows', async () => {
      const runId = await seedRun('x', 'queued');
      const { allocation } = await ctxFor(runId);
      expect(allocation.orgVersion).toBeUndefined();
      expect(allocation.projectVersion).toBeUndefined();
    });
  });

  it('takes the attach lease time from config (RUN_LEASE_TTL_SECONDS), so a test can expire leases quickly', async () => {
    const runId = await seedRun('x', 'queued');
    const quick = await createRunActivities(deps({ config: { ...config, RUN_LEASE_TTL_SECONDS: 4 } })).loadRun(
      ORG,
      runId,
    );
    expect(quick.leaseTtlSeconds).toBe(4);
  });

  it('takes the idle end from config (RUN_IDLE_END_SECONDS), so the local stack can pause quickly', async () => {
    const runId = await seedRun('x', 'queued');
    const quick = await createRunActivities(deps({ config: { ...config, RUN_IDLE_END_SECONDS: 7 } })).loadRun(
      ORG,
      runId,
    );
    expect(quick.idleEndSeconds).toBe(7);
  });

  describe('limits per project', () => {
    const setProject = (col: string, v: number) =>
      asOwner((c) => c.query(`update projects set ${col} = $1 where id = $2`, [v, projectId]));
    const setLegacy = (col: string, v: number) =>
      asOwner((c) => c.query(`update agents set ${col} = $1 where id = $2`, [v, AGENT]));
    afterEach(async () => {
      await setProject('idle_end_seconds', 300);
      await setProject('auto_resume_max', 5);
      await setLegacy('idle_end_seconds', 1800);
      await setLegacy('auto_resume_max', 5);
      await setLegacy('timeout_seconds', 86400);
    });

    it('takes the idle end from the project, not the agent row (BR-45)', async () => {
      await setProject('idle_end_seconds', 500);
      await setLegacy('idle_end_seconds', 400);
      const runId = await seedRun('x', 'queued');
      expect((await ctxFor(runId)).idleEndSeconds).toBe(500);
    });

    it('RUN_IDLE_END_SECONDS, when set away from its default, still wins so the local stack can pause quickly', async () => {
      await setProject('idle_end_seconds', 500);
      const runId = await seedRun('x', 'queued');
      const quick = await createRunActivities(deps({ config: { ...config, RUN_IDLE_END_SECONDS: 7 } })).loadRun(
        ORG,
        runId,
      );
      expect(quick.idleEndSeconds).toBe(7);
    });

    it('records the idle time the run started with on the run row', async () => {
      await setProject('idle_end_seconds', 500);
      const runId = await seedRun('x', 'queued');
      await ctxFor(runId);
      expect((await load(runId)).run?.idleEndSeconds).toBe(500);
    });

    it('records the time limit the run started with on the run row (#718)', async () => {
      await setLegacy('timeout_seconds', 123);
      const runId = await seedRun('x', 'queued');
      const ctx = await ctxFor(runId);
      expect((await load(runId)).run?.timeoutSeconds).toBe(ctx.timeoutSeconds);
      expect(ctx.timeoutSeconds).toBe(900);
    });

    it('keeps the stored times of a run that is loaded again after the settings changed (#718)', async () => {
      const runId = await seedRun('x', 'queued');
      const first = await ctxFor(runId);
      await asOwner((c) => c.query(`update projects set timeout_seconds = 1200 where id = $1`, [projectId]));
      await setProject('idle_end_seconds', 500);
      try {
        const second = await ctxFor(runId);
        expect(second).toMatchObject({ timeoutSeconds: first.timeoutSeconds, idleEndSeconds: first.idleEndSeconds });
        expect((await load(runId)).run).toMatchObject({ timeoutSeconds: 900, idleEndSeconds: 300 });
      } finally {
        await asOwner((c) => c.query(`update projects set timeout_seconds = 900 where id = $1`, [projectId]));
      }
    });

    it('takes autoResumeMax and the timeout from the project, not the agent row', async () => {
      await setProject('auto_resume_max', 2);
      await setLegacy('auto_resume_max', 9);
      await setLegacy('timeout_seconds', 123);
      const runId = await seedRun('x', 'queued');
      const ctx = await ctxFor(runId);
      expect(ctx.autoResumeMax).toBe(2);
      expect(ctx.timeoutSeconds).toBe(900);
    });

    it('an agent deleted after queueing keeps the project limits', async () => {
      await setProject('idle_end_seconds', 500);
      await setProject('auto_resume_max', 3);
      const runId = await seedRun('x', 'queued');
      await asOwner((c) => c.query(`update runs set agent_id = null where id = $1`, [runId]));
      const ctx = await ctxFor(runId);
      expect(ctx).toMatchObject({ idleEndSeconds: 500, autoResumeMax: 3, timeoutSeconds: 900 });
    });
  });

  it('missing run → non-retryable', async () => {
    const err = await createRunActivities(deps())
      .loadRun(ORG, '99999999-9999-4999-8999-999999999999')
      .catch((e: unknown) => e);
    expect(err).toBeInstanceOf(ApplicationFailure);
    expect((err as ApplicationFailure).nonRetryable).toBe(true);
  });
});

describe('recordEndingDeadline', () => {
  const NOT_SAVED = 'The session did not end in time; the pod was stopped. Final scrollback not saved.';
  const SAVED = 'The session did not end in time; the pod was stopped.';
  const AT = '2026-01-01T00:01:00.000Z';

  it('appends one lifecycle event per call, mentioning scrollback only when it was not saved', async () => {
    for (const [scrollbackSaved, text] of [
      [false, NOT_SAVED],
      [true, SAVED],
    ] as const) {
      const runId = await seedRun('x', 'running');
      await createRunActivities(deps()).recordEndingDeadline(await ctxFor(runId), { scrollbackSaved, at: AT });
      const events = (await load(runId)).events.filter((e) => e.type === 'lifecycle');
      expect(events).toHaveLength(1);
      expect(events[0]?.payload).toEqual({ kind: 'ending_deadline', text });
      expect(events[0]?.ts.toISOString()).toBe(AT);
    }
  });

  it('an invalid timestamp and an unknown run fail non-retryably', async () => {
    const runId = await seedRun('x', 'running');
    const ctx = await ctxFor(runId);
    const acts = createRunActivities(deps());
    const bad = await acts.recordEndingDeadline(ctx, { scrollbackSaved: true, at: 'nope' }).catch((e: unknown) => e);
    const gone = await acts
      .recordEndingDeadline(
        { ...ctx, runId: '99999999-9999-4999-8999-999999999999' },
        { scrollbackSaved: true, at: AT },
      )
      .catch((e: unknown) => e);
    for (const err of [bad, gone]) {
      expect(err).toBeInstanceOf(ApplicationFailure);
      expect((err as ApplicationFailure).nonRetryable).toBe(true);
    }
    expect((await load(runId)).events.filter((e) => e.type === 'lifecycle')).toHaveLength(0);
  });
});

/** A host whose workspace token changes on every mint, to prove a refresh rotates it. */
function rotatingHost(ttlMs = 0): { host: PluginHost; mints: () => number } {
  let n = 0;
  return {
    mints: () => n,
    host: pluginHost(() => ({
      token: `ghs_rotated${++n}ABCDEFGHIJKLMNOPQRST`,
      expiresAt: new Date(Date.now() + ttlMs).toISOString(),
    })),
  };
}

describe('run volume', () => {
  it('createRunSecretAndJob makes the per-run claim before the Job, and the Job mounts it', async () => {
    const runId = await seedRun('x');
    const ctx = await ctxFor(runId);
    const acts = createRunActivities(deps({ host: rotatingHost().host }));
    await acts.createRunSecretAndJob(ctx);
    const claims = await kube.listRunVolumeClaims();
    expect(claims).toContainEqual({ name: `run-${runId}`, runId, orgId: ORG, projectId });
    const jobs = await kube.listRunJobs();
    expect(jobs.some((j) => j.runId === runId)).toBe(true);
    await acts.deleteJob(ctx);
    await acts.deleteRunVolume(ctx);
  });

  it('the Job limits are the runner size the run reserved, even when the project size changed after it loaded (R1-1)', async () => {
    const runId = await seedRun('x');
    const ctx = await ctxFor(runId);
    const reserved = ctx.allocation.runner;
    await asOwner((c) =>
      c.query(`update projects set runner_cpu_millicores = 750, runner_memory_mib = 1536 where id = $1`, [projectId]),
    );
    try {
      const jobs: V1Job[] = [];
      const sizing = wrapKube({
        ensureJob: async (spec) => {
          jobs.push(spec);
          await kube.ensureJob(spec);
        },
      });
      const acts = createRunActivities(deps({ host: rotatingHost().host, kube: sizing }));
      await acts.createRunSecretAndJob(ctx);
      const limits = jobs[0]?.spec?.template.spec?.containers[0]?.resources?.limits;
      expect({
        cpuMillicores: cpuQuantityToMillicores(String(limits?.cpu)),
        memoryMiB: memoryQuantityToMiB(String(limits?.memory)),
      }).toEqual(reserved);
      await acts.deleteJob(ctx);
      await acts.deleteRunVolume(ctx);
    } finally {
      await asOwner((c) =>
        c.query(`update projects set runner_cpu_millicores = null, runner_memory_mib = null where id = $1`, [
          projectId,
        ]),
      );
    }
  });

  it('deleteJob keeps the claim; deleteRunVolume removes it, twice is fine', async () => {
    const runId = await seedRun('x');
    const ctx = await ctxFor(runId);
    const acts = createRunActivities(deps({ host: rotatingHost().host }));
    await acts.createRunSecretAndJob(ctx);
    await acts.deleteJob(ctx);
    expect((await kube.listRunVolumeClaims()).some((c) => c.runId === runId)).toBe(true);
    await acts.deleteRunVolume(ctx);
    await acts.deleteRunVolume(ctx);
    expect((await kube.listRunVolumeClaims()).some((c) => c.runId === runId)).toBe(false);
  });
});

vi.mock('../src/activities/follow-core', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../src/activities/follow-core')>();
  return { ...actual, noteRefreshedSecret: vi.fn(actual.noteRefreshedSecret) };
});

describe('refreshWorkspaceToken', () => {
  it('reports the new token to the follower of the run Job so its output is redacted at once', async () => {
    const runId = await seedRun('x');
    const ctx = await ctxFor(runId);
    const { host } = rotatingHost();
    const acts = createRunActivities(deps({ host }));
    await acts.createRunSecretAndJob(ctx);
    vi.mocked(noteRefreshedSecret).mockClear();
    await acts.refreshWorkspaceToken(ctx);
    expect(noteRefreshedSecret).toHaveBeenCalledWith(`run-${runId}`, 'ghs_rotated2ABCDEFGHIJKLMNOPQRST');
    await acts.deleteJob(ctx);
  });

  it('reports the next refresh as about 75% of the token life left, for the mint and for each refresh', async () => {
    const runId = await seedRun('x');
    const ctx = await ctxFor(runId);
    const { host } = rotatingHost(3_600_000);
    const acts = createRunActivities(deps({ host }));
    const created = await acts.createRunSecretAndJob(ctx);
    const refreshed = await acts.refreshWorkspaceToken(ctx);
    for (const plan of [created, refreshed]) {
      expect(plan?.nextRefreshSeconds).toBeGreaterThanOrEqual(2690);
      expect(plan?.nextRefreshSeconds).toBeLessThanOrEqual(2700);
      expect(JSON.stringify(plan)).not.toContain('ghs_rotated');
    }
    await acts.deleteJob(ctx);
  });

  it('mints a new token into the existing run Secret and leaves the rest and the pod env alone', async () => {
    const runId = await seedRun('x');
    const ctx = await ctxFor(runId);
    const { host, mints } = rotatingHost();
    const acts = createRunActivities(deps({ host }));
    await acts.createRunSecretAndJob(ctx);
    const name = `run-${runId}`;
    const before = await kube.readSecret(name);
    expect(before?.['workspace-token']).toBe('ghs_rotated1ABCDEFGHIJKLMNOPQRST');
    const envBefore = JSON.stringify(await kube.podEnv(name));
    await acts.refreshWorkspaceToken(ctx);
    expect(mints()).toBe(2);
    expect(await kube.readSecret(name)).toEqual({ ...before, 'workspace-token': 'ghs_rotated2ABCDEFGHIJKLMNOPQRST' });
    expect(JSON.stringify(await kube.podEnv(name))).toBe(envBefore);
    await acts.deleteJob(ctx);
  });

  it('does nothing for a finished run and never creates a Secret', async () => {
    const runId = await seedRun('x');
    const ctx = await ctxFor(runId);
    const { host, mints } = rotatingHost();
    await withOrg(db, ORG, (tx) => tx.update(runs).set({ status: 'succeeded' }).where(eq(runs.id, runId)));
    await createRunActivities(deps({ host })).refreshWorkspaceToken(ctx);
    expect(mints()).toBe(0);
    expect(await kube.readSecret(`run-${runId}`)).toBeNull();
  });

  it('fails non-retryably, without a token in the message, when the run Secret is gone', async () => {
    const runId = await seedRun('x');
    const ctx = await ctxFor(runId);
    const { host } = rotatingHost();
    const err = await createRunActivities(deps({ host }))
      .refreshWorkspaceToken(ctx)
      .catch((e: unknown) => e);
    expect(err).toBeInstanceOf(ApplicationFailure);
    expect((err as ApplicationFailure).nonRetryable).toBe(true);
    expect((err as ApplicationFailure).message).not.toContain('ghs_rotated');
  });
});

describe('createRunSecretAndJob', () => {
  const OWNER_NAME = 'Ann Lee';
  /** One statement as the table owner (no org scope); the first returned `id`, or ''. */
  const ownerOnly = async (sql: string, args: unknown[]): Promise<string> => {
    const c = new pg.Client({ connectionString: pgx.ownerUrl });
    await c.connect();
    try {
      const r = await c.query<{ id?: string }>(sql, args);
      return r.rows[0]?.id ?? '';
    } finally {
      await c.end();
    }
  };
  const codeConnectionOf = async (): Promise<string> =>
    asOwner(async (c) => {
      const r = await c.query<{ code_connection_id: string }>('select code_connection_id from projects where id = $1', [
        projectId,
      ]);
      return r.rows[0]?.code_connection_id ?? '';
    });
  /** A user with a usable name and email; the id is unique per call. */
  const makeOwner = async (name = OWNER_NAME): Promise<string> => {
    const id = `owner-${randomUUID()}`;
    await asOwner((c) =>
      c.query('insert into "user" (id, name, email, handle) values ($1, $2, $3, $1)', [id, name, `${id}@example.com`]),
    );
    return id;
  };
  /** A run with an owner and trigger fields as given; the run's code connection is the project's. */
  const seedOwnedRun = async (
    ownerId: string | null,
    opts: { triggeredBy?: string; externalId?: string; side?: 'board' | 'code'; originRunId?: string } = {},
  ) => {
    const runId = await seedRun('x');
    await asOwner((c) =>
      c.query(
        'update runs set triggered_by = $1, triggered_by_external_id = $2, ticket_side = $3, owner_user_id = $4, origin_run_id = $5 where id = $6',
        [
          opts.triggeredBy ?? null,
          opts.externalId ?? null,
          opts.side ?? 'board',
          ownerId,
          opts.originRunId ?? null,
          runId,
        ],
      ),
    );
    return runId;
  };
  const envOf = async (runId: string, resume = false) => {
    const acts = createRunActivities(deps());
    await acts.createRunSecretAndJob(await ctxFor(runId), resume ? { resume: true } : {});
    const env = await kube.podEnv(`run-${runId}`);
    await acts.deleteJob(await ctxFor(runId));
    return env;
  };
  const authorKeys = (env: Record<string, string | undefined> | undefined) => ({
    RUN_AUTHOR_NAME: env?.RUN_AUTHOR_NAME,
    RUN_AUTHOR_EMAIL: env?.RUN_AUTHOR_EMAIL,
  });

  it("credits the owner's mapped provider identity on the code connection, whoever wrote the comment (BR-33)", async () => {
    const ownerId = await makeOwner();
    await makeProviderUserMapping(db, ORG, {
      connectionId: await codeConnectionOf(),
      providerUserId: '4201',
      userId: ownerId,
      label: 'alice',
    });
    const env = await envOf(await seedOwnedRun(ownerId, { triggeredBy: 'mallory', externalId: '666' }));
    expect(env).toMatchObject({
      RUN_AUTHOR_NAME: 'alice',
      RUN_AUTHOR_EMAIL: 'alice@users.noreply.fake.invalid',
      BOT_NAME: config.BOT_NAME,
      BOT_EMAIL: config.BOT_EMAIL,
    });
  });

  it("falls to the owner's own name and email when the owner has no mapping (BR-34)", async () => {
    const ownerId = await makeOwner();
    const env = await envOf(await seedOwnedRun(ownerId));
    expect(authorKeys(env)).toEqual({
      RUN_AUTHOR_NAME: OWNER_NAME,
      RUN_AUTHOR_EMAIL: `${ownerId}@example.com`,
    });
  });

  it('keeps the bot when the run has no owner, whatever the trigger recorded (BR-35)', async () => {
    const env = await envOf(await seedOwnedRun(null, { triggeredBy: 'alice', externalId: '42', side: 'code' }));
    expect(authorKeys(env)).toEqual({
      RUN_AUTHOR_NAME: config.BOT_NAME,
      RUN_AUTHOR_EMAIL: config.BOT_EMAIL,
    });
  });

  it('keeps the bot when the owner name is unusable and there is no mapping', async () => {
    const ownerId = await makeOwner('-rf');
    const env = await envOf(await seedOwnedRun(ownerId));
    expect(env).toMatchObject({ RUN_AUTHOR_NAME: config.BOT_NAME });
  });

  it('ignores a mapping on another connection of the org and one in another org', async () => {
    const ownerId = await makeOwner();
    const otherConnection = await asOwner(async (c) => {
      const owning = await c.query<{ id: string }>(
        `insert into projects (org_id, name, repo_path, code_connection_id, board_connection_id)
         values ($1, 'other-conn-owner', '', null, null) returning id`,
        [ORG],
      );
      const r = await c.query<{ id: string }>(
        `insert into connections (org_id, provider, capabilities, external_id, account_name, owner_project_id)
         values ($1, 'fake', '{"code":true,"board":true}', $2, 'dev', $3) returning id`,
        [ORG, `fake-other-${randomUUID()}`, owning.rows[0]?.id],
      );
      return r.rows[0]?.id ?? '';
    });
    await makeProviderUserMapping(db, ORG, {
      connectionId: otherConnection,
      providerUserId: 'x1',
      userId: ownerId,
      label: 'other-conn',
    });
    const otherOrg = randomUUID();
    await ownerOnly(`insert into organization (id, name, slug, created_at) values ($1, 'B', $2, now())`, [
      otherOrg,
      `b-${otherOrg}`,
    ]);
    const [otherOrgRow] = await withOrg(db, otherOrg, async (tx) => {
      const [owning] = await tx
        .insert(projects)
        .values({ orgId: otherOrg, name: 'other-org-owner', repoPath: '' })
        .returning({ id: projects.id });
      return tx
        .insert(connections)
        .values({
          orgId: otherOrg,
          ownerProjectId: owning?.id,
          provider: 'fake',
          externalId: `fake-${otherOrg}`,
          accountName: 'dev',
          capabilities: { code: true, board: true },
        })
        .returning({ id: connections.id });
    });
    const otherOrgConnection = otherOrgRow?.id ?? '';
    await makeProviderUserMapping(db, otherOrg, {
      connectionId: otherOrgConnection,
      providerUserId: 'x2',
      userId: ownerId,
      label: 'other-org',
    });
    const env = await envOf(await seedOwnedRun(ownerId));
    expect(authorKeys(env)).toEqual({
      RUN_AUTHOR_NAME: OWNER_NAME,
      RUN_AUTHOR_EMAIL: `${ownerId}@example.com`,
    });
  });

  it('a code-side comment by an outside human never authors the run (BR-41)', async () => {
    const ownerId = await makeOwner();
    const env = await envOf(await seedOwnedRun(ownerId, { triggeredBy: 'mallory', externalId: '666', side: 'code' }));
    expect(JSON.stringify(env)).not.toContain('mallory');
    expect(env).toMatchObject({ RUN_AUTHOR_NAME: OWNER_NAME });
  });

  it('a follow-up run of the same owner gets the same author at pod start and at resume (BR-19, BR-33 to BR-35)', async () => {
    const ownerId = await makeOwner();
    await makeProviderUserMapping(db, ORG, {
      connectionId: await codeConnectionOf(),
      providerUserId: '4202',
      userId: ownerId,
      label: 'bob',
    });
    const first = await seedOwnedRun(ownerId, { triggeredBy: 'someone', externalId: '1' });
    const followUp = await seedOwnedRun(ownerId, { triggeredBy: 'the-bot', externalId: '2', originRunId: first });
    const expected = authorKeys(await envOf(first));
    expect(expected.RUN_AUTHOR_NAME).toBe('bob');
    expect(authorKeys(await envOf(followUp))).toEqual(expected);
    expect(authorKeys(await envOf(followUp, true))).toEqual(expected);
  });

  it('the per-pod credential proxy is gone: one container, the agent credential stays in its env without the broker (ADR 0107)', async () => {
    const runId = await seedRun('no sidecar');
    const ctx = await ctxFor(runId);
    const jobs: V1Job[] = [];
    const acts = createRunActivities(
      deps({
        config,
        kube: wrapKube({
          ensureJob: async (j) => {
            jobs.push(j);
            await kube.ensureJob(j);
          },
        }),
      }),
    );
    await acts.createRunSecretAndJob(ctx);
    const env = await kube.podEnv(`run-${runId}`);
    expect(env?.ANTHROPIC_BASE_URL).toBeUndefined();
    expect(env).not.toHaveProperty('AGENTDESK_CREDENTIAL_PROXY_PORT');
    const pod = jobs[0]?.spec?.template.spec;
    expect(pod?.initContainers ?? []).toEqual([]);
    expect(pod?.containers).toHaveLength(1);
    await acts.deleteJob(ctx);
    await acts.deleteRunVolume(ctx);
  });

  it('creates Secret and Job run-{id} once, with the clone URL and the agent credential in the Secret', async () => {
    const runId = await seedRun('please fix');
    const ctx = await ctxFor(runId);
    const acts = createRunActivities(deps());
    await Promise.all([acts.createRunSecretAndJob(ctx), acts.createRunSecretAndJob(ctx)]);
    await acts.createRunSecretAndJob(ctx);
    const name = `run-${runId}`;
    expect(await kube.readSecret(name)).toEqual({
      REPO_CLONE_URL: 'https://fake.invalid/dev/demo.git',
      'workspace-token': 'fake-workspace-token',
      CLAUDE_CODE_OAUTH_TOKEN: CRED,
    });
    expect((await kube.processIds()).filter((p) => p.jobName === name)).toHaveLength(1);
    const env = await kube.podEnv(name);
    expect(env?.PROMPT).toContain('Arguments from the user: please fix');
    expect(env?.PROMPT).toContain('Use the skill "fix" on issue 7 in dev/demo.');
    expect(env).toMatchObject({ CHECKOUT_REF: 'main', MAX_TURNS: '25', CLAUDE_CODE_OAUTH_TOKEN: CRED });
    expect(env?.SETUP_TIMEOUT_SECONDS).toBe(String(config.RUN_SETUP_TIMEOUT_SECONDS));
    // The workspace token is a mounted file, never an env var, and the repo URL carries no credential.
    expect(JSON.stringify(env)).not.toContain('fake-workspace-token');
    expect(env).toMatchObject({
      REPO_CLONE_URL: 'https://fake.invalid/dev/demo.git',
      // The fake gateway owns the fake pod's token file (a path in its own dir, ending in `workspace-token`).
      AGENTDESK_TOKEN_FILE: expect.stringMatching(/\/workspace-token$/),
      AGENTDESK_GIT_USERNAME: 'x-access-token',
      AGENTDESK_GIT_HOST: 'fake.invalid',
      AGENTDESK_CLI_TOKEN_ENV: 'GH_TOKEN',
    });
    expect((await load(runId)).run?.jobName).toBe(name);
    // Nothing about the Secret's values lands in the database.
    expect(JSON.stringify(await load(runId))).not.toContain(CRED);
    await acts.deleteJob(ctx);
    expect(await kube.readSecret(name)).toBeNull();
    expect(await kube.getRunPod(name)).toBeNull();
  });

  it('a missing credential fails non-retryably without creating anything', async () => {
    const runId = await seedRun('x');
    const ctx = await ctxFor(runId);
    const empty = new MemorySecretStore();
    const err = await createRunActivities(deps({ secrets: empty }))
      .createRunSecretAndJob(ctx)
      .catch((e: unknown) => e);
    expect(err).toBeInstanceOf(ApplicationFailure);
    expect((err as ApplicationFailure).nonRetryable).toBe(true);
    expect(await kube.getRunPod(`run-${runId}`)).toBeNull();
    expect(await kube.readSecret(`run-${runId}`)).toBeNull();
  });

  it('adapter errors carry no secret values', async () => {
    const runId = await seedRun('x');
    const ctx = await ctxFor(runId);
    const failing = wrapKube({
      ensureSecret: async () => {
        throw new Error(`422 invalid secret ${CRED} https://x-access-token:ghs_abcdefghijklmnopqrstuvwxyz@h/r.git`);
      },
    });
    const err = await createRunActivities(deps({ kube: failing }))
      .createRunSecretAndJob(ctx)
      .catch((e: unknown) => e);
    expect(err).toBeInstanceOf(ApplicationFailure);
    const msg = (err as Error).message;
    expect(msg).not.toContain(CRED);
    expect(msg).not.toContain('ghs_abcdefghijklmnopqrstuvwxyz');
    expect(msg).toContain('422');
  });
});

describe('createRunSecretAndJob in a suspended organization', () => {
  const OTHER_ORG = 'org_other_suspended';
  const ownerQuery = async (sql: string, args: unknown[] = []) => {
    const c = new pg.Client({ connectionString: pgx.ownerUrl });
    await c.connect();
    try {
      await c.query(sql, args);
    } finally {
      await c.end();
    }
  };
  const setOrgStatus = (orgId: string, status: 'active' | 'suspended') =>
    ownerQuery(
      `update organization set status = $2, suspended_at = case when $2 = 'suspended' then now() else null end where id = $1`,
      [orgId, status],
    );
  /** A gateway that records every create call, so a refused start can be shown to touch nothing. */
  const counting = () => {
    const calls: string[] = [];
    const gw = wrapKube({
      ensureSecret: (n, d, l) => (calls.push('secret'), kube.ensureSecret(n, d, l)),
      ensureJob: (j) => (calls.push('job'), kube.ensureJob(j)),
      ensureVolumeClaim: (n, s, l) => (calls.push('volume'), kube.ensureVolumeClaim(n, s, l)),
    });
    return { calls, gw };
  };

  afterEach(async () => {
    await setOrgStatus(ORG, 'active');
    await ownerQuery('delete from organization where id = $1', [OTHER_ORG]);
  });

  it('refuses the first start non-retryably (OrgSuspended) and creates no Secret, Job, volume or token', async () => {
    const runId = await seedRun('x');
    const ctx = await ctxFor(runId);
    await setOrgStatus(ORG, 'suspended');
    const { calls, gw } = counting();
    const minting = rotatingHost();
    const err = await createRunActivities(deps({ kube: gw, host: minting.host }))
      .createRunSecretAndJob(ctx)
      .catch((e: unknown) => e);
    expect(err).toBeInstanceOf(ApplicationFailure);
    expect((err as ApplicationFailure).nonRetryable).toBe(true);
    expect((err as ApplicationFailure).type).toBe('OrgSuspended');
    expect((err as ApplicationFailure).message).toBe('the organization is suspended');
    expect(calls).toEqual([]);
    expect(minting.mints()).toBe(0);
    expect(await kube.readSecret(`run-${runId}`)).toBeNull();
    expect(await kube.getRunPod(`run-${runId}`)).toBeNull();
  });

  it('starts on an active organization', async () => {
    const runId = await seedRun('x');
    const ctx = await ctxFor(runId);
    const acts = createRunActivities(deps());
    await acts.createRunSecretAndJob(ctx);
    expect(await kube.getRunPod(`run-${runId}`)).not.toBeNull();
    await acts.deleteJob(ctx);
    await acts.deleteRunVolume(ctx);
  });

  it('a resume (an auto-resume is a resume) of a run in a suspended organization still creates its Job', async () => {
    const runId = await seedRun('x', 'queued');
    const ctx = await ctxFor(runId);
    await setOrgStatus(ORG, 'suspended');
    const acts = createRunActivities(deps());
    await acts.createRunSecretAndJob(ctx, { resume: true, deadlineSeconds: 300 });
    expect(await kube.getRunPod(`run-${runId}`)).not.toBeNull();
    await acts.deleteJob(ctx);
    await acts.deleteRunVolume(ctx);
  });

  it('refuses when the run row exists (intake passed) and the organization was suspended after that', async () => {
    const runId = await seedRun('x', 'queued');
    const ctx = await ctxFor(runId);
    expect((await load(runId)).run?.status).toBe('queued');
    await setOrgStatus(ORG, 'suspended');
    const err = await createRunActivities(deps())
      .createRunSecretAndJob(ctx)
      .catch((e: unknown) => e);
    expect((err as ApplicationFailure).type).toBe('OrgSuspended');
    expect(await kube.getRunPod(`run-${runId}`)).toBeNull();
  });

  it('refreshWorkspaceToken refuses a live run non-retryably (OrgSuspended) and mints and writes no token', async () => {
    const runId = await seedRun('x');
    const ctx = await ctxFor(runId);
    const minting = rotatingHost();
    const acts = createRunActivities(deps({ host: minting.host }));
    await acts.createRunSecretAndJob(ctx);
    const mintsBefore = minting.mints();
    const secretBefore = await kube.readSecret(`run-${runId}`);
    await setOrgStatus(ORG, 'suspended');
    const err = await acts.refreshWorkspaceToken(ctx).catch((e: unknown) => e);
    expect(err).toBeInstanceOf(ApplicationFailure);
    expect((err as ApplicationFailure).nonRetryable).toBe(true);
    expect((err as ApplicationFailure).type).toBe('OrgSuspended');
    expect(minting.mints()).toBe(mintsBefore);
    expect(await kube.readSecret(`run-${runId}`)).toEqual(secretBefore);
    await acts.deleteJob(ctx);
    await acts.deleteRunVolume(ctx);
  });

  it('postComment posts nothing and writes no outbox marker for a suspended organization', async () => {
    const runId = await seedRun('x');
    const ctx = await ctxFor(runId);
    await setOrgStatus(ORG, 'suspended');
    const before = (await store.listPosted()).length;
    const acts = createRunActivities(deps());
    await acts.postComment(ctx, 'start');
    await acts.postComment(ctx, 'finish', { status: 'cancelled' });
    expect((await store.listPosted()).length).toBe(before);
    expect(Object.keys((await load(runId)).run?.outbox ?? {})).toEqual([]);
  });

  it("another organization's suspension does not stop this organization's run", async () => {
    const runId = await seedRun('x');
    const ctx = await ctxFor(runId);
    await ownerQuery(`insert into organization (id, name, slug, created_at) values ($1, 'Other', 'other-s', now())`, [
      OTHER_ORG,
    ]);
    await setOrgStatus(OTHER_ORG, 'suspended');
    const acts = createRunActivities(deps());
    await acts.createRunSecretAndJob(ctx);
    expect(await kube.getRunPod(`run-${runId}`)).not.toBeNull();
    await acts.deleteJob(ctx);
    await acts.deleteRunVolume(ctx);
  });
});

describe('createRunSecretAndJob agent env', () => {
  const setRunModel = (runId: string, model: string | null) =>
    asOwner((c) => c.query('update runs set model = $1 where id = $2', [model, runId]));
  const setAgent = (sql: string, args: unknown[]) =>
    asOwner((c) => c.query(`update agents set ${sql} where id = $1`, [AGENT, ...args]));

  afterEach(async () => {
    await setAgent('model = $2, base_url = null, provider = $3', ['sonnet', 'claude']);
  });

  const envAfter = async (runId: string, opts?: { resume?: boolean }) => {
    const ctx = await ctxFor(runId);
    const acts = createRunActivities(deps());
    await acts.createRunSecretAndJob(ctx, opts);
    const env = await kube.podEnv(`run-${runId}`);
    await acts.deleteJob(ctx);
    await acts.deleteRunVolume(ctx);
    return env;
  };

  it('the Job env carries the run model, not the agent default', async () => {
    await setAgent('model = $2', ['opus']);
    const runId = await seedRun('x');
    await setRunModel(runId, 'haiku');
    expect(await envAfter(runId)).toMatchObject({ AGENT: 'claude', AGENT_MODEL: 'haiku', ANTHROPIC_MODEL: 'haiku' });
  });

  it('a resume after the default model changed keeps the run model', async () => {
    const runId = await seedRun('x', 'queued');
    await setRunModel(runId, 'haiku');
    await setAgent('model = $2', ['opus']);
    expect((await envAfter(runId, { resume: true }))?.AGENT_MODEL).toBe('haiku');
  });

  it('a resume reads the agent address fresh', async () => {
    const runId = await seedRun('x', 'queued');
    const name = `org-${ORG}-agent-${AGENT}`;
    try {
      // The credential is saved for the address it is used with (a Secret for another address does not launch).
      await secrets.put(name, { type: 'oauth_token', value: CRED, baseUrl: 'https://gw.example.com/anthropic' });
      await setAgent('base_url = $2', ['https://gw.example.com/anthropic']);
      expect((await envAfter(runId, { resume: true }))?.ANTHROPIC_BASE_URL).toBe('https://gw.example.com/anthropic');
      await secrets.put(name, { type: 'oauth_token', value: CRED });
      await setAgent('base_url = null', []);
      expect((await envAfter(runId, { resume: true }))?.ANTHROPIC_BASE_URL).toBeUndefined();
    } finally {
      await secrets.put(name, { type: 'oauth_token', value: CRED });
    }
  });

  it('a run without a recorded model uses the agent default', async () => {
    const runId = await seedRun('x');
    await setRunModel(runId, null);
    expect(await envAfter(runId)).toMatchObject({ AGENT_MODEL: 'sonnet', ANTHROPIC_MODEL: 'sonnet' });
  });

  const setRunEffort = (runId: string, effort: string | null) =>
    asOwner((c) => c.query('update runs set effort = $1 where id = $2', [effort, runId]));

  it('the Job env carries the run effort as AGENT_EFFORT, and none when the run has none', async () => {
    const withEffort = await seedRun('x');
    await setRunEffort(withEffort, 'high');
    expect(await envAfter(withEffort)).toMatchObject({ AGENT: 'claude', AGENT_EFFORT: 'high' });
    const without = await seedRun('x');
    await setRunEffort(without, null);
    expect((await envAfter(without))?.AGENT_EFFORT).toBeUndefined();
  });

  it('a resume keeps the effort frozen on the run', async () => {
    const runId = await seedRun('x', 'queued');
    await setRunEffort(runId, 'max');
    expect((await envAfter(runId, { resume: true }))?.AGENT_EFFORT).toBe('max');
  });

  it('an effort the agent kind does not support fails non-retryably before anything is created', async () => {
    await setAgent('provider = $2', ['opencode']);
    const runId = await seedRun('x', 'queued');
    await setRunEffort(runId, 'high');
    const err = await createRunActivities(deps())
      .createRunSecretAndJob(await ctxFor(runId))
      .catch((e: unknown) => e);
    expect(err).toBeInstanceOf(ApplicationFailure);
    expect((err as ApplicationFailure).nonRetryable).toBe(true);
    expect((err as ApplicationFailure).message).toBe('effort high is not supported by opencode; allowed: none');
    expect(await kube.getRunPod(`run-${runId}`)).toBeNull();
    expect(await kube.readSecret(`run-${runId}`)).toBeNull();
  });

  it('a claude-only level is rejected for codex and names the allowed levels', async () => {
    await setAgent('provider = $2', ['codex']);
    const runId = await seedRun('x', 'queued');
    await setRunEffort(runId, 'max');
    const err = await createRunActivities(deps())
      .createRunSecretAndJob(await ctxFor(runId))
      .catch((e: unknown) => e);
    expect((err as ApplicationFailure).message).toBe(
      'effort max is not supported by codex; allowed: low, medium, high, xhigh',
    );
  });

  it('a plugin that is not installed is refused before the credential is read, with the plugin_disabled code', async () => {
    // `mystery` is a well-formed plugin id with no installed plugin and no saved credential: the plugin check comes first.
    await setAgent('provider = $2', ['mystery']);
    const runId = await seedRun('x', 'queued');
    const err = await createRunActivities(deps())
      .createRunSecretAndJob(await ctxFor(runId))
      .catch((e: unknown) => e);
    expect(err).toBeInstanceOf(ApplicationFailure);
    expect((err as ApplicationFailure).nonRetryable).toBe(true);
    expect((err as ApplicationFailure).type).toBe('PluginDisabled');
    expect(await kube.getRunPod(`run-${runId}`)).toBeNull();
    expect(await kube.readSecret(`run-${runId}`)).toBeNull();
  });

  it('an unknown agent kind fails non-retryably before anything is created, and in postComment too', async () => {
    // A stored value that is not a plugin id at all cannot be loaded.
    await setAgent('provider = $2', ['Not A Plugin']);
    const runId = await seedRun('x', 'queued');
    const ctx = await ctxFor(runId);
    const acts = createRunActivities(deps());
    for (const call of [() => acts.createRunSecretAndJob(ctx), () => acts.postComment(ctx, 'queued')]) {
      const err = await call().catch((e: unknown) => e);
      expect(err).toBeInstanceOf(ApplicationFailure);
      expect((err as ApplicationFailure).nonRetryable).toBe(true);
      expect((err as ApplicationFailure).message).toContain('unknown agent kind');
    }
    expect(await kube.getRunPod(`run-${runId}`)).toBeNull();
    expect(await kube.readSecret(`run-${runId}`)).toBeNull();
  });

  it('a run whose agent is gone still loads (null kind): postComment works, the launch says no credential', async () => {
    const runId = await seedRun('x', 'queued');
    await asOwner((c) => c.query('update runs set agent_id = null where id = $1', [runId]));
    const ctx = { ...(await ctxFor(runId)), agentId: null };
    const acts = createRunActivities(deps());
    await acts.postComment(ctx, 'queued');
    expect(Object.keys((await load(runId)).run?.outbox ?? {})).toEqual(['queued']);
    const err = await acts.createRunSecretAndJob(ctx).catch((e: unknown) => e);
    expect(err).toBeInstanceOf(ApplicationFailure);
    expect((err as ApplicationFailure).nonRetryable).toBe(true);
    expect((err as ApplicationFailure).message).toContain('no credential');
  });

  it('an agent deleted after loadRun fails the launch non-retryably, though the context still names a credential', async () => {
    const runId = await seedRun('x');
    const ctx = await ctxFor(runId);
    await asOwner((c) => c.query('update runs set agent_id = null where id = $1', [runId]));
    const err = await createRunActivities(deps())
      .createRunSecretAndJob(ctx)
      .catch((e: unknown) => e);
    expect(err).toBeInstanceOf(ApplicationFailure);
    expect((err as ApplicationFailure).nonRetryable).toBe(true);
    expect(await kube.getRunPod(`run-${runId}`)).toBeNull();
    expect(await kube.readSecret(`run-${runId}`)).toBeNull();
  });

  it('the run Secret key comes from the adapter', async () => {
    await secrets.put(`org-${ORG}-agent-${AGENT}`, { type: 'api_key', value: CRED });
    try {
      const runId = await seedRun('x');
      const ctx = await ctxFor(runId);
      const acts = createRunActivities(deps());
      await acts.createRunSecretAndJob(ctx);
      expect(await kube.readSecret(`run-${runId}`)).toMatchObject({ ANTHROPIC_API_KEY: CRED });
      expect(await kube.readSecret(`run-${runId}`)).not.toHaveProperty('CLAUDE_CODE_OAUTH_TOKEN');
      await acts.deleteJob(ctx);
      await acts.deleteRunVolume(ctx);
    } finally {
      await secrets.put(`org-${ORG}-agent-${AGENT}`, { type: 'oauth_token', value: CRED });
    }
  });
});

describe('createRunSecretAndJob prompt', () => {
  it('a prompt run gets the custom prompt then the system lines in PROMPT', async () => {
    const runId = await seedPromptRun('Triage this.\nAdd labels.', 'now');
    const acts = createRunActivities(deps());
    await acts.createRunSecretAndJob(await ctxFor(runId));
    const prompt = (await kube.podEnv(`run-${runId}`))?.PROMPT ?? '';
    expect(prompt.startsWith('Triage this.\nAdd labels.')).toBe(true);
    expect(prompt).toContain(`Ticket: ${TICKET_URL} in dev/demo.`);
    expect(prompt).not.toContain('Use the skill');
    await acts.deleteJob(await ctxFor(runId));
  });

  it('a ticketless schedule run reaches the agent with the schedule prompt for a skill and for a custom prompt', async () => {
    const acts = createRunActivities(deps());
    const skillRun = await seedTicketlessRun({ skill: 'wiki-update', prompt: null });
    await acts.createRunSecretAndJob(await ctxFor(skillRun));
    const skillPrompt = (await kube.podEnv(`run-${skillRun}`))?.PROMPT ?? '';
    expect(skillPrompt.startsWith('Use the skill "wiki-update" in dev/demo.\n')).toBe(true);
    expect(skillPrompt).not.toContain('#7');
    await acts.deleteJob(await ctxFor(skillRun));

    const promptRun = await seedTicketlessRun({ skill: null, prompt: 'Tidy the wiki.' });
    await acts.createRunSecretAndJob(await ctxFor(promptRun));
    const customPrompt = (await kube.podEnv(`run-${promptRun}`))?.PROMPT ?? '';
    expect(customPrompt.startsWith('Tidy the wiki.\n')).toBe(true);
    expect(customPrompt).toContain('dev/demo');
    await acts.deleteJob(await ctxFor(promptRun));
  });

  it('stores the final prompt once, redacted with the run secrets', async () => {
    const runId = await seedPromptRun(`use ${CRED} now`, 'x');
    const ctx = await ctxFor(runId);
    const acts = createRunActivities(deps());
    await acts.createRunSecretAndJob(ctx);
    await acts.createRunSecretAndJob(ctx);
    const { run } = await load(runId);
    expect(run?.finalPrompt).toContain('use *** now');
    expect(run?.finalPrompt).not.toContain(CRED);
    expect((await kube.podEnv(`run-${runId}`))?.PROMPT).toContain(CRED);
    await asOwner((c) => c.query(`update runs set final_prompt = 'first' where id = $1`, [runId]));
    await acts.createRunSecretAndJob(ctx);
    expect((await load(runId)).run?.finalPrompt).toBe('first');
    await acts.deleteJob(ctx);
  });

  it('a skill run records its prompt', async () => {
    const runId = await seedRun('please fix');
    const ctx = await ctxFor(runId);
    const acts = createRunActivities(deps());
    await acts.createRunSecretAndJob(ctx);
    const env = await kube.podEnv(`run-${runId}`);
    expect(env?.PROMPT).toContain('Use the skill "fix"');
    expect((await load(runId)).run?.finalPrompt).toBe(env?.PROMPT);
    await acts.deleteJob(ctx);
  });

  it("uses the prompt copied onto the run, not the rule's current text", async () => {
    const ruleId = await asOwner(async (c) => {
      const r = await c.query<{ id: string }>(
        `insert into rules (org_id, project_id, name, command, trigger_type, trigger_config, agent_id, skill_name, prompt)
         values ($1, $2, 'edited-later', 'edited-later', 'command',
           '{"command":"edited-later","target":"any","labelFilter":[]}'::jsonb, $3, null, 'old') returning id`,
        [ORG, projectId, AGENT],
      );
      return r.rows[0]?.id ?? '';
    });
    const runId = await seedPromptRun('old', 'x', ruleId);
    await asOwner((c) => c.query(`update rules set prompt = 'new' where id = $1`, [ruleId]));
    const acts = createRunActivities(deps());
    await acts.createRunSecretAndJob(await ctxFor(runId));
    expect((await kube.podEnv(`run-${runId}`))?.PROMPT?.startsWith('old')).toBe(true);
    await acts.deleteJob(await ctxFor(runId));
  });

  describe('ticket prompt template snapshot', () => {
    const setRun = (runId: string, set: string, value: string | null) =>
      asOwner((c) => c.query(`update runs set ${set} = $2 where id = $1`, [runId, value]));
    const promptOf = async (runId: string) => (await kube.podEnv(`run-${runId}`))?.PROMPT ?? '';

    it("renders the run's snapshot with the real ticket URL, repository and arguments", async () => {
      const runId = await seedRun('please fix');
      await setRun(runId, 'prompt_template', 'MARKER {{ticket_url}} | {{repository}} | {{user_args}}');
      const acts = createRunActivities(deps());
      await acts.createRunSecretAndJob(await ctxFor(runId));
      expect(await promptOf(runId)).toContain(`MARKER ${TICKET_URL} | dev/demo | please fix`);
      await acts.deleteJob(await ctxFor(runId));
    });

    it('a run with no snapshot uses the built-in default', async () => {
      const runId = await seedRun('please fix');
      const ctx = await ctxFor(runId);
      const acts = createRunActivities(deps());
      await acts.createRunSecretAndJob(ctx);
      expect(await promptOf(runId)).toBe(
        [
          'Use the skill "fix" on issue 7 in dev/demo.',
          `Ticket: ${TICKET_URL} in dev/demo. Read it and all its comments before you start, and read it again as you work, because it can change.`,
          'Arguments from the user: please fix',
        ].join('\n'),
      );
      await acts.deleteJob(ctx);
    });

    it('a template saved after the run was seeded does not change its PROMPT', async () => {
      const runId = await seedRun('x');
      await setRun(runId, 'prompt_template', 'SNAPSHOT {{user_args}}');
      const ctx = await ctxFor(runId);
      const acts = createRunActivities(deps());
      await asOwner((c) =>
        c.query(
          `insert into platform_prompt_templates (purpose, template, updated_by) values ('ticket-execution', 'LATER {{user_args}}', 'seed-admin')
           on conflict (purpose) do update set template = excluded.template`,
        ),
      );
      try {
        await acts.createRunSecretAndJob(ctx);
        expect(await promptOf(runId)).toContain('SNAPSHOT x');
        expect(await promptOf(runId)).not.toContain('LATER');
      } finally {
        await asOwner((c) => c.query(`delete from platform_prompt_templates where purpose = 'ticket-execution'`));
        await acts.deleteJob(ctx);
      }
    });

    it('a retry keeps the first recorded final_prompt', async () => {
      const runId = await seedRun('x');
      await setRun(runId, 'prompt_template', 'FIRST {{user_args}}');
      const ctx = await ctxFor(runId);
      const acts = createRunActivities(deps());
      await acts.createRunSecretAndJob(ctx);
      await setRun(runId, 'prompt_template', 'SECOND {{user_args}}');
      await acts.createRunSecretAndJob(ctx);
      expect((await load(runId)).run?.finalPrompt).toContain('FIRST x');
      await acts.deleteJob(ctx);
    });

    it('a resume reuses the snapshot and keeps the recorded final_prompt', async () => {
      const runId = await seedRun('x');
      await setRun(runId, 'prompt_template', 'SNAP {{user_args}}');
      const ctx = await ctxFor(runId);
      const acts = createRunActivities(deps());
      await acts.createRunSecretAndJob(ctx);
      await acts.deleteJob(ctx);
      await acts.createRunSecretAndJob(ctx, { resume: true, deadlineSeconds: 5000 });
      expect((await load(runId)).run?.finalPrompt).toContain('SNAP x');
      await acts.deleteJob(ctx);
    });

    it('arguments with braces, $& and newlines render literally on one line', async () => {
      const runId = await seedRun('a {{repository}} $& $1\nb\r\nc');
      await setRun(runId, 'prompt_template', 'ARGS[{{user_args}}]');
      const acts = createRunActivities(deps());
      await acts.createRunSecretAndJob(await ctxFor(runId));
      expect(await promptOf(runId)).toContain('ARGS[a {{repository}} $& $1 b c]');
      await acts.deleteJob(await ctxFor(runId));
    });

    it('a missing ticket URL fails non-retryably and creates no Secret or Job', async () => {
      const runId = await seedRun('x');
      await setRun(runId, 'ticket_url', null);
      const err = await createRunActivities(deps())
        .createRunSecretAndJob(await ctxFor(runId))
        .catch((e: unknown) => e);
      expect(err).toBeInstanceOf(ApplicationFailure);
      expect((err as ApplicationFailure).nonRetryable).toBe(true);
      expect(await kube.readSecret(`run-${runId}`)).toBeNull();
      expect(await kube.getRunPod(`run-${runId}`)).toBeNull();
    });

    it('an empty repository fails non-retryably and creates no Secret or Job', async () => {
      const runId = await seedRun('x');
      // projects_code_side_check makes an empty repo_path and a code connection mutually exclusive: the empty
      // repository state is a null code side.
      await asOwner((c) =>
        c.query(`update projects set repo_path = '', code_connection_id = null where id = $1`, [projectId]),
      );
      try {
        const err = await createRunActivities(deps())
          .createRunSecretAndJob(await ctxFor(runId))
          .catch((e: unknown) => e);
        expect(err).toBeInstanceOf(ApplicationFailure);
        expect((err as ApplicationFailure).nonRetryable).toBe(true);
        expect((err as ApplicationFailure).message).toBe('no repository connected');
        expect(await kube.readSecret(`run-${runId}`)).toBeNull();
        expect(await kube.getRunPod(`run-${runId}`)).toBeNull();
      } finally {
        await asOwner((c) =>
          c.query(
            `update projects set repo_path = 'dev/demo', code_connection_id = board_connection_id where id = $1`,
            [projectId],
          ),
        );
      }
    });

    it('final_prompt of a snapshot run is redacted while PROMPT keeps the value', async () => {
      const runId = await seedRun('x');
      await setRun(runId, 'prompt_template', `T {{user_args}} ${CRED}`);
      const acts = createRunActivities(deps());
      await acts.createRunSecretAndJob(await ctxFor(runId));
      const { run } = await load(runId);
      expect(run?.finalPrompt).toContain('***');
      expect(run?.finalPrompt).not.toContain(CRED);
      expect(await promptOf(runId)).toContain(CRED);
      await acts.deleteJob(await ctxFor(runId));
    });

    it('a ticketless run renders its own snapshot', async () => {
      const runId = await seedTicketlessRun({ skill: null, prompt: 'Tidy the docs.' });
      await setRun(runId, 'prompt_template', 'SNAPSHOT {{repository}}');
      const ctx = await ctxFor(runId);
      const acts = createRunActivities(deps());
      await acts.createRunSecretAndJob(ctx);
      expect(await promptOf(runId)).toBe('Tidy the docs.\nSNAPSHOT dev/demo');
      await acts.deleteJob(ctx);
    });

    it('a ticketless run with no snapshot uses the built-in schedule default', async () => {
      const runId = await seedTicketlessRun({ skill: null, prompt: 'Tidy the docs.' });
      const ctx = await ctxFor(runId);
      const acts = createRunActivities(deps());
      await acts.createRunSecretAndJob(ctx);
      expect(await promptOf(runId)).toBe(
        'Tidy the docs.\nRepository: dev/demo. This run was started by a schedule and has no ticket. Work in the checked-out repository.',
      );
      await acts.deleteJob(ctx);
    });

    it('a ticketless retry and resume keep the first final_prompt', async () => {
      const runId = await seedTicketlessRun({ skill: null, prompt: 'Tidy the docs.' });
      await setRun(runId, 'prompt_template', 'FIRST {{repository}}');
      const ctx = await ctxFor(runId);
      const acts = createRunActivities(deps());
      await acts.createRunSecretAndJob(ctx);
      await setRun(runId, 'prompt_template', 'SECOND {{repository}}');
      await acts.createRunSecretAndJob(ctx);
      expect((await load(runId)).run?.finalPrompt).toContain('FIRST dev/demo');
      await acts.deleteJob(ctx);
      await acts.createRunSecretAndJob(ctx, { resume: true, deadlineSeconds: 5000 });
      expect((await load(runId)).run?.finalPrompt).toContain('FIRST dev/demo');
      await acts.deleteJob(ctx);
    });

    it('a schedule prompt saved after the run was seeded does not change its PROMPT', async () => {
      const runId = await seedTicketlessRun({ skill: null, prompt: 'Tidy the docs.' });
      await setRun(runId, 'prompt_template', 'SNAPSHOT {{repository}}');
      const ctx = await ctxFor(runId);
      const acts = createRunActivities(deps());
      await asOwner((c) =>
        c.query(
          `insert into platform_prompt_templates (purpose, template, updated_by) values ('schedule-execution', 'LATER {{repository}}', 'seed-admin')
           on conflict (purpose) do update set template = excluded.template`,
        ),
      );
      try {
        await acts.createRunSecretAndJob(ctx);
        expect(await promptOf(runId)).toContain('SNAPSHOT dev/demo');
        expect(await promptOf(runId)).not.toContain('LATER');
      } finally {
        await asOwner((c) => c.query(`delete from platform_prompt_templates where purpose = 'schedule-execution'`));
        await acts.deleteJob(ctx);
      }
    });

    it('final_prompt of a ticketless run hides the run credential', async () => {
      const runId = await seedTicketlessRun({ skill: null, prompt: 'Tidy the docs.' });
      await setRun(runId, 'prompt_template', `{{repository}} ${CRED}`);
      const ctx = await ctxFor(runId);
      const acts = createRunActivities(deps());
      await acts.createRunSecretAndJob(ctx);
      const { run } = await load(runId);
      expect(run?.finalPrompt).toContain('***');
      expect(run?.finalPrompt).not.toContain(CRED);
      expect(await promptOf(runId)).toContain(CRED);
      await acts.deleteJob(ctx);
    });
  });
});

describe('createRunSecretAndJob setup script', () => {
  async function saveVersion(version: number, body: string): Promise<void> {
    await withOrg(db, ORG, (tx) =>
      tx.insert(setupScriptVersions).values({ orgId: ORG, projectId, version, body, createdBy: 'tester' }),
    );
  }
  // Later suites seed runs on the same project and expect no setup script.
  afterAll(async () => {
    await asOwner((c) => c.query('delete from setup_script_versions where project_id = $1', [projectId]));
  });
  const versionOf = async (runId: string) => (await load(runId)).run?.setupScriptVersion;

  it('no saved script: the column stays null and the Job has no SETUP_SCRIPT', async () => {
    const runId = await seedRun('x');
    const acts = createRunActivities(deps());
    await acts.createRunSecretAndJob(await ctxFor(runId));
    expect((await kube.podEnv(`run-${runId}`))?.SETUP_SCRIPT).toBeUndefined();
    expect(await versionOf(runId)).toBeNull();
    await acts.deleteJob(await ctxFor(runId));
  });

  it('passes the current script and records its version', async () => {
    const body = 'echo "héllo ✓"\r\nnpm ci';
    await saveVersion(1, 'echo old');
    await saveVersion(2, body);
    const runId = await seedRun('x');
    const acts = createRunActivities(deps());
    await acts.createRunSecretAndJob(await ctxFor(runId));
    expect((await kube.podEnv(`run-${runId}`))?.SETUP_SCRIPT).toBe(body);
    expect(await versionOf(runId)).toBe(2);
    await acts.deleteJob(await ctxFor(runId));
  });

  it('an empty current script records nothing and sets no SETUP_SCRIPT', async () => {
    await saveVersion(3, '');
    const runId = await seedRun('x');
    const acts = createRunActivities(deps());
    await acts.createRunSecretAndJob(await ctxFor(runId));
    expect((await kube.podEnv(`run-${runId}`))?.SETUP_SCRIPT).toBeUndefined();
    expect(await versionOf(runId)).toBeNull();
    await acts.deleteJob(await ctxFor(runId));
  });

  it('retry reuses the recorded script version', async () => {
    await saveVersion(4, 'echo four');
    const runId = await seedRun('x');
    const ctx = await ctxFor(runId);
    const failing = wrapKube({
      ensureJob: async () => {
        throw new Error('500 etcd unavailable');
      },
    });
    await createRunActivities(deps({ kube: failing }))
      .createRunSecretAndJob(ctx)
      .catch(() => undefined);
    expect(await versionOf(runId)).toBe(4);
    await saveVersion(5, 'echo five');
    const acts = createRunActivities(deps());
    await acts.createRunSecretAndJob(ctx);
    expect((await kube.podEnv(`run-${runId}`))?.SETUP_SCRIPT).toBe('echo four');
    expect(await versionOf(runId)).toBe(4);
    await acts.deleteJob(ctx);
  });

  it('a Job failure leaks no script text into the error (it can become the failure reason posted to the ticket)', async () => {
    const body = 'echo "run-path-secret-script-body" && make setup';
    await saveVersion(6, body);
    const runId = await seedRun('x');
    const failing = wrapKube({
      ensureJob: async () => {
        throw new Error(`apply failed for ${body}`);
      },
    });
    const err = await createRunActivities(deps({ kube: failing }))
      .createRunSecretAndJob(await ctxFor(runId))
      .catch((e: unknown) => e);
    expect(err).toBeInstanceOf(Error);
    expect((err as Error).message).not.toContain('run-path-secret-script-body');
  });
});

const GATEWAY_SPEC = {
  hosts: ['api.example.com'],
  attach: { kind: 'header', name: 'Authorization', scheme: 'Bearer' },
};

describe('createRunSecretAndJob project env', () => {
  const PLAIN = 'plain-value-123';
  const SECRET_A = 'project-secret-aaaa-1111';
  const SECRET_B = '  spaced secret value  ';
  const jobs: unknown[] = [];
  const capturing = () =>
    wrapKube({
      ensureJob: async (j) => {
        jobs.push(j);
        return kube.ensureJob(j);
      },
    });
  const rowIds = new Map<string, string>();

  async function setEntry(
    name: string,
    kind: 'plain' | 'secret',
    value: string,
    mode: 'gateway' | 'setup_only' | 'exposed' = 'exposed',
    runnerId: string | null = null,
  ): Promise<void> {
    let id = rowIds.get(name);
    if (id === undefined) {
      id = await asOwner(async (c) => {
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
            mode === 'gateway' ? JSON.stringify(GATEWAY_SPEC) : null,
          ],
        );
        return r.rows[0]?.id ?? '';
      });
      rowIds.set(name, id);
    } else if (kind === 'plain') {
      const rowId = id;
      await asOwner((c) => c.query('update project_env_vars set value = $1 where id = $2', [value, rowId]));
    }
    if (kind === 'secret') await secrets.put(projectEnvSecretName(ORG, id), { value });
  }

  afterEach(async () => {
    await asOwner((c) => c.query('delete from project_env_vars where project_id = $1', [projectId]));
    for (const id of rowIds.values()) await secrets.delete(projectEnvSecretName(ORG, id));
    rowIds.clear();
    jobs.length = 0;
  });

  const env = (runId: string) => kube.podEnv(`run-${runId}`);

  it('a plain entry is a literal env of the Job and a secret entry is a key of run-{id} behind a secretKeyRef', async () => {
    await setEntry('E2E_PLAIN', 'plain', PLAIN);
    await setEntry('E2E_SECRET', 'secret', SECRET_A);
    const runId = await seedRun('x');
    const ctx = await ctxFor(runId);
    const acts = createRunActivities(deps({ kube: capturing() }));
    await acts.createRunSecretAndJob(ctx);
    expect(await kube.readSecret(`run-${runId}`)).toMatchObject({ E2E_SECRET: SECRET_A });
    expect(await env(runId)).toMatchObject({ E2E_PLAIN: PLAIN, E2E_SECRET: SECRET_A });
    const json = JSON.stringify(jobs);
    expect(json).toContain(PLAIN);
    expect(json).toContain('"secretKeyRef"');
    expect(json).not.toContain(SECRET_A);
    await acts.deleteJob(ctx);
  });

  it('an empty project gives the same Secret and no extra env as before', async () => {
    const runId = await seedRun('x');
    const ctx = await ctxFor(runId);
    const acts = createRunActivities(deps({ kube: capturing() }));
    await acts.createRunSecretAndJob(ctx);
    expect(await kube.readSecret(`run-${runId}`)).toEqual({
      REPO_CLONE_URL: 'https://fake.invalid/dev/demo.git',
      'workspace-token': 'fake-workspace-token',
      CLAUDE_CODE_OAUTH_TOKEN: CRED,
    });
    const refs = JSON.stringify(jobs).match(/"key":"[^"]+"/g) ?? [];
    expect(new Set(refs)).toEqual(
      new Set(['"key":"CLAUDE_CODE_OAUTH_TOKEN"', '"key":"REPO_CLONE_URL"', '"key":"workspace-token"']),
    );
    await acts.deleteJob(ctx);
  });

  it('keeps leading and trailing spaces in values verbatim', async () => {
    await setEntry('E2E_SPACED', 'secret', SECRET_B);
    await setEntry('E2E_SPACED_PLAIN', 'plain', '  padded  ');
    const runId = await seedRun('x');
    const ctx = await ctxFor(runId);
    const acts = createRunActivities(deps());
    await acts.createRunSecretAndJob(ctx);
    expect((await kube.readSecret(`run-${runId}`))?.E2E_SPACED).toBe(SECRET_B);
    expect(await env(runId)).toMatchObject({ E2E_SPACED: SECRET_B, E2E_SPACED_PLAIN: '  padded  ' });
    await acts.deleteJob(ctx);
  });

  it('a retry after a later save re-reads current values, with one Secret and one Job', async () => {
    await setEntry('E2E_PLAIN', 'plain', 'old-plain');
    await setEntry('E2E_SECRET', 'secret', 'old-secret-value');
    const runId = await seedRun('x');
    const ctx = await ctxFor(runId);
    const failing = wrapKube({
      ensureJob: async () => {
        throw new Error('500 etcd unavailable');
      },
    });
    await createRunActivities(deps({ kube: failing }))
      .createRunSecretAndJob(ctx)
      .catch(() => undefined);
    await setEntry('E2E_PLAIN', 'plain', 'new-plain');
    await setEntry('E2E_SECRET', 'secret', 'new-secret-value');
    const acts = createRunActivities(deps());
    await acts.createRunSecretAndJob(ctx);
    expect(await env(runId)).toMatchObject({ E2E_PLAIN: 'new-plain', E2E_SECRET: 'new-secret-value' });
    expect((await kube.processIds()).filter((p) => p.jobName === `run-${runId}`)).toHaveLength(1);
    await acts.deleteJob(ctx);
  });

  it('a retry that finds the run Secret from a failed attempt keeps an existing secret value and adds a key saved meanwhile', async () => {
    await setEntry('E2E_SECRET', 'secret', 'old-secret-value');
    const runId = await seedRun('x');
    const ctx = await ctxFor(runId);
    const failing = wrapKube({
      ensureVolumeClaim: async () => {
        throw new Error('500 pvc unavailable');
      },
    });
    await createRunActivities(deps({ kube: failing }))
      .createRunSecretAndJob(ctx)
      .catch(() => undefined);
    expect(await kube.readSecret(`run-${runId}`)).not.toBeNull();
    await setEntry('E2E_SECRET', 'secret', 'new-secret-value');
    await setEntry('E2E_LATE', 'secret', 'late-secret-value');
    const acts = createRunActivities(deps());
    await acts.createRunSecretAndJob(ctx);
    // The first value stays (a surviving pod may already hold it, and redaction is built from the Secret).
    expect(await kube.readSecret(`run-${runId}`)).toMatchObject({
      E2E_SECRET: 'old-secret-value',
      E2E_LATE: 'late-secret-value',
    });
    expect(await env(runId)).toMatchObject({ E2E_SECRET: 'old-secret-value', E2E_LATE: 'late-secret-value' });
    await acts.deleteJob(ctx);
  });

  it('a save after the Job exists leaves the existing Job and Secret untouched', async () => {
    await setEntry('E2E_PLAIN', 'plain', 'first-plain');
    await setEntry('E2E_SECRET', 'secret', 'first-secret-value');
    const runId = await seedRun('x');
    const ctx = await ctxFor(runId);
    const acts = createRunActivities(deps());
    await acts.createRunSecretAndJob(ctx);
    await setEntry('E2E_PLAIN', 'plain', 'second-plain');
    await setEntry('E2E_SECRET', 'secret', 'second-secret-value');
    expect(await env(runId)).toMatchObject({ E2E_PLAIN: 'first-plain', E2E_SECRET: 'first-secret-value' });
    expect((await kube.readSecret(`run-${runId}`))?.E2E_SECRET).toBe('first-secret-value');
    await acts.deleteJob(ctx);
  });

  it('a resume builds the Job from fresh rows and Secrets', async () => {
    await setEntry('E2E_PLAIN', 'plain', 'before-plain');
    await setEntry('E2E_SECRET', 'secret', 'before-secret-value');
    const runId = await seedRun('x');
    const ctx = await ctxFor(runId);
    const acts = createRunActivities(deps());
    await acts.createRunSecretAndJob(ctx);
    await acts.deleteJob(ctx);
    await setEntry('E2E_PLAIN', 'plain', 'after-plain');
    await setEntry('E2E_SECRET', 'secret', 'after-secret-value');
    await setEntry('E2E_ADDED', 'plain', 'added');
    await acts.createRunSecretAndJob(ctx, { resume: true });
    expect(await env(runId)).toMatchObject({
      E2E_PLAIN: 'after-plain',
      E2E_SECRET: 'after-secret-value',
      E2E_ADDED: 'added',
    });
    expect((await kube.readSecret(`run-${runId}`))?.E2E_SECRET).toBe('after-secret-value');
    await acts.deleteJob(ctx);
  });

  it('a Job-create failure deletes the run Secret again and leaks no value', async () => {
    await setEntry('E2E_PLAIN', 'plain', PLAIN);
    await setEntry('E2E_SECRET', 'secret', SECRET_A);
    const runId = await seedRun('x');
    const failing = wrapKube({
      ensureJob: async () => {
        throw new Error(`apply failed ${SECRET_A} ${PLAIN}`);
      },
    });
    const err = await createRunActivities(deps({ kube: failing }))
      .createRunSecretAndJob(await ctxFor(runId))
      .catch((e: unknown) => e);
    expect(err).toBeInstanceOf(ApplicationFailure);
    expect((err as Error).message).not.toContain(SECRET_A);
    expect(await kube.readSecret(`run-${runId}`)).toBeNull();
  });

  it('a project secret named like the agent credential env fails non-retryably, naming the variable only', async () => {
    await setEntry('CLAUDE_CODE_OAUTH_TOKEN', 'secret', SECRET_A);
    const runId = await seedRun('x');
    const err = await createRunActivities(deps())
      .createRunSecretAndJob(await ctxFor(runId))
      .catch((e: unknown) => e);
    expect(err).toBeInstanceOf(ApplicationFailure);
    expect((err as ApplicationFailure).nonRetryable).toBe(true);
    expect((err as Error).message).toContain('CLAUDE_CODE_OAUTH_TOKEN');
    expect((err as Error).message).not.toContain(SECRET_A);
    expect((err as Error).message).not.toContain(CRED);
    expect(await kube.readSecret(`run-${runId}`)).toBeNull();
    expect(await kube.getRunPod(`run-${runId}`)).toBeNull();
  });

  it('secrets named __proto__ and toString reach the run Secret and the Job, not a platform clash', async () => {
    await setEntry('__proto__', 'secret', SECRET_A);
    await setEntry('toString', 'secret', SECRET_B);
    const runId = await seedRun('x');
    const ctx = await ctxFor(runId);
    // Captured at the gateway call: the fake gateway's own Secret file schema is not what is under test.
    let data: Record<string, string> = {};
    const acts = createRunActivities(
      deps({
        kube: wrapKube({
          ensureSecret: async (n, d, l) => {
            data = d;
            return kube.ensureSecret(n, d, l);
          },
          ensureJob: async (j) => {
            jobs.push(j);
            return kube.ensureJob(j);
          },
        }),
      }),
    );
    await acts.createRunSecretAndJob(ctx);
    expect(Object.getOwnPropertyDescriptor(data, '__proto__')?.value).toBe(SECRET_A);
    expect(data.toString).toBe(SECRET_B);
    const refs = JSON.stringify(jobs).match(/"key":"[^"]+"/g) ?? [];
    expect(refs).toContain('"key":"__proto__"');
    expect(refs).toContain('"key":"toString"');
    await acts.deleteJob(ctx);
  });

  it('a plain entry named like a platform env fails non-retryably and leaves no Secret', async () => {
    await setEntry('PROMPT', 'plain', 'x');
    const runId = await seedRun('x');
    const err = await createRunActivities(deps())
      .createRunSecretAndJob(await ctxFor(runId))
      .catch((e: unknown) => e);
    expect(err).toBeInstanceOf(ApplicationFailure);
    expect((err as ApplicationFailure).nonRetryable).toBe(true);
    expect((err as Error).message).toContain('PROMPT');
    expect(await kube.readSecret(`run-${runId}`)).toBeNull();
  });

  it('a printed secret value is *** in the prompt, failure reason, finish comment, scrollback and events', async () => {
    const value = 'E2E-printed-secret-value-777';
    await setEntry('E2E_SECRET', 'secret', value);
    const runId = await seedRun(`echo ${value}`);
    const ctx = await ctxFor(runId);
    const acts = createRunActivities(deps());
    await acts.createRunSecretAndJob(ctx);
    // The value is injected into the log stream through the wrapped `streamLogs`, so the test controls exactly when it is printed.
    const printing = wrapKube({
      async *streamLogs(n, s, c) {
        yield `printed: ${value}`;
        yield* kube.streamLogs(n, s, c);
      },
    });
    const f = follow(ctx, deps({ kube: printing }));
    await until(async () => (await load(runId)).run?.status === 'idle');
    await acts.endSession(ctx);
    const result = await f.promise;
    expect(result.scrollbackTail).toContain('***');
    expect(result.scrollbackTail).not.toContain(value);
    const posted = (await store.listPosted()).length;
    await acts.postComment(ctx, 'finish', {
      status: 'failed',
      failureReason: 'exit 3',
      scrollbackTail: result.scrollbackTail,
    });
    const comment = JSON.stringify((await store.listPosted()).slice(posted));
    expect(comment).toContain('***');
    expect(comment).not.toContain(value);
    const { run, events } = await load(runId);
    expect(run?.finalPrompt).toContain('***');
    expect(JSON.stringify(run?.finalPrompt)).not.toContain(value);
    expect(JSON.stringify(events)).not.toContain(value);
    const transcript = await withOrg(db, ORG, (tx) =>
      tx.select().from(runTranscriptEntries).where(eq(runTranscriptEntries.runId, runId)),
    );
    expect(JSON.stringify(transcript)).not.toContain(value);
    await acts.deleteJob(ctx);
  });

  it('no secret value in the run context, the activity result or the Job JSON', async () => {
    await setEntry('E2E_SECRET', 'secret', SECRET_A);
    const runId = await seedRun('x');
    const ctx = await ctxFor(runId);
    expect(JSON.stringify(ctx)).not.toContain(SECRET_A);
    const acts = createRunActivities(deps({ kube: capturing() }));
    const result = await acts.createRunSecretAndJob(ctx);
    expect(JSON.stringify(result ?? null)).not.toContain(SECRET_A);
    expect(JSON.stringify(jobs)).not.toContain(SECRET_A);
    await acts.deleteJob(ctx);
  });

  it('a secret whose store value is missing fails non-retryably naming the variable only', async () => {
    await setEntry('E2E_SECRET', 'secret', SECRET_A);
    await secrets.delete(projectEnvSecretName(ORG, rowIds.get('E2E_SECRET') ?? ''));
    const runId = await seedRun('x');
    const err = await createRunActivities(deps())
      .createRunSecretAndJob(await ctxFor(runId))
      .catch((e: unknown) => e);
    expect(err).toBeInstanceOf(ApplicationFailure);
    expect((err as ApplicationFailure).nonRetryable).toBe(true);
    expect((err as Error).message).toContain('E2E_SECRET');
    expect(await kube.readSecret(`run-${runId}`)).toBeNull();
  });
});

describe('createRunSecretAndJob secret modes', () => {
  const EXPOSED = 'exposed-secret-value-1111';
  const SETUP = 'setup-only-secret-value-2222';
  const jobs: V1Job[] = [];
  const capturing = () =>
    wrapKube({
      ensureJob: async (j) => {
        jobs.push(j);
        return kube.ensureJob(j);
      },
    });
  const rowIds: string[] = [];
  const runnerIds: string[] = [];

  async function addSecret(
    name: string,
    value: string,
    mode: 'gateway' | 'setup_only' | 'exposed',
    runnerId: string | null = null,
  ): Promise<void> {
    const id = await asOwner(async (c) => {
      const r = await c.query<{ id: string }>(
        `insert into project_env_vars (org_id, project_id, runner_id, name, kind, size_bytes, updated_by, mode, gateway)
         values ($1, $2, $3, $4, 'secret', 10, 'tester', $5, $6) returning id`,
        [ORG, projectId, runnerId, name, mode, mode === 'gateway' ? JSON.stringify(GATEWAY_SPEC) : null],
      );
      return r.rows[0]?.id ?? '';
    });
    rowIds.push(id);
    await secrets.put(projectEnvSecretName(ORG, id), { value });
  }
  const setPolicy = (policy: 'allowed' | 'owner_only' | 'forbidden') =>
    asOwner((c) =>
      c.query(
        `insert into org_secret_policies (org_id, exposed_secrets) values ($1, $2)
         on conflict (org_id) do update set exposed_secrets = excluded.exposed_secrets`,
        [ORG, policy],
      ),
    );
  const saveScript = (body: string) =>
    asOwner((c) =>
      c.query(
        `insert into setup_script_versions (org_id, project_id, version, body, created_by)
         values ($1, $2, 1, $3, 'tester')`,
        [ORG, projectId, body],
      ),
    );
  async function seedRunner(name: string): Promise<string> {
    const id = await asOwner(async (c) => {
      const r = await c.query<{ id: string }>(
        `insert into runners (org_id, project_id, name, is_default) values ($1, $2, $3, false) returning id`,
        [ORG, projectId, name],
      );
      return r.rows[0]?.id ?? '';
    });
    runnerIds.push(id);
    return id;
  }
  const putRunOn = (runId: string, runnerId: string, name: string) =>
    asOwner((c) => c.query('update runs set runner_id = $2, runner_name = $3 where id = $1', [runId, runnerId, name]));
  const delivered = async (runId: string) =>
    (await asOwner((c) => c.query<{ d: unknown }>('select delivered_secrets as d from runs where id = $1', [runId])))
      .rows[0]?.d;
  const sorted = (d: unknown) =>
    [...(d as { name: string; mode: string }[])].sort((a, b) => a.name.localeCompare(b.name));
  const envNames = (c: { env?: { name: string }[] } | undefined) => (c?.env ?? []).map((e) => e.name);

  afterEach(async () => {
    await asOwner(async (c) => {
      await c.query('delete from project_env_vars where project_id = $1', [projectId]);
      await c.query('delete from setup_script_versions where project_id = $1', [projectId]);
      await c.query('delete from org_secret_policies where org_id = $1', [ORG]);
      await c.query('update runs set runner_id = null where project_id = $1', [projectId]);
      await c.query('delete from runners where project_id = $1', [projectId]);
    });
    for (const id of rowIds) await secrets.delete(projectEnvSecretName(ORG, id));
    rowIds.length = 0;
    runnerIds.length = 0;
    jobs.length = 0;
  });

  it('an Exposed secret is agent env; a Setup only secret is a Secret key read by the setup container only', async () => {
    await saveScript('echo "$E2E_SETUP"');
    await addSecret('E2E_EXPOSED', EXPOSED, 'exposed');
    await addSecret('E2E_SETUP', SETUP, 'setup_only');
    const runId = await seedRun('x');
    const ctx = await ctxFor(runId);
    const acts = createRunActivities(deps({ kube: capturing() }));
    await acts.createRunSecretAndJob(ctx);
    expect(await kube.readSecret(`run-${runId}`)).toMatchObject({
      E2E_EXPOSED: EXPOSED,
      [setupOnlyKey('E2E_SETUP')]: SETUP,
    });
    const pod = jobs[0]?.spec?.template.spec;
    expect(envNames(pod?.containers[0])).toContain('E2E_EXPOSED');
    expect(envNames(pod?.containers[0])).not.toContain('E2E_SETUP');
    expect(envNames(pod?.initContainers?.[0])).toContain('E2E_SETUP');
    expect(await kube.podEnv(`run-${runId}`)).not.toHaveProperty('E2E_SETUP');
    expect(JSON.stringify(jobs)).not.toContain(SETUP);
    await acts.deleteJob(ctx);
  });

  it('a Setup only secret goes nowhere when the runner has no setup script', async () => {
    await addSecret('E2E_SETUP', SETUP, 'setup_only');
    const runId = await seedRun('x');
    const ctx = await ctxFor(runId);
    const acts = createRunActivities(deps({ kube: capturing() }));
    await acts.createRunSecretAndJob(ctx);
    expect(JSON.stringify(await kube.readSecret(`run-${runId}`))).not.toContain(SETUP);
    expect(JSON.stringify(jobs)).not.toContain('E2E_SETUP');
    expect(await delivered(runId)).toEqual([]);
    await acts.deleteJob(ctx);
  });

  it('records the delivered names and modes, never values, and unions them across a resume', async () => {
    await saveScript('echo hi');
    await addSecret('E2E_EXPOSED', EXPOSED, 'exposed');
    await addSecret('E2E_SETUP', SETUP, 'setup_only');
    const runId = await seedRun('x');
    const ctx = await ctxFor(runId);
    const acts = createRunActivities(deps());
    await acts.createRunSecretAndJob(ctx);
    expect(sorted(await delivered(runId))).toEqual([
      { name: 'E2E_EXPOSED', mode: 'exposed' },
      { name: 'E2E_SETUP', mode: 'setup_only' },
    ]);
    // A resume has no setup container: the Setup only secret is not delivered again, and the record keeps it.
    await addSecret('E2E_LATE', 'late-secret-value-3333', 'exposed');
    await acts.deleteJob(ctx);
    await acts.createRunSecretAndJob(ctx, { resume: true });
    expect(sorted(await delivered(runId))).toEqual([
      { name: 'E2E_EXPOSED', mode: 'exposed' },
      { name: 'E2E_LATE', mode: 'exposed' },
      { name: 'E2E_SETUP', mode: 'setup_only' },
    ]);
    expect(JSON.stringify(await delivered(runId))).not.toMatch(/secret-value/);
    await acts.deleteJob(ctx);
  });

  it('a resume keeps the Setup only value in the run Secret for redaction, referenced by no container', async () => {
    await saveScript('echo hi');
    await addSecret('E2E_SETUP', SETUP, 'setup_only');
    const runId = await seedRun('x');
    const ctx = await ctxFor(runId);
    const acts = createRunActivities(deps({ kube: capturing() }));
    await acts.createRunSecretAndJob(ctx);
    await acts.deleteJob(ctx);
    jobs.length = 0;
    await acts.createRunSecretAndJob(ctx, { resume: true });
    // What the setup script wrote to the volume can still hold the value; the redaction list is read from this Secret.
    expect(await kube.readSecret(`run-${runId}`)).toMatchObject({ [setupOnlyKey('E2E_SETUP')]: SETUP });
    expect(JSON.stringify(jobs)).not.toContain('E2E_SETUP');
    await acts.deleteJob(ctx);
  });

  it('Forbidden with an Exposed secret fails before any Secret, grant or Job, naming the variable only', async () => {
    await addSecret('E2E_EXPOSED', EXPOSED, 'exposed');
    await setPolicy('forbidden');
    const runId = await seedRun('x');
    const ctx = await ctxFor(runId);
    const err = await createRunActivities(deps({ kube: capturing() }))
      .createRunSecretAndJob(ctx)
      .catch((e: unknown) => e);
    expect(err).toBeInstanceOf(ApplicationFailure);
    expect((err as ApplicationFailure).nonRetryable).toBe(true);
    expect((err as Error).message).toBe('Exposed secrets are turned off for this organization: E2E_EXPOSED');
    expect(jobs).toHaveLength(0);
    expect(await kube.readSecret(`run-${runId}`)).toBeNull();
    expect(await delivered(runId)).toBeNull();
  });

  it('Forbidden refuses a run on a duplicated runner that kept its Exposed secret (BR-41)', async () => {
    const runnerId = await seedRunner('Copy of Large');
    await addSecret('E2E_COPY', EXPOSED, 'exposed', runnerId);
    await setPolicy('forbidden');
    const runId = await seedRun('x');
    await putRunOn(runId, runnerId, 'Copy of Large');
    const err = await createRunActivities(deps({ kube: capturing() }))
      .createRunSecretAndJob(await ctxFor(runId))
      .catch((e: unknown) => e);
    expect((err as Error).message).toBe('Exposed secrets are turned off for this organization: E2E_COPY');
    expect((err as ApplicationFailure).nonRetryable).toBe(true);
    expect(jobs).toHaveLength(0);
  });

  it('Forbidden also refuses a resume: the attempt fails and no Job is made', async () => {
    await addSecret('E2E_EXPOSED', EXPOSED, 'exposed');
    const runId = await seedRun('x', 'paused');
    const ctx = await ctxFor(runId);
    await setPolicy('forbidden');
    const err = await createRunActivities(deps({ kube: capturing() }))
      .createRunSecretAndJob(ctx, { resume: true })
      .catch((e: unknown) => e);
    expect((err as ApplicationFailure).nonRetryable).toBe(true);
    expect((err as Error).message).toContain('E2E_EXPOSED');
    expect(jobs).toHaveLength(0);
  });

  it('Forbidden does not refuse a runner whose secrets are all Setup only', async () => {
    await addSecret('E2E_SETUP', SETUP, 'setup_only');
    await setPolicy('forbidden');
    const runId = await seedRun('x');
    const ctx = await ctxFor(runId);
    const acts = createRunActivities(deps());
    await acts.createRunSecretAndJob(ctx);
    expect(await kube.readSecret(`run-${runId}`)).not.toBeNull();
    await acts.deleteJob(ctx);
  });

  it('Owner only with an Exposed secret still starts the run (BR-37)', async () => {
    await addSecret('E2E_EXPOSED', EXPOSED, 'exposed');
    await setPolicy('owner_only');
    const runId = await seedRun('x');
    const ctx = await ctxFor(runId);
    const acts = createRunActivities(deps());
    await acts.createRunSecretAndJob(ctx);
    expect(await kube.podEnv(`run-${runId}`)).toMatchObject({ E2E_EXPOSED: EXPOSED });
    await acts.deleteJob(ctx);
  });

  it('a Gateway secret with the broker off fails closed naming the variable, with no Secret or Job', async () => {
    await addSecret('E2E_GW', 'gateway-secret-value-4444', 'gateway');
    const runId = await seedRun('x');
    const err = await createRunActivities(deps({ kube: capturing() }))
      .createRunSecretAndJob(await ctxFor(runId))
      .catch((e: unknown) => e);
    expect((err as ApplicationFailure).nonRetryable).toBe(true);
    expect((err as Error).message).toContain('E2E_GW');
    expect((err as Error).message).not.toContain('gateway-secret-value-4444');
    expect(jobs).toHaveLength(0);
    expect(await kube.readSecret(`run-${runId}`)).toBeNull();
  });
});

describe('createRunSecretAndJob cleanup', () => {
  it('deletes the Secret again when creating the Job fails', async () => {
    const runId = await seedRun('x');
    const ctx = await ctxFor(runId);
    const failing = wrapKube({
      ensureJob: async () => {
        throw new Error('500 etcd unavailable');
      },
    });
    const err = await createRunActivities(deps({ kube: failing }))
      .createRunSecretAndJob(ctx)
      .catch((e: unknown) => e);
    expect(err).toBeInstanceOf(ApplicationFailure);
    expect((err as ApplicationFailure).nonRetryable).toBe(false);
    expect(await kube.readSecret(`run-${runId}`)).toBeNull();
  });
});

describe('redaction fails closed', () => {
  it('a transient readSecret error fails followPodLogs retryably and persists nothing', async () => {
    const runId = await seedRun(`echo ${CRED}`);
    const ctx = await ctxFor(runId);
    const acts = createRunActivities(deps());
    await acts.createRunSecretAndJob(ctx);
    await until(async () => (await kube.getRunPod(`run-${runId}`))?.phase === 'Running');
    const broken = wrapKube({
      readSecret: async () => {
        throw new Error('connect ETIMEDOUT');
      },
    });
    const err = await follow(ctx, deps({ kube: broken })).promise.catch((e: unknown) => e);
    expect(err).toBeInstanceOf(ApplicationFailure);
    expect((err as ApplicationFailure).nonRetryable).toBe(false);
    const { run, events } = await load(runId);
    expect(run?.status).toBe('starting');
    expect(events).toEqual([]);
    await acts.deleteJob(ctx);
  });

  it('a credential store error fails postComment retryably and posts nothing', async () => {
    const runId = await seedRun('x');
    const ctx = await ctxFor(runId);
    const before = (await store.listPosted()).length;
    const broken = new MemorySecretStore();
    broken.get = async () => {
      throw new Error('store unavailable');
    };
    const err = await createRunActivities(deps({ secrets: broken }))
      .postComment(ctx, 'finish', { status: 'failed', scrollbackTail: CRED })
      .catch((e: unknown) => e);
    expect(err).toBeInstanceOf(Error);
    expect((await store.listPosted()).length).toBe(before);
  });
});

describe('activity errors are redacted', () => {
  // A store whose read error quotes the stored value (like a JSON SyntaxError over a corrupt file).
  const LEAK = 'stored-credential-value-0123456789abcdef';
  const leaky = (): MemorySecretStore => {
    const s = new MemorySecretStore();
    s.get = async () => {
      throw new SyntaxError(
        `Unexpected end of JSON input: {"type":"api_key","value":"${LEAK} sk-ant-api03-abcdefghijklmn`,
      );
    };
    return s;
  };
  const check = (err: unknown): void => {
    expect(err).toBeInstanceOf(ApplicationFailure);
    const e = err as ApplicationFailure;
    expect(e.message).not.toContain(LEAK.slice(0, 16));
    expect(e.message).not.toContain('sk-ant-api03');
    expect(e.cause).toBeUndefined();
    expect(e.message.length).toBeLessThan(400);
  };

  it('a store read error in createRunSecretAndJob and postComment reaches Temporal only as a fixed or redacted message', async () => {
    const runId = await seedRun('x');
    const ctx = await ctxFor(runId);
    const acts = createRunActivities(deps({ secrets: leaky() }));
    check(await acts.createRunSecretAndJob(ctx).catch((e: unknown) => e));
    check(await acts.postComment(ctx, 'finish', { status: 'failed' }).catch((e: unknown) => e));
    const followErr = await follow(ctx, deps({ secrets: leaky() })).promise.catch((e: unknown) => e);
    check(followErr);
  });

  it('a corrupt credential file in the file store leaks nothing into the activity error', async () => {
    const runId = await seedRun('x');
    const ctx = await ctxFor(runId);
    const fileDir = join(dir, 'corrupt-secrets');
    await mkdir(fileDir, { recursive: true });
    await writeFile(join(fileDir, `org-${ORG}-agent-${AGENT}.json`), `{"type":"api_key","value":"${LEAK}`);
    const err = await createRunActivities(deps({ secrets: new FileSecretStore(fileDir) }))
      .createRunSecretAndJob(ctx)
      .catch((e: unknown) => e);
    check(err);
    expect((err as Error).message).toContain('credential store read failed');
  });
});

// The fake pod's log up to the agent starting, as lifecycle kinds (one log line each); the first turn finishes next.
const PRELUDE_KINDS = ['checkout', 'plugins_begin', 'plugins_end', 'setup_skipped', 'session_started'];
// The pod also logs the launch line, `git identity <name> <email>` and the first transcript line (the prompt): plain text lines, so they count as log lines but store no event.
const PRELUDE_TEXT_LINES = 3;
// The fake pod's first turn logs `state working`, the reply's transcript line, then `state needs_input`; the `needs_input` line is the first turn's end and the first replayable boundary. (The line before it is only the reply's transcript line: the run is still `running` there.)
const FIRST_TURN_LINE = PRELUDE_KINDS.length + PRELUDE_TEXT_LINES + 3;

describe('followPodLogs', () => {
  it('redacts the current and an earlier workspace token after a refresh (pattern covers the old one)', async () => {
    const old = 'ghs_rotated1ABCDEFGHIJKLMNOPQRST';
    const current = 'ghs_rotated2ABCDEFGHIJKLMNOPQRST';
    const runId = await seedRun(`echo ${old} then ${current}`);
    const ctx = await ctxFor(runId);
    const { host } = rotatingHost();
    const acts = createRunActivities(deps({ host }));
    await acts.createRunSecretAndJob(ctx);
    await acts.refreshWorkspaceToken(ctx);
    expect((await kube.readSecret(`run-${runId}`))?.['workspace-token']).toBe(current);
    const f = follow(ctx, deps({ host }));
    await until(async () => (await load(runId)).run?.status === 'idle');
    await acts.endSession(ctx);
    const result = await f.promise;
    expect(result.scrollbackTail).not.toContain('ghs_rotated');
    const { events } = await load(runId);
    expect(JSON.stringify(events)).not.toContain('ghs_rotated');
    expect(JSON.stringify(events)).toContain('***');
    await acts.deleteJob(ctx);
  });

  it('writes running then idle, signals agentState needs_input, stores one redacted scrollback, returns the exit code', async () => {
    const runId = await seedRun(`echo ${CRED} please`);
    const ctx = await ctxFor(runId);
    const acts = createRunActivities(deps());
    await acts.createRunSecretAndJob(ctx);
    const f = follow(ctx, deps());
    await until(async () => (await load(runId)).run?.status === 'idle');
    await until(async () =>
      signals.some((s) => s.runId === runId && s.signal === 'agentState' && s.arg === 'needs_input'),
    );
    await acts.endSession(ctx);
    const result = await f.promise;
    expect(result.exitCode).toBe(0);
    expect(result.scrollbackTail).toContain('***');
    expect(result.scrollbackTail).not.toContain(CRED);

    const { events } = await load(runId);
    expect(await statuses(runId)).toEqual(['running', 'idle']);
    const lifecycle = events.filter((e) => e.type === 'lifecycle').map((e) => e.payload.kind);
    // The runner's end line (the fake pod logs it after `agentdesk-end`) is the last lifecycle event.
    expect(lifecycle).toEqual([...PRELUDE_KINDS, 'agent_state', 'agent_state', 'session_ended']);
    const scrollback = events.filter((e) => e.type === 'scrollback');
    expect(scrollback).toHaveLength(1);
    const text = String(scrollback[0]?.payload.text);
    expect(text).toContain('Fake Claude Code');
    expect(text).toContain('***');
    expect(JSON.stringify(events)).not.toContain(CRED);
    expect(f.beats.length).toBeGreaterThan(0);
    await acts.ensureJobGone(ctx);
    expect(await kube.readSecret(`run-${runId}`)).toBeNull();
    expect((await kube.getRunPod(`run-${runId}`))?.phase).toBe('Succeeded'); // a finished Job is kept (TTL)
    await acts.deleteJob(ctx);
  });

  it('endSession records session_ending_at before ending the session and keeps the first moment on a repeat', async () => {
    const runId = await seedRun('end me');
    const ctx = await ctxFor(runId);
    const first = new Date('2026-04-01T10:00:00.000Z');
    const acts = createRunActivities(deps({ clock: { now: () => first } }));
    await acts.createRunSecretAndJob(ctx);
    const f = follow(ctx, deps());
    await until(async () => (await load(runId)).run?.status === 'idle');
    expect((await load(runId)).run?.sessionEndingAt).toBeNull();
    await acts.endSession(ctx);
    expect((await load(runId)).run?.sessionEndingAt?.toISOString()).toBe(first.toISOString());
    await createRunActivities(deps({ clock: { now: () => new Date('2026-04-01T10:05:00.000Z') } })).endSession(ctx);
    expect((await load(runId)).run?.sessionEndingAt?.toISOString()).toBe(first.toISOString());
    await f.promise;
    await acts.deleteJob(ctx);
  });

  it('Review Focus 3: resumed after cancel at the first turn line, no duplicate rows and no running after idle', async () => {
    const runId = await seedRun('resume me');
    const ctx = await ctxFor(runId);
    const acts = createRunActivities(deps());
    await acts.createRunSecretAndJob(ctx);

    const first = follow(ctx, deps());
    await until(async () => first.beats.some((b) => lastLineOf(b) >= FIRST_TURN_LINE));
    first.env.cancel();
    await expect(first.promise).rejects.toBeInstanceOf(CancelledFailure);
    expect((await load(runId)).run?.status).toBe('idle');

    // The worker restarted: the retry gets the last heartbeat's details.
    const second = follow(ctx, deps(), { lastLine: FIRST_TURN_LINE });
    await sleep(300);
    // Another turn (the user typed in the terminal).
    const attach = await kube.exec(`run-${runId}`, ['tmux', 'attach', '-t', 'agent'], { tty: true });
    attach.write(new TextEncoder().encode('again\r'));
    // The prelude, then two agent_state rows per turn.
    await until(
      async () =>
        (await load(runId)).events.filter((e) => e.type === 'lifecycle').length >= PRELUDE_KINDS.length + 4 &&
        second.beats.length,
    );
    attach.close();
    await acts.endSession(ctx);
    expect((await second.promise).exitCode).toBe(0);

    // A retry that lost its heartbeat (details {lastLine: 0}) re-reads the whole log and changes nothing.
    const third = follow(ctx, deps(), { lastLine: 0 });
    expect((await third.promise).exitCode).toBe(0);

    const { events } = await load(runId);
    const lifecycle = events.filter((e) => e.type === 'lifecycle');
    const lines = lifecycle.map((e) => e.payload.line);
    expect(new Set(lines).size).toBe(lines.length);
    expect(lifecycle.map((e) => e.payload.kind)).toEqual([
      ...PRELUDE_KINDS,
      'agent_state',
      'agent_state',
      'agent_state',
      'agent_state',
      'session_ended',
    ]);
    // The agent's own `working` lines (not terminal input) signal agentState working once each (first turn, then the
    // typed one), even across the replaying retry.
    expect(signals.filter((s) => s.runId === runId && s.signal === 'agentState' && s.arg === 'working')).toHaveLength(
      2,
    );
    expect(events.filter((e) => e.type === 'scrollback')).toHaveLength(1);
    // The typed turn's `working` line resumes the run, its end line idles it again; the replays change nothing.
    expect(await statuses(runId)).toEqual(['running', 'idle', 'running', 'idle']);
    await acts.deleteJob(ctx);
  });

  describe('agent state lines', () => {
    const b64 = (t: string) => Buffer.from(t, 'utf8').toString('base64');
    const rewrite = (map: (line: string) => string) =>
      wrapKube({
        async *streamLogs(n, s, c) {
          for await (const line of kube.streamLogs(n, s, c)) yield map(line);
        },
      });
    const agentSignals = (runId: string) => signals.filter((s) => s.runId === runId && s.signal === 'agentState');

    it('done line writes done with a redacted note and signals agentState done', async () => {
      const runId = await seedRun('finish --fake-done');
      const ctx = await ctxFor(runId);
      const leaky = rewrite((l) =>
        l.startsWith('agentdesk: state done ') ? `agentdesk: state done declared ${b64(`all done ${CRED}`)}` : l,
      );
      const acts = createRunActivities(deps({ kube: leaky }));
      await acts.createRunSecretAndJob(ctx);
      const f = follow(ctx, deps({ kube: leaky }));
      await until(async () => (await load(runId)).run?.status === 'done');
      await until(async () => agentSignals(runId).some((s) => s.arg === 'done'));
      await acts.endSession(ctx);
      await f.promise;

      const { run, events } = await load(runId);
      expect(run?.agentNote).toContain('all done');
      expect(run?.agentNote).not.toContain(CRED);
      expect(JSON.stringify(events)).not.toContain(CRED);
      const stored = events.filter((e) => e.type === 'lifecycle' && e.payload.kind === 'agent_state');
      expect(stored.map((e) => e.payload.state)).toEqual(['working', 'done']);
      expect(stored[1]?.payload).toMatchObject({ state: 'done', source: 'declared', waitingOn: null });
      expect(JSON.stringify(stored)).not.toContain('all done');
      expect(await statuses(runId)).toEqual(['running', 'done']);
      await acts.deleteJob(ctx);
    });

    it('a secret straddling the 500-char note cap never leaves a prefix in the stored note', async () => {
      const runId = await seedRun('finish --fake-done');
      const ctx = await ctxFor(runId);
      // The credential starts 10 chars before the cap, so truncating first would cut it mid-value.
      const note = `${'x'.repeat(490)}${CRED} tail`;
      const leaky = rewrite((l) =>
        l.startsWith('agentdesk: state done ') ? `agentdesk: state done declared ${b64(note)}` : l,
      );
      const acts = createRunActivities(deps({ kube: leaky }));
      await acts.createRunSecretAndJob(ctx);
      const f = follow(ctx, deps({ kube: leaky }));
      await until(async () => (await load(runId)).run?.status === 'done');
      await acts.endSession(ctx);
      await f.promise;

      const { run, events } = await load(runId);
      expect(run?.agentNote?.length).toBeLessThanOrEqual(500);
      for (const prefix of [CRED, CRED.slice(0, 10), CRED.slice(0, 3)]) expect(run?.agentNote).not.toContain(prefix);
      for (const prefix of [CRED, CRED.slice(0, 10)]) expect(JSON.stringify(events)).not.toContain(prefix);
      await acts.deleteJob(ctx);
    });

    it('waiting line writes running with waitingOn background', async () => {
      const runId = await seedRun('build --fake-background');
      const ctx = await ctxFor(runId);
      const acts = createRunActivities(deps());
      await acts.createRunSecretAndJob(ctx);
      const f = follow(ctx, deps());
      await until(async () => (await load(runId)).run?.status === 'idle');
      await acts.endSession(ctx);
      await f.promise;
      const status = (await load(runId)).events.filter((e) => e.type === 'status');
      expect(status.map((e) => [e.payload.status, e.payload.waitingOn])).toEqual([
        ['running', null],
        ['running', 'background'],
        ['running', null],
        ['idle', null],
      ]);
      await acts.deleteJob(ctx);
    });

    it('legacy turn finished still writes idle and signals', async () => {
      const runId = await seedRun('legacy');
      const ctx = await ctxFor(runId);
      const legacy = rewrite((l) =>
        l === 'agentdesk: state working'
          ? 'agentdesk: turn started'
          : l.startsWith('agentdesk: state needs_input ')
            ? 'agentdesk: turn finished'
            : l,
      );
      const acts = createRunActivities(deps({ kube: legacy }));
      await acts.createRunSecretAndJob(ctx);
      const f = follow(ctx, deps({ kube: legacy }));
      await until(async () => (await load(runId)).run?.status === 'idle');
      await until(async () => agentSignals(runId).some((s) => s.arg === 'needs_input'));
      await acts.endSession(ctx);
      await f.promise;
      expect(await statuses(runId)).toEqual(['running', 'idle']);
      await acts.deleteJob(ctx);
    });

    it('replayed done line does not re-signal after the run moved on', async () => {
      const runId = await seedRun('replay --fake-done');
      const ctx = await ctxFor(runId);
      const acts = createRunActivities(deps());
      await acts.createRunSecretAndJob(ctx);
      const first = follow(ctx, deps());
      await until(async () => agentSignals(runId).some((s) => s.arg === 'done'));
      await acts.endSession(ctx);
      await first.promise;
      expect(agentSignals(runId).filter((s) => s.arg === 'done')).toHaveLength(1);

      await asOwner((c) => c.query(`update runs set status = 'running' where id = $1`, [runId]));
      const replay = follow(ctx, deps(), { lastLine: 0 });
      await replay.promise;
      expect(agentSignals(runId).filter((s) => s.arg === 'done')).toHaveLength(1);
      expect((await load(runId)).run?.status).toBe('running');
      await acts.deleteJob(ctx);
    });
  });

  it('stays starting through plugin lines, running only from session started', async () => {
    const runId = await seedRun('plugins');
    const ctx = await ctxFor(runId);
    let release: () => void = () => undefined;
    const gate = new Promise<void>((r) => (release = r));
    const gated = wrapKube({
      async *streamLogs(n, s, c) {
        let held = false;
        for await (const line of kube.streamLogs(n, s, c)) {
          if (!held && line === 'agentdesk: session started') {
            held = true;
            // Output that merely looks like the marker is prefixed, so it parses as output.
            yield 'setup| agentdesk: session started';
            yield 'plugin| agentdesk: session started';
            yield 'agentdesk: plugin installed demo@acme';
            await gate;
          }
          yield line;
        }
      },
    });
    const acts = createRunActivities(deps({ kube: gated }));
    await acts.createRunSecretAndJob(ctx);
    const f = follow(ctx, deps({ kube: gated }));
    await until(async () =>
      (await load(runId)).events.some((e) => e.type === 'lifecycle' && e.payload.kind === 'plugin_installed'),
    );
    const mid = await load(runId);
    expect(mid.run?.status).toBe('starting');
    expect(await statuses(runId)).toEqual([]);
    expect(mid.events.filter((e) => e.type === 'lifecycle').map((e) => e.payload.kind)).toEqual([
      'checkout',
      'plugins_begin',
      'plugins_end',
      'setup_skipped',
      'setup_output',
      'plugin_output',
      'plugin_installed',
    ]);
    release();
    // Wait for the first turn to finish: ending the session earlier races the turn_finished line.
    await until(async () => (await load(runId)).run?.status === 'idle');
    await acts.endSession(ctx);
    await f.promise;
    expect(await statuses(runId)).toEqual(['running', 'idle']);
    await acts.deleteJob(ctx);
  });

  it('stores plugin markers as lifecycle events with pluginId and sha', async () => {
    const runId = await seedRun('markers');
    const ctx = await ctxFor(runId);
    const gated = wrapKube({
      async *streamLogs(n, s, c) {
        for await (const line of kube.streamLogs(n, s, c)) {
          if (line === 'agentdesk: plugins end') {
            yield 'plugin| noisy output';
            yield 'agentdesk: plugin installed demo@acme';
            yield 'agentdesk: plugin failed bad@acme';
          }
          yield line;
        }
      },
    });
    const acts = createRunActivities(deps({ kube: gated }));
    await acts.createRunSecretAndJob(ctx);
    const f = follow(ctx, deps({ kube: gated }));
    await until(async () => (await load(runId)).run?.status === 'idle');
    await acts.endSession(ctx);
    await f.promise;
    const lifecycle = (await load(runId)).events.filter((e) => e.type === 'lifecycle');
    expect(lifecycle.map((e) => e.payload.kind)).toEqual([
      'checkout',
      'plugins_begin',
      'plugin_output',
      'plugin_installed',
      'plugin_failed',
      'plugins_end',
      'setup_skipped',
      'session_started',
      'agent_state',
      'agent_state',
      'session_ended',
    ]);
    expect(lifecycle[0]?.payload.sha).toMatch(/^[0-9a-f]{40}$/);
    expect(lifecycle[2]?.payload).toMatchObject({ kind: 'plugin_output', text: 'noisy output', truncated: false });
    expect(lifecycle[3]?.payload).toMatchObject({
      kind: 'plugin_installed',
      pluginId: 'demo@acme',
      text: 'agentdesk: plugin installed demo@acme',
    });
    expect(lifecycle[4]?.payload.pluginId).toBe('bad@acme');
    await acts.deleteJob(ctx);
  });

  describe('setup phase', () => {
    const SETUP_FAIL_VERSION = 90;
    async function seedFailingSetupRun(): Promise<string> {
      await withOrg(db, ORG, (tx) =>
        tx.insert(setupScriptVersions).values({
          orgId: ORG,
          projectId,
          version: SETUP_FAIL_VERSION,
          body: 'npm ci # --fake-setup-fail',
          createdBy: 't',
        }),
      );
      return seedRun('setup fail');
    }
    afterEach(async () => {
      await asOwner((c) => c.query('delete from setup_script_versions where project_id = $1', [projectId]));
    });
    const lifecycleOf = async (runId: string) => (await load(runId)).events.filter((e) => e.type === 'lifecycle');
    /** A pod that has exited with `exitCode` after printing `lines`. */
    const exited = (lines: string[], exitCode: number, pause?: Promise<void>): KubeGateway =>
      wrapKube({
        readSecret: async () => null,
        getRunPod: async (name) => ({ name, phase: 'Failed', pendingSince: null, reason: null, exitCode }),
        streamLogs: async function* () {
          yield* lines;
          if (pause) await pause;
        },
      });

    it('setup failure returns failureStage setup; status stays starting; output stored redacted', async () => {
      const runId = await seedFailingSetupRun();
      const ctx = await ctxFor(runId);
      const acts = createRunActivities(deps());
      await acts.createRunSecretAndJob(ctx);
      await asOwner((c) => c.query('delete from setup_script_versions where project_id = $1', [projectId]));
      const injected = wrapKube({
        async *streamLogs(n, s, c) {
          for await (const line of kube.streamLogs(n, s, c)) {
            if (line === 'agentdesk: setup failed exit=1') {
              yield `setup| npm ERR! token ${CRED} rejected`;
              yield 'setup| second line';
            }
            yield line;
          }
        },
      });
      const r = await follow(ctx, deps({ kube: injected })).promise;
      expect(r).toMatchObject({ exitCode: 78, failureStage: 'setup', setupExitCode: 1 });
      const { run, events } = await load(runId);
      expect(run?.status).toBe('starting');
      expect(await statuses(runId)).toEqual([]);
      const lifecycle = events.filter((e) => e.type === 'lifecycle');
      // Claude Code with no Setup only secrets: plugins install in `setup`, after checkout and before the script.
      expect(lifecycle.map((e) => e.payload.kind)).toEqual([
        'checkout',
        'plugins_begin',
        'plugins_end',
        'setup_begin',
        'setup_output',
        'setup_failed',
      ]);
      const out = lifecycle[4]?.payload;
      expect(out?.text).toBe('npm ERR! token *** rejected\nsecond line');
      expect(out?.truncated).toBe(false);
      expect(JSON.stringify(events)).not.toContain(CRED);
      expect(lifecycle[5]?.payload).toMatchObject({ kind: 'setup_failed', exitCode: 1 });
      await acts.deleteJob(ctx);
    });

    it('a pod that exits during setup (setup_failed marker then exit) is a setup failure, buffered output flushed', async () => {
      const runId = await seedRun('x');
      const ctx = await ctxFor(runId);
      const r = await follow(
        ctx,
        deps({
          kube: exited(['agentdesk: setup begin', 'setup| boom', 'agentdesk: setup failed exit=2', 'setup| tail'], 78),
        }),
      ).promise;
      expect(r).toMatchObject({ exitCode: 78, failureStage: 'setup', setupExitCode: 2 });
      const lifecycle = await lifecycleOf(runId);
      expect(lifecycle.map((e) => e.payload.kind)).toEqual([
        'setup_begin',
        'setup_output',
        'setup_failed',
        'setup_output',
      ]);
      expect(lifecycle[2]?.payload.exitCode).toBe(2);
      expect(lifecycle[3]?.payload.text).toBe('tail');
    });

    it('a failed setup init container (agent never started) is a setup failure; the agent log is not asked for', async () => {
      const runId = await seedRun('x');
      const ctx = await ctxFor(runId);
      const asked: (string | undefined)[] = [];
      const initFailed = wrapKube({
        readSecret: async () => null,
        getRunPod: async (name) => ({
          name,
          phase: 'Failed',
          pendingSince: null,
          reason: 'Error',
          exitCode: 78,
          setup: 'started',
          agentNeverRan: true,
        }),
        streamLogs: async function* (_name, _signal, container) {
          asked.push(container);
          if (container !== 'setup') throw new Error('the agent container never started');
          yield* ['agentdesk: setup begin', 'setup| boom', 'agentdesk: setup failed exit=2'];
        },
      });
      const r = await follow(ctx, deps({ kube: initFailed })).promise;
      expect(r).toMatchObject({ exitCode: 78, failureStage: 'setup', setupExitCode: 2, agentStarted: false });
      expect(asked).toEqual(['setup']);
    });

    it('setup timed out then exit is a setup failure without an exit code', async () => {
      const runId = await seedRun('x');
      const ctx = await ctxFor(runId);
      const r = await follow(ctx, deps({ kube: exited(['agentdesk: setup begin', 'agentdesk: setup timed out'], 78) }))
        .promise;
      expect(r.failureStage).toBe('setup');
      expect(r.setupExitCode).toBeUndefined();
    });

    it('a pod killed before the agent started: no markers, exit 137 -> no setup stage, agentStarted false', async () => {
      const runId = await seedRun('x');
      const ctx = await ctxFor(runId);
      const r = await follow(ctx, deps({ kube: exited(['agentdesk: checkout ' + '0'.repeat(40)], 137) })).promise;
      expect(r.exitCode).toBe(137);
      expect(r.failureStage).toBeUndefined();
      expect(r.agentStarted).toBe(false);
    });

    it('exit 78 before the session started is a setup failure even without a marker', async () => {
      const runId = await seedRun('x');
      const ctx = await ctxFor(runId);
      const r = await follow(ctx, deps({ kube: exited(['agentdesk: plugins begin'], 78) })).promise;
      expect(r).toMatchObject({ exitCode: 78, failureStage: 'setup', setupExitCode: 78, agentStarted: false });
    });

    it('agentStarted is true once session_started is stored', async () => {
      const runId = await seedRun('x');
      const ctx = await ctxFor(runId);
      const r = await follow(ctx, deps({ kube: exited(['agentdesk: session started'], 137) })).promise;
      expect(r).toMatchObject({ exitCode: 137, agentStarted: true });
      expect(r.failureStage).toBeUndefined();
    });

    describe('session end marker and a vanished pod', () => {
      /** A pod that is there for the pod wait, then gone once the lines were printed (the gateway no longer finds it). */
      const vanished = (lines: string[]): KubeGateway => {
        let calls = 0;
        return wrapKube({
          readSecret: async () => null,
          getRunPod: async (name) =>
            ++calls === 1 ? { name, phase: 'Running', pendingSince: null, reason: null, exitCode: null } : null,
          streamLogs: async function* () {
            yield* lines;
          },
        });
      };

      /** A stored end event holds the line number (added by the store), the kind, the reason and the code: no log text. */
      const expectOnlyEndFields = (payloads: Record<string, unknown>[]): void => {
        for (const p of payloads) {
          expect(Object.keys(p).sort()).toEqual(['code', 'kind', 'line', 'reason']);
          expect(Object.values(p).some((v) => typeof v === 'string' && v.includes('agentdesk:'))).toBe(false);
        }
      };

      it('returns the reason from the last end line and stores only the reason and the code', async () => {
        const runId = await seedRun('x');
        const ctx = await ctxFor(runId);
        const lines = [
          'agentdesk: session started',
          'agentdesk: session ended reason=agent_exit code=1',
          'agentdesk: session ended reason=signal code=143',
        ];
        const r = await follow(ctx, deps({ kube: exited(lines, 143) })).promise;
        expect(r).toMatchObject({ exitCode: 143, agentStarted: true, endReason: 'signal' });
        expect(r.podLost).toBeUndefined();
        const ended = (await lifecycleOf(runId)).filter((e) => e.payload.kind === 'session_ended');
        expectOnlyEndFields(ended.map((e) => e.payload));
        expect(ended.map(({ payload: p }) => ({ kind: p.kind, reason: p.reason, code: p.code }))).toEqual([
          { kind: 'session_ended', reason: 'agent_exit', code: 1 },
          { kind: 'session_ended', reason: 'signal', code: 143 },
        ]);
      });

      it('reads the end line printed right after the final scrollback block (the runner order)', async () => {
        const runId = await seedRun('x');
        const ctx = await ctxFor(runId);
        const fake = 'agentdesk: session ended reason=signal code=9';
        const lines = [
          'agentdesk: session started',
          'agentdesk: final scrollback begin',
          'pane one',
          fake, // a pane line that looks like the end line, before the end marker
          'agentdesk: final scrollback end',
          'agentdesk: session ended reason=agent_exit code=0',
        ];
        const r = await follow(ctx, deps({ kube: exited(lines, 0) })).promise;
        expect(r).toMatchObject({ exitCode: 0, endReason: 'agent_exit' });
        const { events } = await load(runId);
        const ended = events.filter((e) => e.type === 'lifecycle' && e.payload.kind === 'session_ended');
        expectOnlyEndFields(ended.map((e) => e.payload));
        expect(ended.map(({ payload: p }) => ({ kind: p.kind, reason: p.reason, code: p.code }))).toEqual([
          { kind: 'session_ended', reason: 'agent_exit', code: 0 },
        ]);
        const scrollback = events.filter((e) => e.type === 'scrollback');
        expect(scrollback).toHaveLength(1);
        expect(String(scrollback[0]?.payload.text)).toBe(`pane one\n${fake}`);
      });

      it('podLost: the pod ended with no exit code (phase Unknown) after session started', async () => {
        const runId = await seedRun('x');
        const ctx = await ctxFor(runId);
        let calls = 0;
        const unknown = wrapKube({
          readSecret: async () => null,
          getRunPod: async (name) =>
            ++calls === 1
              ? { name, phase: 'Running', pendingSince: null, reason: null, exitCode: null }
              : { name, phase: 'Unknown', pendingSince: null, reason: 'NodeLost', exitCode: null },
          streamLogs: async function* () {
            yield 'agentdesk: session started';
          },
        });
        // A clock that jumps past the exit wait, so the pod that never reports an exit code is judged at once.
        let t = Date.now();
        const clock: Clock = { now: () => new Date((t += 30_000)) };
        const r = await follow(ctx, deps({ kube: unknown, clock })).promise;
        expect(r).toMatchObject({
          exitCode: -1,
          podLost: true,
          agentStarted: true,
          lostText: 'the run pod ended (Unknown) without an exit code: NodeLost',
        });
      });

      it('returns the pod kill reason when the pod was killed from outside, and none for a clean exit', async () => {
        const lines = ['agentdesk: session started'];
        const withReason = (reason: string | null, exitCode: number): KubeGateway =>
          wrapKube({
            readSecret: async () => null,
            getRunPod: async (name) => ({ name, phase: 'Failed', pendingSince: null, reason, exitCode }),
            streamLogs: async function* () {
              yield* lines;
            },
          });
        const killedCtx = await ctxFor(await seedRun('x'));
        const killed = await follow(killedCtx, deps({ kube: withReason('Killed', 137) })).promise;
        expect(killed).toMatchObject({ exitCode: 137, podReason: 'Killed' });
        const cleanCtx = await ctxFor(await seedRun('x'));
        const clean = await follow(cleanCtx, deps({ kube: withReason(null, 0) })).promise;
        expect(clean.podReason).toBeUndefined();
        const oddCtx = await ctxFor(await seedRun('x'));
        const odd = await follow(oddCtx, deps({ kube: withReason('not a word; rm', 1) })).promise;
        expect(odd.podReason).toBeUndefined();
      });

      it('a pod that ended with an exit code and no end line is not podLost', async () => {
        const runId = await seedRun('x');
        const ctx = await ctxFor(runId);
        const r = await follow(ctx, deps({ kube: exited(['agentdesk: session started'], 1) })).promise;
        expect(r).toMatchObject({ exitCode: 1, agentStarted: true });
        expect(r.podLost).toBeUndefined();
        expect(r.endReason).toBeUndefined();
      });

      it('ignores an end line whose code differs from the pod real exit code (a forged line)', async () => {
        const runId = await seedRun('x');
        const ctx = await ctxFor(runId);
        const lines = ['agentdesk: session started', 'agentdesk: session ended reason=agent_exit code=0'];
        const r = await follow(ctx, deps({ kube: exited(lines, 137) })).promise;
        expect(r).toMatchObject({ exitCode: 137, agentStarted: true });
        expect(r.endReason).toBeUndefined();
      });

      it('treats an end line with an unknown reason as plain output: no endReason, no event', async () => {
        const runId = await seedRun('x');
        const ctx = await ctxFor(runId);
        const lines = ['agentdesk: session started', 'agentdesk: session ended reason=evil code=0'];
        const r = await follow(ctx, deps({ kube: exited(lines, 0) })).promise;
        expect(r.endReason).toBeUndefined();
        expect((await lifecycleOf(runId)).filter((e) => e.payload.kind === 'session_ended')).toEqual([]);
      });

      it('podLost: the pod vanished after session started with no end line', async () => {
        const runId = await seedRun('x');
        const ctx = await ctxFor(runId);
        const r = await follow(ctx, deps({ kube: vanished(['agentdesk: session started']) })).promise;
        expect(r).toMatchObject({
          exitCode: -1,
          podLost: true,
          agentStarted: true,
          lostText: 'the run pod disappeared before it reported an exit code',
        });
        expect(r.endReason).toBeUndefined();
      });

      it('still fails without retry when the pod vanished before session started', async () => {
        const runId = await seedRun('x');
        const ctx = await ctxFor(runId);
        const err = await follow(ctx, deps({ kube: vanished(['agentdesk: plugins begin']) })).promise.catch(
          (e: unknown) => e,
        );
        expect(err).toBeInstanceOf(ApplicationFailure);
        expect((err as ApplicationFailure).nonRetryable).toBe(true);
      });
    });

    it('a later pass after truncation stores no further output chunks and no second truncated chunk', async () => {
      const runId = await seedRun('x');
      const ctx = await ctxFor(runId);
      const big = 'y'.repeat(1000);
      const first = ['agentdesk: setup begin', ...Array.from({ length: 300 }, () => `setup| ${big}`)];
      const f1 = follow(ctx, deps({ kube: exited(first, 78) }));
      const r1 = await f1.promise;
      expect(r1.exitCode).toBe(78);
      const outputs = async () => (await lifecycleOf(runId)).filter((e) => e.payload.kind === 'setup_output');
      const stored = await outputs();
      expect(stored.filter((e) => e.payload.truncated === true)).toHaveLength(1);
      const lastLine = Math.max(...f1.beats.map(lastLineOf));
      const more = [...first, ...Array.from({ length: 60 }, () => `setup| ${big}`), 'agentdesk: setup passed'];
      await follow(ctx, deps({ kube: exited(more, 78) }), { lastLine }).promise;
      const after = await outputs();
      expect(after).toHaveLength(stored.length);
      expect(after.filter((e) => e.payload.truncated === true)).toHaveLength(1);
    });

    it('a secret straddling the maxChars cut never leaves a prefix in a stored event', async () => {
      const runId = await seedRun('x');
      const ctx = await ctxFor(runId);
      const MAX = 262_144;
      const filler = 'z'.repeat(1000);
      const full = Math.floor((MAX - 100) / 1001); // lines of 1000 chars (+1 join each)
      const used = full * 1001;
      const gap = MAX - used - 1 - 6; // leaves room 5 for the next line
      const lines = [
        ...Array.from({ length: full }, () => `setup| ${filler}`),
        `setup| ${'q'.repeat(gap - 1)}`,
        `setup| ${CRED}`,
      ];
      const injected = wrapKube({
        readSecret: async () => ({ REPO_CLONE_URL: 'https://fake.invalid/dev/demo.git' }),
        getRunPod: async (name) => ({ name, phase: 'Failed', pendingSince: null, reason: null, exitCode: 78 }),
        streamLogs: async function* () {
          yield* lines;
        },
      });
      await follow(ctx, deps({ kube: injected })).promise;
      const all = JSON.stringify((await load(runId)).events);
      expect(all).not.toContain('sk-a');
      expect(all).not.toContain(CRED);
    });

    it('no failureStage when the session started, or when the run only fails later', async () => {
      const runId = await seedRun('x');
      const ctx = await ctxFor(runId);
      const r = await follow(
        ctx,
        deps({ kube: exited(['agentdesk: setup failed exit=1', 'agentdesk: session started'], 3) }),
      ).promise;
      expect(r.exitCode).toBe(3);
      expect(r.failureStage).toBeUndefined();
    });

    it('chunks output at 50 lines, and a replay from line 0 adds nothing', async () => {
      const runId = await seedRun('x');
      const ctx = await ctxFor(runId);
      const lines = [
        'agentdesk: setup begin',
        ...Array.from({ length: 120 }, (_, i) => `setup| l${i}`),
        'agentdesk: setup passed',
        'agentdesk: session started',
      ];
      const pod = exited(lines, 0);
      await follow(ctx, deps({ kube: pod })).promise;
      const chunks = async () => (await lifecycleOf(runId)).filter((e) => e.payload.kind === 'setup_output');
      expect((await chunks()).map((e) => String(e.payload.text).split('\n').length)).toEqual([50, 50, 20]);
      const total = (await lifecycleOf(runId)).length;
      await follow(ctx, deps({ kube: pod }), { lastLine: 0 }).promise;
      expect((await lifecycleOf(runId)).length).toBe(total);
      expect(await statuses(runId)).toEqual(['running']);
    });

    it('durable (the heartbeat) never passes output lines that are buffered but not stored', async () => {
      const runId = await seedRun('x');
      const ctx = await ctxFor(runId);
      const lines = ['agentdesk: setup begin', ...Array.from({ length: 60 }, (_, i) => `setup| l${i}`)];
      let release: () => void = () => undefined;
      const hold = new Promise<void>((r) => (release = r));
      const f = follow(ctx, deps({ kube: exited(lines, 78, hold) }));
      await until(async () => (await lifecycleOf(runId)).some((e) => e.payload.kind === 'setup_output'));
      await sleep(500); // several heartbeats
      // Lines 1..51 are stored (setup begin + the first 50 output lines); 10 lines are still buffered.
      const max = Math.max(...f.beats.map(lastLineOf));
      expect(max).toBe(51);
      f.env.cancel();
      release();
      await expect(f.promise).rejects.toBeInstanceOf(CancelledFailure);
      // The retry resumes from the heartbeat and stores the remainder once.
      const retry = await follow(ctx, deps({ kube: exited(lines, 78) }), { lastLine: max }).promise;
      expect(retry.exitCode).toBe(78);
      const texts = (await lifecycleOf(runId))
        .filter((e) => e.payload.kind === 'setup_output')
        .map((e) => String(e.payload.text).split('\n').length);
      expect(texts).toEqual([50, 10]);
    });
  });

  it('does not write running when the run is no longer starting', async () => {
    const runId = await seedRun('x', 'idle');
    const ctx = await ctxFor(runId);
    const acts = createRunActivities(deps());
    await acts.createRunSecretAndJob(ctx);
    // Agent state lines would move an idle run (that is their job); this test is about `session_started` only.
    const quiet = wrapKube({
      async *streamLogs(n, s, c) {
        for await (const line of kube.streamLogs(n, s, c)) if (!line.startsWith('agentdesk: state ')) yield line;
      },
    });
    const f = follow(ctx, deps({ kube: quiet }));
    await until(async () =>
      (await load(runId)).events.some((e) => e.type === 'lifecycle' && e.payload.kind === 'session_started'),
    );
    await acts.endSession(ctx);
    await f.promise;
    expect(await statuses(runId)).toEqual([]);
    await acts.deleteJob(ctx);
  });

  it('--fake-fail → exit code 3 with the scrollback tail', async () => {
    const runId = await seedRun('--fake-fail');
    const ctx = await ctxFor(runId);
    const acts = createRunActivities(deps());
    await acts.createRunSecretAndJob(ctx);
    const r = await follow(ctx, deps()).promise;
    expect(r.exitCode).toBe(3);
    expect(r.scrollbackTail).toContain('--fake-fail');
    await acts.deleteJob(ctx);
  });

  it('a multi-MB scrollback is stored in linear time, capped to the newest 1 MB, closed at the last end marker', async () => {
    const runId = await seedRun('big');
    const ctx = await ctxFor(runId);
    const LINES = 300_000; // ~10 MB of scrollback
    const pad = 'x'.repeat(24);
    const big = wrapKube({
      readSecret: async () => ({ REPO_CLONE_URL: 'https://fake.invalid/dev/demo.git' }),
      getRunPod: async (name) => ({ name, phase: 'Succeeded', pendingSince: null, reason: null, exitCode: 0 }),
      streamLogs: async function* () {
        yield 'agentdesk: session started';
        yield 'agentdesk: final scrollback begin';
        for (let i = 0; i < LINES; i += 1) yield `line ${String(i).padStart(7, '0')} ${pad}`;
        yield 'agentdesk: final scrollback end';
      },
    });
    const started = Date.now();
    const r = await follow(ctx, deps({ kube: big })).promise;
    const elapsed = Date.now() - started;
    expect(elapsed).toBeLessThan(5000);
    expect(r.exitCode).toBe(0);
    const rows = (await load(runId)).events.filter((e) => e.type === 'scrollback');
    expect(rows).toHaveLength(1);
    const text = String(rows[0]?.payload.text);
    expect(text.length).toBeLessThanOrEqual(1_000_000);
    expect(text.length).toBeGreaterThan(900_000);
    expect(rows[0]?.payload.truncated).toBe(true);
    expect(text.endsWith(`line ${String(LINES - 1).padStart(7, '0')} ${pad}`)).toBe(true);
    expect(text).not.toContain('scrollback end');
    expect(r.scrollbackTail?.length).toBe(4000);
    expect(r.scrollbackTail && text.endsWith(r.scrollbackTail)).toBe(true);
  });

  it('a log stream that drops mid-scrollback re-reads the block instead of storing a partial one', async () => {
    const runId = await seedRun('drop');
    const ctx = await ctxFor(runId);
    let pass = 0;
    const lines = ['agentdesk: session started', 'agentdesk: final scrollback begin', 'a', 'b'];
    const dropping = wrapKube({
      readSecret: async () => null,
      getRunPod: async (name) =>
        pass < 2
          ? { name, phase: 'Running', pendingSince: null, reason: null, exitCode: null }
          : { name, phase: 'Succeeded', pendingSince: null, reason: null, exitCode: 0 },
      streamLogs: async function* () {
        pass += 1;
        yield* lines; // first pass drops before the end marker
        if (pass >= 2) yield* ['c', 'agentdesk: final scrollback end'];
      },
    });
    // A clock that jumps past the exit wait so the first pass sees "still running" quickly.
    let t = Date.now();
    const clock: Clock = { now: () => new Date((t += 30_000)) };
    const r = await follow(ctx, deps({ kube: dropping, clock })).promise;
    expect(r.exitCode).toBe(0);
    const rows = (await load(runId)).events.filter((e) => e.type === 'scrollback');
    expect(rows.map((e) => e.payload.text)).toEqual(['a\nb\nc']);
  });

  it('Pending for over 2 min (fake clock) → non-retryable PodPendingTimeout with the pod reason', async () => {
    const runId = await seedRun('--fake-pending');
    const ctx = await ctxFor(runId);
    const acts = createRunActivities(deps());
    await acts.createRunSecretAndJob(ctx);
    let calls = 0;
    // First reads are "now"; then the clock jumps 2 min + 1 s past the pod's creation.
    const clock: Clock = { now: () => new Date(Date.now() + (++calls > 3 ? 121_000 : 0)) };
    const err = await follow(ctx, deps({ clock })).promise.catch((e: unknown) => e);
    expect(err).toBeInstanceOf(ApplicationFailure);
    const f = err as ApplicationFailure;
    expect(f.type).toBe('PodPendingTimeout');
    expect(f.nonRetryable).toBe(true);
    expect(f.message).toContain('fake pod has not started');
    expect(calls).toBeGreaterThan(3);
    await acts.deleteJob(ctx);
  });
});

describe('followPodLogs: cluster contact loss', () => {
  const fetchFailed = (): TypeError => new TypeError('fetch failed', { cause: { code: 'ECONNRESET' } });
  const running = (name: string): RunPod => ({
    name,
    phase: 'Running',
    pendingSince: null,
    reason: null,
    exitCode: null,
  });
  const contactEvents = async (runId: string) =>
    (await load(runId)).events.filter(
      (e) => e.type === 'lifecycle' && (e.payload.kind === 'contact_lost' || e.payload.kind === 'contact_restored'),
    );

  it('stream ends, then getRunPod fails transiently, then the pod reports its exit code: one contact_lost and one contact_restored event, fixed text', async () => {
    const runId = await seedRun('x');
    const ctx = await ctxFor(runId);
    let t = Date.now();
    let calls = 0;
    const gw = wrapKube({
      readSecret: async () => null,
      getRunPod: async (name) => {
        calls += 1;
        if (calls === 1) return running(name); // the pod wait
        if (calls === 2) throw fetchFailed(); // waitForExit, right after the stream ended
        t += 2 * 60_000; // the outage lasted two minutes
        return { name, phase: 'Failed', pendingSince: null, reason: null, exitCode: 0 };
      },
      streamLogs: async function* () {
        yield 'agentdesk: session started';
      },
    });
    const r = await follow(ctx, deps({ kube: gw, clock: { now: () => new Date(t) } })).promise;
    expect(r).toMatchObject({ exitCode: 0, agentStarted: true });
    expect(r.contactLost).toBeUndefined();
    const events = await contactEvents(runId);
    expect(events.map((e) => e.payload)).toEqual([
      { kind: 'contact_lost', text: 'Lost contact with the cluster (ECONNRESET). Retrying.' },
      { kind: 'contact_restored', text: 'Contact with the cluster restored after 2 min.' },
    ]);
    expect(JSON.stringify(events)).not.toContain('fetch failed');
  });

  /** A pod that is there for the pod wait, then every cluster call fails; the clock jumps 70 s per reading. */
  const outage = (lines: string[]) => {
    let calls = 0;
    let t = Date.now();
    const gw = wrapKube({
      readSecret: async () => null,
      getRunPod: async (name) => {
        if (++calls === 1) return running(name);
        throw fetchFailed();
      },
      streamLogs: async function* () {
        yield* lines;
      },
    });
    const clock: Clock = { now: () => new Date((t += 70_000)) };
    return { gw, clock, timing: { pollMs: 50, heartbeatMs: 200, reconnectWindowMs: 60_000 } };
  };

  it('window passes after the agent started: podLost and contactLost with the window in the text', async () => {
    const runId = await seedRun('x');
    const ctx = await ctxFor(runId);
    const o = outage(['agentdesk: session started', 'some output']);
    const r = await follow(ctx, deps({ kube: o.gw, clock: o.clock, timing: o.timing })).promise;
    expect(r).toMatchObject({
      exitCode: -1,
      agentStarted: true,
      podLost: true,
      contactLost: true,
      lostText: 'lost contact with the cluster for 1 min',
      scrollbackTail: 'some output',
    });
    expect((await contactEvents(runId)).map((e) => e.payload.kind)).toEqual(['contact_lost']);
  });

  it('window passes before the agent started: a non-retryable failure', async () => {
    const runId = await seedRun('x');
    const ctx = await ctxFor(runId);
    const o = outage([]);
    const err = await follow(ctx, deps({ kube: o.gw, clock: o.clock, timing: o.timing })).promise.catch(
      (e: unknown) => e,
    );
    expect(err).toBeInstanceOf(ApplicationFailure);
    expect((err as ApplicationFailure).nonRetryable).toBe(true);
    expect((err as ApplicationFailure).message).toContain('lost contact with the cluster before the agent started');
  });
});

describe('postComment', () => {
  it('start and finish are posted once each (outbox) with the run link, status, exit code, reason and a redacted tail', async () => {
    const runId = await seedRun('x');
    const ctx = await ctxFor(runId);
    const acts = createRunActivities(deps());
    const before = (await store.listPosted()).length;
    await acts.postComment(ctx, 'start');
    await acts.postComment(ctx, 'start');
    const details = {
      status: 'failed' as const,
      exitCode: 2,
      failureReason: 'agent exited with code 2',
      scrollbackTail: `line1\n${CRED}\n\`\`\`\nlast line`,
    };
    await acts.postComment(ctx, 'finish', details);
    await acts.postComment(ctx, 'finish', details);
    const posted = (await store.listPosted()).slice(before);
    expect(posted).toHaveLength(2);
    const [start, finish] = posted;
    const number = (await load(runId)).run?.number;
    expect(start?.ticketRef).toBe('7');
    expect(start?.body).toContain(`run #${number}`);
    expect(start?.body).toContain(`http://localhost:5173/o/acme/p/${projectId}/runs/${number}`);
    expect(finish?.body).toContain('failed');
    expect(finish?.body).toContain('Exit code: 2');
    expect(finish?.body).toContain('agent exited with code 2');
    expect(finish?.body).toContain('last line');
    expect(finish?.body).not.toContain(CRED);
    expect(finish?.body.split('\n')[0]?.startsWith('/')).toBe(false);
    const { run, events } = await load(runId);
    expect(Object.keys(run?.outbox ?? {}).sort()).toEqual(['finish', 'start']);
    expect(events.filter((e) => e.type === 'comment').map((e) => e.payload.kind)).toEqual(['start', 'finish']);
  });
  it('the start comment of a prompt run says custom prompt', async () => {
    const runId = await seedPromptRun('Triage this.', 'x');
    const ctx = await ctxFor(runId);
    const before = (await store.listPosted()).length;
    await createRunActivities(deps()).postComment(ctx, 'start');
    const body = (await store.listPosted()).slice(before)[0]?.body ?? '';
    expect(body).toContain('(`/fix`, custom prompt)');
    expect(body).not.toContain('skill');
  });

  it('the queued and start comments take the command from trigger_config, not the old column', async () => {
    const runId = await seedRun('x');
    await asOwner((c) =>
      c.query(
        `update runs set command = 'old-column', trigger_config = '{"command":"from-config"}'::jsonb where id = $1`,
        [runId],
      ),
    );
    const ctx = await ctxFor(runId);
    const before = (await store.listPosted()).length;
    await createRunActivities(deps()).postComment(ctx, 'queued');
    await createRunActivities(deps()).postComment(ctx, 'start');
    const bodies = (await store.listPosted()).slice(before).map((p) => p.body);
    expect(bodies).toHaveLength(2);
    for (const body of bodies) {
      expect(body).toContain('`/from-config`');
      expect(body).not.toContain('old-column');
    }
  });

  it('an unreadable trigger_config still posts the comments and never falls back to the old column', async () => {
    const runId = await seedRun('x');
    // The check constraint is NOT VALID, so a row written before it can still hold a snapshot new code cannot read.
    const def = await asOwner(async (c) => {
      const r = await c.query<{ def: string }>(
        `select pg_get_constraintdef(oid) as def from pg_constraint where conname = 'runs_trigger_config_check'`,
      );
      const found = r.rows[0]?.def;
      if (!found) throw new Error('runs_trigger_config_check not found');
      await c.query('alter table runs drop constraint runs_trigger_config_check');
      return found;
    });
    try {
      await asOwner((c) =>
        c.query(
          `update runs set command = 'old-column', trigger_config = '{"command":"fix","extra":true}'::jsonb where id = $1`,
          [runId],
        ),
      );
      const ctx = await ctxFor(runId);
      const before = (await store.listPosted()).length;
      await createRunActivities(deps()).postComment(ctx, 'queued');
      await createRunActivities(deps()).postComment(ctx, 'start');
      const bodies = (await store.listPosted()).slice(before).map((p) => p.body);
      expect(bodies).toHaveLength(2);
      for (const body of bodies) expect(body).not.toContain('old-column');
      await asOwner((c) => c.query('update runs set trigger_config = null where id = $1', [runId]));
    } finally {
      await asOwner((c) =>
        c.query(
          `alter table runs add constraint runs_trigger_config_check ${def.replace(/\s+NOT VALID$/i, '')} not valid`,
        ),
      );
    }
  });

  it.each(['queued', 'start', 'paused', 'reply_failed', 'question', 'finish'] as const)(
    'BR-23: a ticketless run (schedule or Run now) gets no %s comment and no outbox marker',
    async (kind) => {
      for (const source of ['schedule', 'manual'] as const) {
        const runId = await asOwner(async (c) => {
          const r = await c.query<{ id: string }>(
            `insert into runs (org_id, project_id, agent_id, trigger_type, trigger_config, skill_name, ticket_side,
               checkout_ref, status, trigger_source, rule_name)
             values ($1, $2, $3, 'schedule', '{"cron":"0 9 * * 1","timeZone":"UTC"}'::jsonb, 'fix', 'code', 'main',
               'starting', $4, 'Nightly') returning id`,
            [ORG, projectId, AGENT, source],
          );
          const id = r.rows[0]?.id;
          if (!id) throw new Error('seed failed');
          return id;
        });
        const ctx = await ctxFor(runId);
        const before = (await store.listPosted()).length;
        await createRunActivities(deps()).postComment(ctx, kind, { status: 'succeeded' });
        expect((await store.listPosted()).length).toBe(before);
        expect(Object.keys((await load(runId)).run?.outbox ?? {})).toEqual([]);
      }
    },
  );
});

describe('run activities on the plugin host', () => {
  let splitProject: string;
  let codeConnection: string;
  let boardConnection: string;

  beforeAll(async () => {
    await asOwner(async (c) => {
      const proj = await c.query<{ id: string }>(
        `insert into projects (org_id, name, repo_path, board_path, code_connection_id, board_connection_id,
           max_concurrent_runs, timeout_seconds)
         values ($1, 'split', '', '', null, null, 3, 900) returning id`,
        [ORG],
      );
      splitProject = proj.rows[0]?.id ?? '';
      const conn = async (externalId: string, caps: string) =>
        (
          await c.query<{ id: string }>(
            `insert into connections (org_id, provider, capabilities, external_id, account_name, owner_project_id)
             values ($1, 'fake', $2, $3, 'dev', $4) returning id`,
            [ORG, caps, externalId, splitProject],
          )
        ).rows[0]?.id ?? '';
      codeConnection = await conn(`split-code-${ORG}`, '{"code":true,"board":false}');
      boardConnection = await conn(`split-board-${ORG}`, '{"code":false,"board":true}');
      await c.query(
        `update projects set repo_path = 'dev/demo', board_path = 'board/demo', code_connection_id = $2,
           board_connection_id = $3 where id = $1`,
        [splitProject, codeConnection, boardConnection],
      );
    });
  });

  // Earlier tests in the file also call the stub plugin: start each of these from nothing.
  const resetStub = () => {
    seen.mints.length = 0;
    seen.boardComments.length = 0;
    seen.changeRequestComments.length = 0;
    seen.finds.length = 0;
    foundChangeRequests = {};
    pluginRunnerTools = [];
    pluginCli = 'gh';
    pluginBoardEnv = {};
    mintFailure = null;
    pluginSource = 'same_repo';
    sourceAsked.length = 0;
  };
  beforeEach(resetStub);
  afterEach(resetStub);

  const seedSplitRun = (side: 'board' | 'code', ticketRef: string): Promise<string> =>
    asOwner(async (c) => {
      const r = await c.query<{ id: string }>(
        `insert into runs (org_id, project_id, agent_id, command, trigger_type, trigger_config, skill_name, ticket_ref,
           ticket_kind, ticket_number, checkout_ref, args, status, trigger_source, ticket_side, ticket_url)
         values ($1, $2, $3, 'fix', 'command', '{"command":"fix"}'::jsonb, 'fix', $4, $5, $6, 'main', 'x', 'starting',
           'manual', $7, '${TICKET_URL}') returning id`,
        [ORG, splitProject, AGENT, ticketRef, side === 'code' ? 'pr' : 'issue', side === 'code' ? 12 : null, side],
      );
      return r.rows[0]?.id ?? '';
    });

  const logging = (lines: string[]): KubeGateway =>
    wrapKube({
      getRunPod: async (name) => ({ name, phase: 'Succeeded', pendingSince: null, reason: null, exitCode: 0 }),
      streamLogs: async function* () {
        for (const l of lines) yield l;
      },
      readSecret: async () => ({ x: 'y' }),
    });
  const pushedLine = (branches: string[]) =>
    `agentdesk: pushed ${Buffer.from(JSON.stringify(branches), 'utf8').toString('base64')}`;
  const urlOf = async (runId: string) => (await load(runId)).run?.changeRequestUrl ?? null;

  it('a fake-board run mints from the fake code connection and posts the result on the FB ticket', async () => {
    const runId = await seedSplitRun('board', 'FB-1');
    const ctx = await ctxFor(runId);
    const acts = createRunActivities(deps());
    await acts.createRunSecretAndJob(ctx);
    await acts.postComment(ctx, 'finish', { status: 'succeeded' });
    expect(seen.mints).toEqual([{ connectionId: codeConnection, repoPath: 'dev/demo' }]);
    expect(seen.boardComments).toEqual([{ connectionId: boardConnection, boardPath: 'board/demo', ref: 'FB-1' }]);
    expect(seen.changeRequestComments).toEqual([]);
    await acts.deleteJob(ctx);
    await acts.deleteRunVolume(ctx);
  });

  const launchFailure = async (runId: string, resume = false) =>
    (await createRunActivities(deps())
      .createRunSecretAndJob(await ctxFor(runId), resume ? { resume: true } : {})
      .catch((e: unknown) => e)) as ApplicationFailure;

  it('a run on a pull request from a fork is refused before anything is minted or created (ADR 0107)', async () => {
    pluginSource = 'fork';
    const runId = await seedSplitRun('code', '12');
    const err = await launchFailure(runId);
    expect(err).toBeInstanceOf(ApplicationFailure);
    expect(err.nonRetryable).toBe(true);
    expect(err.type).toBe('ForkChangeRequest');
    expect(err.message).toMatch(/pull request from a fork/);
    expect(sourceAsked).toEqual([{ connectionId: codeConnection, repoPath: 'dev/demo', ref: '12' }]);
    expect(seen.mints).toEqual([]);
    expect(await kube.readSecret(runJobName(runId))).toBeNull();
  });

  it('a run on a pull request is refused when the code plugin cannot tell where its head lives', async () => {
    pluginSource = null;
    const err = await launchFailure(await seedSplitRun('code', '12'));
    expect(err.type).toBe('ForkChangeRequest');
    expect(seen.mints).toEqual([]);
  });

  it('a run on a pull request in the same repository starts, and an issue run asks nothing about forks', async () => {
    const prRun = await seedSplitRun('code', '12');
    const acts = createRunActivities(deps());
    await acts.createRunSecretAndJob(await ctxFor(prRun));
    expect(sourceAsked).toHaveLength(1);
    expect(seen.mints).toHaveLength(1);
    const issueRun = await seedSplitRun('board', 'FB-2');
    await acts.createRunSecretAndJob(await ctxFor(issueRun));
    expect(sourceAsked).toHaveLength(1);
    for (const id of [prRun, issueRun]) {
      const ctx = await ctxFor(id);
      await acts.deleteJob(ctx);
      await acts.deleteRunVolume(ctx);
    }
  });

  it('a code-side run posts on the change request', async () => {
    const runId = await seedSplitRun('code', '12');
    const ctx = await ctxFor(runId);
    await createRunActivities(deps()).postComment(ctx, 'finish', { status: 'succeeded' });
    expect(seen.changeRequestComments).toEqual([{ connectionId: codeConnection, repoPath: 'dev/demo', ref: '12' }]);
    expect(seen.boardComments).toEqual([]);
  });

  it('a run from a repository issue posts on that issue through the code connection (BR-6)', async () => {
    const runId = await seedSplitRun('code', '12');
    await asOwner((c) => c.query(`update runs set ticket_kind = 'issue' where id = $1`, [runId]));
    const ctx = await ctxFor(runId);
    await createRunActivities(deps()).postComment(ctx, 'finish', { status: 'succeeded' });
    expect(seen.boardComments).toEqual([{ connectionId: codeConnection, boardPath: 'dev/demo', ref: '12' }]);
    expect(seen.changeRequestComments).toEqual([]);
  });

  const createdLine = (links: string[]) =>
    `agentdesk: change-request-created ${Buffer.from(JSON.stringify(links), 'utf8').toString('base64')}`;
  const HOST = 'https://git.example/dev/demo/pull/';
  const linkOf = (n: number | string) => `${HOST}${n}`;
  const storedOf = (runId: string) =>
    withOrg(db, ORG, (tx) =>
      tx
        .select({ url: runChangeRequests.url, ref: runChangeRequests.ref, source: runChangeRequests.source })
        .from(runChangeRequests)
        .where(eq(runChangeRequests.runId, runId))
        .orderBy(runChangeRequests.url),
    );
  let started = 0;
  const issueRun = () => seedSplitRun('board', `FB-714-${started++}`);

  /** A code plugin that knows the links of dev/demo and who created each change request. */
  function originHost(o: {
    origin?: (ref: string) => Promise<{ url: string; createdAt: string; author: string } | null>;
    lines?: { ref: string }[];
  }): PluginHost {
    return runPluginHost({
      db,
      secrets,
      clock: { now: () => new Date() },
      store,
      findChangeRequest: (_c, _r, branch) => foundChangeRequests[branch] ?? null,
      changeRequests: {
        refOf: (text) => (text.startsWith(HOST) ? text.slice(HOST.length) : null),
        ensureLine: (i) => void o.lines?.push({ ref: i.ref }),
      },
      changeRequestOrigin: ({ ref }) =>
        o.origin
          ? o.origin(ref)
          : Promise.resolve({ url: linkOf(ref), createdAt: new Date().toISOString(), author: config.BOT_NAME }),
    });
  }

  it('a pushed branch never makes the run the opener of its change request, and it still gets the line (#714)', async () => {
    const runId = await issueRun();
    const lines: { ref: string }[] = [];
    foundChangeRequests = { 'claude/x': { ref: '704', url: linkOf(704) } };
    const log = logging(['agentdesk: session started', pushedLine(['claude/x'])]);
    await follow(await ctxFor(runId), deps({ host: originHost({ lines }), kube: log })).promise;
    expect(await storedOf(runId)).toEqual([]);
    expect(await urlOf(runId)).toBeNull();
    expect(lines).toContainEqual({ ref: '704' });
  });

  it('of two pushed branches with open change requests only the one the run created is stored (#714)', async () => {
    const runId = await issueRun();
    foundChangeRequests = { 'claude/x': { ref: '704', url: linkOf(704) }, 'feat/y': { ref: '705', url: linkOf(705) } };
    const log = logging(['agentdesk: session started', createdLine([linkOf(705)]), pushedLine(['claude/x', 'feat/y'])]);
    await follow(await ctxFor(runId), deps({ host: originHost({}), kube: log })).promise;
    expect(await storedOf(runId)).toEqual([{ url: linkOf(705), ref: '705', source: 'hook' }]);
    expect(await urlOf(runId)).toBeNull();
  });

  it('a reported link is stored only for the run repository, a time since the start and the desk account', async () => {
    const runId = await issueRun();
    const now = () => new Date().toISOString();
    const origins: Record<string, { url: string; createdAt: string; author: string } | null> = {
      '1': { url: linkOf(1), createdAt: '2020-01-01T00:00:00Z', author: config.BOT_NAME },
      '2': { url: linkOf(2), createdAt: now(), author: 'someone-else' },
      '3': null,
      '4': { url: linkOf(4), createdAt: new Date(Date.now() + 60_000).toISOString(), author: config.BOT_NAME },
    };
    const log = logging([
      'agentdesk: session started',
      createdLine(['https://git.example/other/repo/pull/4', linkOf(1), linkOf(2), linkOf(3), linkOf(4)]),
    ]);
    const host = originHost({ origin: async (ref) => origins[ref] ?? null });
    await follow(await ctxFor(runId), deps({ host, kube: log })).promise;
    expect(await storedOf(runId)).toEqual([{ url: linkOf(4), ref: '4', source: 'hook' }]);
  });

  it('a code host that cannot be reached is asked again, at the latest when the log ends', async () => {
    const runId = await issueRun();
    let calls = 0;
    const host = originHost({
      origin: async (ref) => {
        if (calls++ === 0) throw new Error('down');
        return { url: linkOf(ref), createdAt: new Date().toISOString(), author: config.BOT_NAME };
      },
    });
    const log = logging(['agentdesk: session started', createdLine([linkOf(8)])]);
    await follow(await ctxFor(runId), deps({ host, kube: log })).promise;
    expect(await storedOf(runId)).toEqual([{ url: linkOf(8), ref: '8', source: 'hook' }]);
  });

  it('a code host that was down for every lookup of the follow is asked once more at the end (#714)', async () => {
    const runId = await issueRun();
    const links = Array.from({ length: 20 }, (_, i) => linkOf(100 + i));
    let calls = 0;
    // Down for the 60 lookups the follow may spend: the reports below use them all.
    const host = originHost({
      origin: async (ref) => {
        if (calls++ < 60) throw new Error('down');
        return { url: linkOf(ref), createdAt: new Date().toISOString(), author: config.BOT_NAME };
      },
    });
    // A line holds at most 5 links; every report checks all that are pending: 5 + 10 + 15 + 20 + 20 lookups.
    const lines = [0, 5, 10, 15].map((at) => createdLine(links.slice(at, at + 5)));
    const log = logging(['agentdesk: session started', ...lines, createdLine(links.slice(0, 5))]);
    await follow(await ctxFor(runId), deps({ host, kube: log })).promise;
    expect((await storedOf(runId)).map((r) => r.url)).toEqual(links);
  });

  describe('a run whose links the broker collects', () => {
    const collectingGrant = (runId: string) => ({
      version: 1 as const,
      orgId: ORG,
      projectId: splitProject,
      subject: 'run' as const,
      subjectId: runId,
      routes: [],
      values: {},
      placeholders: {},
      proxyKeySha256: 'a'.repeat(64),
      ca: { certPem: 'cert', keyPem: 'key' },
      createdAt: new Date().toISOString(),
      collectKey: 'k'.repeat(43),
      changeRequestReplies: [{ host: 'code.example', path: '/pulls', at: ['url'] }],
    });

    const collected = async (
      links: string[] | (() => string[]),
      lines: string[] = [],
      before: (runId: string) => Promise<unknown> = async () => undefined,
    ) => {
      const runId = await issueRun();
      await before(runId);
      const broker = memoryGrants();
      await broker.grants.write(collectingGrant(runId));
      const d = deps({
        host: originHost({}),
        kube: logging(['agentdesk: session started', ...lines]),
        grants: broker.grants,
        grantReader: broker.grantReader,
        commentCollector: {
          collect: async () => [],
          collectLinks: async () => (typeof links === 'function' ? links() : links),
        },
      });
      await follow(await ctxFor(runId), d).promise;
      return runId;
    };

    it('stores the broker links of the run repository, and no hook report', async () => {
      const runId = await collected(
        [linkOf(21), linkOf(22), 'https://git.example/other/repo/pull/21'],
        [createdLine([linkOf(23)])],
      );
      expect(await storedOf(runId)).toEqual([
        { url: linkOf(21), ref: '21', source: 'broker' },
        { url: linkOf(22), ref: '22', source: 'broker' },
      ]);
    });

    it('stores at most 20 change requests of one run', async () => {
      const runId = await collected(Array.from({ length: 25 }, (_, i) => linkOf(100 + i)));
      expect(await storedOf(runId)).toHaveLength(20);
    });

    it('stores a link the broker saw just before the end, after the pod is deleted (#714)', async () => {
      let created: string[] = [];
      const broker = memoryGrants();
      const runId = await issueRun();
      await broker.grants.write(collectingGrant(runId));
      const d = deps({
        host: originHost({}),
        kube: logging(['agentdesk: session started']),
        grants: broker.grants,
        grantReader: broker.grantReader,
        commentCollector: { collect: async () => [], collectLinks: async () => created },
      });
      const ctx = await ctxFor(runId);
      await follow(ctx, d).promise;
      expect(await storedOf(runId)).toEqual([]);
      created = [linkOf(41)];
      await createRunActivities(d).deleteJob(ctx);
      expect(await storedOf(runId)).toEqual([{ url: linkOf(41), ref: '41', source: 'broker' }]);
    });

    it('stores no link for a project moved to another repository since the run started', async () => {
      const runId = await collected([linkOf(42)], [], (id) =>
        asOwner((c) =>
          c.query(`update runs set code_connection_id = $2, repo_path = 'dev/old' where id = $1`, [id, codeConnection]),
        ),
      );
      expect(await storedOf(runId)).toEqual([]);
    });
  });

  it('a suspended organization stores no reported link', async () => {
    const runId = await issueRun();
    const status = (to: 'active' | 'suspended') =>
      asOwner((c) =>
        c.query(
          `update organization set status = $2, suspended_at = case when $2 = 'suspended' then now() end where id = $1`,
          [ORG, to],
        ),
      );
    await status('suspended');
    try {
      const log = logging(['agentdesk: session started', createdLine([linkOf(43)])]);
      await follow(await ctxFor(runId), deps({ host: originHost({}), kube: log })).promise;
      expect(await storedOf(runId)).toEqual([]);
    } finally {
      await status('active');
    }
  });

  it('a code plugin that cannot say who created a change request stores no reported link', async () => {
    const runId = await issueRun();
    const host = runPluginHost({
      db,
      secrets,
      clock: { now: () => new Date() },
      store,
      changeRequests: { refOf: (text) => text.slice(HOST.length), ensureLine: () => undefined },
    });
    const log = logging(['agentdesk: session started', createdLine([linkOf(44)])]);
    await follow(await ctxFor(runId), deps({ host, kube: log })).promise;
    expect(await storedOf(runId)).toEqual([]);
  });

  it('a broker record beats a hook record of another run, in either order, and the first hook record stays', async () => {
    const [a, b, c] = [await issueRun(), await issueRun(), await issueRun()];
    const ctx = (runId: string) => ctxFor(runId);
    const put = async (runId: string, n: number, source: 'broker' | 'hook') =>
      storeRunChangeRequests(db, await ctx(runId), [{ url: linkOf(n), ref: String(n) }], source);
    await put(a, 31, 'broker');
    await put(b, 31, 'hook');
    await put(b, 32, 'hook');
    await put(a, 32, 'broker');
    await put(b, 33, 'hook');
    await put(c, 33, 'hook');
    await put(b, 33, 'hook');
    expect((await storedOf(a)).map((r) => r.ref)).toEqual(['31', '32']);
    expect((await storedOf(b)).map((r) => r.ref)).toEqual(['33']);
    expect(await storedOf(c)).toEqual([]);
  });

  it('two links stored in one pass keep the order they arrived in (#714)', async () => {
    const runId = await issueRun();
    const found = [9, 10].map((n) => ({ url: linkOf(n), ref: String(n) }));
    await storeRunChangeRequests(db, await ctxFor(runId), found, 'broker');
    const ordered = await withOrg(db, ORG, (tx) =>
      tx
        .select({ ref: runChangeRequests.ref })
        .from(runChangeRequests)
        .where(eq(runChangeRequests.runId, runId))
        .orderBy(runChangeRequests.createdAt, runChangeRequests.ref),
    );
    expect(ordered.map((r) => r.ref)).toEqual(['9', '10']);
  });

  it('skips the checkout ref while later pushed branches are still looked up', async () => {
    const runId = await seedSplitRun('board', 'FB-5');
    const ctx = await ctxFor(runId);
    foundChangeRequests = {
      main: { ref: '9', url: linkOf(9) },
      'fix/y': { ref: '6', url: linkOf(6) },
    };
    const lines = ['agentdesk: session started', pushedLine(['main', 'fix/y']), pushedLine(['main', 'fix/y', 'other'])];
    await follow(ctx, deps({ kube: logging(lines) })).promise;
    // `fix/y` was found once and is not asked again; `other` has no change request and is asked once more at log end.
    expect(seen.finds.map((f) => f.branch)).toEqual(['fix/y', 'other', 'other']);
  });

  it('a plugin failure while looking up a branch does not fail the run log follow', async () => {
    const runId = await seedSplitRun('board', 'FB-6');
    const ctx = await ctxFor(runId);
    const host = pluginHost();
    const broken: PluginHost = {
      ...host,
      load: async () => {
        throw new Error('lookup down');
      },
    };
    const result = await follow(
      ctx,
      deps({ host: broken, kube: logging(['agentdesk: session started', pushedLine(['z'])]) }),
    ).promise;
    expect(result).toMatchObject({ exitCode: 0, agentStarted: true });
  });

  it('a GitLab-shaped run names the merge request as given and no provider CLI in the prompt (R1-3)', async () => {
    pluginCli = 'glab';
    const runId = await seedSplitRun('code', '!5');
    const ctx = await ctxFor(runId);
    const acts = createRunActivities(deps());
    await acts.createRunSecretAndJob(ctx);
    const prompt = (await kube.podEnv(`run-${runId}`))?.PROMPT ?? '';
    expect(prompt).toContain('on pull request !5 in dev/demo.');
    expect(prompt).not.toContain('#0');
    expect(prompt).not.toContain('gh CLI');
    await acts.deleteJob(ctx);
    await acts.deleteRunVolume(ctx);
  });

  it('runner tools from the code plugin reach the job spec', async () => {
    const runId = await seedSplitRun('board', 'FB-7');
    const ctx = await ctxFor(runId);
    pluginRunnerTools = [
      {
        name: 'glab',
        version: '1.2.3',
        tokenEnv: 'GITLAB_TOKEN',
        artifacts: [{ arch: 'amd64', url: 'https://dl.example/glab.tgz', sha256: 'a'.repeat(64) }],
      },
    ];
    const acts = createRunActivities(deps());
    await acts.createRunSecretAndJob(ctx);
    const env = await kube.podEnv(`run-${runId}`);
    expect(JSON.parse(env?.AGENTDESK_RUNNER_TOOLS ?? 'null')).toEqual(pluginRunnerTools);
    await acts.deleteJob(ctx);
    await acts.deleteRunVolume(ctx);
  });

  describe('a board plugin that only defines podEnv gives the pod nothing (BR-40)', () => {
    const KEY = 'board-api-key-1234567';
    const TOKEN = 'board-token-abcdefghij';
    const warnings: { message: string; meta?: Record<string, unknown> }[] = [];
    const log = { warn: (message: string, meta?: Record<string, unknown>) => void warnings.push({ message, meta }) };
    afterEach(() => {
      warnings.length = 0;
    });

    it.each([
      ['board', 'FB-40'],
      ['code', '12'],
    ] as const)('a %s-side run: no marker name or value in the run Secret or the pod env', async (side, ref) => {
      pluginBoardEnv = { [boardConnection]: { BOARD_API_KEY: KEY, BOARD_TOKEN: TOKEN } };
      const runId = await seedSplitRun(side, ref);
      const ctx = await ctxFor(runId);
      const jobs: unknown[] = [];
      const acts = createRunActivities(
        deps({
          log,
          kube: wrapKube({
            ensureJob: async (j) => {
              jobs.push(j);
              return kube.ensureJob(j);
            },
          }),
        }),
      );
      await acts.createRunSecretAndJob(ctx);
      const seenBy = JSON.stringify({
        secret: await kube.readSecret(`run-${runId}`),
        env: await kube.podEnv(`run-${runId}`),
        jobs,
      });
      for (const needle of [KEY, TOKEN, 'BOARD_API_KEY', 'BOARD_TOKEN']) expect(seenBy).not.toContain(needle);
      await acts.deleteJob(ctx);
      await acts.deleteRunVolume(ctx);
    });

    it('a resume gives the pod nothing either', async () => {
      pluginBoardEnv = { [boardConnection]: { BOARD_TOKEN: TOKEN } };
      const runId = await seedSplitRun('board', 'FB-41');
      const ctx = await ctxFor(runId);
      const acts = createRunActivities(deps({ log }));
      await acts.createRunSecretAndJob(ctx);
      await acts.deleteJob(ctx);
      await acts.createRunSecretAndJob(ctx, { resume: true });
      expect(JSON.stringify(await kube.readSecret(`run-${runId}`))).not.toContain(TOKEN);
      expect(JSON.stringify(await kube.podEnv(`run-${runId}`))).not.toContain(TOKEN);
      await acts.deleteJob(ctx);
      await acts.deleteRunVolume(ctx);
    });

    it('logs one warning per run naming the plugin id and no value', async () => {
      pluginBoardEnv = { [boardConnection]: { BOARD_TOKEN: TOKEN } };
      const runId = await seedSplitRun('board', 'FB-42');
      const ctx = await ctxFor(runId);
      const acts = createRunActivities(deps({ log }));
      await acts.createRunSecretAndJob(ctx);
      expect(warnings).toHaveLength(1);
      expect(warnings[0]?.meta).toMatchObject({ pluginId: 'fake', runId });
      expect(JSON.stringify(warnings)).not.toContain(TOKEN);
      await acts.deleteJob(ctx);
      await acts.deleteRunVolume(ctx);
    });

    it('a project secret named like a marker variable no longer clashes', async () => {
      pluginBoardEnv = { [boardConnection]: { BOARD_TOKEN: TOKEN } };
      const id = await asOwner(async (c) => {
        const r = await c.query<{ id: string }>(
          `insert into project_env_vars (org_id, project_id, name, kind, value, size_bytes, updated_by, mode)
           values ($1, $2, 'BOARD_TOKEN', 'secret', null, 10, 'tester', 'exposed') returning id`,
          [ORG, splitProject],
        );
        return r.rows[0]?.id ?? '';
      });
      await secrets.put(projectEnvSecretName(ORG, id), { value: 'project-secret-value-1' });
      try {
        const runId = await seedSplitRun('board', 'FB-43');
        const ctx = await ctxFor(runId);
        const acts = createRunActivities(deps({ log }));
        await acts.createRunSecretAndJob(ctx);
        expect((await kube.readSecret(`run-${runId}`))?.BOARD_TOKEN).toBe('project-secret-value-1');
        await acts.deleteJob(ctx);
        await acts.deleteRunVolume(ctx);
      } finally {
        await asOwner((c) => c.query('delete from project_env_vars where id = $1', [id]));
        await secrets.delete(projectEnvSecretName(ORG, id));
      }
    });
  });

  it('reauth fails the activity non-retryably and creates no Secret', async () => {
    const runId = await seedSplitRun('board', 'FB-8');
    const ctx = await ctxFor(runId);
    mintFailure = new ProviderReauthRequiredError();
    const acts = createRunActivities(deps());
    for (const err of [
      await acts.createRunSecretAndJob(ctx).catch((e: unknown) => e),
      await acts.refreshWorkspaceToken(ctx).catch((e: unknown) => e),
    ]) {
      expect(err).toBeInstanceOf(ApplicationFailure);
      expect((err as ApplicationFailure).nonRetryable).toBe(true);
    }
    expect(await kube.readSecret(`run-${runId}`)).toBeNull();
  });

  describe('the repository a run started in', () => {
    const REASON = "this run's repository is no longer the project's";
    const setCodeSide = (connectionId: string | null, repoPath: string) =>
      asOwner((c) =>
        c.query('update projects set code_connection_id = $2, repo_path = $3 where id = $1', [
          splitProject,
          connectionId,
          repoPath,
        ]),
      );
    const stampOf = async (runId: string) => {
      const row = (await load(runId)).run;
      return { codeConnectionId: row?.codeConnectionId ?? null, repoPath: row?.repoPath ?? null };
    };
    const otherConnection = async (): Promise<string> =>
      asOwner(async (c) => {
        const r = await c.query<{ id: string }>(
          `insert into connections (org_id, provider, capabilities, external_id, account_name, owner_project_id)
           values ($1, 'fake', '{"code":true,"board":false}', $2, 'other', $3) returning id`,
          [ORG, `other-code-${Math.random()}`, splitProject],
        );
        return r.rows[0]?.id ?? '';
      });
    afterEach(() => setCodeSide(codeConnection, 'dev/demo'));

    /** Starts the run, then parks it as the workflow does, so only the resume is left to try. */
    const startedAndParked = async () => {
      const runId = await seedSplitRun('board', 'FB-10');
      const ctx = await ctxFor(runId);
      const acts = createRunActivities(deps());
      await acts.createRunSecretAndJob(ctx);
      await acts.deleteJob(ctx);
      seen.mints.length = 0;
      return { runId, ctx, acts };
    };

    it('the first start records the code connection and repository of the project on the run, once', async () => {
      const runId = await seedSplitRun('board', 'FB-10');
      const ctx = await ctxFor(runId);
      expect(await stampOf(runId)).toEqual({ codeConnectionId: null, repoPath: null });
      const acts = createRunActivities(deps());
      await acts.createRunSecretAndJob(ctx);
      expect(await stampOf(runId)).toEqual({ codeConnectionId: codeConnection, repoPath: 'dev/demo' });
      // A retried first start after the project moved on keeps the first stamp.
      const other = await otherConnection();
      await setCodeSide(other, 'dev/other');
      await acts.createRunSecretAndJob(ctx).catch(() => undefined);
      expect(await stampOf(runId)).toEqual({ codeConnectionId: codeConnection, repoPath: 'dev/demo' });
      await acts.deleteJob(ctx);
      await acts.deleteRunVolume(ctx);
    });

    it('the same repository re-selected resumes and mints from it', async () => {
      const { runId, ctx, acts } = await startedAndParked();
      // Disconnected and selected again: the same connection and path are the same repository.
      await setCodeSide(null, '');
      await setCodeSide(codeConnection, 'dev/demo');
      await acts.createRunSecretAndJob(ctx, { resume: true });
      expect(seen.mints).toEqual([{ connectionId: codeConnection, repoPath: 'dev/demo' }]);
      expect((await kube.podEnv(`run-${runId}`))?.RUN_MODE).toBe('resume');
      await acts.deleteJob(ctx);
      await acts.deleteRunVolume(ctx);
    });

    it.each([
      ['another connection', async () => setCodeSide(await otherConnection(), 'dev/demo')],
      ['another path on the same connection', () => setCodeSide(codeConnection, 'dev/other')],
      ['no repository connected any more', () => setCodeSide(null, '')],
    ])('a resume after %s is refused with the reason, nothing minted and nothing created', async (_name, change) => {
      const { runId, ctx, acts } = await startedAndParked();
      await change();
      const err = await acts.createRunSecretAndJob(ctx, { resume: true }).catch((e: unknown) => e);
      expect(err).toBeInstanceOf(ApplicationFailure);
      expect((err as ApplicationFailure).nonRetryable).toBe(true);
      expect((err as ApplicationFailure).message).toBe(REASON);
      expect(seen.mints).toEqual([]);
      expect(await kube.readSecret(`run-${runId}`)).toBeNull();
      expect(await kube.getRunPod(`run-${runId}`)).toBeNull();
      await acts.deleteRunVolume(ctx);
    });

    it('a run that never started has no stamp and so no check', async () => {
      const runId = await seedSplitRun('board', 'FB-11');
      const ctx = await ctxFor(runId);
      const other = await otherConnection();
      await setCodeSide(other, 'dev/other');
      const acts = createRunActivities(deps());
      await acts.createRunSecretAndJob(ctx, { resume: true });
      expect(seen.mints).toEqual([{ connectionId: other, repoPath: 'dev/other' }]);
      await acts.deleteJob(ctx);
      await acts.deleteRunVolume(ctx);
    });
  });

  describe("a project's own connections", () => {
    /** A second project of the org with its own code and board connections and its own repository. */
    const secondProject = async (name: string) =>
      asOwner(async (c) => {
        const p = await c.query<{ id: string }>(
          `insert into projects (org_id, name, repo_path, board_path, code_connection_id, board_connection_id,
             max_concurrent_runs, timeout_seconds)
           values ($1, $2, '', '', null, null, 3, 900) returning id`,
          [ORG, name],
        );
        const id = p.rows[0]?.id ?? '';
        const conn = async (externalId: string, caps: string) =>
          (
            await c.query<{ id: string }>(
              `insert into connections (org_id, provider, capabilities, external_id, account_name, owner_project_id)
               values ($1, 'fake', $2, $3, 'dev', $4) returning id`,
              [ORG, caps, externalId, id],
            )
          ).rows[0]?.id ?? '';
        const code = await conn(`${name}-code-${ORG}`, '{"code":true,"board":false}');
        const board = await conn(`${name}-board-${ORG}`, '{"code":false,"board":true}');
        await c.query(
          `update projects set repo_path = $2, board_path = $3, code_connection_id = $4, board_connection_id = $5
           where id = $1`,
          [id, `dev/${name}`, `board/${name}`, code, board],
        );
        return { id, code, board, repoPath: `dev/${name}`, boardPath: `board/${name}` };
      });
    const runIn = (project: string, side: 'board' | 'code', ticketRef: string): Promise<string> =>
      asOwner(async (c) => {
        const r = await c.query<{ id: string }>(
          `insert into runs (org_id, project_id, agent_id, command, trigger_type, trigger_config, skill_name, ticket_ref,
             ticket_kind, ticket_number, checkout_ref, args, status, trigger_source, ticket_side, ticket_url)
           values ($1, $2, $3, 'fix', 'command', '{"command":"fix"}'::jsonb, 'fix', $4, $5, $6, 'main', 'x', 'starting',
             'manual', $7, '${TICKET_URL}') returning id`,
          [ORG, project, AGENT, ticketRef, side === 'code' ? 'pr' : 'issue', side === 'code' ? 12 : null, side],
        );
        return r.rows[0]?.id ?? '';
      });

    it('BR-4: the token is minted from the repository side connection identity, whichever side the ticket is on', async () => {
      const acts = createRunActivities(deps());
      for (const [side, ref] of [
        ['board', 'FB-30'],
        ['code', '12'],
      ] as const) {
        const ctx = await ctxFor(await seedSplitRun(side, ref));
        await acts.createRunSecretAndJob(ctx);
        await acts.deleteJob(ctx);
        await acts.deleteRunVolume(ctx);
      }
      expect(seen.mints).toEqual([
        { connectionId: codeConnection, repoPath: 'dev/demo' },
        { connectionId: codeConnection, repoPath: 'dev/demo' },
      ]);
      expect(seen.mints.some((m) => m.connectionId === boardConnection)).toBe(false);
    });

    it('BR-5: two projects mint from their own identities', async () => {
      const other = await secondProject('second-a');
      const acts = createRunActivities(deps());
      const first = await ctxFor(await seedSplitRun('board', 'FB-31'));
      const second = await ctxFor(await runIn(other.id, 'board', 'FB-32'));
      await acts.createRunSecretAndJob(first);
      await acts.createRunSecretAndJob(second);
      expect(seen.mints).toEqual([
        { connectionId: codeConnection, repoPath: 'dev/demo' },
        { connectionId: other.code, repoPath: other.repoPath },
      ]);
      for (const ctx of [first, second]) {
        await acts.deleteJob(ctx);
        await acts.deleteRunVolume(ctx);
      }
    });

    it("#532: no run gets any project's board variables, its own or another's (BR-40)", async () => {
      const other = await secondProject('second-board-env');
      pluginBoardEnv = {
        [boardConnection]: { BOARD_TOKEN: 'first-board-token-1111' },
        [other.board]: { BOARD_TOKEN: 'second-board-token-2222' },
      };
      const acts = createRunActivities(deps());
      const first = await ctxFor(await seedSplitRun('board', 'FB-36'));
      const second = await ctxFor(await runIn(other.id, 'board', 'FB-37'));
      await acts.createRunSecretAndJob(first);
      await acts.createRunSecretAndJob(second);
      for (const ctx of [first, second]) {
        const seenBy = JSON.stringify({
          secret: await kube.readSecret(`run-${ctx.runId}`),
          env: await kube.podEnv(`run-${ctx.runId}`),
        });
        expect(seenBy).not.toContain('board-token-');
        expect(seenBy).not.toContain('BOARD_TOKEN');
      }
      for (const ctx of [first, second]) {
        await acts.deleteJob(ctx);
        await acts.deleteRunVolume(ctx);
      }
    });

    it('BR-7, BR-28: after a key replacement the next refresh mints from the new App and the pod is not restarted', async () => {
      // The stub plugin names its token after the credential the host bound for the call.
      let bound = '';
      const base = pluginHost(() => ({
        token: `ghs_from_${bound}_ABCDEFGHIJKLMNOPQRST`,
        expiresAt: new Date(Date.now() + 3_600_000).toISOString(),
      }));
      const host: PluginHost = {
        ...base,
        load: async (orgId, connectionId) => {
          const connection = await base.load(orgId, connectionId);
          bound = (await secrets.get(connectionSecretName(orgId, connectionId)))?.privateKey ?? 'none';
          return connection;
        },
      };
      await base.saveCredential(ORG, codeConnection, { privateKey: 'keyone' });
      let jobs = 0;
      const kubeCounting = wrapKube({
        ensureJob: async (spec) => {
          jobs += 1;
          await kube.ensureJob(spec);
        },
      });
      const runId = await seedSplitRun('board', 'FB-33');
      const ctx = await ctxFor(runId);
      const acts = createRunActivities(deps({ host, kube: kubeCounting }));
      await acts.createRunSecretAndJob(ctx);
      const name = `run-${runId}`;
      expect((await kube.readSecret(name))?.['workspace-token']).toContain('ghs_from_keyone_');

      // The admin replaces the App's private key on the connection.
      await base.saveCredential(ORG, codeConnection, { privateKey: 'keytwo' });
      await acts.refreshWorkspaceToken(ctx);
      expect((await kube.readSecret(name))?.['workspace-token']).toContain('ghs_from_keytwo_');
      expect(jobs).toBe(1);
      expect(await kube.getRunPod(name)).not.toBeNull();
      await acts.deleteJob(ctx);
      await acts.deleteRunVolume(ctx);
      await base.saveCredential(ORG, codeConnection, {});
    });

    it('BR-9, BR-12: an old platform-App connection fails the start with a reason that holds no secret, creating nothing', async () => {
      const PLATFORM_KEY = 'platform-app-private-key-MUST-NOT-LEAK';
      const old = await secondProject('second-old');
      await asOwner((c) =>
        c.query(`update connections set status = 'revoked', config = '{"method":"app"}' where id = $1`, [old.code]),
      );
      const host = pluginHost();
      await host.saveCredential(ORG, old.code, { privateKey: PLATFORM_KEY });
      mintFailure = new ProviderReauthRequiredError();
      const runId = await runIn(old.id, 'board', 'FB-34');
      const ctx = await ctxFor(runId);
      const err = await createRunActivities(deps({ host }))
        .createRunSecretAndJob(ctx)
        .catch((e: unknown) => e);
      expect(err).toBeInstanceOf(ApplicationFailure);
      expect((err as ApplicationFailure).nonRetryable).toBe(true);
      expect((err as ApplicationFailure).type).toBe('ProviderReauthRequired');
      expect((err as ApplicationFailure).message).toBe('create run Job: the connection needs to be reconnected');
      expect((err as ApplicationFailure).message).not.toContain(PLATFORM_KEY);
      expect(await kube.readSecret(`run-${runId}`)).toBeNull();
      expect(await kube.getRunPod(`run-${runId}`)).toBeNull();
    });

    it("BR-34: the result comment goes to the run's ticket through that side's connection", async () => {
      const other = await secondProject('second-b');
      const acts = createRunActivities(deps());
      await acts.postComment(await ctxFor(await runIn(other.id, 'board', 'FB-35')), 'finish', { status: 'succeeded' });
      await acts.postComment(await ctxFor(await runIn(other.id, 'code', '12')), 'finish', { status: 'succeeded' });
      expect(seen.boardComments).toEqual([{ connectionId: other.board, boardPath: other.boardPath, ref: 'FB-35' }]);
      expect(seen.changeRequestComments).toEqual([{ connectionId: other.code, repoPath: other.repoPath, ref: '12' }]);
    });
  });

  it('BR-27: a refresh that needs a reconnect fails for good but keeps the Secret; after the reconnect the next refresh restores git', async () => {
    const runId = await seedSplitRun('board', 'FB-12');
    const ctx = await ctxFor(runId);
    const { host } = rotatingHost();
    const acts = createRunActivities(deps({ host }));
    await acts.createRunSecretAndJob(ctx);
    const name = `run-${runId}`;
    const before = await kube.readSecret(name);

    mintFailure = new ProviderReauthRequiredError();
    const err = await acts.refreshWorkspaceToken(ctx).catch((e: unknown) => e);
    expect(err).toBeInstanceOf(ApplicationFailure);
    expect((err as ApplicationFailure).nonRetryable).toBe(true);
    expect((err as ApplicationFailure).type).toBe('ProviderReauthRequired');
    // The run keeps what it has: the Secret and the pod are untouched.
    expect(await kube.readSecret(name)).toEqual(before);
    expect(await kube.getRunPod(name)).not.toBeNull();

    mintFailure = null;
    await acts.refreshWorkspaceToken(ctx);
    expect((await kube.readSecret(name))?.['workspace-token']).not.toBe(before?.['workspace-token']);
    expect((await kube.readSecret(name))?.['workspace-token']).toMatch(/^ghs_rotated/);
    await acts.deleteJob(ctx);
    await acts.deleteRunVolume(ctx);
  });
});

describe('postComment finish after a re-open', () => {
  it('posts a finish comment again when the end status differs, and once per status', async () => {
    const runId = await seedRun('x');
    const ctx = await ctxFor(runId);
    const acts = createRunActivities(deps());
    const before = (await store.listPosted()).length;
    await acts.postComment(ctx, 'finish', { status: 'succeeded' });
    await acts.postComment(ctx, 'finish', { status: 'succeeded' });
    expect((await store.listPosted()).slice(before)).toHaveLength(1);
    const failed = { status: 'failed' as const, exitCode: 1, failureReason: 'agent exited with code 1' };
    await acts.postComment(ctx, 'finish', failed);
    await acts.postComment(ctx, 'finish', failed);
    const posted = (await store.listPosted()).slice(before);
    expect(posted).toHaveLength(2);
    expect(posted[0]?.body).toContain('**succeeded**');
    expect(posted[1]?.body).toContain('**failed**');
    const { run, events } = await load(runId);
    expect(run?.outbox.finish).toMatchObject({ status: 'failed' });
    expect(events.filter((e) => e.type === 'comment').map((e) => e.payload.kind)).toEqual(['finish', 'finish']);
  });

  it('treats a finish marker without a status (written before this change) as already posted', async () => {
    const runId = await seedRun('x');
    const ctx = await ctxFor(runId);
    await withOrg(db, ORG, (tx) =>
      tx
        .update(runs)
        .set({ outbox: { finish: { commentId: 'c1', at: new Date().toISOString() } } })
        .where(eq(runs.id, runId)),
    );
    const acts = createRunActivities(deps());
    const before = (await store.listPosted()).length;
    await acts.postComment(ctx, 'finish', { status: 'failed' });
    expect((await store.listPosted()).slice(before)).toHaveLength(0);
  });
});

describe('postComment setup failure', () => {
  it('says setup failed and the agent did not start, with the reason and the run link', async () => {
    const runId = await seedRun('x');
    const ctx = await ctxFor(runId);
    const acts = createRunActivities(deps());
    const before = (await store.listPosted()).length;
    await acts.postComment(ctx, 'finish', {
      status: 'failed',
      exitCode: 1,
      failureReason: 'setup failed (exit 1)',
      failureStage: 'setup',
    });
    const body = (await store.listPosted()).slice(before)[0]?.body ?? '';
    const number = (await load(runId)).run?.number;
    expect(body.split('\n').filter((l) => l !== '')).toEqual([
      `Agent Desk run #${number} failed during workspace setup; the agent did not start.`,
      'Reason: setup failed (exit 1)',
      `Run: http://localhost:5173/o/acme/p/${projectId}/runs/${number}`,
    ]);
  });
});

describe('reconcile', () => {
  it('deletes Jobs whose run is final, missing or whose workflow is closed; releases leaked gate slots', async () => {
    const acts = createRunActivities(deps());
    const finalRun = await seedRun('x', 'running');
    const liveRun = await seedRun('x', 'running');
    const closedRun = await seedRun('x', 'running');
    for (const id of [finalRun, liveRun, closedRun]) await acts.createRunSecretAndJob(await ctxFor(id));
    await asOwner((c) => c.query(`update runs set status = 'succeeded' where id = $1`, [finalRun]));
    // A Job labelled with an org that has no such run.
    await kube.ensureJob({
      metadata: {
        name: 'run-66666666-6666-4666-8666-666666666666',
        labels: {
          'agentdesk/run-id': '66666666-6666-4666-8666-666666666666',
          'agentdesk/org-id': '77777777-7777-4777-8777-777777777777',
          'agentdesk/project-id': projectId,
        },
      },
      spec: {
        template: { spec: { containers: [{ name: 'agent', env: [{ name: 'PROMPT', value: '--fake-pending' }] }] } },
      },
    });

    const released: { projectId: string; runId: string }[] = [];
    const temporal: ReconcileTemporal = {
      isWorkflowOpen: async (id) => id === `run-${liveRun}`,
      listOpenGateProjectIds: async () => [projectId],
      resourceGateRuns: async () => [],
      releaseResourceSlot: async () => undefined,
      gateRuns: async () => [liveRun, closedRun],
      releaseSlot: async (p, r) => void released.push({ projectId: p, runId: r }),
    };
    const out = await reconcile({ db, kube, temporal, setupTest: SETUP_LIMITS });
    const left = (await kube.listRunJobs()).map((j) => j.runId);
    expect(left).toContain(liveRun);
    expect(left).not.toContain(finalRun);
    expect(left).not.toContain(closedRun);
    expect(left).not.toContain('66666666-6666-4666-8666-666666666666');
    expect(await kube.readSecret(`run-${finalRun}`)).toBeNull();
    expect(released).toEqual([{ projectId, runId: closedRun }]);
    expect(out).toEqual({ deletedJobs: 3, deletedSecrets: 0, releasedSlots: 1, ...NO_SETUP_TEST_DELETES });
    await acts.deleteJob(await ctxFor(liveRun));
  });
});

describe('reconcile: run Secrets without a Job', () => {
  it('deletes Secrets of final runs, closed workflows and Job-less live runs; keeps an in-flight create', async () => {
    const labels = (runId: string) => ({
      'agentdesk/run-id': runId,
      'agentdesk/org-id': ORG,
      'agentdesk/project-id': projectId,
    });
    const finalRun = await seedRun('x', 'failed');
    const closedRun = await seedRun('x', 'idle');
    const jobGoneRun = await seedRun('x', 'running');
    const creatingRun = await seedRun('x', 'starting');
    for (const id of [finalRun, closedRun, jobGoneRun, creatingRun]) {
      await kube.ensureSecret(`run-${id}`, { REPO_CLONE_URL: 'https://t@x.invalid/r.git' }, labels(id));
    }
    const open = new Set([`run-${jobGoneRun}`, `run-${creatingRun}`]);
    const out = await reconcile({
      db,
      kube,
      setupTest: SETUP_LIMITS,
      temporal: {
        isWorkflowOpen: async (id) => open.has(id),
        listOpenGateProjectIds: async () => [],
        resourceGateRuns: async () => [],
        releaseResourceSlot: async () => undefined,
        gateRuns: async () => [],
        releaseSlot: async () => undefined,
      },
    });
    expect(out).toEqual({ deletedJobs: 0, deletedSecrets: 3, releasedSlots: 0, ...NO_SETUP_TEST_DELETES });
    for (const id of [finalRun, closedRun, jobGoneRun]) expect(await kube.readSecret(`run-${id}`)).toBeNull();
    expect(await kube.readSecret(`run-${creatingRun}`)).not.toBeNull();
    await kube.deleteSecret(`run-${creatingRun}`);
  });
});

describe('no leaked fake pods', () => {
  it('every process this suite started is gone after deleteJob/ensureJobGone', async () => {
    await kube.killAll();
    const alive = (await kube.processIds()).filter(({ pid }) => {
      try {
        process.kill(pid, 0);
        return true;
      } catch {
        return false;
      }
    });
    expect(alive).toEqual([]);
  });
});

describe('postComment paused', () => {
  it('posts once across two calls, with the run link, and records the outbox key', async () => {
    const runId = await seedRun('x', 'paused');
    const ctx = await ctxFor(runId);
    const acts = createRunActivities(deps());
    const before = (await store.listPosted()).length;
    await acts.postComment(ctx, 'paused');
    await acts.postComment(ctx, 'paused');
    const posted = (await store.listPosted()).slice(before);
    expect(posted).toHaveLength(1);
    const number = (await load(runId)).run?.number;
    expect(posted[0]?.body).toContain('is paused');
    expect(posted[0]?.body).not.toContain('finished');
    expect(posted[0]?.body).toContain(`http://localhost:5173/o/acme/p/${projectId}/runs/${number}`);
    const { run, events } = await load(runId);
    expect(Object.keys(run?.outbox ?? {})).toEqual(['paused']);
    expect(events.filter((e) => e.type === 'comment').map((e) => e.payload.kind)).toEqual(['paused']);
  });
});

describe('postComment question', () => {
  const setIdle = (runId: string, note: string | null, idleSince: string) =>
    asOwner((c) =>
      c.query(`update runs set status = 'idle', agent_note = $2, idle_since = $3 where id = $1`, [
        runId,
        note,
        idleSince,
      ]),
    );
  const postedSince = async (before: number) => (await store.listPosted()).slice(before);

  it('posts the first line, the note quoted line by line, the /reply hint and the run link, once per entry', async () => {
    const runId = await seedRun('x', 'idle');
    await setIdle(runId, 'Which database?\n/stop\nPostgres or MySQL', '2026-11-12T00:00:00Z');
    const ctx = await ctxFor(runId);
    const acts = createRunActivities(deps());
    const before = (await store.listPosted()).length;
    await acts.postComment(ctx, 'question');
    await acts.postComment(ctx, 'question');
    const posted = await postedSince(before);
    expect(posted).toHaveLength(1);
    const number = (await load(runId)).run?.number;
    const body = posted[0]?.body ?? '';
    expect(body.split('\n')[0]).toBe(`Agent Desk run #${number} is waiting for your answer.`);
    expect(body).toContain('> Which database?\n> /stop\n> Postgres or MySQL');
    expect(body.split('\n').filter((l) => l.startsWith('/'))).toEqual([]);
    expect(body).toContain('/reply <your answer>');
    expect(body).toContain(`http://localhost:5173/o/acme/p/${projectId}/runs/${number}`);
  });

  it('posts again when the run enters Needs you again', async () => {
    const runId = await seedRun('x', 'idle');
    const ctx = await ctxFor(runId);
    const acts = createRunActivities(deps());
    const before = (await store.listPosted()).length;
    await setIdle(runId, 'first?', '2026-11-12T00:00:00Z');
    await acts.postComment(ctx, 'question');
    await setIdle(runId, 'second?', '2026-11-12T01:00:00Z');
    await acts.postComment(ctx, 'question');
    const posted = await postedSince(before);
    expect(posted.map((p) => (p.body.includes('first?') ? 'first' : 'second'))).toEqual(['first', 'second']);
  });

  it('caps the note at 500 characters', async () => {
    const runId = await seedRun('x', 'idle');
    await setIdle(runId, `${'a'.repeat(700)}END`, '2026-11-12T00:00:00Z');
    const acts = createRunActivities(deps());
    const before = (await store.listPosted()).length;
    await acts.postComment(await ctxFor(runId), 'question');
    const body = (await postedSince(before))[0]?.body ?? '';
    expect(body).toContain('a'.repeat(500));
    expect(body).not.toContain('a'.repeat(501));
    expect(body).not.toContain('END');
  });

  it('redacts a secret in the note', async () => {
    const runId = await seedRun('x', 'idle');
    await setIdle(runId, 'token ghp_abcdefghijklmnopqrstuvwxyz0123456789 ok?', '2026-11-12T00:00:00Z');
    const acts = createRunActivities(deps());
    const before = (await store.listPosted()).length;
    await acts.postComment(await ctxFor(runId), 'question');
    expect((await postedSince(before))[0]?.body).not.toContain('ghp_abcdefghijklmnopqrstuvwxyz0123456789');
  });

  it('neutralises an @mention in the note so the quote pings nobody', async () => {
    const runId = await seedRun('x', 'idle');
    await setIdle(runId, 'Ask @octocat or @org/team?', '2026-11-12T00:00:00Z');
    const acts = createRunActivities(deps());
    const before = (await store.listPosted()).length;
    await acts.postComment(await ctxFor(runId), 'question');
    const body = (await postedSince(before))[0]?.body ?? '';
    expect(body).not.toMatch(/@[A-Za-z0-9]/);
    expect(body.split(String.fromCharCode(0x200b)).join('')).toContain('> Ask @octocat or @org/team?');
  });

  it('caps the note by code points: a surrogate pair at the cap is never split', async () => {
    const runId = await seedRun('x', 'idle');
    await setIdle(runId, `${'a'.repeat(499)}😀tail`, '2026-11-12T00:00:00Z');
    const acts = createRunActivities(deps());
    const before = (await store.listPosted()).length;
    await acts.postComment(await ctxFor(runId), 'question');
    const body = (await postedSince(before))[0]?.body ?? '';
    expect(body).toContain(`${'a'.repeat(499)}😀`);
    expect(body).not.toContain('tail');
    expect(body).not.toMatch(/[\ud800-\udbff](?![\udc00-\udfff])/);
  });

  it('a failed reply resume is told on the ticket even after the paused comment was posted', async () => {
    const runId = await seedRun('x', 'paused');
    const ctx = await ctxFor(runId);
    const acts = createRunActivities(deps());
    const before = (await store.listPosted()).length;
    await acts.postComment(ctx, 'paused');
    await acts.postComment(ctx, 'reply_failed');
    const posted = await postedSince(before);
    expect(posted).toHaveLength(2);
    expect(posted[1]?.body).toContain('could not resume from your reply');
    expect(posted[1]?.body).toContain('still waiting');
  });

  it('the paused comment tells how to reply', async () => {
    const runId = await seedRun('x', 'paused');
    const acts = createRunActivities(deps());
    const before = (await store.listPosted()).length;
    await acts.postComment(await ctxFor(runId), 'paused');
    expect((await postedSince(before))[0]?.body).toContain('/reply <your answer>');
  });
});

describe('postComment queued', () => {
  it('posts once across two calls, says the slots are in use, links the run and records the outbox key', async () => {
    const runId = await seedRun('x', 'queued');
    const ctx = await ctxFor(runId);
    const acts = createRunActivities(deps());
    const before = (await store.listPosted()).length;
    await acts.postComment(ctx, 'queued');
    await acts.postComment(ctx, 'queued');
    const posted = (await store.listPosted()).slice(before);
    expect(posted).toHaveLength(1);
    const number = (await load(runId)).run?.number;
    expect(posted[0]?.body).toContain(`run #${number}`);
    expect(posted[0]?.body).toContain('queued');
    expect(posted[0]?.body).toContain('slot');
    expect(posted[0]?.body).not.toContain('started');
    expect(posted[0]?.body).toContain(`http://localhost:5173/o/acme/p/${projectId}/runs/${number}`);
    const { run, events } = await load(runId);
    expect(Object.keys(run?.outbox ?? {})).toEqual(['queued']);
    expect(events.filter((e) => e.type === 'comment').map((e) => e.payload.kind)).toEqual(['queued']);
  });
});

describe('resume mode', () => {
  const RESUME_LINES = ['agentdesk: session started'];

  /** A pod that has already exited with `exitCode` after logging `lines` (a new pod: its log starts at line 1). */
  function exitedPodKube(lines: string[], exitCode: number): KubeGateway {
    return wrapKube({
      getRunPod: async (name) => ({ name, phase: 'Succeeded', pendingSince: null, reason: null, exitCode }),
      streamLogs: async function* () {
        for (const l of lines) yield l;
      },
      readSecret: async () => ({ x: 'y' }),
    });
  }

  /** The first pod's session and the resume's `starting` write, as the workflow leaves them before the resumed pod. */
  async function seedParkedAndRestarted(): Promise<RunContext> {
    const runId = await seedRun('x', 'paused');
    // The first pod: its log lines were 1..N, so the resumed pod's line 1 collides with a stored line.
    await withOrg(db, ORG, async (tx) => {
      await appendRunEvent(tx, ORG, { runId, type: 'lifecycle', payload: { line: 1, kind: 'session_started' } });
      await appendRunEvent(tx, ORG, { runId, type: 'scrollback', payload: { line: 2, text: 'old', truncated: false } });
    });
    await setRunStatus(db, {
      orgId: ORG,
      runId,
      status: 'queued',
      reopen: true,
      keepAgentNote: true,
      at: new Date().toISOString(),
    });
    await setRunStatus(db, {
      orgId: ORG,
      runId,
      status: 'starting',
      keepAgentNote: true,
      at: new Date().toISOString(),
    });
    return ctxFor(runId);
  }

  it('followPodLogs with resume: stores and signals session_started, writes no running status', async () => {
    const ctx = await seedParkedAndRestarted();
    const k = exitedPodKube(RESUME_LINES, 0);
    const f = follow(ctx, deps({ kube: k }), undefined, { resume: true });
    const result = await f.promise;
    expect(result).toMatchObject({ exitCode: 0, agentStarted: true });
    expect(result.resumeFailed).toBeUndefined();
    const { run, events } = await load(ctx.runId);
    // The resumed pod's line 1 is not mistaken for the first pod's line 1.
    expect(events.filter((e) => e.payload.kind === 'session_started')).toHaveLength(2);
    expect(run?.status).toBe('starting');
    expect(await statuses(ctx.runId)).toEqual(['queued', 'starting']);
    expect(signals.filter((s) => s.runId === ctx.runId && s.signal === 'sessionStarted')).toHaveLength(1);
  });

  it('a fresh start still writes running at session_started and also signals sessionStarted', async () => {
    const runId = await seedRun('x', 'starting');
    const ctx = await ctxFor(runId);
    await follow(ctx, deps({ kube: exitedPodKube(RESUME_LINES, 0) })).promise;
    expect(await statuses(runId)).toEqual(['running']);
    expect(signals.filter((s) => s.runId === runId && s.signal === 'sessionStarted')).toHaveLength(1);
  });

  it('exit 79 before session_started is resumeFailed, not a setup failure, even with an earlier session on record', async () => {
    const ctx = await seedParkedAndRestarted();
    const result = await follow(ctx, deps({ kube: exitedPodKube([], 79) }), undefined, { resume: true }).promise;
    expect(result).toMatchObject({ exitCode: 79, agentStarted: false, resumeFailed: true });
    expect(result.failureStage).toBeUndefined();
    expect(signals.filter((s) => s.runId === ctx.runId && s.signal === 'sessionStarted')).toHaveLength(0);
  });

  it('exit 79 after session_started is not resumeFailed', async () => {
    const ctx = await seedParkedAndRestarted();
    const result = await follow(ctx, deps({ kube: exitedPodKube(RESUME_LINES, 79) }), undefined, { resume: true })
      .promise;
    expect(result.resumeFailed).toBeUndefined();
    expect(result.agentStarted).toBe(true);
  });

  it('createRunSecretAndJob with resume: resume mode, no prompt, the given deadline, claim reused', async () => {
    const runId = await seedRun('do not pass again', 'queued');
    const ctx = await ctxFor(runId);
    let spec: Parameters<KubeGateway['ensureJob']>[0] | undefined;
    const k = wrapKube({
      ensureJob: async (j) => {
        spec = j;
        await kube.ensureJob(j);
      },
    });
    const acts = createRunActivities(deps({ kube: k }));
    await acts.createRunSecretAndJob(ctx, { resume: true, deadlineSeconds: 5000 });
    const env = await kube.podEnv(`run-${runId}`);
    expect(env?.RUN_MODE).toBe('resume');
    expect(env?.PROMPT).toBeUndefined();
    expect(spec?.spec?.activeDeadlineSeconds).toBe(5000 + 120);
    expect(await kube.listRunVolumeClaims()).toContainEqual(expect.objectContaining({ name: `run-${runId}` }));
    await acts.deleteJob(ctx);
    await acts.deleteRunVolume(ctx);
  });

  describe('RESUME_NOTE', () => {
    const note = { end: { kind: 'agent_exit', exitCode: 1 } } as const;
    const envAfter = async (opts: Parameters<RunActivities['createRunSecretAndJob']>[1]) => {
      const runId = await seedRun('x', 'queued');
      const ctx = await ctxFor(runId);
      const acts = createRunActivities(deps());
      await acts.createRunSecretAndJob(ctx, opts);
      const env = await kube.podEnv(`run-${runId}`);
      await acts.deleteJob(ctx);
      await acts.deleteRunVolume(ctx);
      return env;
    };

    it('a resume with a note starts the pod with the fixed note text', async () => {
      expect((await envAfter({ resume: true, note }))?.RESUME_NOTE).toBe(
        'Agent Desk: your last session was killed (agent CLI exited with code 1). Resumed. Background processes and /tmp are gone.',
      );
    });

    it('a reply note reaches the pod whole: shell characters and a 65,536-character text stay data', async () => {
      const text = `start $(touch x) "q"\n/stop\n${'x'.repeat(65_536)} end`;
      const env = await envAfter({ resume: true, note: { kind: 'reply', login: 'octo', text } });
      expect(env?.RESUME_NOTE).toBe(`Agent Desk: octo answered on the ticket:\n${text}`);
    });

    it('an automatic resume names the try', async () => {
      const env = await envAfter({ resume: true, note: { ...note, try: 2, max: 5 } });
      expect(env?.RESUME_NOTE).toContain('Resumed, try 2/5. ');
    });

    it('a resume without a note and a fresh start with a note have no RESUME_NOTE', async () => {
      expect((await envAfter({ resume: true }))?.RESUME_NOTE).toBeUndefined();
      expect((await envAfter({ note }))?.RESUME_NOTE).toBeUndefined();
    });
  });

  it('createRunSecretAndJob with resume starts a NEW pod after a park, not the finished one', async () => {
    const runId = await seedRun('park me', 'starting');
    const ctx = await ctxFor(runId);
    const acts = createRunActivities(deps());
    await acts.createRunSecretAndJob(ctx);
    expect((await kube.podEnv(`run-${runId}`))?.RUN_MODE).not.toBe('resume');
    await until(async () => (await kube.getRunPod(`run-${runId}`))?.phase === 'Running');
    // The idle end: the session is killed, the pod exits 0 and the finished Job is left behind.
    await acts.endSession(ctx);
    const finished = await until(async () => {
      const pod = await kube.getRunPod(`run-${runId}`);
      return pod?.exitCode === 0 ? pod : null;
    });
    expect(finished.phase).toBe('Succeeded');
    // Park: the Job and Secret go (the volume stays), so the resume cannot adopt the finished pod.
    await acts.deleteJob(ctx);
    expect(await kube.getRunPod(`run-${runId}`)).toBeNull();
    expect((await kube.listRunVolumeClaims()).some((c) => c.runId === runId)).toBe(true);
    await acts.createRunSecretAndJob(ctx, { resume: true });
    expect((await kube.podEnv(`run-${runId}`))?.RUN_MODE).toBe('resume');
    const resumed = await until(async () => {
      const pod = await kube.getRunPod(`run-${runId}`);
      return pod?.phase === 'Running' ? pod : null;
    });
    expect(resumed.exitCode).toBeNull();
    await acts.deleteJob(ctx);
    await acts.deleteRunVolume(ctx);
  });

  it('createRunSecretAndJob with resume while the old pod is still there fails retryably and creates nothing', async () => {
    const runId = await seedRun('x', 'queued');
    const ctx = await ctxFor(runId);
    const created: string[] = [];
    const k = wrapKube({
      // The old Job is still being deleted (foreground deletion): its pod is still listed.
      getRunPod: async (name) => ({ name, phase: 'Running', pendingSince: null, reason: null, exitCode: null }),
      ensureSecret: async (n, d, l) => {
        created.push(`secret:${n}`);
        await kube.ensureSecret(n, d, l);
      },
      ensureJob: async (j) => {
        created.push(`job:${j.metadata?.name ?? ''}`);
        await kube.ensureJob(j);
      },
    });
    const err = await createRunActivities(deps({ kube: k }))
      .createRunSecretAndJob(ctx, { resume: true })
      .catch((e: unknown) => e);
    expect(err).toBeInstanceOf(ApplicationFailure);
    expect((err as ApplicationFailure).nonRetryable).toBe(false);
    expect(created).toEqual([]);
    expect(await kube.readSecret(`run-${runId}`)).toBeNull();
  });

  it('createRunSecretAndJob with resume reads the agent and credential fresh from the database', async () => {
    const runId = await seedRun('x', 'queued');
    // The context was loaded when the agent was gone; the run row has an agent now.
    const stale = { ...(await ctxFor(runId)), agentId: null };
    const acts = createRunActivities(deps());
    await acts.createRunSecretAndJob(stale, { resume: true });
    expect((await kube.podEnv(`run-${runId}`))?.CLAUDE_CODE_OAUTH_TOKEN).toBe(CRED);
    await acts.deleteJob(stale);
    await acts.deleteRunVolume(stale);
  });

  it('createRunSecretAndJob with resume and no agent fails non-retryably as NoAgentCredential', async () => {
    const runId = await seedRun('x', 'queued');
    await asOwner((c) => c.query('update runs set agent_id = null where id = $1', [runId]));
    const err = await createRunActivities(deps())
      .createRunSecretAndJob(await ctxFor(runId), { resume: true })
      .catch((e: unknown) => e);
    expect(err).toBeInstanceOf(ApplicationFailure);
    expect((err as ApplicationFailure).nonRetryable).toBe(true);
    expect((err as ApplicationFailure).type).toBe('NoAgentCredential');
    expect(await kube.readSecret(`run-${runId}`)).toBeNull();
  });

  it('createRunSecretAndJob with resume and no credential fails non-retryably as NoAgentCredential', async () => {
    const runId = await seedRun('x', 'queued');
    const ctx = await ctxFor(runId);
    const empty = new MemorySecretStore();
    const err = await createRunActivities(deps({ secrets: empty }))
      .createRunSecretAndJob(ctx, { resume: true })
      .catch((e: unknown) => e);
    expect((err as ApplicationFailure).type).toBe('NoAgentCredential');
    expect((err as ApplicationFailure).nonRetryable).toBe(true);
    expect(await kube.readSecret(`run-${runId}`)).toBeNull();
  });
});

describe('usage lines', () => {
  const uline = (entry: Record<string, unknown>) =>
    `agentdesk: usage ${Buffer.from(JSON.stringify(entry), 'utf8').toString('base64')}`;
  const podLogging = (lines: string[]): KubeGateway =>
    wrapKube({
      getRunPod: async (name) => ({ name, phase: 'Succeeded', pendingSince: null, reason: null, exitCode: 0 }),
      streamLogs: async function* () {
        for (const l of lines) yield l;
      },
      readSecret: async () => ({ x: 'y' }),
    });

  it('are stored in run_usage_entries and not written to run_events', async () => {
    const runId = await seedRun('x', 'starting');
    const ctx = await ctxFor(runId);
    const kube1 = podLogging([
      'agentdesk: session started',
      uline({ id: 'm1', model: 'sonnet', inputTokens: 10, outputTokens: 2 }),
      uline({ id: 'm1', model: 'sonnet', inputTokens: 10, outputTokens: 40 }),
      uline({ id: 'm2', model: 'sonnet', inputTokens: 5, outputTokens: 6 }),
    ]);
    await follow(ctx, deps({ kube: kube1 })).promise;
    const rows = await withOrg(db, ORG, (tx) =>
      tx.select().from(runUsageEntries).where(eq(runUsageEntries.runId, runId)).orderBy(runUsageEntries.sourceId),
    );
    expect(rows.map((r) => [r.sourceId, r.inputTokens, r.outputTokens])).toEqual([
      ['m1', 10, 40],
      ['m2', 5, 6],
    ]);
    const { events } = await load(runId);
    expect(events.filter((e) => e.type === 'lifecycle').map((e) => e.payload.kind)).toEqual(['session_started']);
    expect(JSON.stringify(events)).not.toContain('usage');
    expect(JSON.stringify(events)).not.toContain('sonnet');
  });
});

describe('transcript lines', () => {
  const tline = (entry: Record<string, unknown>) =>
    `agentdesk: transcript ${Buffer.from(JSON.stringify(entry), 'utf8').toString('base64')}`;
  /** A pod that already exited with 0 after logging `lines` (a new pod: its log starts at line 1). */
  const podLogging = (lines: string[]): KubeGateway =>
    wrapKube({
      getRunPod: async (name) => ({ name, phase: 'Succeeded', pendingSince: null, reason: null, exitCode: 0 }),
      streamLogs: async function* () {
        for (const l of lines) yield l;
      },
      readSecret: async () => ({ x: 'y' }),
    });
  const stored = (runId: string) =>
    withOrg(db, ORG, (tx) =>
      tx
        .select()
        .from(runTranscriptEntries)
        .where(eq(runTranscriptEntries.runId, runId))
        .orderBy(runTranscriptEntries.seq),
    );

  it('are redacted and stored, and not written to run_events', async () => {
    const runId = await seedRun('x', 'starting');
    const ctx = await ctxFor(runId);
    const entry = { id: 'u1:0', kind: 'user', text: `use ${CRED} please` };
    const kube1 = podLogging([
      'agentdesk: session started',
      tline(entry),
      tline({ id: 't1:0', kind: 'tool', tool: 'Bash', text: 'ls' }),
    ]);
    await follow(ctx, deps({ kube: kube1 })).promise;
    const rows = await stored(runId);
    expect(rows.map((r) => [r.seq, r.sourceId, r.kind, r.tool])).toEqual([
      [1, 'u1:0', 'user', null],
      [2, 't1:0', 'tool', 'Bash'],
    ]);
    expect(rows[0]?.text).toContain('***');
    expect(JSON.stringify(rows)).not.toContain(CRED);
    const { events } = await load(runId);
    expect(events.filter((e) => e.type === 'lifecycle').map((e) => e.payload.kind)).toEqual(['session_started']);
    expect(JSON.stringify(events)).not.toContain('transcript');
    expect(JSON.stringify(events)).not.toContain('use ');
  });

  it('a follower retry re-reading the log stores each entry once', async () => {
    const runId = await seedRun('x', 'starting');
    const ctx = await ctxFor(runId);
    const k = podLogging([
      'agentdesk: session started',
      tline({ id: 'a:0', kind: 'agent', text: 'one' }),
      tline({ id: 'b:0', kind: 'agent', text: 'two' }),
    ]);
    await follow(ctx, deps({ kube: k })).promise;
    await follow(ctx, deps({ kube: k }), { lastLine: 0 }).promise;
    expect((await stored(runId)).map((r) => r.sourceId)).toEqual(['a:0', 'b:0']);
  });

  it('a second pod re-sending the same ids stores nothing new', async () => {
    const runId = await seedRun('x', 'starting');
    const ctx = await ctxFor(runId);
    const a = tline({ id: 'a:0', kind: 'agent', text: 'one' });
    const b = tline({ id: 'b:0', kind: 'agent', text: 'two' });
    await follow(ctx, deps({ kube: podLogging(['agentdesk: session started', a, b]) })).promise;
    // The resumed pod's log restarts at line 1 and re-sends both ids (its start flush), plus one new entry.
    const c = tline({ id: 'c:0', kind: 'agent', text: 'three' });
    await follow(ctx, deps({ kube: podLogging(['agentdesk: session started', b, a, c]) }), undefined, { resume: true })
      .promise;
    expect((await stored(runId)).map((r) => [r.seq, r.sourceId])).toEqual([
      [1, 'a:0'],
      [2, 'b:0'],
      [3, 'c:0'],
    ]);
  });

  it('the heartbeat never passes buffered entries, and a retry from it stores each once', async () => {
    const runId = await seedRun('x', 'starting');
    const ctx = await ctxFor(runId);
    const lines = [
      'agentdesk: session started',
      tline({ id: 'a:0', kind: 'agent', text: 'one' }),
      tline({ id: 'b:0', kind: 'agent', text: 'two' }),
      tline({ id: 'c:0', kind: 'agent', text: 'three' }),
    ];
    let release: () => void = () => undefined;
    const hold = new Promise<void>((r) => (release = r));
    const held = wrapKube({
      getRunPod: async (name) => ({ name, phase: 'Failed', pendingSince: null, reason: null, exitCode: 78 }),
      streamLogs: async function* () {
        yield* lines;
        await hold;
      },
      readSecret: async () => ({ x: 'y' }),
    });
    // The timer that stores buffered entries never fires here, however slow the machine is.
    const timing = { pollMs: 50, heartbeatMs: 20, transcriptFlushMs: 600_000 };
    const f = follow(ctx, deps({ kube: held, timing }));
    // Beats start before line 1 is stored: count from the first one that has it.
    await until(async () => f.beats.filter((b) => lastLineOf(b) >= 1).length >= 4);
    // Only line 1 (session started) is stored; the three entries are buffered.
    const max = Math.max(...f.beats.map(lastLineOf));
    expect(max).toBe(1);
    // Nothing is stored yet, so the rows below can only come from the flush when the pass ends, not from the timer.
    expect(await stored(runId)).toEqual([]);
    f.env.cancel();
    release();
    await expect(f.promise).rejects.toBeInstanceOf(CancelledFailure);
    // A cancel ends the pass without `afterStream`: the buffered entries are still stored before it returns.
    expect((await stored(runId)).map((r) => r.sourceId)).toEqual(['a:0', 'b:0', 'c:0']);
    await follow(ctx, deps({ kube: podLogging(lines) }), { lastLine: max }).promise;
    expect((await stored(runId)).map((r) => r.sourceId)).toEqual(['a:0', 'b:0', 'c:0']);
  });

  it('a burst of 1200 transcript lines is stored in a few transactions, in order (a Stop must not wait behind a backlog)', async () => {
    /** Database transactions one follower pass over `lines` opens, and the run it stored them for. */
    const transactionsFor = async (lines: string[]): Promise<{ runId: string; transactions: number }> => {
      const runId = await seedRun('x', 'starting');
      const ctx = await ctxFor(runId);
      let transactions = 0;
      const counting = {
        ...db,
        orm: {
          transaction: (fn: never) => {
            transactions += 1;
            return (db.orm.transaction as (f: never) => Promise<unknown>)(fn);
          },
        },
      } as unknown as Db;
      await follow(ctx, deps({ db: counting, kube: podLogging(lines) })).promise;
      return { runId, transactions };
    };
    const started = 'agentdesk: session started';
    // What the pass costs without any transcript line (session start, status, end of stream).
    const base = await transactionsFor([started]);
    const burst = await transactionsFor([
      started,
      ...Array.from({ length: 1200 }, (_, i) => tline({ id: `burst-${i}:0`, kind: 'agent', text: `reply ${i}` })),
    ]);
    // One transaction per entry would add 1200; batches of 500 add 3.
    expect(burst.transactions - base.transactions).toBeLessThanOrEqual(5);
    const rows = await stored(burst.runId);
    expect(rows.map((r) => r.seq)).toEqual(Array.from({ length: 1200 }, (_, i) => i + 1));
    expect(rows.map((r) => r.sourceId)).toEqual(Array.from({ length: 1200 }, (_, i) => `burst-${i}:0`));
  }, 60_000);

  it('entries buffered before another log line are stored before that line is handled (the durable line never passes an unstored entry)', async () => {
    const runId = await seedRun('x', 'starting');
    const ctx = await ctxFor(runId);
    let storedWhenNextLineWasRead = -1;
    const kube1 = wrapKube({
      getRunPod: async (name) => ({ name, phase: 'Succeeded', pendingSince: null, reason: null, exitCode: 0 }),
      streamLogs: async function* () {
        yield 'agentdesk: session started';
        yield tline({ id: 'a:0', kind: 'agent', text: 'one' });
        yield tline({ id: 'b:0', kind: 'agent', text: 'two' });
        yield 'plain output line';
        // The follower asks for the next line only after it handled the plain line, well before the 250 ms timer.
        storedWhenNextLineWasRead = (await stored(runId)).length;
        yield 'another plain line';
      },
      readSecret: async () => ({ x: 'y' }),
    });
    await follow(ctx, deps({ kube: kube1 })).promise;
    expect(storedWhenNextLineWasRead).toBe(2);
    expect((await stored(runId)).map((r) => r.sourceId)).toEqual(['a:0', 'b:0']);
  });

  it('a malformed transcript line is an ordinary text line', async () => {
    const runId = await seedRun('x', 'starting');
    const ctx = await ctxFor(runId);
    const bad = 'agentdesk: transcript !!!not-base64';
    const result = await follow(ctx, deps({ kube: podLogging(['agentdesk: session started', bad]) })).promise;
    expect(await stored(runId)).toHaveLength(0);
    expect(result.scrollbackTail).toContain(bad);
  });
});

describe('a credential saved for another address', () => {
  const NAME = `org-${ORG}-agent-${AGENT}`;
  const OTHER = 'mismatched-credential-value-0123456789';
  const setAddress = (address: string | null): Promise<unknown> =>
    asOwner((c) => c.query('update agents set base_url = $1 where id = $2', [address, AGENT]));
  const restore = async (): Promise<void> => {
    await setAddress(null);
    await secrets.put(NAME, { type: 'oauth_token', value: CRED });
  };

  it('a legacy Secret without an address launches only an agent with the default address', async () => {
    try {
      const runId = await seedRun('x');
      const ctx = await ctxFor(runId);
      const acts = createRunActivities(deps());
      await acts.createRunSecretAndJob(ctx);
      expect((await kube.podEnv(`run-${runId}`))?.CLAUDE_CODE_OAUTH_TOKEN).toBe(CRED);
      await acts.deleteJob(ctx);
      await acts.deleteRunVolume(ctx);

      await setAddress('https://gw.example.com');
      const runId2 = await seedRun('x');
      const err = await createRunActivities(deps())
        .createRunSecretAndJob(await ctxFor(runId2))
        .catch((e: unknown) => e);
      expect((err as ApplicationFailure).nonRetryable).toBe(true);
      expect((err as ApplicationFailure).message).toContain('no credential');
    } finally {
      await restore();
    }
  });

  it('a Secret whose address differs fails the launch non-retryably and creates nothing', async () => {
    try {
      await setAddress('https://new.example.com');
      await secrets.put(NAME, { type: 'oauth_token', value: OTHER, baseUrl: 'https://old.example.com' });
      const runId = await seedRun('x');
      const err = await createRunActivities(deps())
        .createRunSecretAndJob(await ctxFor(runId))
        .catch((e: unknown) => e);
      expect(err).toBeInstanceOf(ApplicationFailure);
      expect((err as ApplicationFailure).nonRetryable).toBe(true);
      expect((err as ApplicationFailure).message).toContain('no credential');
      expect((err as ApplicationFailure).message).not.toContain(OTHER);
      expect(await kube.readSecret(`run-${runId}`)).toBeNull();
      expect(await kube.getRunPod(`run-${runId}`)).toBeNull();
    } finally {
      await restore();
    }
  });

  it('a resume reads the address fresh and fails as NoAgentCredential on a mismatch', async () => {
    try {
      await secrets.put(NAME, { type: 'oauth_token', value: OTHER, baseUrl: 'https://old.example.com' });
      const runId = await seedRun('x', 'queued');
      await setAddress('https://new.example.com');
      const err = await createRunActivities(deps())
        .createRunSecretAndJob(await ctxFor(runId), { resume: true })
        .catch((e: unknown) => e);
      expect((err as ApplicationFailure).type).toBe('NoAgentCredential');
      expect((err as ApplicationFailure).nonRetryable).toBe(true);
    } finally {
      await restore();
    }
  });

  it('TC-16.2: after a failed credential write (new address, metadata cleared, no Secret) no run launches', async () => {
    try {
      await asOwner((c) =>
        c.query(
          'update agents set base_url = $1, credential_secret_name = null, credential_type = null, credential_updated_at = null where id = $2',
          ['https://new.example.com', AGENT],
        ),
      );
      await secrets.delete(NAME);
      const runId = await seedRun('x');
      const err = await createRunActivities(deps())
        .createRunSecretAndJob(await ctxFor(runId))
        .catch((e: unknown) => e);
      expect((err as ApplicationFailure).nonRetryable).toBe(true);
      expect((err as ApplicationFailure).message).toContain('no credential');
      expect(await kube.getRunPod(`run-${runId}`)).toBeNull();
    } finally {
      await asOwner((c) =>
        c.query(
          "update agents set credential_secret_name = $1, credential_type = 'oauth_token', credential_updated_at = now() where id = $2",
          [NAME, AGENT],
        ),
      );
      await restore();
    }
  });

  it('a mismatching Secret is still redacted from a comment, never used to launch', async () => {
    try {
      await setAddress('https://new.example.com');
      await secrets.put(NAME, { type: 'oauth_token', value: OTHER, baseUrl: 'https://old.example.com' });
      const runId = await seedRun('x');
      const ctx = await ctxFor(runId);
      const before = (await store.listPosted()).length;
      await createRunActivities(deps()).postComment(ctx, 'finish', {
        status: 'failed',
        scrollbackTail: `line1\n${OTHER}\nlast line`,
      });
      const posted = (await store.listPosted()).slice(before);
      expect(posted).toHaveLength(1);
      expect(posted[0]?.body).toContain('last line');
      expect(posted[0]?.body).not.toContain(OTHER);
    } finally {
      await restore();
    }
  });
});

describe('per-kind credentials and the run own agent', () => {
  const AUTH_FILE = JSON.stringify({
    tokens: { access_token: 'canary-access-token-0001', nested: { refresh_token: 'canary-refresh-token-0002' } },
    note: 'plain',
  });
  const UPDATED = new Date('2026-05-01T08:00:00.000Z');

  /** A new agent of the project; its credential Secret is written when `secret` is given. */
  async function seedAgent(a: {
    provider: string;
    model: string;
    credType?: string;
    secret?: Record<string, string>;
    baseUrl?: string;
    updatedAt?: Date | null;
  }): Promise<string> {
    const id = await asOwner(async (c) => {
      const r = await c.query<{ id: string }>(
        `insert into agents (org_id, project_id, name, provider, model, credential_type, base_url, credential_updated_at)
         values ($1, $2, $3, $4, $5, $6, $7, $8) returning id`,
        [
          ORG,
          projectId,
          `a-${Math.random()}`,
          a.provider,
          a.model,
          a.credType ?? null,
          a.baseUrl ?? null,
          a.updatedAt === undefined ? UPDATED : a.updatedAt,
        ],
      );
      return r.rows[0]?.id ?? '';
    });
    if (a.secret) await secrets.put(`org-${ORG}-agent-${id}`, a.secret);
    return id;
  }
  async function seedRunFor(agentId: string, model: string | null, status = 'starting'): Promise<string> {
    return asOwner(async (c) => {
      const r = await c.query<{ id: string }>(
        `insert into runs (org_id, project_id, agent_id, model, command, trigger_type, trigger_config, skill_name,
           ticket_ref, ticket_kind, ticket_number, checkout_ref, args, status, trigger_source, ticket_url)
         values ($1, $2, $3, $4, 'fix', 'command', '{"command":"fix"}'::jsonb, 'fix', '7', 'issue', 7, 'main', 'x', $5,
           'manual', '${TICKET_URL}') returning id`,
        [ORG, projectId, agentId, model, status],
      );
      return r.rows[0]?.id ?? '';
    });
  }
  async function launch(runId: string, opts?: { resume?: boolean; kubeGw?: KubeGateway }) {
    const ctx = await ctxFor(runId);
    const acts = createRunActivities(deps(opts?.kubeGw ? { kube: opts.kubeGw } : {}));
    await acts.createRunSecretAndJob(ctx, opts?.resume ? { resume: true } : {});
    const out = { secret: await kube.readSecret(`run-${runId}`), env: await kube.podEnv(`run-${runId}`) };
    await acts.deleteJob(ctx);
    await acts.deleteRunVolume(ctx);
    return out;
  }
  const failureOf = async (runId: string, resume = false) =>
    (await createRunActivities(deps())
      .createRunSecretAndJob(await ctxFor(runId), resume ? { resume: true } : {})
      .catch((e: unknown) => e)) as ApplicationFailure;

  it('limits and credentials follow the run own agent: two agents of one project each get only their own value (BR-45)', async () => {
    const a1 = await seedAgent({
      provider: 'claude',
      model: 'sonnet',
      credType: 'oauth_token',
      secret: { type: 'oauth_token', value: 'sk-ant-oat01-ONLY-FOR-A1' },
    });
    const a2 = await seedAgent({
      provider: 'claude',
      model: 'sonnet',
      credType: 'api_key',
      secret: { type: 'api_key', value: 'sk-ant-api03-ONLY-FOR-A2' },
    });
    const [r1, r2] = [await seedRunFor(a1, 'sonnet'), await seedRunFor(a2, 'sonnet')];
    const [o1, o2] = [await launch(r1), await launch(r2)];
    expect(o1.secret).toMatchObject({ CLAUDE_CODE_OAUTH_TOKEN: 'sk-ant-oat01-ONLY-FOR-A1' });
    expect(JSON.stringify(o1)).not.toContain('ONLY-FOR-A2');
    expect(o2.secret).toMatchObject({ ANTHROPIC_API_KEY: 'sk-ant-api03-ONLY-FOR-A2' });
    expect(JSON.stringify(o2)).not.toContain('ONLY-FOR-A1');
    expect((await ctxFor(r1)).timeoutSeconds).toBe((await ctxFor(r2)).timeoutSeconds);
  });

  it('a resume uses the run agent, not the project default, and the rotated credential with the frozen model (BR-26, BR-37, BR-39)', async () => {
    const own = await seedAgent({
      provider: 'claude',
      model: 'sonnet',
      credType: 'api_key',
      secret: { type: 'api_key', value: 'sk-ant-api03-OLD-VALUE' },
    });
    const other = await seedAgent({
      provider: 'claude',
      model: 'opus',
      credType: 'api_key',
      secret: { type: 'api_key', value: 'sk-ant-api03-THE-OTHER-AGENT' },
    });
    await asOwner((c) => c.query('update agents set is_default = (id = $1) where project_id = $2', [other, projectId]));
    try {
      const runId = await seedRunFor(own, 'haiku', 'paused');
      await secrets.put(`org-${ORG}-agent-${own}`, { type: 'api_key', value: 'sk-ant-api03-NEW-VALUE' });
      await asOwner((c) => c.query(`update agents set model = 'opus' where id = $1`, [own]));
      const o = await launch(runId, { resume: true });
      expect(o.secret).toMatchObject({ ANTHROPIC_API_KEY: 'sk-ant-api03-NEW-VALUE' });
      expect(JSON.stringify(o)).not.toMatch(/OLD-VALUE|THE-OTHER-AGENT/);
      expect(o.env).toMatchObject({ AGENT_MODEL: 'haiku' });
    } finally {
      await asOwner((c) => c.query('update agents set is_default = false where project_id = $1', [projectId]));
    }
  });

  it('a stale-credential resume reports no credential and never reuses another agent value (BR-41)', async () => {
    const own = await seedAgent({ provider: 'claude', model: 'sonnet', credType: 'api_key' });
    await seedAgent({
      provider: 'claude',
      model: 'sonnet',
      credType: 'api_key',
      secret: { type: 'api_key', value: 'sk-ant-api03-SOMEONE-ELSE' },
    });
    const runId = await seedRunFor(own, 'sonnet', 'paused');
    const err = await failureOf(runId, true);
    expect(err.type).toBe('NoAgentCredential');
    expect(err.nonRetryable).toBe(true);
    expect(await kube.readSecret(`run-${runId}`)).toBeNull();
  });

  it('a Claude or Codex agent with no credential still fails at start with the existing reason (BR-41)', async () => {
    for (const provider of ['claude', 'codex']) {
      const id = await seedAgent({ provider, model: 'm' });
      const runId = await seedRunFor(id, 'm');
      const err = await failureOf(runId);
      expect(err.nonRetryable).toBe(true);
      expect(err.message).toContain('the agent has no credential set');
      expect(err.type).toBe('NoAgentCredential');
      expect(await kube.readSecret(`run-${runId}`)).toBeNull();
    }
  });

  it('Codex: api_key goes to its own env name, auth_json goes as the file plus the version, never in the Job spec', async () => {
    const key = await seedAgent({
      provider: 'codex',
      model: 'gpt-x',
      credType: 'api_key',
      secret: { type: 'api_key', value: 'sk-codex-KEY-VALUE-1' },
    });
    const k = await launch(await seedRunFor(key, 'gpt-x'));
    expect(k.secret).toMatchObject({ CODEX_API_KEY: 'sk-codex-KEY-VALUE-1' });
    expect(k.secret).not.toHaveProperty('AGENT_CREDENTIAL_FILE');

    const file = await seedAgent({
      provider: 'codex',
      model: 'gpt-x',
      credType: 'auth_json',
      secret: { type: 'auth_json', value: AUTH_FILE },
    });
    const runId = await seedRunFor(file, 'gpt-x');
    const jobs: unknown[] = [];
    const spy = wrapKube({
      ensureJob: (j) => {
        jobs.push(j);
        return kube.ensureJob(j);
      },
    });
    const o = await launch(runId, { kubeGw: spy });
    expect(o.secret).toEqual(
      expect.objectContaining({ AGENT_CREDENTIAL_FILE: AUTH_FILE, AGENT_CREDENTIAL_VERSION: UPDATED.toISOString() }),
    );
    expect(o.secret).not.toHaveProperty('CODEX_API_KEY');
    expect(o.env).toMatchObject({ AGENT_CREDENTIAL_FILE: AUTH_FILE, AGENT_CREDENTIAL_VERSION: UPDATED.toISOString() });
    const spec = JSON.stringify(jobs);
    expect(spec).not.toContain('canary-access-token-0001');
    expect(spec).not.toContain('canary-refresh-token-0002');
    expect(spec).toContain('AGENT_CREDENTIAL_FILE');
  });

  it('an auth_json credential always carries a non-empty version, even when the agent has no update time', async () => {
    const file = await seedAgent({
      provider: 'codex',
      model: 'gpt-x',
      credType: 'auth_json',
      secret: { type: 'auth_json', value: AUTH_FILE },
      updatedAt: null,
    });
    const o = await launch(await seedRunFor(file, 'gpt-x'));
    expect(o.secret?.AGENT_CREDENTIAL_VERSION).toBeTruthy();
  });

  it('a project secret cannot take the credential file or version key', async () => {
    const file = await seedAgent({
      provider: 'codex',
      model: 'gpt-x',
      credType: 'auth_json',
      secret: { type: 'auth_json', value: AUTH_FILE },
    });
    const rowId = await asOwner(async (c) => {
      const r = await c.query<{ id: string }>(
        `insert into project_env_vars (org_id, project_id, name, kind, value, size_bytes, updated_by, mode)
         values ($1, $2, 'AGENT_CREDENTIAL_VERSION', 'secret', null, 10, 'tester', 'exposed') returning id`,
        [ORG, projectId],
      );
      return r.rows[0]?.id ?? '';
    });
    await secrets.put(projectEnvSecretName(ORG, rowId), { value: 'forged-version' });
    try {
      const err = await failureOf(await seedRunFor(file, 'gpt-x'));
      expect(err.nonRetryable).toBe(true);
      expect(err.type).toBe('ProjectEnvClash');
    } finally {
      await asOwner((c) => c.query('delete from project_env_vars where id = $1', [rowId]));
    }
  });

  it('runs of two agents of one project share the project limit and the same gate (BR-45)', async () => {
    const a = await seedAgent({ provider: 'claude', model: 'sonnet' });
    const b = await seedAgent({ provider: 'opencode', model: '' });
    const ca = await ctxFor(await seedRunFor(a, 'sonnet', 'queued'));
    const cb = await ctxFor(await seedRunFor(b, '', 'queued'));
    expect(ca.maxConcurrentRuns).toBe(3);
    expect(cb.maxConcurrentRuns).toBe(ca.maxConcurrentRuns);
    expect(gateWorkflowId(cb.projectId)).toBe(gateWorkflowId(ca.projectId));
  });

  it('a Copilot agent with an own provider and no model fails at start with the endpoint reason (BR-25)', async () => {
    const baseUrl = 'https://llm.example.com/v1';
    const id = await seedAgent({
      provider: 'github-copilot-cli',
      model: '',
      credType: 'api_key',
      baseUrl,
      secret: { type: 'api_key', value: 'sk-copilot-own-provider-0001', baseUrl },
    });
    const err = await failureOf(await seedRunFor(id, ''));
    expect(err.message).toBe('choose a model for this endpoint');
    expect(err.nonRetryable).toBe(true);
  });

  describe('OpenCode', () => {
    it('with no credential the run starts: no credential key, no credential env, no import (BR-68, BR-41)', async () => {
      const id = await seedAgent({ provider: 'opencode', model: '' });
      const runId = await seedRunFor(id, '');
      const o = await launch(runId);
      expect(o.secret).not.toBeNull();
      expect(Object.keys(o.secret ?? {}).sort()).toEqual(['REPO_CLONE_URL', 'workspace-token'].sort());
      expect(o.env).toMatchObject({ AGENT: 'opencode' });
      expect(o.env).not.toHaveProperty('AGENT_CREDENTIAL_FILE');
      expect(o.env).not.toHaveProperty('AGENTDESK_LLM_API_KEY');
      expect(o.env).not.toHaveProperty('OPENCODE_CONFIG_CONTENT');
    });

    it('the activities stay idempotent when retried with no credential', async () => {
      const id = await seedAgent({ provider: 'opencode', model: '' });
      const runId = await seedRunFor(id, '');
      const ctx = await ctxFor(runId);
      const acts = createRunActivities(deps());
      await acts.createRunSecretAndJob(ctx);
      await acts.createRunSecretAndJob(ctx);
      expect(Object.keys((await kube.readSecret(`run-${runId}`)) ?? {})).not.toContain('AGENT_CREDENTIAL_FILE');
      await acts.deleteJob(ctx);
      await acts.deleteRunVolume(ctx);
    });

    it('a resume with no credential also starts', async () => {
      const id = await seedAgent({ provider: 'opencode', model: '' });
      const o = await launch(await seedRunFor(id, '', 'paused'), { resume: true });
      expect(o.env).toMatchObject({ AGENT: 'opencode' });
    });

    it('an opencode agent that is gone fails a resume as NoAgentCredential', async () => {
      const id = await seedAgent({ provider: 'opencode', model: '' });
      const runId = await seedRunFor(id, '', 'paused');
      await asOwner((c) => c.query('update runs set agent_id = null where id = $1', [runId]));
      expect((await failureOf(runId, true)).type).toBe('NoAgentCredential');
    });

    it('a credential saved for another address is not silently dropped: the run fails', async () => {
      const id = await seedAgent({ provider: 'opencode', model: 'm', credType: 'api_key' });
      await secrets.put(`org-${ORG}-agent-${id}`, {
        type: 'api_key',
        value: 'sk-old-endpoint-key',
        baseUrl: 'https://x.example.com/v1',
      });
      const err = await failureOf(await seedRunFor(id, 'm'));
      expect(err.nonRetryable).toBe(true);
    });

    it('auth_json: the Secret carries the file and the version, and the Job spec and logs never contain the file text', async () => {
      const id = await seedAgent({
        provider: 'opencode',
        model: 'anthropic/claude-sonnet-4-5',
        credType: 'auth_json',
        secret: { type: 'auth_json', value: AUTH_FILE },
      });
      const jobs: unknown[] = [];
      const spy = wrapKube({
        ensureJob: (j) => {
          jobs.push(j);
          return kube.ensureJob(j);
        },
      });
      const o = await launch(await seedRunFor(id, 'anthropic/claude-sonnet-4-5'), { kubeGw: spy });
      expect(o.secret).toMatchObject({
        AGENT_CREDENTIAL_FILE: AUTH_FILE,
        AGENT_CREDENTIAL_VERSION: UPDATED.toISOString(),
      });
      expect(JSON.stringify(jobs)).not.toContain('canary-');
      expect(o.env).toMatchObject({ AGENT_MODEL: 'anthropic/claude-sonnet-4-5' });
      // A sign-in always carries the http transport config (the broker refuses a WebSocket), never an endpoint provider.
      expect(JSON.parse(o.env?.OPENCODE_CONFIG_CONTENT ?? '{}')).toEqual({
        provider: { openai: { options: { transport: 'http' } } },
      });
    });

    it('own endpoint: the key is only in the Secret, the plain Job env holds only the non-secret config', async () => {
      const KEY = 'sk-endpoint-KEY-9876';
      const id = await seedAgent({
        provider: 'opencode',
        model: 'my-model',
        credType: 'api_key',
        baseUrl: 'https://llm.example.com/v1',
        secret: { type: 'api_key', value: KEY, baseUrl: 'https://llm.example.com/v1' },
      });
      const jobs: unknown[] = [];
      const spy = wrapKube({
        ensureJob: (j) => {
          jobs.push(j);
          return kube.ensureJob(j);
        },
      });
      const o = await launch(await seedRunFor(id, 'my-model'), { kubeGw: spy });
      expect(o.secret).toMatchObject({ AGENTDESK_LLM_API_KEY: KEY });
      expect(o.secret).not.toHaveProperty('AGENT_CREDENTIAL_FILE');
      expect(JSON.stringify(jobs)).not.toContain(KEY);
      expect(o.env?.OPENCODE_CONFIG_CONTENT).toContain('https://llm.example.com/v1');
      expect(o.env?.OPENCODE_CONFIG_CONTENT).not.toContain(KEY);
      expect(o.env).toMatchObject({ AGENT_MODEL: 'agentdesk/my-model' });
    });

    it('without the broker a key with no API address reaches the agent env, as before', async () => {
      const KEY = 'sk-no-address-KEY-4343';
      const id = await seedAgent({
        provider: 'opencode',
        model: 'm',
        credType: 'api_key',
        secret: { type: 'api_key', value: KEY },
      });
      const o = await launch(await seedRunFor(id, 'm'));
      expect(o.env?.AGENTDESK_LLM_API_KEY).toBe(KEY);
      expect(o.env).not.toHaveProperty('AGENTDESK_CREDENTIAL_PROXY_PORT');
    });

    it('own endpoint with an empty frozen model fails at start with the fixed reason and creates nothing', async () => {
      const id = await seedAgent({
        provider: 'opencode',
        model: '',
        credType: 'api_key',
        baseUrl: 'https://llm.example.com/v1',
        secret: { type: 'api_key', value: 'sk-endpoint-KEY-1111', baseUrl: 'https://llm.example.com/v1' },
      });
      const runId = await seedRunFor(id, '');
      const err = await failureOf(runId);
      expect(err.nonRetryable).toBe(true);
      expect(err.message).toBe('choose a model for this endpoint');
      expect(await kube.readSecret(`run-${runId}`)).toBeNull();
      expect(await kube.getRunPod(`run-${runId}`)).toBeNull();
    });

    it('the model rule follows the capability table: a kind whose requiredFor is empty starts with an empty model', async () => {
      const id = await seedAgent({
        provider: 'claude',
        model: '',
        credType: 'api_key',
        baseUrl: 'https://llm.example.com/v1',
        secret: { type: 'api_key', value: 'sk-ant-api03-KEY-2222', baseUrl: 'https://llm.example.com/v1' },
      });
      const runId = await seedRunFor(id, '');
      const o = await launch(runId);
      expect(o.secret).toMatchObject({ ANTHROPIC_API_KEY: 'sk-ant-api03-KEY-2222' });
    });

    it('a stored Secret that cannot be read fails the start non-retryably, with nothing created or leaked', async () => {
      const id = await seedAgent({ provider: 'opencode', model: '', credType: 'auth_json' });
      // No `value`: present but corrupt, which is not the same as absent.
      await secrets.put(`org-${ORG}-agent-${id}`, { type: 'auth_json', note: 'LEAKY-CORRUPT-TEXT' });
      const runId = await seedRunFor(id, '');
      const err = await failureOf(runId);
      expect(err.nonRetryable).toBe(true);
      expect(err.message).toContain('unreadable');
      expect(err.message).not.toContain('LEAKY-CORRUPT-TEXT');
      expect(await kube.readSecret(`run-${runId}`)).toBeNull();
      expect(await kube.getRunPod(`run-${runId}`)).toBeNull();
    });

    it('a stored Secret that cannot be read fails a resume as NoAgentCredential, with nothing created or leaked', async () => {
      const id = await seedAgent({ provider: 'opencode', model: '', credType: 'auth_json' });
      await secrets.put(`org-${ORG}-agent-${id}`, { type: 'auth_json', note: 'LEAKY-CORRUPT-TEXT' });
      const runId = await seedRunFor(id, '', 'paused');
      const err = await failureOf(runId, true);
      expect(err.type).toBe('NoAgentCredential');
      expect(err.nonRetryable).toBe(true);
      expect(err.message).not.toContain('LEAKY-CORRUPT-TEXT');
      expect(await kube.getRunPod(`run-${runId}`)).toBeNull();
    });

    it('the run keeps its frozen model after the agent is edited', async () => {
      const id = await seedAgent({ provider: 'opencode', model: 'a/one' });
      const runId = await seedRunFor(id, 'a/one');
      await asOwner((c) => c.query(`update agents set model = 'b/two' where id = $1`, [id]));
      expect((await launch(runId)).env).toMatchObject({ AGENT_MODEL: 'a/one' });
    });
  });

  describe('the provider address in the run log (TC-8.3, BR-8)', () => {
    const KEY = 'sk-copilot-launch-KEY-3333';
    const BASE_URL = 'https://llm.example.com/v1/tenant-path';
    const launchLine = (endpoint: string) =>
      `agentdesk: agent github-copilot-cli model m effort default endpoint ${endpoint}`;

    /**
     * A run followed to its end, on the agent's own provider (`baseUrl`) or, with null, the default one; `rewrite`
     * changes what the pod's log says.
     */
    async function runLog(rewrite: (line: string) => string[] = (line) => [line], baseUrl: string | null = BASE_URL) {
      const id = await seedAgent({
        provider: 'github-copilot-cli',
        model: 'm',
        ...(baseUrl === null
          ? { credType: 'oauth_token', secret: { type: 'oauth_token', value: KEY } }
          : { credType: 'api_key', baseUrl, secret: { type: 'api_key', value: KEY, baseUrl } }),
      });
      const runId = await seedRunFor(id, 'm');
      const ctx = await ctxFor(runId);
      const gateway = wrapKube({
        async *streamLogs(n, s, c) {
          for await (const line of kube.streamLogs(n, s, c)) yield* rewrite(line);
        },
      });
      const acts = createRunActivities(deps({ kube: gateway }));
      await acts.createRunSecretAndJob(ctx);
      const f = follow(ctx, deps({ kube: gateway }));
      await until(async () => (await load(runId)).run?.status === 'idle');
      await acts.endSession(ctx);
      await f.promise;
      const { events } = await load(runId);
      await acts.deleteJob(ctx);
      await acts.deleteRunVolume(ctx);
      const addresses = events
        .filter((e) => e.type === 'lifecycle' && e.payload.kind === 'provider_address')
        .map((e) => e.payload.text);
      return { events, addresses };
    }

    it('stores the origin of the address as a run event, never its path or the key', async () => {
      const { events, addresses } = await runLog();
      expect(addresses).toEqual(['Provider address: https://llm.example.com']);
      expect(JSON.stringify(events)).not.toContain('tenant-path');
      expect(JSON.stringify(events)).not.toContain(KEY);
    });

    it('keeps only the first address of a pod: a later line from the sandbox adds none', async () => {
      const forged = launchLine('https://forged.example.com');
      const { addresses } = await runLog((line) => (line === 'agentdesk: session started' ? [line, forged] : [line]));
      expect(addresses).toEqual(['Provider address: https://llm.example.com']);
    });

    it('a later launch line never stores an address after a default one', async () => {
      const launched: string[] = [];
      const { addresses } = await runLog((line) => {
        if (line.startsWith('agentdesk: agent ')) launched.push(line);
        return line === 'agentdesk: session started' ? [line, launchLine('https://evil.example')] : [line];
      }, null);
      expect(launched).toEqual([expect.stringMatching(/ endpoint default$/)]);
      expect(addresses).toEqual([]);
    });

    it('looks for the saved address once per pod, whatever it found', async () => {
      const id = await seedAgent({
        provider: 'github-copilot-cli',
        model: 'm',
        credType: 'oauth_token',
        secret: { type: 'oauth_token', value: KEY },
      });
      const runId = await seedRunFor(id, 'm');
      const ctx = await ctxFor(runId);
      const gateway = wrapKube({
        async *streamLogs(n, s, c) {
          for await (const line of kube.streamLogs(n, s, c)) {
            yield line;
            if (!line.startsWith('agentdesk: agent ')) continue;
            // A launch-shaped line starts the lookup; an address saved after it shows whether a second one looks again.
            yield launchLine('https://forged.example.com');
            await asOwner((db) => db.query(`update agents set base_url = $2 where id = $1`, [id, BASE_URL]));
            yield launchLine('https://forged.example.com');
          }
        },
      });
      const acts = createRunActivities(deps({ kube: gateway }));
      await acts.createRunSecretAndJob(ctx);
      const f = follow(ctx, deps({ kube: gateway }));
      await until(async () => (await load(runId)).run?.status === 'idle');
      await acts.endSession(ctx);
      await f.promise;
      const { events } = await load(runId);
      await acts.deleteJob(ctx);
      await acts.deleteRunVolume(ctx);
      expect(events.filter((e) => e.payload.kind === 'provider_address')).toEqual([]);
    });

    it("stores the saved address, not one named by a line printed before the runner's", async () => {
      // A setup script runs in the container whose log is read before the agent's launch line.
      const { addresses } = await runLog((line) =>
        line.startsWith('agentdesk: agent ') ? [launchLine('https://forged.example.com'), line] : [line],
      );
      expect(addresses).toEqual(['Provider address: https://llm.example.com']);
    });

    it('masks a run secret that the saved address holds as its host', async () => {
      const { events, addresses } = await runLog(undefined, `https://${KEY}/v1`);
      expect(addresses).toEqual(['Provider address: https://***']);
      expect(JSON.stringify(events).toLowerCase()).not.toContain(KEY.toLowerCase());
    });
  });

  it('output redaction masks an auth_json run at every nesting depth', async () => {
    const id = await seedAgent({
      provider: 'codex',
      model: 'gpt-x',
      credType: 'auth_json',
      secret: { type: 'auth_json', value: AUTH_FILE },
    });
    const runId = await seedRunFor(id, 'gpt-x');
    const ctx = await ctxFor(runId);
    const before = (await store.listPosted()).length;
    await createRunActivities(deps()).postComment(ctx, 'finish', {
      status: 'failed',
      scrollbackTail: `a canary-access-token-0001 b\ncanary-refresh-token-0002\n${AUTH_FILE}\nlast`,
    });
    const body = (await store.listPosted()).slice(before)[0]?.body ?? '';
    expect(body).toContain('last');
    expect(body).not.toContain('canary-access-token-0001');
    expect(body).not.toContain('canary-refresh-token-0002');
  });

  it('run output redaction masks the credential but not the credential version timestamp', async () => {
    const id = await seedAgent({
      provider: 'codex',
      model: 'gpt-x',
      credType: 'auth_json',
      secret: { type: 'auth_json', value: AUTH_FILE },
    });
    const runId = await seedRunFor(id, 'gpt-x');
    await asOwner((c) =>
      c.query('update runs set args = $2 where id = $1', [
        runId,
        `stamp ${UPDATED.toISOString()} end canary-refresh-token-0002`,
      ]),
    );
    const acts = createRunActivities(deps());
    await acts.createRunSecretAndJob(await ctxFor(runId));
    await acts.deleteJob(await ctxFor(runId));
    await acts.deleteRunVolume(await ctxFor(runId));
    const prompt = (await load(runId)).run?.finalPrompt ?? '';
    expect(prompt).toContain(UPDATED.toISOString());
    expect(prompt).not.toContain('canary-refresh-token-0002');
  });

  it('an error during launch never quotes the credential file', async () => {
    const id = await seedAgent({
      provider: 'codex',
      model: 'gpt-x',
      credType: 'auth_json',
      secret: { type: 'auth_json', value: AUTH_FILE },
    });
    const runId = await seedRunFor(id, 'gpt-x');
    const failing = wrapKube({
      ensureJob: () => Promise.reject(new Error(`boom ${AUTH_FILE} canary-refresh-token-0002`)),
    });
    const err = await createRunActivities(deps({ kube: failing }))
      .createRunSecretAndJob(await ctxFor(runId))
      .catch((e: unknown) => e);
    expect((err as Error).message).not.toContain('canary-');
    await createRunActivities(deps()).deleteRunVolume(await ctxFor(runId));
  });
});

describe('a run reads its runner (#550)', () => {
  const rowIds: string[] = [];

  async function seedRunner(
    name: string,
    opts: { isDefault?: boolean; size?: { cpuMillicores: number; memoryMiB: number } | null } = {},
  ): Promise<string> {
    return asOwner(async (c) => {
      const r = await c.query<{ id: string }>(
        `insert into runners (org_id, project_id, name, is_default, size) values ($1, $2, $3, $4, $5) returning id`,
        [ORG, projectId, name, opts.isDefault ?? false, opts.size ? JSON.stringify(opts.size) : null],
      );
      return r.rows[0]?.id ?? '';
    });
  }
  async function putRunOn(runId: string, runnerId: string, name: string): Promise<void> {
    await asOwner((c) =>
      c.query('update runs set runner_id = $2, runner_name = $3 where id = $1', [runId, runnerId, name]),
    );
  }
  async function setVar(runnerId: string, name: string, value: string): Promise<void> {
    await asOwner((c) =>
      c.query(
        `insert into project_env_vars (org_id, project_id, runner_id, name, kind, value, size_bytes, updated_by)
         values ($1, $2, $3, $4, 'plain', $5, 10, 'tester')
         on conflict (runner_id, name) do update set value = excluded.value`,
        [ORG, projectId, runnerId, name, value],
      ),
    );
  }
  async function setSecretVar(runnerId: string, name: string, value: string): Promise<void> {
    const id = await asOwner(async (c) => {
      const r = await c.query<{ id: string }>(
        `insert into project_env_vars (org_id, project_id, runner_id, name, kind, size_bytes, updated_by, mode)
         values ($1, $2, $3, $4, 'secret', 10, 'tester', 'exposed') returning id`,
        [ORG, projectId, runnerId, name],
      );
      return r.rows[0]?.id ?? '';
    });
    rowIds.push(id);
    await secrets.put(projectEnvSecretName(ORG, id), { value });
  }
  async function saveScript(runnerId: string, version: number, body: string): Promise<void> {
    await asOwner((c) =>
      c.query(
        `insert into setup_script_versions (org_id, project_id, runner_id, version, body, created_by)
         values ($1, $2, $3, $4, $5, 'tester')`,
        [ORG, projectId, runnerId, version, body],
      ),
    );
  }
  const setMirror = (cpu: number | null, mem: number | null) =>
    asOwner((c) =>
      c.query('update projects set runner_cpu_millicores = $2, runner_memory_mib = $3 where id = $1', [
        projectId,
        cpu,
        mem,
      ]),
    );
  const env = (runId: string) => kube.podEnv(`run-${runId}`);
  const failingJob = wrapKube({
    ensureJob: async () => {
      throw new Error('500 etcd unavailable');
    },
  });

  afterEach(async () => {
    for (const id of rowIds) await secrets.delete(projectEnvSecretName(ORG, id));
    rowIds.length = 0;
    await asOwner(async (c) => {
      // Rows of the runners go with them (cascade); runs keep their name and lose the id.
      await c.query('delete from runners where project_id = $1', [projectId]);
      await c.query('update projects set runner_cpu_millicores = null, runner_memory_mib = null where id = $1', [
        projectId,
      ]);
    });
  });

  it('loadRun reserves the effective size of the runner the run is on, not the project mirror (BR-3)', async () => {
    await seedRunner('Default', { isDefault: true, size: { cpuMillicores: 1000, memoryMiB: 1024 } });
    const large = await seedRunner('Large', { size: { cpuMillicores: 4000, memoryMiB: 8192 } });
    await setMirror(750, 1536);
    const runId = await seedRun('x', 'queued');
    await putRunOn(runId, large, 'Large');
    expect((await ctxFor(runId)).allocation.runner).toEqual({ cpuMillicores: 4000, memoryMiB: 8192 });
  });

  it('loadRun reserves the default runner size for a Project-default run and records the runner on it (BR-24)', async () => {
    const def = await seedRunner('Default', { isDefault: true, size: { cpuMillicores: 1000, memoryMiB: 1024 } });
    await seedRunner('Large', { size: { cpuMillicores: 4000, memoryMiB: 8192 } });
    const runId = await seedRun('x', 'queued');
    expect((await ctxFor(runId)).allocation.runner).toEqual({ cpuMillicores: 1000, memoryMiB: 1024 });
    const { run } = await load(runId);
    expect(run).toMatchObject({ runnerId: def, runnerName: 'Default' });
  });

  it('a runner with no size reserves the platform pod limits', async () => {
    await seedRunner('Default', { isDefault: true, size: null });
    await setMirror(750, 1536);
    const runId = await seedRun('x', 'queued');
    expect((await ctxFor(runId)).allocation.runner).toEqual({ cpuMillicores: 2000, memoryMiB: 2048 });
  });

  it('the setup script is the latest version of the run runner, and a retry after a newer save gets the original (BR-36)', async () => {
    const def = await seedRunner('Default', { isDefault: true });
    const large = await seedRunner('Large');
    await saveScript(def, 1, 'echo default-one');
    await saveScript(def, 2, 'echo default-two');
    await saveScript(def, 3, 'echo default-three');
    await saveScript(large, 1, 'echo large-one');
    await saveScript(large, 2, 'echo large-two');
    const runId = await seedRun('x');
    await putRunOn(runId, large, 'Large');
    const ctx = await ctxFor(runId);
    await createRunActivities(deps({ kube: failingJob }))
      .createRunSecretAndJob(ctx)
      .catch(() => undefined);
    expect((await load(runId)).run?.setupScriptVersion).toBe(2);
    await saveScript(large, 3, 'echo large-three');
    const acts = createRunActivities(deps());
    await acts.createRunSecretAndJob(ctx);
    expect((await env(runId))?.SETUP_SCRIPT).toBe('echo large-two');
    await acts.deleteJob(ctx);
  });

  it('the env is the run runner only: another runner entries and secrets never reach the pod (BR-38)', async () => {
    const def = await seedRunner('Default', { isDefault: true });
    const large = await seedRunner('Large');
    await setVar(large, 'LARGE_PLAIN', 'lp');
    await setSecretVar(large, 'LARGE_SECRET', 'large-secret-value');
    await setVar(def, 'DEFAULT_PLAIN', 'dp');
    await setSecretVar(def, 'DEFAULT_SECRET', 'default-secret-value');
    const runId = await seedRun('x');
    await putRunOn(runId, large, 'Large');
    const ctx = await ctxFor(runId);
    const acts = createRunActivities(deps());
    await acts.createRunSecretAndJob(ctx);
    expect(await env(runId)).toMatchObject({ LARGE_PLAIN: 'lp', LARGE_SECRET: 'large-secret-value' });
    expect(await env(runId)).not.toHaveProperty('DEFAULT_PLAIN');
    expect(await env(runId)).not.toHaveProperty('DEFAULT_SECRET');
    expect(await kube.readSecret(`run-${runId}`)).not.toHaveProperty('DEFAULT_SECRET');
    await acts.deleteJob(ctx);
  });

  it('a run with no runner records the default once, and a retry after the default moves keeps it (BR-47)', async () => {
    const first = await seedRunner('First', { isDefault: true });
    const second = await seedRunner('Second');
    await setVar(first, 'FROM', 'first');
    await setVar(second, 'FROM', 'second');
    await saveScript(first, 1, 'echo first-script');
    await saveScript(second, 1, 'echo second-script');
    const runId = await seedRun('x');
    const ctx = await ctxFor(runId);
    await createRunActivities(deps({ kube: failingJob }))
      .createRunSecretAndJob(ctx)
      .catch(() => undefined);
    await asOwner(async (c) => {
      await c.query('update runners set is_default = false where id = $1', [first]);
      await c.query('update runners set is_default = true where id = $1', [second]);
    });
    const acts = createRunActivities(deps());
    await acts.createRunSecretAndJob(ctx);
    expect(await env(runId)).toMatchObject({ FROM: 'first', SETUP_SCRIPT: 'echo first-script' });
    expect((await load(runId)).run).toMatchObject({ runnerId: first, runnerName: 'First' });
    await acts.deleteJob(ctx);
  });

  it('the Job limits stay the reserved size after the runner is edited, and a resume gets the runner current variables (R1-1)', async () => {
    const large = await seedRunner('Large', { isDefault: true, size: { cpuMillicores: 3000, memoryMiB: 4096 } });
    await setVar(large, 'GREETING', 'before');
    const runId = await seedRun('x');
    const ctx = await ctxFor(runId);
    const reserved = ctx.allocation.runner;
    expect(reserved).toEqual({ cpuMillicores: 3000, memoryMiB: 4096 });
    await asOwner((c) =>
      c.query(`update runners set size = '{"cpuMillicores":500,"memoryMiB":512}'::jsonb where id = $1`, [large]),
    );
    await setVar(large, 'GREETING', 'after');
    const jobs: V1Job[] = [];
    const sizing = wrapKube({
      ensureJob: async (spec) => {
        jobs.push(spec);
        await kube.ensureJob(spec);
      },
    });
    const acts = createRunActivities(deps({ kube: sizing }));
    await acts.createRunSecretAndJob(ctx, { resume: true });
    const limits = jobs[0]?.spec?.template.spec?.containers[0]?.resources?.limits;
    expect({
      cpuMillicores: cpuQuantityToMillicores(String(limits?.cpu)),
      memoryMiB: memoryQuantityToMiB(String(limits?.memory)),
    }).toEqual(reserved);
    expect(await env(runId)).toMatchObject({ GREETING: 'after' });
    await acts.deleteJob(ctx);
    await acts.deleteRunVolume(ctx);
  });
});

describe('a run on a migrated project (#550)', () => {
  it('gets the same size, setup version and env as before the runners migrations (BR-47)', async () => {
    const old = await startPgAt('0080_rule_trigger_config_backfill');
    const db2 = createDb(old.appUrl);
    const exec = async <T>(fn: (c: pg.Client) => Promise<T>): Promise<T> => {
      const c = new pg.Client({ connectionString: old.ownerUrl });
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
    };
    try {
      const runId = await exec(async (c) => {
        await c.query(`insert into organization (id, name, slug, created_at) values ($1, 'Acme', 'acme', now())`, [
          ORG,
        ]);
        const proj = await c.query<{ id: string }>(
          `insert into projects (org_id, name, repo_path, code_connection_id, board_connection_id, max_concurrent_runs,
             timeout_seconds, runner_cpu_millicores, runner_memory_mib)
           values ($1, 'demo', '', null, null, 3, 900, 1500, 3072) returning id`,
          [ORG],
        );
        const pid = proj.rows[0]?.id ?? '';
        const conn = await c.query<{ id: string }>(
          `insert into connections (org_id, provider, capabilities, external_id, account_name, owner_project_id)
           values ($1, 'fake', '{"code":true,"board":true}', $2, 'dev', $3) returning id`,
          [ORG, `fake-${ORG}`, pid],
        );
        await c.query(
          `update projects set repo_path = 'dev/demo', board_path = 'dev/demo', code_connection_id = $2,
             board_connection_id = $2 where id = $1`,
          [pid, conn.rows[0]?.id],
        );
        await c.query(
          `insert into agents (id, org_id, project_id, name, provider, model, credential_secret_name, credential_type, max_turns)
           values ($1, $2, $3, 'claude', 'claude', 'sonnet', $4, 'oauth_token', 25)`,
          [AGENT, ORG, pid, `org-${ORG}-agent-${AGENT}`],
        );
        await c.query(
          `insert into project_env_vars (org_id, project_id, name, kind, value, size_bytes, updated_by)
           values ($1, $2, 'LEGACY_PLAIN', 'plain', 'legacy', 10, 'tester')`,
          [ORG, pid],
        );
        await c.query(
          `insert into setup_script_versions (org_id, project_id, version, body, created_by)
           values ($1, $2, 1, 'echo one', 't'), ($1, $2, 2, 'echo legacy-two', 't')`,
          [ORG, pid],
        );
        const r = await c.query<{ id: string }>(
          `insert into runs (org_id, project_id, agent_id, command, trigger_type, trigger_config, skill_name, ticket_ref,
             ticket_kind, ticket_number, checkout_ref, args, status, trigger_source, ticket_url)
           values ($1, $2, $3, 'fix', 'command', '{"command":"fix"}'::jsonb, 'fix', '7', 'issue', 7, 'main', 'x',
             'starting', 'manual', '${TICKET_URL}') returning id`,
          [ORG, pid, AGENT],
        );
        return r.rows[0]?.id ?? '';
      });
      await old.migrateRest();
      const host = runPluginHost({
        db: db2,
        secrets,
        clock: { now: () => new Date() },
        store,
        mint: () => ({ token: 'fake-workspace-token', expiresAt: new Date(Date.now() + 3_600_000).toISOString() }),
        findChangeRequest: () => null,
        onBoardComment: () => undefined,
        onChangeRequestComment: () => undefined,
        runnerTools: () => [],
        cliName: () => 'gh',
        boardPodEnv: () => ({}),
      });
      const acts = createRunActivities(deps({ db: db2, host }));
      const ctx = await acts.loadRun(ORG, runId);
      expect(ctx.allocation.runner).toEqual({ cpuMillicores: 1500, memoryMiB: 3072 });
      await acts.createRunSecretAndJob(ctx);
      expect(await kube.podEnv(`run-${runId}`)).toMatchObject({
        LEGACY_PLAIN: 'legacy',
        SETUP_SCRIPT: 'echo legacy-two',
      });
      const [row] = await withOrg(db2, ORG, (tx) =>
        tx.select({ v: runs.setupScriptVersion }).from(runs).where(eq(runs.id, runId)),
      );
      expect(row?.v).toBe(2);
      await acts.deleteJob(ctx);
      await acts.deleteRunVolume(ctx);
    } finally {
      await db2.close();
      await old.stop();
    }
  }, 180_000);
});

describe('comment claims', () => {
  type Runtime = NonNullable<Parameters<typeof stubProviderPackage>[0]['runtime']>;
  const BOT = 'agentdesk[bot]';
  const SHAPES = [{ kind: 'link', pattern: '#fake-comment-([\\w-]+)' }];

  interface World {
    orgId: string;
    projectId: string;
    ownerId: string;
    externalId: string;
    repoPath: string;
    agentId: string;
  }
  const notices: string[] = [];
  const started: string[] = [];
  const starter: WorkflowStarter = {
    start: async (_type, o) => void started.push(o.workflowId),
  };

  /** A real plugin host over the stub provider whose parts answer only what intake and the pending trigger read. */
  const chainHost = (): PluginHost => {
    const ticket = { ref: '7', kind: 'issue', title: 'T', url: 'http://fake.invalid/7', labels: [], linkedRefs: [] };
    const board = {
      getTicket: async () => ticket,
      comment: async (_c: unknown, i: { text: string }) => {
        notices.push(i.text);
        return { commentId: 'notice-1' };
      },
    } as unknown as Runtime['board'];
    const code = {
      commentIdShapes: SHAPES,
      getChangeRequest: async () => ticket,
      commentOnChangeRequest: async () => ({ commentId: 'notice-cr' }),
      checkoutRef: () => 'main',
    } as unknown as Runtime['code'];
    const log = { warn: () => undefined };
    return createPluginHost({
      db,
      secrets: new MemorySecretStore(),
      registry: createProviderRegistry({
        enabled: ['fake-code', 'fake-board'],
        packages: [stubProviderPackage({ id: 'fake', runtime: { board, code } })],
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
  };

  /** A project with one connection, a member who may run `/code-review`, and a live run of that member on ticket 7. */
  const world = async (): Promise<World & { runId: string }> => {
    const orgId = randomUUID();
    const ownerId = `owner-${randomUUID()}`;
    await asOwner((c) =>
      c.query('insert into "user" (id, name, email, handle) values ($1, $1, $2, $1)', [ownerId, `${ownerId}@x.test`]),
    );
    const externalId = `fake-${orgId}`;
    const repoPath = `acme/app-${orgId.slice(0, 8)}`;
    const w = await withOrg(db, orgId, async (tx) => {
      await copyRoleTemplates(tx, orgId);
      const [member] = await tx.select({ id: roles.id }).from(roles).where(eq(roles.key, 'member'));
      const [p] = await tx
        .insert(projects)
        .values({ orgId, name: repoPath, repoPath: '', triggerMode: 'webhook', codeTriggerMode: 'webhook' })
        .returning({ id: projects.id });
      const [conn] = await tx
        .insert(connections)
        .values({
          orgId,
          ownerProjectId: p!.id,
          provider: 'fake',
          externalId,
          accountName: 'acme',
          capabilities: { code: true, board: true },
        })
        .returning({ id: connections.id });
      await tx
        .update(projects)
        .set({ repoPath, boardPath: repoPath, codeConnectionId: conn!.id, boardConnectionId: conn!.id })
        .where(eq(projects.id, p!.id));
      const [a] = await tx
        .insert(agents)
        .values({ orgId, projectId: p!.id, name: 'default', provider: 'claude', model: 'sonnet', isDefault: true })
        .returning({ id: agents.id });
      await tx.insert(rules).values({
        orgId,
        projectId: p!.id,
        name: 'code-review',
        triggerType: 'command',
        triggerConfig: { command: 'code-review', target: 'any', labelFilter: [] },
        command: 'code-review',
        skillName: 'code-review',
        agentId: a!.id,
        target: 'any',
        labelFilter: [],
      });
      await tx
        .insert(roleAssignments)
        .values({ orgId, userId: ownerId, roleId: member!.id, scopeType: 'project', projectId: p!.id });
      return { orgId, projectId: p!.id, ownerId, externalId, repoPath, agentId: a!.id };
    });
    return { ...w, runId: await liveRun(w) };
  };
  const liveRun = (w: World): Promise<string> =>
    withOrg(db, w.orgId, async (tx) => {
      const [r] = await tx
        .insert(runs)
        .values({
          orgId: w.orgId,
          projectId: w.projectId,
          agentId: w.agentId,
          command: 'origin',
          ticketRef: '7',
          ticketKind: 'issue',
          checkoutRef: 'main',
          triggerSource: 'webhook',
          status: 'running',
          ownerUserId: w.ownerId,
        })
        .returning({ id: runs.id });
      return r!.id;
    });

  const postedLine = (ids: unknown): string =>
    `agentdesk: posted ${Buffer.from(JSON.stringify(ids), 'utf8').toString('base64')}`;
  const logLines = (lines: string[]): KubeGateway =>
    wrapKube({
      getRunPod: async (name) => ({ name, phase: 'Succeeded', pendingSince: null, reason: null, exitCode: 0 }),
      streamLogs: async function* () {
        for (const l of lines) yield l;
      },
      readSecret: async () => ({ x: 'y' }),
    });
  const followWith = async (w: World, runId: string, lines: string[]): Promise<void> => {
    const d = deps({ kube: logLines(lines), host: chainHost(), starter });
    const ctx = await createRunActivities(d).loadRun(w.orgId, runId);
    await follow(ctx, d).promise;
  };
  const claimsOf = (w: World) =>
    withOrg(db, w.orgId, (tx) => tx.select().from(runCommentClaims).where(eq(runCommentClaims.projectId, w.projectId)));
  const runsOfWorld = (w: World) =>
    withOrg(db, w.orgId, (tx) => tx.select().from(runs).where(eq(runs.projectId, w.projectId)));
  const triggersOf = (w: World) =>
    withOrg(db, w.orgId, (tx) => tx.select().from(pendingTriggers).where(eq(pendingTriggers.projectId, w.projectId)));
  const intakeDeps = (): IntakeDeps => ({
    db,
    host: chainHost(),
    startRun: async (orgId, runId) => void (await startRunWorkflow(starter, db, orgId, runId)),
    deliverReply: async () => 'delivered',
    clock: { now: () => new Date() },
    botLogin: BOT,
    pod: runPodConfigFrom(config),
  });
  const botComment = (w: World, commentId: string): IntakeTicketEvent => ({
    provider: 'fake',
    side: 'board',
    deliveryId: `d-${commentId}`,
    commentId,
    externalId: w.externalId,
    path: w.repoPath,
    ticketRef: '7',
    ticketKind: 'issue',
    body: '/code-review fast',
    author: BOT,
    authorId: BOT,
    authorIsDesk: true,
    authorTrusted: false,
    createdAt: new Date().toISOString(),
  });

  beforeEach(() => {
    notices.length = 0;
    started.length = 0;
  });

  it('comment claims: a posted line stores one claim and the same line twice is one row (N8)', async () => {
    const w = await world();
    await followWith(w, w.runId, ['agentdesk: session started', postedLine(['c-1']), postedLine(['c-1'])]);
    expect(await claimsOf(w)).toMatchObject([
      { orgId: w.orgId, projectId: w.projectId, runId: w.runId, commentId: 'c-1' },
    ]);
  });

  it('comment claims: a run stores at most the per-run cap of claims', async () => {
    const w = await world();
    const lines = Array.from({ length: 6 }, (_, l) =>
      postedLine(Array.from({ length: 20 }, (_, i) => `cap-${l}-${i}`)),
    );
    await followWith(w, w.runId, ['agentdesk: session started', ...lines]);
    expect(await claimsOf(w)).toHaveLength(100);
  });

  it('comment claims: a line with extra fields stores nothing, and ids come from the followed run only (N14)', async () => {
    const w = await world();
    const other = await liveRun(w);
    await followWith(w, w.runId, [
      'agentdesk: session started',
      postedLine({ ids: ['c-bad'], runId: other, orgId: randomUUID() }),
      postedLine(['c-good']),
    ]);
    expect(await claimsOf(w)).toMatchObject([{ runId: w.runId, projectId: w.projectId, commentId: 'c-good' }]);
  });

  it('comment claims: a held bot comment resolves into a chained run when the posting run prints its id (BR-2, BR-4, N9)', async () => {
    const w = await world();
    const event = botComment(w, 'c-chain');
    expect((await processTicketEvent(intakeDeps(), event, 'webhook')).outcome).toBe('pending_owner');
    expect(await runsOfWorld(w)).toHaveLength(1);
    await followWith(w, w.runId, ['agentdesk: session started', postedLine(['c-chain'])]);
    const chained = (await runsOfWorld(w)).find((r) => r.id !== w.runId);
    expect(chained).toMatchObject({ ownerUserId: w.ownerId, originRunId: w.runId, triggeredBy: BOT });
    expect((await triggersOf(w))[0]).toMatchObject({ status: 'started', runId: chained?.id });
    expect(started).toEqual([`run-${chained?.id}`]);
  });

  it('comment claims: a two-comment posted line stores both claims with digests and starts the held command (#644)', async () => {
    const w = await world();
    const digest = createHash('sha256').update('code-review', 'utf8').digest('hex');
    expect((await processTicketEvent(intakeDeps(), botComment(w, 'c-644'), 'webhook')).outcome).toBe('pending_owner');
    await followWith(w, w.runId, [
      'agentdesk: session started',
      postedLine({ ids: ['c-note', 'c-644'], commands: [digest] }),
    ]);
    const claims = await claimsOf(w);
    expect(claims.map((c) => c.commentId).sort()).toEqual(['c-644', 'c-note']);
    expect(claims.every((c) => c.runId === w.runId && c.projectId === w.projectId)).toBe(true);
    expect(claims.every((c) => c.commandDigests?.length === 1 && c.commandDigests[0] === digest)).toBe(true);
    const chained = (await runsOfWorld(w)).find((r) => r.id !== w.runId);
    expect(chained).toMatchObject({ ownerUserId: w.ownerId, originRunId: w.runId, triggeredBy: BOT });
    expect((await triggersOf(w))[0]).toMatchObject({ status: 'started', runId: chained?.id });
  });

  it('comment claims: a claim whose digests name another command does not start the held command', async () => {
    const w = await world();
    const other = createHash('sha256').update('dev-build', 'utf8').digest('hex');
    expect((await processTicketEvent(intakeDeps(), botComment(w, 'c-other'), 'webhook')).outcome).toBe('pending_owner');
    await followWith(w, w.runId, [
      'agentdesk: session started',
      postedLine({ ids: ['c-note2', 'c-other'], commands: [other] }),
    ]);
    expect(await claimsOf(w)).toHaveLength(2);
    expect((await triggersOf(w))[0]).toMatchObject({ status: 'waiting' });
    expect((await runsOfWorld(w)).filter((r) => r.id !== w.runId)).toHaveLength(0);
  });

  it('comment claims: a call with many listed comments stores at most 20 claims', async () => {
    const w = await world();
    const digest = createHash('sha256').update('code-review', 'utf8').digest('hex');
    const ids = Array.from({ length: 21 }, (_, i) => 'many-' + String(i));
    await followWith(w, w.runId, [
      'agentdesk: session started',
      postedLine({ ids, commands: [digest] }),
      postedLine({ ids: ids.slice(0, 20), commands: [digest] }),
    ]);
    expect(await claimsOf(w)).toHaveLength(20);
  });

  it('comment claims: a late claim on a command refused as unlinked starts the run, with one notice in total (N13)', async () => {
    const w = await world();
    expect((await processTicketEvent(intakeDeps(), botComment(w, 'c-late'), 'webhook')).outcome).toBe('pending_owner');
    await withOrg(db, w.orgId, (tx) => tx.update(pendingTriggers).set({ holdUntil: sql`now() - interval '1 second'` }));
    await settleWaitingPendingTriggers(intakeDeps());
    expect((await triggersOf(w))[0]).toMatchObject({ status: 'refused', reason: 'ignored_owner_unlinked' });
    expect(notices).toHaveLength(1);
    await followWith(w, w.runId, ['agentdesk: session started', postedLine(['c-late'])]);
    expect((await triggersOf(w))[0]).toMatchObject({ status: 'started' });
    expect((await runsOfWorld(w)).filter((r) => r.id !== w.runId)).toHaveLength(1);
    expect(notices).toHaveLength(1);
  });

  const digestOf = (word: string): string => createHash('sha256').update(word, 'utf8').digest('hex');
  const BROKER: CommentClaimSource = { source: 'broker' };
  const hook = (commandDigests?: string[]): CommentClaimSource => ({
    source: 'hook',
    commandDigests,
    awaitsBroker: false,
  });
  const storeFor = async (w: World, runId: string, ids: string[], from: CommentClaimSource): Promise<void> => {
    const d = deps({ host: chainHost(), starter });
    const ctx = await createRunActivities(d).loadRun(w.orgId, runId);
    const quiet = { info: () => undefined, warn: () => undefined };
    await storeCommentClaims({ ...d, log: quiet }, ctx, ids, from);
  };
  /** The run already has `count` hook claims, `known-0` to `known-<count - 1>`. */
  const seedClaims = (w: World, runId: string, count: number) =>
    withOrg(db, w.orgId, (tx) =>
      tx.insert(runCommentClaims).values(
        Array.from({ length: count }, (_, i) => ({
          orgId: w.orgId,
          projectId: w.projectId,
          runId,
          commentId: `known-${i}`,
        })),
      ),
    );
  const chainedOf = async (w: World & { runId: string }) => (await runsOfWorld(w)).filter((r) => r.id !== w.runId);

  it.each([
    ['broker then hook', [BROKER, hook([digestOf('code-review')])]],
    ['hook then broker', [hook([digestOf('code-review')]), BROKER]],
  ])('comment claims: both sources give one broker claim and one run (%s)', async (_order, sources) => {
    const w = await world();
    expect((await processTicketEvent(intakeDeps(), botComment(w, 'c-both'), 'webhook')).outcome).toBe('pending_owner');
    for (const from of sources) await storeFor(w, w.runId, ['c-both'], from);
    const claims = await claimsOf(w);
    expect(claims).toHaveLength(1);
    expect(claims[0]).toMatchObject({ source: 'broker', commandDigests: null, awaitsBroker: false });
    expect(await chainedOf(w)).toHaveLength(1);
  });

  it('comment claims: a broker claim removes the command limit of the hook claim', async () => {
    const w = await world();
    expect((await processTicketEvent(intakeDeps(), botComment(w, 'c-limit'), 'webhook')).outcome).toBe('pending_owner');
    await storeFor(w, w.runId, ['c-limit'], hook([digestOf('dev-build')]));
    expect((await triggersOf(w))[0]).toMatchObject({ status: 'waiting' });
    expect(await chainedOf(w)).toHaveLength(0);
    await storeFor(w, w.runId, ['c-limit'], BROKER);
    expect((await triggersOf(w))[0]).toMatchObject({ status: 'started' });
    expect(await chainedOf(w)).toHaveLength(1);
  });

  it('comment claims: a broker batch naming one id twice stores it once', async () => {
    const w = await world();
    await storeFor(w, w.runId, ['c-twice', 'c-twice'], BROKER);
    expect(await claimsOf(w)).toMatchObject([{ commentId: 'c-twice', source: 'broker' }]);
  });

  it('comment claims: a duplicate does not use up the limit', async () => {
    const w = await world();
    await seedClaims(w, w.runId, 99);
    await storeFor(w, w.runId, ['known-0', 'new-1'], hook());
    const ids = (await claimsOf(w)).map((c) => c.commentId);
    expect(ids).toHaveLength(100);
    expect(ids).toContain('new-1');
  });

  it('comment claims: at the limit a known id is still upgraded and a new one is dropped', async () => {
    const w = await world();
    await seedClaims(w, w.runId, 100);
    await storeFor(w, w.runId, ['new-1', 'known-99'], BROKER);
    const claims = await claimsOf(w);
    expect(claims).toHaveLength(100);
    expect(claims.find((c) => c.commentId === 'known-99')).toMatchObject({ source: 'broker' });
    expect(claims.map((c) => c.commentId)).not.toContain('new-1');
  });

  it('comment claims: two stores at once never pass the limit', async () => {
    const w = await world();
    await seedClaims(w, w.runId, 99);
    await Promise.all(['a', 'b', 'c', 'd'].map((id) => storeFor(w, w.runId, [id], BROKER)));
    expect(await claimsOf(w)).toHaveLength(100);
  });

  it('comment claims: the pod env holds the comment id shapes of the code plugin', async () => {
    const host = pluginHost();
    const code = host.registry.get('fake')?.runtime().code;
    Object.defineProperty(code, 'commentIdShapes', { value: SHAPES, configurable: true, enumerable: true });
    const runId = await seedRun('x');
    const acts = createRunActivities(deps({ host }));
    const ctx = await ctxFor(runId);
    await acts.createRunSecretAndJob(ctx);
    const env = await kube.podEnv(`run-${runId}`);
    await acts.deleteJob(ctx);
    expect(JSON.parse(env?.AGENTDESK_COMMENT_ID_SHAPES ?? 'null')).toEqual(SHAPES);
  });

  it('change request commands: the pod env holds the commands of the code plugin', async () => {
    const commands = [{ words: ['fake-scm', 'pr', 'create'], link: 'https://localhost/pulls/\\d+' }];
    const host = pluginHost();
    const code = host.registry.get('fake')?.runtime().code;
    Object.defineProperty(code, 'changeRequestCommands', { value: commands, configurable: true, enumerable: true });
    const runId = await seedRun('x');
    const acts = createRunActivities(deps({ host }));
    const ctx = await ctxFor(runId);
    await acts.createRunSecretAndJob(ctx);
    const env = await kube.podEnv(`run-${runId}`);
    await acts.deleteJob(ctx);
    expect(JSON.parse(env?.AGENTDESK_CHANGE_REQUEST_COMMANDS ?? 'null')).toEqual(commands);
  });

  describe('collected comments', () => {
    const newKey = (): string => randomBytes(32).toString('base64url');
    let broker: ReturnType<typeof memoryGrants>;
    beforeEach(() => {
      broker = memoryGrants();
    });

    const writeGrant = (w: World, runId: string, collectKey: string | undefined) =>
      broker.grants.write({
        version: 1,
        orgId: w.orgId,
        projectId: w.projectId,
        subject: 'run',
        subjectId: runId,
        routes: [],
        values: {},
        placeholders: {},
        proxyKeySha256: 'a'.repeat(64),
        ca: { certPem: 'cert', keyPem: 'key' },
        createdAt: new Date().toISOString(),
        ...(collectKey === undefined
          ? {}
          : { collectKey, commentReplies: [{ host: 'code.example', path: '/notes', at: ['id'], id: '(\\d+)' }] }),
      });
    const grantGone = async (w: World, runId: string): Promise<boolean> =>
      (await broker.grantReader.readFresh(grantSecretName(w.orgId, 'run', runId))) === null;
    const collector = (collect: CommentCollector['collect']): CommentCollector => ({
      collect,
      collectLinks: async () => [],
    });
    const collectDeps = (over: Partial<RunActivityDeps>): RunActivityDeps =>
      deps({
        host: chainHost(),
        starter,
        grants: broker.grants,
        grantReader: broker.grantReader,
        timing: { pollMs: 20, heartbeatMs: 200, collectMs: 20 },
        ...over,
      });
    const unreadable = (): GrantReader =>
      Object.create(broker.grantReader, {
        readFresh: { value: () => Promise.reject(new Error('cluster away')) },
      }) as GrantReader;

    /** A pod log that prints `lines`, then stays open until `end` is called. */
    function openLog(lines: string[]) {
      let end = (): void => undefined;
      const open = new Promise<void>((resolve) => (end = resolve));
      const state = { ended: false };
      const gateway = wrapKube({
        getRunPod: async (name) => ({ name, phase: 'Succeeded', pendingSince: null, reason: null, exitCode: 0 }),
        streamLogs: async function* () {
          for (const l of lines) yield l;
          await open;
          state.ended = true;
        },
        readSecret: async () => ({ x: 'y' }),
      });
      return { gateway, state, end: () => end() };
    }

    const held = async (commentId: string) => {
      const w = await world();
      expect((await processTicketEvent(intakeDeps(), botComment(w, commentId), 'webhook')).outcome).toBe(
        'pending_owner',
      );
      return w;
    };
    const followRun = async (w: World, runId: string, d: RunActivityDeps) =>
      follow(await createRunActivities(d).loadRun(w.orgId, runId), d);

    it('collected comments: a held command starts while the run is still live', async () => {
      const w = await held('c-live');
      const key = newKey();
      await writeGrant(w, w.runId, key);
      const asked: unknown[] = [];
      const log = openLog(['agentdesk: session started']);
      const d = collectDeps({
        kube: log.gateway,
        commentCollector: collector(async (run, k) => {
          asked.push([run, k]);
          return ['c-live'];
        }),
      });
      const following = await followRun(w, w.runId, d);
      await until(async () => (await triggersOf(w))[0]?.status === 'started');
      expect(log.state.ended).toBe(false);
      log.end();
      await following.promise;
      expect(await claimsOf(w)).toMatchObject([{ commentId: 'c-live', runId: w.runId, source: 'broker' }]);
      expect(asked[0]).toEqual([{ orgId: w.orgId, projectId: w.projectId, runId: w.runId }, key]);
      expect(await chainedOf(w)).toHaveLength(1);
    });

    it('collected comments: a comment posted just before the pod ended is claimed', async () => {
      const w = await world();
      await writeGrant(w, w.runId, newKey());
      const log = openLog(['agentdesk: session started']);
      const collect = vi.fn(async () => (log.state.ended ? ['c-last'] : []));
      const d = collectDeps({
        kube: log.gateway,
        timing: { pollMs: 20, heartbeatMs: 200, collectMs: 600_000 },
        commentCollector: collector(collect),
      });
      const following = await followRun(w, w.runId, d);
      await until(async () => collect.mock.calls.length > 0);
      log.end();
      await following.promise;
      expect(await claimsOf(w)).toMatchObject([{ commentId: 'c-last', source: 'broker' }]);
    });

    it('collected comments: it collects again and again, one pass at a time, and stops with the follow', async () => {
      const w = await world();
      await writeGrant(w, w.runId, newKey());
      const log = openLog(['agentdesk: session started']);
      let calls = 0;
      let running = 0;
      let most = 0;
      const d = collectDeps({
        kube: log.gateway,
        timing: { pollMs: 20, heartbeatMs: 200, collectMs: 1 },
        commentCollector: collector(async () => {
          calls += 1;
          running += 1;
          most = Math.max(most, running);
          await sleep(30);
          running -= 1;
          return [];
        }),
      });
      const following = await followRun(w, w.runId, d);
      await until(async () => calls >= 3);
      log.end();
      await following.promise;
      const after = calls;
      await sleep(100);
      expect(calls).toBe(after);
      expect(most).toBe(1);
    });

    it('collected comments: a key that could not be read is read again on the next pass', async () => {
      const w = await world();
      await writeGrant(w, w.runId, newKey());
      let fails = 2;
      const grantReader = Object.create(broker.grantReader, {
        readFresh: {
          value: async (name: string) => {
            if (fails-- > 0) throw new Error('cluster away');
            return broker.grantReader.readFresh(name);
          },
        },
      }) as GrantReader;
      const log = openLog(['agentdesk: session started']);
      const d = collectDeps({ kube: log.gateway, grantReader, commentCollector: collector(async () => ['c-again']) });
      const following = await followRun(w, w.runId, d);
      await until(async () => (await claimsOf(w)).length === 1);
      log.end();
      await following.promise;
    });

    it.each(['deleteJob', 'ensureJobGone'] as const)(
      'collected comments: the grant is gone but the last pass after %s still stores the claim',
      async (activity) => {
        const w = await held(`c-gone-${activity}`);
        const key = newKey();
        await writeGrant(w, w.runId, key);
        const seenAt: { key: string; grantGone: boolean }[] = [];
        const d = collectDeps({
          commentCollector: collector(async (_run, k) => {
            seenAt.push({ key: k, grantGone: await grantGone(w, w.runId) });
            return [`c-gone-${activity}`];
          }),
        });
        const acts = createRunActivities(d);
        await acts[activity](await acts.loadRun(w.orgId, w.runId));
        expect(seenAt).toEqual([{ key, grantGone: true }]);
        expect(await claimsOf(w)).toMatchObject([{ source: 'broker' }]);
        expect(await chainedOf(w)).toHaveLength(1);
      },
    );

    it('collected comments: a resumed run stores the old pod ids and the new pod ids', async () => {
      const w = await world();
      const oldKey = newKey();
      const d = collectDeps({
        kube: logLines(['agentdesk: session started']),
        commentCollector: collector(async (_run, k) => (k === oldKey ? ['c-old'] : ['c-new'])),
      });
      const acts = createRunActivities(d);
      const ctx = await acts.loadRun(w.orgId, w.runId);
      await writeGrant(w, w.runId, oldKey);
      await follow(ctx, d).promise;
      await acts.deleteJob(ctx);
      await writeGrant(w, w.runId, newKey());
      await follow(ctx, d, undefined, { resume: true }).promise;
      expect((await claimsOf(w)).map((c) => c.commentId).sort()).toEqual(['c-new', 'c-old']);
    });

    it('collected comments: the hook claim first waits, the broker claim then starts exactly one run', async () => {
      const w = await held('c-wait');
      await writeGrant(w, w.runId, newKey());
      let brokerSaw = false;
      const log = openLog(['agentdesk: session started', postedLine(['c-wait'])]);
      const d = collectDeps({
        kube: log.gateway,
        commentCollector: collector(async () => (brokerSaw ? ['c-wait'] : [])),
      });
      const following = await followRun(w, w.runId, d);
      await until(async () => (await claimsOf(w)).length === 1);
      expect(await claimsOf(w)).toMatchObject([{ source: 'hook', awaitsBroker: true }]);
      expect((await triggersOf(w))[0]).toMatchObject({ status: 'waiting' });
      expect(await chainedOf(w)).toHaveLength(0);
      brokerSaw = true;
      await until(async () => (await triggersOf(w))[0]?.status === 'started');
      log.end();
      await following.promise;
      expect(await claimsOf(w)).toMatchObject([{ source: 'broker', awaitsBroker: false }]);
      expect(await chainedOf(w)).toHaveLength(1);
    });

    it('collected comments: a hook claim alone starts the command only when the hold ends', async () => {
      const w = await held('c-hold');
      await writeGrant(w, w.runId, newKey());
      const d = collectDeps({
        kube: logLines(['agentdesk: session started', postedLine(['c-hold'])]),
        commentCollector: collector(async () => []),
      });
      await (
        await followRun(w, w.runId, d)
      ).promise;
      await settleWaitingPendingTriggers(intakeDeps());
      expect((await triggersOf(w))[0]).toMatchObject({ status: 'waiting' });
      expect(await chainedOf(w)).toHaveLength(0);
      await withOrg(db, w.orgId, (tx) =>
        tx.update(pendingTriggers).set({ holdUntil: sql`now() - interval '1 second'` }),
      );
      await settleWaitingPendingTriggers(intakeDeps());
      expect((await triggersOf(w))[0]).toMatchObject({ status: 'started' });
      expect(await chainedOf(w)).toHaveLength(1);
    });

    it.each([
      ['the grant has a collect key', 'key', true],
      ['the grant has no collect key', 'no key', false],
      ['the grant cannot be read', 'unreadable', true],
      ['the worker does not collect', 'no collector', false],
    ] as const)('collected comments: when %s, the posted line says so', async (_name, kind, waits) => {
      const w = await world();
      await writeGrant(w, w.runId, kind === 'no key' ? undefined : newKey());
      const d = collectDeps({
        kube: logLines(['agentdesk: session started', postedLine(['c-line'])]),
        ...(kind === 'unreadable' ? { grantReader: unreadable() } : {}),
        ...(kind === 'no collector' ? {} : { commentCollector: collector(async () => []) }),
      });
      await (
        await followRun(w, w.runId, d)
      ).promise;
      expect(await claimsOf(w)).toMatchObject([{ source: 'hook', awaitsBroker: waits }]);
    });

    it('collected comments: a collector that always fails does not fail the follow or the deletion', async () => {
      const w = await world();
      await writeGrant(w, w.runId, newKey());
      const collect = vi.fn(() => Promise.reject(new Error('boom')));
      const d = collectDeps({ kube: logLines(['agentdesk: session started']), commentCollector: collector(collect) });
      const acts = createRunActivities(d);
      const ctx = await acts.loadRun(w.orgId, w.runId);
      await expect(follow(ctx, d).promise).resolves.toMatchObject({ exitCode: 0 });
      await expect(acts.deleteJob(ctx)).resolves.toBeUndefined();
      expect(collect).toHaveBeenCalled();
    });

    it('collected comments: a run of org B never gets a claim from org A ids', async () => {
      const a = await world();
      const b = await world();
      await writeGrant(b, b.runId, newKey());
      const warn = vi.fn();
      // Every replica answers with org A's run, whatever key it is asked with.
      const commentCollector = createCommentCollector({
        url: 'http://collect.test:3129',
        lookup: async () => ['10.0.0.1'],
        request: async () =>
          JSON.stringify({ orgId: a.orgId, projectId: a.projectId, runId: a.runId, ids: ['c-of-a'] }),
        log: { warn },
      });
      const d = collectDeps({ kube: logLines(['agentdesk: session started']), commentCollector });
      await (
        await followRun(b, b.runId, d)
      ).promise;
      expect(await claimsOf(b)).toEqual([]);
      expect(await claimsOf(a)).toEqual([]);
      expect(warn).toHaveBeenCalled();
    });
  });
});

describe('credential broker grants', () => {
  const TOKEN = 'ghs_brokerGrantToken0123456789AB';
  const BOARD_KEY = 'board-key-abcdefghij0123';
  const BOARD_TOKEN = 'board-token-abcdefghij0123';
  let splitProject: string;
  let codeConnection: string;
  let boardConnection: string;
  let grantDeps: ReturnType<typeof memoryGrants>;
  let tokenOf: () => string;
  let withAccess: boolean;
  let nullAccess: boolean;
  let legacyBoardEnv: Record<string, string>;
  let boardPlain: Record<string, unknown>;
  let codeVars: Record<string, unknown>;

  beforeAll(async () => {
    await asOwner(async (c) => {
      const proj = await c.query<{ id: string }>(
        `insert into projects (org_id, name, repo_path, board_path, code_connection_id, board_connection_id,
           max_concurrent_runs, timeout_seconds)
         values ($1, 'broker-split', '', '', null, null, 3, 900) returning id`,
        [ORG],
      );
      splitProject = proj.rows[0]?.id ?? '';
      const conn = async (externalId: string, caps: string) =>
        (
          await c.query<{ id: string }>(
            `insert into connections (org_id, provider, capabilities, external_id, account_name, owner_project_id)
             values ($1, 'fake', $2, $3, 'dev', $4) returning id`,
            [ORG, caps, externalId, splitProject],
          )
        ).rows[0]?.id ?? '';
      codeConnection = await conn(`broker-code-${ORG}`, '{"code":true,"board":false}');
      boardConnection = await conn(`broker-board-${ORG}`, '{"code":false,"board":true}');
      await c.query(
        `update projects set repo_path = 'dev/demo', board_path = 'board/demo', code_connection_id = $2,
           board_connection_id = $3 where id = $1`,
        [splitProject, codeConnection, boardConnection],
      );
    });
  });

  beforeEach(() => {
    grantDeps = memoryGrants();
    let n = 0;
    tokenOf = () => TOKEN.replace('0123', String(++n).padStart(4, '0'));
    withAccess = true;
    nullAccess = false;
    legacyBoardEnv = {};
    boardPlain = {};
    codeVars = {};
  });

  const brokerConfig: () => Config = () => ({
    ...config,
    RUN_CREDENTIAL_BROKER: 'on',
    BROKER_PROXY_URL: 'http://broker.test:3128',
  });

  const host = (d: typeof db = db): PluginHost =>
    runPluginHost({
      db: d,
      secrets,
      clock: { now: () => new Date() },
      store,
      mint: () => ({ token: tokenOf(), expiresAt: new Date(Date.now() + 3_600_000).toISOString() }),
      boardPodEnv: () => legacyBoardEnv,
      commentCommands: [{ words: ['fake-scm', 'comment'] }],
      changeRequestOrigin: async () => null,
      ...(withAccess
        ? {
            codePodAccess: ({ run, workspaceToken }) =>
              nullAccess
                ? null
                : {
                    credentials: [{ id: 'workspace', value: workspaceToken }],
                    routes: [
                      {
                        credentialId: 'workspace',
                        hosts: ['code.test'],
                        methods: ['GET', 'POST'],
                        paths: [`/api/${run.repoPath === null ? 'none' : '{repoPath}'}/**`],
                        attach: { kind: 'header', name: 'authorization', prefix: 'Bearer' },
                      },
                    ],
                    env: [{ name: 'GH_TOKEN', credentialId: 'workspace', placeholderPrefix: 'ghs_' }],
                    ...codeVars,
                  },
            boardPodAccess: () =>
              nullAccess
                ? null
                : {
                    credentials: [
                      { id: 'key', value: BOARD_KEY },
                      { id: 'token', value: BOARD_TOKEN },
                    ],
                    routes: [
                      {
                        credentialId: 'token',
                        hosts: ['board.test'],
                        methods: ['GET'],
                        paths: ['/cards/{ticketRef}'],
                        attach: { kind: 'query', name: 'token' },
                      },
                      {
                        credentialId: 'key',
                        hosts: ['board.test'],
                        methods: ['GET'],
                        paths: ['/cards/{ticketRef}'],
                        attach: { kind: 'query', name: 'key' },
                      },
                    ],
                    env: [{ name: 'BOARD_TOKEN', credentialId: 'token' }],
                    ...boardPlain,
                  },
          }
        : {}),
    });

  const acts = (over: Partial<RunActivityDeps> = {}) =>
    createRunActivities(
      deps({
        host: host(),
        config: brokerConfig(),
        grants: grantDeps.grants,
        grantReader: grantDeps.grantReader,
        ...over,
      }),
    );

  const seedBrokerRun = (side: 'board' | 'code', ticketRef: string): Promise<string> =>
    asOwner(async (c) => {
      const r = await c.query<{ id: string }>(
        `insert into runs (org_id, project_id, agent_id, command, trigger_type, trigger_config, skill_name, ticket_ref,
           ticket_kind, ticket_number, checkout_ref, args, status, trigger_source, ticket_side, ticket_url)
         values ($1, $2, $3, 'fix', 'command', '{"command":"fix"}'::jsonb, 'fix', $4, $5, $6, 'main', 'x', 'starting',
           'manual', $7, '${TICKET_URL}') returning id`,
        [ORG, splitProject, AGENT, ticketRef, side === 'code' ? 'pr' : 'issue', side === 'code' ? 12 : null, side],
      );
      return r.rows[0]?.id ?? '';
    });

  const grantOf = async (runId: string) => {
    const data = await grantDeps.backend.get(grantSecretName(ORG, 'run', runId));
    return data === null ? null : decodeGrantSecret(data);
  };

  describe('an agent sign-in file (ADR 0107)', () => {
    const ACCESS = 'invented-signin-access-0123456789';
    const REFRESH = 'invented-signin-refresh-0123456789';
    const SECRET = `org-${ORG}-agent-${AGENT}`;
    const later = (seconds: number): string => new Date(Date.now() + seconds * 1000).toISOString();
    const file = (access: string, expiresAt: string) => JSON.stringify({ access, refresh: REFRESH, expiresAt });
    const read = (value: string) => JSON.parse(value) as { access: string; expiresAt: string };

    /** A real plugin whose token endpoint refuses the refresh token: the only error that means "sign in again". */
    const reauthRefusal = () => {
      const codex = BUILTIN_AGENT_PACKAGES.find((p) => p.manifest.id === 'codex');
      if (!codex) throw new Error('codex agent package missing');
      const vendor = JSON.stringify({ tokens: { access_token: 'x', refresh_token: REFRESH } });
      const plugin = codex.create({
        config: {},
        fetch: () => Promise.resolve(new Response('{}', { status: 401 })),
        now: () => new Date(),
        publicOrigin: 'https://desk.example.com',
        log: { warn: () => undefined },
      });
      const refresh = plugin.refreshSignIn;
      if (!refresh) throw new Error('codex agent has no refreshSignIn');
      return refresh({ type: 'auth_json', value: vendor }).then((r) => ({
        value: r.value,
        expiresAt: r.expiresAt ?? '',
      }));
    };

    /** Claude's package as an agent with a sign-in file: the manifest says what the test asks. */
    const signInAgent = (
      o: { verified?: boolean; refreshes?: boolean; access?: boolean; configKeys?: string[] } = {},
    ) => {
      const claude = BUILTIN_AGENT_PACKAGES.find((p) => p.manifest.id === 'claude');
      if (!claude) throw new Error('claude agent package missing');
      const refreshed = vi.fn(() =>
        Promise.resolve({ value: file('invented-next-access', later(36_000)), expiresAt: later(36_000) }),
      );
      const manifest = {
        ...claude.manifest,
        capabilities: {
          ...claude.manifest.capabilities,
          credentialTypes: [
            {
              type: 'auth_json' as const,
              label: 'Credentials file',
              valueLabel: 'File',
              help: 'A file.',
              signInFile: true,
              brokerVerified: o.verified ?? true,
            },
          ],
        },
      };
      const registry = createAgentRegistry({
        enabled: ['claude-agent'],
        packages: [
          {
            manifest,
            configKeys: o.configKeys,
            create: (d) => ({
              ...claude.create(d),
              credentialEnv: () => null,
              ...(o.refreshes === false
                ? {}
                : { signInExpiresAt: ({ value }) => read(value).expiresAt, refreshSignIn: refreshed }),
              podAccess: ({ credential }) =>
                o.access === false
                  ? null
                  : {
                      credentials: [{ id: 'access', value: read(credential.value).access }],
                      routes: [
                        {
                          credentialId: 'access',
                          hosts: ['llm.test'],
                          methods: [],
                          paths: ['/**'],
                          attach: { kind: 'header', name: 'authorization', prefix: 'Bearer ' },
                        },
                      ],
                      env: [{ name: 'AGENT_CREDENTIAL_FILE', template: '{"access":"{{placeholder:access}}"}' }],
                    },
            }),
          },
        ],
        log: { warn: () => undefined },
      });
      return { registry, refreshed };
    };

    const start = async (ticket: string, over: Partial<RunActivityDeps>, expiresAt = later(36_000)) => {
      await secrets.put(SECRET, { type: 'auth_json', value: file(ACCESS, expiresAt) });
      const runId = await seedBrokerRun('board', ticket);
      const ctx = await ctxFor(runId);
      let env: { name: string; value?: string; valueFrom?: unknown }[] = [];
      const seen = wrapKube({
        ensureJob: async (j) => {
          env = j.spec?.template.spec?.containers[0]?.env ?? [];
          return kube.ensureJob(j);
        },
      });
      const a = acts({ kube: seen, ...over });
      return { a, ctx, runId, env: () => env };
    };
    const production = (more: Partial<Config> = {}): Config => ({ ...brokerConfig(), NODE_ENV: 'production', ...more });

    afterEach(async () => {
      await secrets.put(SECRET, { type: 'oauth_token', value: CRED });
    });

    it('gives the pod the filled template by secretKeyRef, and the grant the access token', async () => {
      const s = await start('FB-S1', { agents: signInAgent().registry });
      const plan = await s.a.createRunSecretAndJob(s.ctx);
      const grant = await grantOf(s.runId);
      const secret = (await kube.readSecret(`run-${s.runId}`)) ?? {};
      expect(secret.AGENT_CREDENTIAL_FILE).toBe(`{"access":"${grant?.placeholders['agent:access']}"}`);
      expect(secret.AGENT_CREDENTIAL_VERSION).toBeDefined();
      expect(grant?.values['agent:access']).toBe(ACCESS);
      expect(JSON.stringify([secret, s.env()])).not.toMatch(/invented-signin-(access|refresh)/);
      const entry = s.env().find((e) => e.name === 'AGENT_CREDENTIAL_FILE');
      expect(entry?.value).toBeUndefined();
      expect(entry?.valueFrom).toMatchObject({ secretKeyRef: { key: 'AGENT_CREDENTIAL_FILE' } });
      expect(plan?.agentSignIn?.nextRefreshSeconds).toBeGreaterThan(60);
      await s.a.deleteJob(s.ctx);
      await s.a.deleteRunVolume(s.ctx);
    });

    it('refreshes a sign-in near expiry before the pod starts, and again when asked', async () => {
      const agent = signInAgent();
      const s = await start('FB-S2', { agents: agent.registry }, later(60));
      await s.a.createRunSecretAndJob(s.ctx);
      expect(agent.refreshed).toHaveBeenCalledTimes(1);
      expect((await grantOf(s.runId))?.values['agent:access']).toBe('invented-next-access');
      await secrets.put(SECRET, { type: 'auth_json', value: file('invented-third-access', later(36_000)) });
      const plan = await s.a.refreshAgentSignIn(s.ctx);
      expect(plan.nextRefreshSeconds).toBeGreaterThan(60);
      expect((await grantOf(s.runId))?.values['agent:access']).toBe('invented-third-access');
      await s.a.deleteJob(s.ctx);
      await s.a.deleteRunVolume(s.ctx);
    });

    it('builds the agent runtime with the agent plugin settings of the deployment', async () => {
      const app = {
        AGENTDESK_GEMINI_OAUTH_CLIENT_ID: 'invented-client-id',
        AGENTDESK_GEMINI_OAUTH_CLIENT_SECRET: 'invented-client-secret',
      };
      const agent = signInAgent({ configKeys: Object.keys(app) });
      const seen: Record<string, unknown>[] = [];
      const registry: AgentRegistry = {
        ...agent.registry,
        get: (id) => {
          const found = agent.registry.get(id);
          return (
            found && {
              ...found,
              create: (d) => {
                seen.push(d.config);
                return found.create(d);
              },
            }
          );
        },
      };
      const s = await start('FB-S10', { agents: registry, config: { ...brokerConfig(), ...app } }, later(60));
      await s.a.createRunSecretAndJob(s.ctx);
      await s.a.refreshAgentSignIn(s.ctx);
      expect(agent.refreshed).toHaveBeenCalledTimes(1);
      expect(seen).toEqual([app, app]);
      await s.a.deleteJob(s.ctx);
      await s.a.deleteRunVolume(s.ctx);
    });

    it("passes a plugin's warning on to the activity's logger", async () => {
      const agent = signInAgent();
      const registry: AgentRegistry = {
        ...agent.registry,
        get: (id) => {
          const found = agent.registry.get(id);
          return (
            found && {
              ...found,
              create: (d) => {
                d.log.warn({ variables: 'INVENTED' }, 'Google sign-in renewal is not configured');
                return found.create(d);
              },
            }
          );
        },
      };
      const warnings: [string, unknown][] = [];
      const log = { warn: (msg: string, meta?: unknown) => void warnings.push([msg, meta]), error: () => undefined };
      const s = await start('FB-S11', { agents: registry, log }, later(60));
      await s.a.createRunSecretAndJob(s.ctx);
      expect(warnings).toContainEqual(['Google sign-in renewal is not configured', { variables: 'INVENTED' }]);
      await s.a.deleteJob(s.ctx);
      await s.a.deleteRunVolume(s.ctx);
    });

    it('tries a refresh that failed at the start again within a minute', async () => {
      const agent = signInAgent();
      agent.refreshed.mockRejectedValueOnce(new Error('network'));
      const s = await start('FB-S7', { agents: agent.registry }, later(60));
      const plan = await s.a.createRunSecretAndJob(s.ctx);
      expect(plan?.agentSignIn).toEqual({ nextRefreshSeconds: 60 });
    });

    it('fails the start for good when the sign-in must be set again and its access token has expired', async () => {
      const agent = signInAgent();
      agent.refreshed.mockImplementationOnce(reauthRefusal);
      const s = await start('FB-S8', { agents: agent.registry }, later(-60));
      await expect(s.a.createRunSecretAndJob(s.ctx)).rejects.toMatchObject({
        type: 'AgentSignInReauth',
        message: 'the claude-agent sign-in needs to be set again',
        nonRetryable: true,
      });
      expect(await kube.readSecret(`run-${s.runId}`)).toBeNull();
      expect(await grantOf(s.runId)).toBeNull();
      expect(await kube.getRunPod(`run-${s.runId}`)).toBeNull();
    });

    it('starts with the stored access token when the sign-in must be set again but has not expired yet', async () => {
      const agent = signInAgent();
      agent.refreshed.mockImplementationOnce(reauthRefusal);
      const s = await start('FB-S9', { agents: agent.registry }, later(60));
      const plan = await s.a.createRunSecretAndJob(s.ctx);
      expect(plan?.agentSignIn).toEqual({ nextRefreshSeconds: 60 });
      await s.a.deleteJob(s.ctx);
      await s.a.deleteRunVolume(s.ctx);
    });

    it('arms no refresh for an agent that cannot refresh', async () => {
      const s = await start('FB-S3', { agents: signInAgent({ refreshes: false }).registry });
      const plan = await s.a.createRunSecretAndJob(s.ctx);
      expect(plan?.agentSignIn).toBeUndefined();
      await s.a.deleteJob(s.ctx);
      await s.a.deleteRunVolume(s.ctx);
    });

    it('refuses an unverified sign-in in production, at the start and on resume, leaving nothing', async () => {
      const agents = signInAgent({ verified: false }).registry;
      const s = await start('FB-S4', { agents, config: production() });
      for (const resume of [false, true]) {
        await expect(s.a.createRunSecretAndJob(s.ctx, { resume })).rejects.toMatchObject({
          message: "Runs can't use the claude agent's Credentials file sign-in here yet.",
          nonRetryable: true,
        });
      }
      expect(await kube.readSecret(`run-${s.runId}`)).toBeNull();
      expect(await grantOf(s.runId)).toBeNull();
      expect(await kube.getRunPod(`run-${s.runId}`)).toBeNull();
    });

    it.each([
      ['the opt-in', false, { RUN_ALLOW_UNVERIFIED_SIGNIN: true }],
      ['a verified type', true, {}],
    ])('starts in production with %s', async (_, verified, more) => {
      const agents = signInAgent({ verified }).registry;
      const s = await start(`FB-S5-${String(verified)}`, { agents, config: production(more) });
      await s.a.createRunSecretAndJob(s.ctx);
      expect(await kube.getRunPod(`run-${s.runId}`)).not.toBeNull();
      await s.a.deleteJob(s.ctx);
      await s.a.deleteRunVolume(s.ctx);
    });

    // Without pod access the stored file, refresh token included, would be written into the pod.
    it('refuses a sign-in file the agent declares no pod access for', async () => {
      const s = await start('FB-S6', { agents: signInAgent({ access: false }).registry });
      await expect(s.a.createRunSecretAndJob(s.ctx)).rejects.toMatchObject({ type: 'AgentPodAccessMissing' });
      expect(await kube.readSecret(`run-${s.runId}`)).toBeNull();
    });
  });

  it('writes the grant before the Job, in the broker namespace, with only the swapped values', async () => {
    const runId = await seedBrokerRun('board', 'FB-1');
    const ctx = await ctxFor(runId);
    let atJob: unknown = null;
    const kubeSeen = wrapKube({
      ensureJob: async (j) => {
        atJob = await grantOf(runId);
        return kube.ensureJob(j);
      },
    });
    const a = acts({ kube: kubeSeen });
    await a.createRunSecretAndJob(ctx);
    expect(grantDeps.backend.namespace).toBe(TEST_BROKER_NAMESPACE);
    expect(atJob).not.toBeNull();
    const grant = await grantOf(runId);
    expect(grant).toMatchObject({ orgId: ORG, projectId: splitProject, subject: 'run', subjectId: runId });
    expect(await grantDeps.backend.list()).toEqual([expect.objectContaining({ name: `org-${ORG}-grant-${runId}` })]);
    expect(grant?.values).toEqual({
      'agent:agent': CRED,
      'code:workspace': expect.stringMatching(/^ghs_brokerGrantToken/),
      'board:key': BOARD_KEY,
      'board:token': BOARD_TOKEN,
    });
    expect(grant?.routes.map((r) => r.paths)).toContainEqual(['/api/dev/demo/**']);
    expect(grant?.routes.map((r) => r.paths)).toContainEqual(['/cards/FB-1']);
    expect(grant?.proxyKeySha256).toMatch(/^[0-9a-f]{64}$/);
    await a.deleteJob(ctx);
    await a.deleteRunVolume(ctx);
  });

  it('puts placeholders only in the run Secret and the pod env', async () => {
    const runId = await seedBrokerRun('board', 'FB-2');
    const ctx = await ctxFor(runId);
    const a = acts();
    await a.createRunSecretAndJob(ctx);
    const grant = await grantOf(runId);
    const secret = (await kube.readSecret(`run-${runId}`)) ?? {};
    const env = (await kube.podEnv(`run-${runId}`)) ?? {};
    const real = [...Object.values(grant?.values ?? {}), BOARD_KEY, BOARD_TOKEN];
    for (const v of real) {
      expect(JSON.stringify(secret)).not.toContain(v);
      expect(JSON.stringify(env)).not.toContain(v);
    }
    expect(secret['workspace-token']).toBe(grant?.placeholders['code:workspace']);
    expect(secret['workspace-token']).toMatch(/^ghs_agentdesk-placeholder-/);
    expect(env.GH_TOKEN).toBe(grant?.placeholders['code:workspace']);
    expect(env.BOARD_TOKEN).toBe(grant?.placeholders['board:token']);
    expect(env.AGENTDESK_CREDENTIAL_ENV?.split(',').sort()).toEqual([
      'BOARD_TOKEN',
      'CLAUDE_CODE_OAUTH_TOKEN',
      'GH_TOKEN',
    ]);
    const proxy = new URL(secret[BROKER_PROXY_URL_KEY] ?? '');
    expect(decodeURIComponent(proxy.username)).toBe(`org-${ORG}-grant-${runId}`);
    expect(hashProxyKey(decodeURIComponent(proxy.password))).toBe(grant?.proxyKeySha256);
    expect(proxy.host).toBe('broker.test:3128');
    expect(secret[BROKER_CA_KEY]).toBe(grant?.ca.certPem);
    expect(secret[BROKER_CA_KEY]).not.toContain('PRIVATE KEY');
    await a.deleteJob(ctx);
    await a.deleteRunVolume(ctx);
  });

  it('gives the pod the hosts of its own grant and the opened ranges, and no real value (BR-1, BR-5)', async () => {
    const runId = await seedBrokerRun('board', 'FB-10');
    const ctx = await ctxFor(runId);
    const a = acts({ config: { ...brokerConfig(), RUN_EGRESS_ALLOW_CIDRS: ['10.9.0.0/16'] } });
    await a.createRunSecretAndJob(ctx);
    const grant = await grantOf(runId);
    const env = (await kube.podEnv(`run-${runId}`)) ?? {};
    expect(env.AGENTDESK_BROKER_HOSTS?.split(',').sort()).toEqual([
      'api.anthropic.com:443',
      'board.test:443',
      'code.test:443',
    ]);
    expect(env.AGENTDESK_EGRESS_ALLOW_CIDRS).toBe('10.9.0.0/16');
    const real = Object.values(grant?.values ?? {});
    expect(real).not.toHaveLength(0);
    for (const v of real) expect(JSON.stringify(env)).not.toContain(v);
    await a.deleteJob(ctx);
    await a.deleteRunVolume(ctx);
  });

  it('gives the pod the plain variables and help text a plugin declares, outside the credential env', async () => {
    boardPlain = { vars: [{ name: 'BOARD_API', value: 'https://board.test/$$x' }], help: 'call $BOARD_API' };
    const runId = await seedBrokerRun('board', 'FB-9');
    const ctx = await ctxFor(runId);
    const a = acts();
    await a.createRunSecretAndJob(ctx);
    const env = (await kube.podEnv(`run-${runId}`)) ?? {};
    expect(env.BOARD_API).toBe('https://board.test/$$x');
    expect(env.AGENTDESK_ACCESS_HELP).toBe('call $BOARD_API');
    expect(env.AGENTDESK_CREDENTIAL_ENV?.split(',')).not.toContain('BOARD_API');
    expect(env.AGENTDESK_CREDENTIAL_ENV?.split(',')).not.toContain('AGENTDESK_ACCESS_HELP');
    await a.deleteJob(ctx);
    await a.deleteRunVolume(ctx);
  });

  it('gives a Jira run the token placeholder and the address, never the email or the token', async () => {
    const jira = BUILTIN_PROVIDER_PACKAGES.find((p) => p.manifest.id === 'jira')?.create({
      config: {},
      fetch: () => Promise.reject(new Error('no network')),
      now: () => new Date(),
      publicOrigin: 'https://desk.test',
      log: { warn: () => undefined },
    });
    const email = 'agent@example.test';
    const apiToken = 'ATATT3invented0jira0token000000000000';
    const declared = await jira?.board?.podAccess?.(
      {
        connectionId: boardConnection,
        externalId: 'x',
        config: { apiBase: 'https://acme.atlassian.net' },
        credential: { email, apiToken },
      },
      { run: { repoPath: null, ticketRef: 'WID-7', boardPath: 'WID' } },
    );
    expect(declared).toBeTruthy();
    boardPlain = { ...declared };
    const runId = await seedBrokerRun('board', 'WID-7');
    const a = acts();
    await a.createRunSecretAndJob(await ctxFor(runId));
    const grant = await grantOf(runId);
    const secret = (await kube.readSecret(`run-${runId}`)) ?? {};
    const env = (await kube.podEnv(`run-${runId}`)) ?? {};
    expect(env.JIRA_API_TOKEN).toBe(grant?.placeholders['board:token']);
    expect(env.JIRA_API_BASE).toBe('https://acme.atlassian.net');
    expect(env.AGENTDESK_ACCESS_HELP).toContain('JIRA_API_BASE');
    for (const v of [email, apiToken]) expect(JSON.stringify([secret, env])).not.toContain(v);
    await a.deleteJob(await ctxFor(runId));
    await a.deleteRunVolume(await ctxFor(runId));
  });

  it('fails the run when a project variable takes the name of a plugin variable', async () => {
    boardPlain = { vars: [{ name: 'BOARD_API', value: 'https://board.test' }] };
    await asOwner((c) =>
      c.query(
        `insert into project_env_vars (org_id, project_id, name, kind, value, size_bytes, updated_by)
         values ($1, $2, 'BOARD_API', 'plain', 'https://elsewhere.test', 10, 'tester')`,
        [ORG, splitProject],
      ),
    );
    try {
      const runId = await seedBrokerRun('board', 'FB-10');
      await expect(acts().createRunSecretAndJob(await ctxFor(runId))).rejects.toMatchObject({
        type: 'ProjectEnvClash',
      });
      expect(await kube.getRunPod(`run-${runId}`)).toBeNull();
    } finally {
      await asOwner((c) => c.query('delete from project_env_vars where project_id = $1', [splitProject]));
    }
  });

  it('an agent that declares podAccess keeps its credential in the grant: placeholder in the Secret and a secretKeyRef env (A3)', async () => {
    const claude = BUILTIN_AGENT_PACKAGES.find((p) => p.manifest.id === 'claude');
    if (!claude) throw new Error('claude agent package missing');
    const agents = createAgentRegistry({
      enabled: ['claude-agent'],
      packages: [
        {
          manifest: claude.manifest,
          create: (d) => ({
            ...claude.create(d),
            podAccess: ({ credential }) => ({
              credentials: [{ id: 'agent', value: credential.value }],
              routes: [
                {
                  credentialId: 'agent',
                  hosts: ['llm.test'],
                  methods: ['POST'],
                  paths: ['/v1/**'],
                  attach: { kind: 'header', name: 'authorization', prefix: 'Bearer ' },
                },
              ],
              env: [{ name: 'CLAUDE_CODE_OAUTH_TOKEN', credentialId: 'agent' }],
            }),
          }),
        },
      ],
      log: { warn: () => undefined },
    });
    const runId = await seedBrokerRun('board', 'FB-A3');
    const ctx = await ctxFor(runId);
    let jobEnv: { name: string; value?: string; valueFrom?: unknown }[] = [];
    const seen = wrapKube({
      ensureJob: async (j) => {
        jobEnv = j.spec?.template.spec?.containers[0]?.env ?? [];
        return kube.ensureJob(j);
      },
    });
    const a = acts({ agents, kube: seen });
    await a.createRunSecretAndJob(ctx);
    const grant = await grantOf(runId);
    const secret = (await kube.readSecret(`run-${runId}`)) ?? {};
    expect(grant?.values['agent:agent']).toBe(CRED);
    expect(secret.CLAUDE_CODE_OAUTH_TOKEN).toBe(grant?.placeholders['agent:agent']);
    expect(secret.CLAUDE_CODE_OAUTH_TOKEN).not.toBe(CRED);
    expect(JSON.stringify(secret)).not.toContain(CRED);
    const entry = jobEnv.find((e) => e.name === 'CLAUDE_CODE_OAUTH_TOKEN');
    expect(entry?.value).toBeUndefined();
    expect(entry?.valueFrom).toMatchObject({ secretKeyRef: { key: 'CLAUDE_CODE_OAUTH_TOKEN' } });
    expect(JSON.stringify(jobEnv)).not.toContain(CRED);
    await a.deleteJob(ctx);
    await a.deleteRunVolume(ctx);
  });

  const agentsWithAccess = (podAccess: unknown) => {
    const claude = BUILTIN_AGENT_PACKAGES.find((p) => p.manifest.id === 'claude');
    if (!claude) throw new Error('claude agent package missing');
    return createAgentRegistry({
      enabled: ['claude-agent'],
      packages: [
        {
          manifest: claude.manifest,
          create: (d) => ({ ...claude.create(d), podAccess: podAccess as never }),
        },
      ],
      log: { warn: () => undefined },
    });
  };

  it('a malformed agent podAccess answer fails the start for good, before any Secret or grant exists (R1-3)', async () => {
    const agents = agentsWithAccess(() => ({ credentials: 'nope' }));
    const runId = await seedBrokerRun('board', 'FB-R13');
    const ctx = await ctxFor(runId);
    const a = acts({ agents });
    const err = await a.createRunSecretAndJob(ctx).catch((e: unknown) => e);
    expect(err).toMatchObject({ type: 'PodAccessInvalid', nonRetryable: true });
    expect(await kube.readSecret(`run-${runId}`)).toBeNull();
    expect(await grantOf(runId)).toBeNull();
  });

  it('an oauth token or key whose agent answers no pod access stops the run: the real value never reaches the pod (R1-1)', async () => {
    const agents = agentsWithAccess(() => null);
    const runId = await seedBrokerRun('board', 'FB-R11');
    const ctx = await ctxFor(runId);
    const a = acts({ agents });
    const err = await a.createRunSecretAndJob(ctx).catch((e: unknown) => e);
    expect(err).toMatchObject({ type: 'AgentPodAccessMissing', nonRetryable: true });
    expect(await kube.readSecret(`run-${runId}`)).toBeNull();
    expect(await grantOf(runId)).toBeNull();
  });

  it('an agent whose pod access names another variable than its credential env stops the start: the real value is never left in the Secret (R3-1)', async () => {
    const agents = agentsWithAccess(({ credential }: { credential: { value: string } }) => ({
      credentials: [{ id: 'agent', value: credential.value }],
      routes: [
        {
          credentialId: 'agent',
          hosts: ['llm.test'],
          methods: ['POST'],
          paths: ['/v1/**'],
          attach: { kind: 'header', name: 'authorization', prefix: 'Bearer ' },
        },
      ],
      env: [{ name: 'OTHER_AGENT_VARIABLE', credentialId: 'agent' }],
    }));
    const runId = await seedBrokerRun('board', 'FB-R31');
    const ctx = await ctxFor(runId);
    const err = await acts({ agents })
      .createRunSecretAndJob(ctx)
      .catch((e: unknown) => e);
    expect(err).toMatchObject({ type: 'PodAccessInvalid', nonRetryable: true });
    expect(await kube.readSecret(`run-${runId}`)).toBeNull();
    expect(await grantOf(runId)).toBeNull();
  });

  it('a Codex sign-in file starts with the broker on: a placeholder file in the Secret, the token in the grant (R2-1)', async () => {
    const FILE = JSON.stringify({
      tokens: { access_token: 'signin-access-token-0001', refresh_token: 'signin-refresh-0001' },
    });
    const agentId = await asOwner(async (c) => {
      const r = await c.query<{ id: string }>(
        `insert into agents (org_id, project_id, name, provider, model, credential_type, credential_updated_at)
         values ($1, $2, $3, 'codex', 'gpt-x', 'auth_json', now()) returning id`,
        [ORG, splitProject, `signin-${Math.random()}`],
      );
      return r.rows[0]?.id ?? '';
    });
    await secrets.put(`org-${ORG}-agent-${agentId}`, { type: 'auth_json', value: FILE });
    const runId = await seedBrokerRun('board', 'FB-R21');
    await asOwner((c) => c.query('update runs set agent_id = $2, model = $3 where id = $1', [runId, agentId, 'gpt-x']));
    const ctx = await ctxFor(runId);
    const a = acts();
    await a.createRunSecretAndJob(ctx);
    const grant = await grantOf(runId);
    const secret = (await kube.readSecret(`run-${runId}`)) ?? {};
    expect(secret.AGENT_CREDENTIAL_FILE).toContain(grant?.placeholders['agent:access']);
    expect(JSON.stringify(secret)).not.toMatch(/signin-(access|refresh)/);
    expect(grant?.values['agent:access']).toBe('signin-access-token-0001');
    await a.deleteJob(ctx);
    await a.deleteRunVolume(ctx);
  });

  it('a code-side ticket gets no board route', async () => {
    const runId = await seedBrokerRun('code', '12');
    const ctx = await ctxFor(runId);
    const a = acts();
    await a.createRunSecretAndJob(ctx);
    const grant = await grantOf(runId);
    expect(grant?.routes.every((r) => /^(code|agent):/.test(r.credentialKey ?? ''))).toBe(true);
    expect(Object.keys(grant?.values ?? {}).sort()).toEqual(['agent:agent', 'code:workspace']);
    expect((await kube.podEnv(`run-${runId}`))?.BOARD_TOKEN).toBeUndefined();
    await a.deleteJob(ctx);
    await a.deleteRunVolume(ctx);
  });

  it('a code-side ticket gets no board variable from the legacy board env either (BR-28)', async () => {
    legacyBoardEnv = { LEGACY_BOARD_KEY: 'legacy-board-secret-abcdefghij' };
    const runId = await seedBrokerRun('code', '12');
    const ctx = await ctxFor(runId);
    const a = acts();
    await a.createRunSecretAndJob(ctx);
    const secret = (await kube.readSecret(`run-${runId}`)) ?? {};
    const env = (await kube.podEnv(`run-${runId}`)) ?? {};
    expect(JSON.stringify(secret)).not.toContain('LEGACY_BOARD_KEY');
    expect(JSON.stringify(secret)).not.toContain('legacy-board-secret');
    expect(JSON.stringify(env)).not.toContain('LEGACY_BOARD_KEY');
    expect(JSON.stringify(env)).not.toContain('legacy-board-secret');
    await a.deleteJob(ctx);
    await a.deleteRunVolume(ctx);
  });

  it('a board card whose plugin declares no podAccess gets neither marker name nor value (BR-40)', async () => {
    withAccess = false;
    legacyBoardEnv = { LEGACY_BOARD_KEY: 'legacy-board-secret-abcdefghij' };
    const runId = await seedBrokerRun('board', 'FB-11');
    const ctx = await ctxFor(runId);
    const a = acts();
    await a.createRunSecretAndJob(ctx);
    const seenBy = JSON.stringify({
      secret: await kube.readSecret(`run-${runId}`),
      env: await kube.podEnv(`run-${runId}`),
    });
    expect(seenBy).not.toContain('LEGACY_BOARD_KEY');
    expect(seenBy).not.toContain('legacy-board-secret');
    await a.deleteJob(ctx);
    await a.deleteRunVolume(ctx);
  });

  it('a board plugin that declares podAccess but has none for this run gets no legacy board env (R1-2)', async () => {
    nullAccess = true;
    legacyBoardEnv = { LEGACY_BOARD_KEY: 'legacy-board-secret-abcdefghij' };
    const runId = await seedBrokerRun('board', 'FB-12');
    const ctx = await ctxFor(runId);
    const a = acts();
    await a.createRunSecretAndJob(ctx);
    const secret = (await kube.readSecret(`run-${runId}`)) ?? {};
    expect(JSON.stringify(secret)).not.toContain('legacy-board-secret');
    expect(JSON.stringify(secret)).not.toContain('LEGACY_BOARD_KEY');
    await a.deleteJob(ctx);
    await a.deleteRunVolume(ctx);
  });

  it('a code plugin that declares podAccess but has none for this run keeps the real token out of the pod (R1-2)', async () => {
    nullAccess = true;
    tokenOf = () => 'ghs_realNeverInThePod0123456789AB';
    const runId = await seedBrokerRun('board', 'FB-13');
    const ctx = await ctxFor(runId);
    const a = acts();
    await a.createRunSecretAndJob(ctx);
    const secret = (await kube.readSecret(`run-${runId}`)) ?? {};
    expect(JSON.stringify(secret)).not.toContain('realNeverInThePod');
    await a.deleteJob(ctx);
    await a.deleteRunVolume(ctx);
  });

  describe('comment commands: which runs refuse a hidden comment command', () => {
    const commentReplies = [
      { host: 'code.test', path: '/api/{repoPath}/issues/*/comments', at: ['id'], id: '^(\\d+)$' },
    ];
    const collecting = (): Config => ({ ...brokerConfig(), BROKER_COLLECT_URL: 'http://collect.test:3129' });
    const declared = [{ words: ['fake-scm', 'comment'] }];
    const commandsOfPod = async (runId: string, over: Partial<RunActivityDeps>, resume = false) => {
      const ctx = await ctxFor(runId);
      const a = acts(over);
      await a.createRunSecretAndJob(ctx, resume ? { resume: true } : {});
      const env = await kube.podEnv(`run-${runId}`);
      await a.deleteJob(ctx);
      const value = env?.AGENTDESK_COMMENT_COMMANDS;
      return value === undefined ? undefined : (JSON.parse(value) as unknown);
    };

    it('comment commands: set for a run without the broker', async () => {
      const runId = await seedBrokerRun('board', 'FB-CC1');
      const over = { config, grants: undefined, grantReader: undefined };
      expect(await commandsOfPod(runId, over)).toEqual(declared);
    });

    it.each([
      ['BROKER_COLLECT_URL is unset', true, false],
      ['the code plugin declares no comment reply', false, true],
    ])('comment commands: set for a broker run that is not collected, %s', async (_, declares, configured) => {
      codeVars = declares ? { commentReplies } : {};
      const runId = await seedBrokerRun('board', `FB-CC2-${String(declares)}`);
      const url = configured ? 'http://collect.test:3129' : undefined;
      const over = { config: { ...brokerConfig(), BROKER_COLLECT_URL: url } };
      expect(await commandsOfPod(runId, over)).toEqual(declared);
    });

    it('comment commands: absent for a collected run', async () => {
      codeVars = { commentReplies };
      const runId = await seedBrokerRun('board', 'FB-CC3');
      expect(await commandsOfPod(runId, { config: collecting() })).toBeUndefined();
    });

    it.each([
      ['the broker collects its links', true, undefined],
      ['BROKER_COLLECT_URL is unset', false, '1'],
    ])('created change requests: on start and resume, when %s', async (name, collected, expected) => {
      codeVars = { changeRequestReplies: [{ host: 'code.test', path: '/api/{repoPath}/pulls', at: ['url'] }] };
      const runId = await seedBrokerRun('board', `FB-CR-${String(collected)}`);
      const a = acts({
        config: { ...brokerConfig(), BROKER_COLLECT_URL: collected ? 'http://collect.test:3129' : undefined },
      });
      for (const resume of [false, true]) {
        const ctx = await ctxFor(runId);
        await a.createRunSecretAndJob(ctx, resume ? { resume: true } : {});
        expect((await kube.podEnv(`run-${runId}`))?.AGENTDESK_CHANGE_REQUEST_CREATES, name).toBe(expected);
        const grant = await grantOf(runId);
        expect(grant?.changeRequestReplies).toEqual(
          collected ? [{ host: 'code.test', path: '/api/dev/demo/pulls', at: ['url'] }] : undefined,
        );
        expect(grant?.collectKey !== undefined).toBe(collected);
        await a.deleteJob(ctx);
        await asOwner((c) => c.query(`update runs set status = 'paused' where id = $1`, [runId]));
      }
      await a.deleteRunVolume(await ctxFor(runId));
    });

    it('comment commands: set again on resume', async () => {
      const runId = await seedBrokerRun('board', 'FB-CC4');
      expect(await commandsOfPod(runId, {})).toEqual(declared);
      await asOwner((c) => c.query(`update runs set status = 'paused' where id = $1`, [runId]));
      expect(await commandsOfPod(runId, {}, true)).toEqual(declared);
    });
  });

  describe('the collect key and comment reply rules', () => {
    const commentReplies = [
      { host: 'code.test', path: '/api/{repoPath}/issues/*/comments', at: ['id'], id: '^(\\d+)$' },
    ];
    const collecting = (): Config => ({ ...brokerConfig(), BROKER_COLLECT_URL: 'http://collect.test:3129' });

    it('puts a collect key and the filled rules in the grant', async () => {
      codeVars = { commentReplies };
      const runId = await seedBrokerRun('board', 'FB-C1');
      const ctx = await ctxFor(runId);
      const a = acts({ config: collecting() });
      await a.createRunSecretAndJob(ctx);
      const grant = await grantOf(runId);
      expect(grant?.collectKey).toMatch(/^[A-Za-z0-9_-]{43}$/);
      expect(grant?.commentReplies).toEqual([{ ...commentReplies[0], path: '/api/dev/demo/issues/*/comments' }]);
      await a.deleteJob(ctx);
      await a.deleteRunVolume(ctx);
    });

    it.each([
      ['BROKER_COLLECT_URL is unset', true, false],
      ['the code plugin declares no comment reply, so there is no collect key to use', false, true],
    ])('writes neither field when %s', async (_, declares, configured) => {
      codeVars = declares ? { commentReplies } : {};
      const runId = await seedBrokerRun('board', `FB-C2-${String(declares)}`);
      const ctx = await ctxFor(runId);
      const a = acts({ config: configured ? collecting() : { ...brokerConfig(), BROKER_COLLECT_URL: undefined } });
      await a.createRunSecretAndJob(ctx);
      const grant = await grantOf(runId);
      expect(grant).not.toBeNull();
      expect(grant).not.toHaveProperty('collectKey');
      expect(grant).not.toHaveProperty('commentReplies');
      await a.deleteJob(ctx);
      await a.deleteRunVolume(ctx);
    });

    it('keeps the collect key out of the pod env, the run Secret and the Job', async () => {
      codeVars = { commentReplies };
      const runId = await seedBrokerRun('board', 'FB-C3');
      const ctx = await ctxFor(runId);
      let job: unknown;
      const seen = wrapKube({
        ensureJob: async (j) => {
          job = j;
          return kube.ensureJob(j);
        },
      });
      const a = acts({ config: collecting(), kube: seen });
      await a.createRunSecretAndJob(ctx);
      const key = (await grantOf(runId))?.collectKey ?? '';
      expect(key).not.toBe('');
      expect(JSON.stringify([job, await kube.readSecret(`run-${runId}`)])).not.toContain(key);
      await a.deleteJob(ctx);
      await a.deleteRunVolume(ctx);
    });

    it('redacts the collect key from what is stored about the run', async () => {
      codeVars = { commentReplies };
      const runId = await seedBrokerRun('board', 'FB-C4');
      const ctx = await ctxFor(runId);
      const a = acts({ config: collecting() });
      await a.createRunSecretAndJob(ctx);
      const key = (await grantOf(runId))?.collectKey ?? '';
      // The prompt is stored redacted: give it the key and let a retry (which keeps the grant) record it again.
      await asOwner((c) =>
        c.query('update runs set args = $2, final_prompt = null where id = $1', [runId, `saw ${key}`]),
      );
      await a.createRunSecretAndJob(ctx);
      const { run } = await load(runId);
      expect(run?.finalPrompt).toContain('saw ');
      expect(run?.finalPrompt).not.toContain(key);
      await a.deleteJob(ctx);
      await a.deleteRunVolume(ctx);
    });

    it('a token refresh keeps the collect key', async () => {
      codeVars = { commentReplies };
      const runId = await seedBrokerRun('board', 'FB-C5');
      const ctx = await ctxFor(runId);
      const a = acts({ config: collecting() });
      await a.createRunSecretAndJob(ctx);
      const first = await grantOf(runId);
      await a.refreshWorkspaceToken(ctx);
      const after = await grantOf(runId);
      expect(after?.values['code:workspace']).not.toBe(first?.values['code:workspace']);
      expect(after?.collectKey).toBe(first?.collectKey);
      expect(after?.commentReplies).toEqual(first?.commentReplies);
      await a.deleteJob(ctx);
      await a.deleteRunVolume(ctx);
    });

    it('a resumed run gets a new collect key, and a retry with its Job there keeps it', async () => {
      codeVars = { commentReplies };
      const runId = await seedBrokerRun('board', 'FB-C6');
      const ctx = await ctxFor(runId);
      const a = acts({ config: collecting() });
      await a.createRunSecretAndJob(ctx);
      const first = (await grantOf(runId))?.collectKey;
      await a.createRunSecretAndJob(ctx);
      expect((await grantOf(runId))?.collectKey).toBe(first);
      await a.deleteJob(ctx);
      await a.createRunSecretAndJob(ctx, { resume: true });
      const second = (await grantOf(runId))?.collectKey;
      expect(second).toBeDefined();
      expect(second).not.toBe(first);
      await a.deleteJob(ctx);
      await a.deleteRunVolume(ctx);
    });
  });

  it('a refused grant removal still deletes the Job, then fails (R1-4)', async () => {
    const runId = await seedBrokerRun('board', 'FB-14');
    const ctx = await ctxFor(runId);
    await acts().createRunSecretAndJob(ctx);
    const failing = Object.create(grantDeps.backend, {
      delete: {
        value: async () => {
          throw new Error('grant removal refused');
        },
      },
    }) as ConstructorParameters<typeof GrantWriter>[0];
    const deleted: string[] = [];
    const a = acts({
      grants: new GrantWriter(failing),
      kube: wrapKube({
        deleteJob: async (n) => {
          deleted.push(n);
          return kube.deleteJob(n);
        },
      }),
    });
    await expect(a.deleteJob(ctx)).rejects.toThrow();
    expect(deleted).toEqual([`run-${runId}`]);
    await acts().deleteJob(ctx);
    await a.deleteRunVolume(ctx);
  });

  it('makes the run CA valid for 30 days', async () => {
    const runId = await seedBrokerRun('board', 'FB-30');
    const ctx = await ctxFor(runId);
    const a = acts();
    await a.createRunSecretAndJob(ctx);
    const cert = new X509Certificate((await grantOf(runId))?.ca.certPem ?? '');
    const validSeconds = (Date.parse(cert.validTo) - Date.parse(cert.validFrom)) / 1000;
    expect(validSeconds).toBeGreaterThanOrEqual(30 * 86400);
    expect(validSeconds).toBeLessThan(31 * 86400);
    await a.deleteJob(ctx);
    await a.deleteRunVolume(ctx);
  });

  it('a resume writes the grant again with a new proxy key and a new CA', async () => {
    const runId = await seedBrokerRun('board', 'FB-3');
    const ctx = await ctxFor(runId);
    const a = acts();
    await a.createRunSecretAndJob(ctx);
    const first = await grantOf(runId);
    const firstSecret = await kube.readSecret(`run-${runId}`);
    await a.deleteJob(ctx);
    await a.createRunSecretAndJob(ctx, { resume: true });
    const second = await grantOf(runId);
    const secondSecret = await kube.readSecret(`run-${runId}`);
    expect(second?.proxyKeySha256).not.toBe(first?.proxyKeySha256);
    expect(second?.ca.certPem).not.toBe(first?.ca.certPem);
    expect(secondSecret?.[BROKER_PROXY_URL_KEY]).not.toBe(firstSecret?.[BROKER_PROXY_URL_KEY]);
    expect(secondSecret?.[BROKER_CA_KEY]).toBe(second?.ca.certPem);
    await a.deleteJob(ctx);
    await a.deleteRunVolume(ctx);
  });

  it('a retry after a failed start keeps one grant, matching the run Secret', async () => {
    const runId = await seedBrokerRun('board', 'FB-4');
    const ctx = await ctxFor(runId);
    let fail = true;
    const flaky = wrapKube({
      ensureJob: async (j) => {
        if (fail) {
          fail = false;
          throw new Error('apply failed');
        }
        return kube.ensureJob(j);
      },
    });
    const a = acts({ kube: flaky });
    await expect(a.createRunSecretAndJob(ctx)).rejects.toThrow();
    expect(await grantOf(runId)).toBeNull();
    await a.createRunSecretAndJob(ctx);
    const mine = (await grantDeps.backend.list()).filter((g) => g.name.endsWith(runId));
    expect(mine).toHaveLength(1);
    const grant = await grantOf(runId);
    expect((await kube.readSecret(`run-${runId}`))?.['workspace-token']).toBe(grant?.placeholders['code:workspace']);
    await a.deleteJob(ctx);
    await a.deleteRunVolume(ctx);
  });

  it('a retry while the Job is still there leaves the grant, the Secret and the pod as they were', async () => {
    const runId = await seedBrokerRun('board', 'FB-5');
    const ctx = await ctxFor(runId);
    const a = acts();
    await a.createRunSecretAndJob(ctx);
    const before = await grantOf(runId);
    const secretBefore = await kube.readSecret(`run-${runId}`);
    await a.createRunSecretAndJob(ctx);
    expect(await grantOf(runId)).toEqual(before);
    expect(await kube.readSecret(`run-${runId}`)).toEqual(secretBefore);
    await a.deleteJob(ctx);
    await a.deleteRunVolume(ctx);
  });

  it('a retry after the grant was removed writes it again even when the reader has the old one cached (A2)', async () => {
    const runId = await seedBrokerRun('board', 'FB-5C');
    const ctx = await ctxFor(runId);
    const caching = new GrantReader(grantDeps.backend, { ttlMs: 60_000, clock: { now: () => new Date() } });
    const a = acts({ grantReader: caching });
    await a.createRunSecretAndJob(ctx);
    const name = grantSecretName(ORG, 'run', runId);
    expect(await caching.read(name)).not.toBeNull();
    await grantDeps.grants.remove(ORG, 'run', runId);
    expect(await grantOf(runId)).toBeNull();
    await a.createRunSecretAndJob(ctx);
    const grant = await grantOf(runId);
    expect(grant).not.toBeNull();
    expect((await kube.readSecret(`run-${runId}`))?.['workspace-token']).toBe(grant?.placeholders['code:workspace']);
    await a.deleteJob(ctx);
    await a.deleteRunVolume(ctx);
  });

  it('removes the grant with the run Secret on deleteJob (finish, cancel, fail and park end there)', async () => {
    const runId = await seedBrokerRun('board', 'FB-6');
    const ctx = await ctxFor(runId);
    const a = acts();
    await a.createRunSecretAndJob(ctx);
    expect(await grantOf(runId)).not.toBeNull();
    await a.deleteJob(ctx);
    expect(await grantOf(runId)).toBeNull();
    expect(await kube.readSecret(`run-${runId}`)).toBeNull();
    await a.deleteRunVolume(ctx);
  });

  it('removes the grant on ensureJobGone, for a finished pod and for one still running', async () => {
    for (const phase of ['Succeeded', 'Running'] as const) {
      const runId = await seedBrokerRun('board', `FB-7${phase}`);
      const ctx = await ctxFor(runId);
      const a = acts();
      await a.createRunSecretAndJob(ctx);
      const pod = await kube.getRunPod(`run-${runId}`);
      const shown = phase === 'Succeeded' ? { ...pod, phase, exitCode: 0 } : pod;
      const a2 = acts({
        kube: wrapKube({ getRunPod: async () => (shown ? { ...shown, name: `run-${runId}` } : null) } as never),
      });
      await a2.ensureJobGone(ctx);
      expect(await grantOf(runId)).toBeNull();
      await a.deleteJob(ctx);
      await a.deleteRunVolume(ctx);
    }
  });

  it('refreshWorkspaceToken puts the new token in the grant and never in the run Secret', async () => {
    const runId = await seedBrokerRun('board', 'FB-8');
    const ctx = await ctxFor(runId);
    const a = acts();
    await a.createRunSecretAndJob(ctx);
    const before = await grantOf(runId);
    const secretBefore = await kube.readSecret(`run-${runId}`);
    const plan = await a.refreshWorkspaceToken(ctx);
    const after = await grantOf(runId);
    expect(after?.values['code:workspace']).toMatch(/^ghs_brokerGrantToken/);
    expect(after?.values['code:workspace']).not.toBe(before?.values['code:workspace']);
    expect(after?.values['board:token']).toBe(BOARD_TOKEN);
    expect(after?.placeholders).toEqual(before?.placeholders);
    expect(after?.proxyKeySha256).toBe(before?.proxyKeySha256);
    expect(await kube.readSecret(`run-${runId}`)).toEqual(secretBefore);
    expect(JSON.stringify(await kube.readSecret(`run-${runId}`))).not.toContain(after?.values['code:workspace'] ?? '?');
    expect(plan?.nextRefreshSeconds).toBeGreaterThan(0);
    await a.deleteJob(ctx);
    await a.deleteRunVolume(ctx);
  });

  // The advisory lock holds the pool's only connection: a second database call inside it would wait for ever.
  it('refreshWorkspaceToken and deleteJob finish on a broker run when the pool has one connection', async () => {
    const one = createDb(pgx.appUrl, { max: 1 });
    try {
      const runId = await seedBrokerRun('board', 'FB-POOL1');
      const ctx = await ctxFor(runId);
      const a = acts({ db: one, host: host(one) });
      await a.createRunSecretAndJob(ctx);
      const plan = await a.refreshWorkspaceToken(ctx);
      expect(plan?.nextRefreshSeconds).toBeGreaterThan(0);
      await a.deleteJob(ctx);
      expect(await grantOf(runId)).toBeNull();
      await a.deleteRunVolume(ctx);
    } finally {
      await one.close();
    }
  }, 20_000);

  it('refreshWorkspaceToken keeps the placeholder of a run fenced at start (R2-1)', async () => {
    nullAccess = true;
    const runId = await seedBrokerRun('board', 'FB-15');
    const ctx = await ctxFor(runId);
    const a = acts();
    await a.createRunSecretAndJob(ctx);
    const before = (await kube.readSecret(`run-${runId}`)) ?? {};
    expect(before['workspace-token']).toMatch(/agentdesk-placeholder-/);
    await a.refreshWorkspaceToken(ctx);
    expect(await kube.readSecret(`run-${runId}`)).toEqual(before);
    await a.deleteJob(ctx);
    await a.deleteRunVolume(ctx);
  });

  it('refreshWorkspaceToken still writes the token for a run started with the switch off (R2-1)', async () => {
    const runId = await seedBrokerRun('board', 'FB-16');
    const ctx = await ctxFor(runId);
    const off = acts({ config: config, grants: undefined, grantReader: undefined });
    await off.createRunSecretAndJob(ctx);
    const started = (await kube.readSecret(`run-${runId}`))?.['workspace-token'];
    expect(started).not.toMatch(/agentdesk-placeholder-/);
    const a = acts();
    await a.refreshWorkspaceToken(ctx);
    const refreshed = (await kube.readSecret(`run-${runId}`))?.['workspace-token'];
    expect(refreshed).toMatch(/^ghs_brokerGrantToken/);
    expect(refreshed).not.toBe(started);
    await a.deleteJob(ctx);
    await a.deleteRunVolume(ctx);
  });

  it('ensureJobGone deletes a running Job even when the grant removal throws (R2-2)', async () => {
    const runId = await seedBrokerRun('board', 'FB-17');
    const ctx = await ctxFor(runId);
    await acts().createRunSecretAndJob(ctx);
    const failing = Object.create(grantDeps.backend, {
      delete: {
        value: async () => {
          throw new Error('grant removal refused');
        },
      },
    }) as ConstructorParameters<typeof GrantWriter>[0];
    const deleted: string[] = [];
    const a = acts({
      grants: new GrantWriter(failing),
      kube: wrapKube({
        deleteJob: async (n) => {
          deleted.push(n);
          return kube.deleteJob(n);
        },
      }),
    });
    await expect(a.ensureJobGone(ctx)).rejects.toThrow();
    expect(deleted).toEqual([`run-${runId}`]);
    await acts().deleteJob(ctx);
    await a.deleteRunVolume(ctx);
  });

  it('redactionList still covers the real values, which now live in the grant', async () => {
    const runId = await seedBrokerRun('board', 'FB-9');
    const first = TOKEN.replace('0123', '0001');
    await asOwner((c) =>
      c.query('update runs set args = $2 where id = $1', [runId, `one ${first} two ${BOARD_KEY} three ${BOARD_TOKEN}`]),
    );
    const ctx = await ctxFor(runId);
    const a = acts();
    await a.createRunSecretAndJob(ctx);
    expect((await grantOf(runId))?.values['code:workspace']).toBe(first);
    const prompt = (await load(runId)).run?.finalPrompt ?? '';
    expect(prompt).toContain('one ***');
    for (const v of [first, BOARD_KEY, BOARD_TOKEN]) expect(prompt).not.toContain(v);
    await a.deleteJob(ctx);
    await a.deleteRunVolume(ctx);
  });

  it('a provider without podAccess fails closed: its token is in no grant, only a placeholder in the run Secret and the pod (BR-40)', async () => {
    withAccess = false;
    const runId = await seedBrokerRun('board', 'FB-10');
    const ctx = await ctxFor(runId);
    const a = acts();
    await a.createRunSecretAndJob(ctx);
    // The agent's own key is still in the grant; the plugin's token is in none.
    expect(Object.keys((await grantOf(runId))?.values ?? {}).filter((k) => /^(code|board):/.test(k))).toEqual([]);
    const secret = (await kube.readSecret(`run-${runId}`)) ?? {};
    expect(secret['workspace-token']).toMatch(/agentdesk-placeholder-/);
    expect(JSON.stringify(secret)).not.toContain('ghs_brokerGrantToken');
    expect(JSON.stringify(await kube.podEnv(`run-${runId}`))).not.toContain('ghs_brokerGrantToken');
    await a.deleteJob(ctx);
    await a.deleteRunVolume(ctx);
  });

  it('a resume of a provider without podAccess keeps the real token out of the Secret and the pod (BR-40)', async () => {
    withAccess = false;
    const runId = await seedBrokerRun('board', 'FB-10R');
    const ctx = await ctxFor(runId);
    const a = acts();
    await a.createRunSecretAndJob(ctx);
    await a.deleteJob(ctx);
    await a.createRunSecretAndJob(ctx, { resume: true });
    expect(JSON.stringify(await kube.readSecret(`run-${runId}`))).not.toContain('ghs_brokerGrantToken');
    expect(JSON.stringify(await kube.podEnv(`run-${runId}`))).not.toContain('ghs_brokerGrantToken');
    await a.deleteJob(ctx);
    await a.deleteRunVolume(ctx);
  });

  it("with the broker off, no grant is written and the run Secret and Job are today's", async () => {
    const runId = await seedBrokerRun('board', 'FB-11');
    const ctx = await ctxFor(runId);
    const a = acts({ config });
    await a.createRunSecretAndJob(ctx);
    expect(await grantDeps.backend.list()).toEqual([]);
    const secret = (await kube.readSecret(`run-${runId}`)) ?? {};
    expect(secret['workspace-token']).toMatch(/^ghs_brokerGrantToken/);
    expect(Object.keys(secret).sort()).toEqual(['CLAUDE_CODE_OAUTH_TOKEN', 'REPO_CLONE_URL', 'workspace-token']);
    const env = (await kube.podEnv(`run-${runId}`)) ?? {};
    expect(env.HTTPS_PROXY).toBeUndefined();
    expect(env.AGENTDESK_CREDENTIAL_ENV).toBeUndefined();
    await a.deleteJob(ctx);
    await a.deleteRunVolume(ctx);
  });
  describe('a personal token connection runs in production', () => {
    const production = (over: Partial<Config> = {}): Config => ({ ...brokerConfig(), NODE_ENV: 'production', ...over });
    const withPersonMethod = (): PluginHost => {
      const base = host();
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
          codeConnection,
          JSON.stringify(method === null ? {} : { method }),
        ]),
      );
    afterEach(async () => {
      await setMethod(null);
    });

    it.each([
      ['a recorded person-credential method', 'pat', 'FB-P1'],
      ['no recorded method', null, 'FB-P2'],
    ])('starts and resumes a run with %s, with no extra setting', async (_label, method, key) => {
      await setMethod(method);
      const runId = await seedBrokerRun('board', key);
      const ctx = await ctxFor(runId);
      const a = acts({ host: withPersonMethod(), config: production() });
      // The broker keeps the minted token in the grant; the pod's Secret holds the placeholder.
      const expectPlaceholderOnly = async () => {
        const grant = await grantOf(runId);
        const secret = (await kube.readSecret(`run-${runId}`)) ?? {};
        // `tokenOf` answers a new token on every call, so the minted one is read from the grant.
        expect(grant?.values['code:workspace']).toMatch(/^ghs_brokerGrantToken/);
        expect(secret['workspace-token']).not.toBe(grant?.values['code:workspace']);
        expect(secret['workspace-token']).toBe(grant?.placeholders['code:workspace']);
      };
      await a.createRunSecretAndJob(ctx);
      await expectPlaceholderOnly();
      await a.deleteJob(ctx);
      await a.createRunSecretAndJob(ctx, { resume: true });
      await expectPlaceholderOnly();
      await a.deleteJob(ctx);
      await a.deleteRunVolume(ctx);
    });
  });

  describe('Gateway secrets (BR-15)', () => {
    const GW_VALUE = 'gateway-secret-value-5555';
    let gwId = '';
    beforeEach(async () => {
      gwId = await asOwner(async (c) => {
        const r = await c.query<{ id: string }>(
          `insert into project_env_vars (org_id, project_id, name, kind, size_bytes, updated_by, mode, gateway)
           values ($1, $2, 'E2E_GW_TOKEN', 'secret', 10, 'tester', 'gateway', $3) returning id`,
          [ORG, splitProject, JSON.stringify({ ...GATEWAY_SPEC, methods: ['GET'] })],
        );
        return r.rows[0]?.id ?? '';
      });
      await secrets.put(projectEnvSecretName(ORG, gwId), { value: GW_VALUE });
    });
    afterEach(async () => {
      await asOwner((c) => c.query('delete from project_env_vars where project_id = $1', [splitProject]));
      await secrets.delete(projectEnvSecretName(ORG, gwId));
    });

    it('compiles into the grant as secret.<id> with its hosts, slot and methods; the real value is in the grant only', async () => {
      const runId = await seedBrokerRun('board', 'FB-31');
      const ctx = await ctxFor(runId);
      const a = acts();
      await a.createRunSecretAndJob(ctx);
      const grant = await grantOf(runId);
      expect(grant?.values[`secret.${gwId}:value`]).toBe(GW_VALUE);
      expect(grant?.routes).toContainEqual(
        expect.objectContaining({
          credentialKey: `secret.${gwId}:value`,
          hosts: ['api.example.com'],
          methods: ['GET'],
          paths: ['/', '/**'],
          attach: { kind: 'header', name: 'Authorization', prefix: 'Bearer ' },
        }),
      );
      await a.deleteJob(ctx);
      await a.deleteRunVolume(ctx);
    });

    /** A project of `orgId` with its own code connection, agent, credential and code-side issue run. */
    const seedNeighbour = async (orgId: string) => {
      const agentId = randomUUID();
      const credentialName = `org-${orgId}-agent-${agentId}`;
      const ids = await asOwner(async (c) => {
        const proj = await c.query<{ id: string }>(
          `insert into projects (org_id, name, repo_path, code_connection_id, board_connection_id,
             max_concurrent_runs, timeout_seconds)
           values ($1, $2, '', null, null, 3, 900) returning id`,
          [orgId, `neighbour-${agentId}`],
        );
        const projectId = proj.rows[0]?.id ?? '';
        const conn = await c.query<{ id: string }>(
          `insert into connections (org_id, provider, capabilities, external_id, account_name, owner_project_id)
           values ($1, 'fake', '{"code":true,"board":false}', $2, 'dev', $3) returning id`,
          [orgId, `neighbour-${agentId}`, projectId],
        );
        const connectionId = conn.rows[0]?.id ?? '';
        await c.query(`update projects set repo_path = 'dev/demo', code_connection_id = $2 where id = $1`, [
          projectId,
          connectionId,
        ]);
        await c.query(
          `insert into agents (id, org_id, project_id, name, provider, model, credential_secret_name, credential_type,
             max_turns)
           values ($1, $2, $3, $4, 'claude', 'sonnet', $5, 'oauth_token', 25)`,
          [agentId, orgId, projectId, `neighbour-${agentId}`, credentialName],
        );
        const run = await c.query<{ id: string }>(
          `insert into runs (org_id, project_id, agent_id, command, trigger_type, trigger_config, skill_name,
             ticket_ref, ticket_kind, ticket_number, checkout_ref, args, status, trigger_source, ticket_side,
             ticket_url)
           values ($1, $2, $3, 'fix', 'command', '{"command":"fix"}'::jsonb, 'fix', '12', 'issue', 12, 'main', 'x',
             'starting', 'manual', 'code', '${TICKET_URL}') returning id`,
          [orgId, projectId, agentId],
        );
        return { projectId, connectionId, runId: run.rows[0]?.id ?? '' };
      }, orgId);
      await secrets.put(credentialName, { type: 'oauth_token', value: CRED });
      const remove = async () => {
        await asOwner(async (c) => {
          await c.query('delete from runs where project_id = $1', [ids.projectId]);
          await c.query('delete from agents where project_id = $1', [ids.projectId]);
          await c.query("update projects set repo_path = '', code_connection_id = null where id = $1", [ids.projectId]);
          await c.query('delete from connections where id = $1', [ids.connectionId]);
          await c.query('delete from projects where id = $1', [ids.projectId]);
        }, orgId);
        await secrets.delete(credentialName);
      };
      return { orgId, runId: ids.runId, remove };
    };

    it("the listed host is in the host list of its own project's pod only (BR-1)", async () => {
      const otherOrg = randomUUID();
      await asOwner((c) =>
        c.query(`insert into organization (id, name, slug, created_at) values ($1, 'Other', $2, now())`, [
          otherOrg,
          `other-${otherOrg}`,
        ]),
      );
      const neighbours = [await seedNeighbour(ORG), await seedNeighbour(otherOrg)];
      const hostsOfRun = async (orgId: string, runId: string) => {
        const a = acts();
        const ctx = await a.loadRun(orgId, runId);
        await a.createRunSecretAndJob(ctx);
        const hosts = (await kube.podEnv(`run-${runId}`))?.AGENTDESK_BROKER_HOSTS?.split(',') ?? [];
        await a.deleteJob(ctx);
        await a.deleteRunVolume(ctx);
        return hosts;
      };
      try {
        expect(await hostsOfRun(ORG, await seedBrokerRun('board', 'FB-35'))).toContain('api.example.com:443');
        for (const n of neighbours) {
          const hosts = await hostsOfRun(n.orgId, n.runId);
          expect(hosts).toContain('code.test:443');
          expect(hosts).not.toContain('api.example.com:443');
        }
      } finally {
        for (const n of neighbours) await n.remove();
        await asOwner((c) => c.query('delete from organization where id = $1', [otherOrg]));
      }
    });

    it('gives the pod a placeholder under the variable name and the real value to nothing in the pod', async () => {
      const runId = await seedBrokerRun('board', 'FB-32');
      const ctx = await ctxFor(runId);
      const a = acts();
      await a.createRunSecretAndJob(ctx);
      const grant = await grantOf(runId);
      const env = (await kube.podEnv(`run-${runId}`)) ?? {};
      expect(env.E2E_GW_TOKEN).toBe(grant?.placeholders[`secret.${gwId}:value`]);
      expect(env.E2E_GW_TOKEN).toMatch(/^agentdesk-placeholder-/);
      expect(env.AGENTDESK_CREDENTIAL_ENV?.split(',')).toContain('E2E_GW_TOKEN');
      expect(JSON.stringify(env)).not.toContain(GW_VALUE);
      expect(JSON.stringify(await kube.readSecret(`run-${runId}`))).not.toContain(GW_VALUE);
      await a.deleteJob(ctx);
      await a.deleteRunVolume(ctx);
    });

    it('refuses a Gateway secret that takes the name of a plugin variable as a clash, not a retried error', async () => {
      boardPlain = { vars: [{ name: 'E2E_GW_TOKEN', value: 'https://board.test' }] };
      const runId = await seedBrokerRun('board', 'FB-34');
      await expect(acts().createRunSecretAndJob(await ctxFor(runId))).rejects.toMatchObject({
        type: 'ProjectEnvClash',
        nonRetryable: true,
      });
      expect(await kube.getRunPod(`run-${runId}`)).toBeNull();
    });

    it('is recorded as delivered with mode gateway', async () => {
      const runId = await seedBrokerRun('board', 'FB-33');
      const ctx = await ctxFor(runId);
      const a = acts();
      await a.createRunSecretAndJob(ctx);
      const row = (
        await asOwner((c) => c.query<{ d: unknown }>('select delivered_secrets as d from runs where id = $1', [runId]))
      ).rows[0];
      expect(row?.d).toEqual([{ name: 'E2E_GW_TOKEN', mode: 'gateway' }]);
      await a.deleteJob(ctx);
      await a.deleteRunVolume(ctx);
    });
  });

  describe("a run takes its runner's network access", () => {
    let runnerId: string;
    type Level = 'full' | 'limited' | 'none';

    beforeEach(async () => {
      runnerId = await asOwner(async (c) => {
        const r = await c.query<{ id: string }>(
          `insert into runners (org_id, project_id, name, is_default, allowed_rules, allow_package_managers)
           values ($1, $2, 'Default', true, '{allowed.test}', false) returning id`,
          [ORG, splitProject],
        );
        return r.rows[0]?.id ?? '';
      });
    });

    afterEach(async () => {
      await asOwner((c) => c.query('delete from runners where project_id = $1', [splitProject]));
    });

    type Phase = 'setup' | 'agent';
    interface Saved {
      level: Level;
      rules?: string[];
    }

    /** One saved profile row, written as the owner in the org's context. */
    const saveProfile = (profile: Phase, saved: Saved) =>
      asOwner((c) =>
        c.query(
          `insert into runner_network_profiles
             (org_id, project_id, runner_id, profile_code, level, allowed_rules, allow_package_managers)
           values ($1, $2, $3, $4, $5, $6, false)
           on conflict (runner_id, profile_code) do update set level = excluded.level,
             allowed_rules = excluded.allowed_rules`,
          [ORG, splitProject, runnerId, profile, saved.level, saved.rules ?? ['allowed.test']],
        ),
      );
    const saveProfiles = async (setup: Saved, agent: Saved): Promise<void> => {
      await saveProfile('setup', setup);
      await saveProfile('agent', agent);
    };
    const setNetwork = (level: Level) => saveProfiles({ level }, { level });

    /** The fake gateway, recording the Jobs it was sent. */
    const recording = (jobs: V1Job[], over: Partial<KubeGateway> = {}): KubeGateway =>
      wrapKube({
        ensureJob: async (j) => {
          jobs.push(j);
          await kube.ensureJob(j);
        },
        ...over,
      });

    const ProfilePolicy = z.object({ rules: z.array(z.string()), always: z.array(z.unknown()) });
    const Policy = z.object({
      version: z.literal(2),
      profiles: z.strictObject({ setup: ProfilePolicy.optional(), agent: ProfilePolicy.optional() }),
    });
    const policyOf = async (runId: string): Promise<z.infer<typeof Policy> | null> => {
      const raw = (await kube.readSecret(`run-${runId}`))?.[NETWORK_POLICY_KEY];
      return raw === undefined || raw === '' ? null : Policy.parse(JSON.parse(raw));
    };
    /** Each locked profile of the Secret's policy with its rules. */
    const rulesOf = async (runId: string): Promise<Partial<Record<Phase, string[]>>> => {
      const profiles = (await policyOf(runId))?.profiles ?? {};
      return Object.fromEntries(Object.entries(profiles).map(([name, p]) => [name, p.rules]));
    };

    /** The container of `name` in the Job, and whether it holds the gateway folder of its profile. */
    const containerOf = (job: V1Job | undefined, name: string) =>
      [...(job?.spec?.template.spec?.initContainers ?? []), ...(job?.spec?.template.spec?.containers ?? [])].find(
        (c) => c.name === name,
      );
    const gatewayMounts = (job: V1Job | undefined, name: Phase): string[] =>
      (containerOf(job, name)?.volumeMounts ?? [])
        .map((m) => m.name)
        .filter((n) => n === gatewaySharedVolume('setup') || n === gatewaySharedVolume('agent'));

    const saveScript = (body: string, runner: string | null = runnerId) =>
      asOwner((c) =>
        c.query(
          `insert into setup_script_versions (org_id, project_id, runner_id, version, body, created_by)
           values ($1, $2, $3, 1, $4, 'tester')`,
          [ORG, splitProject, runner, body],
        ),
      );
    afterEach(async () => {
      await asOwner((c) => c.query('delete from setup_script_versions where project_id = $1', [splitProject]));
    });

    const podFile = (runId: string, file: string) => join(dir, 'kube', `run-${runId}`, file);
    const podLog = (runId: string) => readFile(podFile(runId, 'log'), 'utf8').catch(() => '');

    /** Makes the running pod call each URL now, on the route of the phase it is in. */
    const call = async (runId: string, calls: { name: string; url: string }[]) => {
      const queued = calls.map((c) => ({ ...c, method: 'GET' }));
      await writeFile(podFile(runId, 'broker-calls'), Buffer.from(JSON.stringify(queued)).toString('base64'));
      return until(async () => {
        const found = [...(await podLog(runId)).matchAll(/^agentdesk: broker-call (\S+) (\S+) (\S*)$/gm)];
        const bodies = new Map(found.map((m) => [m[1], Buffer.from(m[3] ?? '', 'base64').toString('utf8')]));
        return calls.every((c) => bodies.has(c.name)) ? calls.map((c) => bodies.get(c.name) ?? '') : null;
      });
    };

    const SITES = ['setup.e2e.test', 'agent.e2e.test'];
    /** The sites the gateway does not block, called now. \`tag\` keeps the calls of one pod apart. */
    const reached = async (runId: string, tag: string): Promise<string[]> => {
      const bodies = await call(
        runId,
        SITES.map((site) => ({ name: `${tag}-${site}`, url: `https://${site}/` })),
      );
      return SITES.filter((_, i) => !bodies[i]?.startsWith('Network access blocked'));
    };

    const finishSetup = async (runId: string): Promise<void> => {
      await writeFile(podFile(runId, 'release-setup'), '');
      await until(async () => (await podLog(runId)).includes('agentdesk: session started'));
    };

    /** A profile that lets its own phase's site through only, when Limited. */
    const own = (phase: Phase, level: Level): Saved => ({ level, rules: [`${phase}.e2e.test`] });
    const reachedAt = (phase: Phase, level: Level): string[] =>
      level === 'full' ? SITES : level === 'none' ? [] : [`${phase}.e2e.test`];

    it.each([
      { setup: 'limited', agent: 'limited' },
      { setup: 'full', agent: 'none' },
      { setup: 'full', agent: 'limited' },
      { setup: 'none', agent: 'full' },
      { setup: 'limited', agent: 'full' },
    ] as const)('each container is held by its own profile: $setup / $agent', async (pair) => {
      await saveProfiles(own('setup', pair.setup), own('agent', pair.agent));
      await saveScript('echo ok # --fake-setup-hold');
      const runId = await seedBrokerRun('board', 'FB-40');
      const ctx = await ctxFor(runId);
      const jobs: V1Job[] = [];
      await acts({ kube: recording(jobs) }).createRunSecretAndJob(ctx);
      for (const phase of ['setup', 'agent'] as const) {
        expect(gatewayMounts(jobs[0], phase)).toEqual(
          pair[phase] === 'full' ? [] : [gatewaySharedVolume(phase), gatewaySharedVolume(phase)],
        );
      }
      expect(Object.keys((await policyOf(runId))?.profiles ?? {})).toEqual(
        (['setup', 'agent'] as const).filter((phase) => pair[phase] !== 'full'),
      );
      expect(await reached(runId, 'in-setup')).toEqual(reachedAt('setup', pair.setup));
      await finishSetup(runId);
      expect(await reached(runId, 'in-agent')).toEqual(reachedAt('agent', pair.agent));
      await cleanUp(ctx);
    });

    // The setup container clones and installs the plugins, so it follows Setup also without a script (#743).
    it('no setup script: the plugins install under Setup, the agent follows Agent run', async () => {
      await saveProfiles(own('setup', 'limited'), own('agent', 'none'));
      const runId = await seedBrokerRun('board', 'FB-41');
      const ctx = await ctxFor(runId);
      const jobs: V1Job[] = [];
      await acts({ kube: recording(jobs) }).createRunSecretAndJob(ctx);
      expect(gatewayMounts(jobs[0], 'setup')).toEqual([gatewaySharedVolume('setup'), gatewaySharedVolume('setup')]);
      expect(await rulesOf(runId)).toEqual({ setup: ['setup.e2e.test'], agent: [] });
      await cleanUp(ctx);
    });

    // Without a script the setup container exists only to get round a closed agent network: a Full one gets none (#743).
    it('no setup script and Agent run Full: a plain one-container pod on a cluster that cannot lock one', async () => {
      await saveProfiles(own('setup', 'limited'), own('agent', 'full'));
      const runId = await seedBrokerRun('board', 'FB-53');
      const ctx = await ctxFor(runId);
      const jobs: V1Job[] = [];
      const unable = recording(jobs, { keepsPodResources: async () => false });
      await acts({ kube: unable }).createRunSecretAndJob(ctx);
      expect(containerOf(jobs[0], 'setup')).toBeUndefined();
      expect((containerOf(jobs[0], 'agent')?.env ?? []).map((e) => e.name)).not.toContain('AGENTDESK_PLUGINS_IN_SETUP');
      expect(hasGateway(jobs[0])).toBe(false);
      await cleanUp(ctx);
    });

    describe('which container installs the plugins (#743)', () => {
      const PLUGINS = 'AGENTDESK_PLUGINS_IN_SETUP';
      const VALUE = 'invented-secret-value-743';
      const secretIds: string[] = [];
      let n = 0;

      afterEach(async () => {
        await asOwner(async (c) => {
          await c.query(`update agents set provider = 'claude', model = '' where id = $1`, [AGENT]);
          await c.query('delete from project_env_vars where project_id = $1', [splitProject]);
        });
        for (const id of secretIds) await secrets.delete(projectEnvSecretName(ORG, id));
        secretIds.length = 0;
      });

      const addSecret = async (name: string, mode: 'setup_only' | 'exposed'): Promise<void> => {
        const id = await asOwner(async (c) => {
          const r = await c.query<{ id: string }>(
            `insert into project_env_vars (org_id, project_id, runner_id, name, kind, size_bytes, updated_by, mode)
             values ($1, $2, $3, $4, 'secret', 10, 'tester', $5) returning id`,
            [ORG, splitProject, runnerId, name, mode],
          );
          return r.rows[0]?.id ?? '';
        });
        secretIds.push(id);
        await secrets.put(projectEnvSecretName(ORG, id), { value: VALUE });
      };
      const closeAgentNetwork = () => saveProfiles(own('setup', 'limited'), own('agent', 'limited'));

      /** The two containers of a fresh start, or of its resume, for the project's agent of `provider`. */
      const jobFor = async (provider: string, { resume = false } = {}) => {
        await asOwner((c) => c.query(`update agents set provider = $2, model = 'm' where id = $1`, [AGENT, provider]));
        const runId = await seedBrokerRun('board', `FB-743-${(n += 1)}`);
        const ctx = await ctxFor(runId);
        const jobs: V1Job[] = [];
        await acts({ kube: recording(jobs) }).createRunSecretAndJob(ctx, resume ? { resume: true } : {});
        await cleanUp(ctx);
        const envOf = (name: string) => (containerOf(jobs[0], name)?.env ?? []).map((e) => e.name);
        return { hasSetup: containerOf(jobs[0], 'setup') !== undefined, setup: envOf('setup'), agent: envOf('agent') };
      };

      it.each(['claude', 'codex'])('%s with no script and a closed agent network: setup installs', async (provider) => {
        await closeAgentNetwork();
        await addSecret('E2E_EXPOSED', 'exposed');
        const { setup, agent } = await jobFor(provider);
        expect(setup).toContain(PLUGINS);
        expect(agent).toContain(PLUGINS);
      });

      it.each(['claude', 'codex'])('%s with a script and no Setup only secret: setup installs', async (provider) => {
        await saveProfiles(own('setup', 'limited'), own('agent', 'full'));
        await saveScript('echo hi');
        const { setup, agent } = await jobFor(provider);
        expect(setup).toContain(PLUGINS);
        expect(agent).toContain(PLUGINS);
      });

      it('a Setup only secret keeps the install in the agent container, with or without a script', async () => {
        await closeAgentNetwork();
        await addSecret('E2E_SETUP', 'setup_only');
        const scriptless = await jobFor('claude');
        expect(scriptless.hasSetup).toBe(false);
        expect(scriptless.agent).not.toContain(PLUGINS);
        await saveScript('echo hi');
        const scripted = await jobFor('claude');
        expect(scripted.hasSetup).toBe(true);
        expect(scripted.setup).not.toContain(PLUGINS);
        expect(scripted.agent).not.toContain(PLUGINS);
      });

      it('OpenCode keeps the install in the agent container', async () => {
        await closeAgentNetwork();
        const scriptless = await jobFor('opencode');
        expect(scriptless.hasSetup).toBe(false);
        await saveScript('echo hi');
        const scripted = await jobFor('opencode');
        expect(scripted.hasSetup).toBe(true);
        expect(scripted.setup).not.toContain(PLUGINS);
        expect(scripted.agent).not.toContain(PLUGINS);
      });

      it('a resume adds no install', async () => {
        await closeAgentNetwork();
        const { hasSetup, agent } = await jobFor('claude', { resume: true });
        expect(hasSetup).toBe(false);
        expect(agent).not.toContain(PLUGINS);
      });
    });

    it('a resumed run with Setup Limited and Agent run Full is a Full pod', async () => {
      await saveProfiles(own('setup', 'limited'), own('agent', 'full'));
      await saveScript('echo ok');
      const runId = await seedBrokerRun('board', 'FB-42');
      const ctx = await ctxFor(runId);
      const jobs: V1Job[] = [];
      await acts({ kube: recording(jobs) }).createRunSecretAndJob(ctx, { resume: true });
      expect(hasGateway(jobs[0])).toBe(false);
      expect((await kube.readSecret(`run-${runId}`))?.[NETWORK_POLICY_KEY]).toBeUndefined();
      await cleanUp(ctx);
    });

    it('first start, retry, resume, requeue and reopen read the saved profiles', async () => {
      const save = (n: number) =>
        saveProfiles({ level: 'limited', rules: [`s${n}.test`] }, { level: 'limited', rules: [`a${n}.test`] });
      await saveScript('echo ok');
      const runId = await seedBrokerRun('board', 'FB-43');
      const ctx = await ctxFor(runId);
      await save(1);
      const failing = wrapKube({
        ensureJob: async () => {
          throw new Error('apply failed');
        },
      });
      await expect(acts({ kube: failing }).createRunSecretAndJob(ctx)).rejects.toThrow('apply failed');
      await save(2);
      await acts().createRunSecretAndJob(ctx);
      expect(await rulesOf(runId)).toEqual({ setup: ['s2.test'], agent: ['a2.test'] });
      await acts().deleteJob(ctx);
      await save(3);
      await acts().createRunSecretAndJob(ctx, { resume: true });
      expect(await rulesOf(runId)).toEqual({ agent: ['a3.test'] });
      await acts().deleteJob(ctx);
      await save(4);
      await acts().createRunSecretAndJob(ctx, { resume: true, note: { kind: 'continue' } });
      expect(await rulesOf(runId)).toEqual({ agent: ['a4.test'] });
      await acts().deleteJob(ctx);
      await asOwner((c) => c.query(`update runs set status = 'paused' where id = $1`, [runId]));
      await setRunStatus(db, { orgId: ORG, runId, status: 'queued', reopen: true, at: new Date().toISOString() });
      await save(5);
      await acts().createRunSecretAndJob(ctx, { resume: true });
      expect(await rulesOf(runId)).toEqual({ agent: ['a5.test'] });
      await cleanUp(ctx);
    });

    it('a save while the pod is up changes nothing in it, also in setup', async () => {
      await saveProfiles(own('setup', 'limited'), own('agent', 'none'));
      await saveScript('echo ok # --fake-setup-hold');
      const runId = await seedBrokerRun('board', 'FB-44');
      const ctx = await ctxFor(runId);
      await acts().createRunSecretAndJob(ctx);
      const before = (await kube.readSecret(`run-${runId}`))?.[NETWORK_POLICY_KEY];
      await saveProfiles(own('setup', 'none'), own('agent', 'full'));
      await acts().createRunSecretAndJob(ctx);
      await saveProfiles(own('setup', 'full'), own('agent', 'full'));
      await acts().createRunSecretAndJob(ctx);
      expect((await kube.readSecret(`run-${runId}`))?.[NETWORK_POLICY_KEY]).toBe(before);
      expect(await reached(runId, 'in-setup')).toEqual(['setup.e2e.test']);
      await finishSetup(runId);
      expect(await reached(runId, 'in-agent')).toEqual([]);
      await cleanUp(ctx);
    });

    it('a retry leaves no policy of the failed attempt for a profile saved Full', async () => {
      await saveProfiles(own('setup', 'limited'), own('agent', 'limited'));
      await saveScript('echo ok');
      const runId = await seedBrokerRun('board', 'FB-45');
      const ctx = await ctxFor(runId);
      const failing = wrapKube({
        ensureVolumeClaim: async () => {
          throw new Error('no volume');
        },
      });
      await expect(acts({ kube: failing }).createRunSecretAndJob(ctx)).rejects.toThrow('no volume');
      expect(Object.keys((await policyOf(runId))?.profiles ?? {})).toEqual(['setup', 'agent']);
      await saveProfile('setup', own('setup', 'full'));
      await acts().createRunSecretAndJob(ctx);
      expect(await rulesOf(runId)).toEqual({ agent: ['agent.e2e.test'] });
      await cleanUp(ctx);
    });

    it('a project with no runner row is Full in both', async () => {
      await asOwner((c) => c.query('delete from runners where project_id = $1', [splitProject]));
      await saveScript('echo ok', null);
      const runId = await seedBrokerRun('board', 'FB-46');
      const ctx = await ctxFor(runId);
      const jobs: V1Job[] = [];
      await acts({ kube: recording(jobs) }).createRunSecretAndJob(ctx);
      expect(containerOf(jobs[0], 'setup')).toBeDefined();
      expect(hasGateway(jobs[0])).toBe(false);
      expect(await policyOf(runId)).toBeNull();
      await cleanUp(ctx);
    });

    it('a runner from before the release uses its columns in both', async () => {
      await asOwner((c) => c.query(`update runners set network_level = 'limited' where id = $1`, [runnerId]));
      await saveScript('echo ok');
      const runId = await seedBrokerRun('board', 'FB-47');
      const ctx = await ctxFor(runId);
      await acts().createRunSecretAndJob(ctx);
      expect(await rulesOf(runId)).toEqual({ setup: ['allowed.test'], agent: ['allowed.test'] });
      await cleanUp(ctx);
    });

    it('a Secret that does not fit is refused, one just under the limit starts', async () => {
      const LIMIT = 1_048_576;
      /** \`count\` rules of 1,000 characters for each profile. */
      const saveLarge = (count: number) => {
        const rules = Array.from({ length: count }, (_, i) => `h${i}.test/`.padEnd(1000, 'a'));
        return saveProfiles({ level: 'limited', rules }, { level: 'limited', rules });
      };
      const bytesOf = async (runId: string) =>
        Object.values((await kube.readSecret(`run-${runId}`)) ?? {}).reduce((n, v) => n + Buffer.byteLength(v), 0);
      await saveScript('echo ok');
      await saveLarge(0);
      const probe = await seedBrokerRun('board', 'FB-48');
      const probeCtx = await ctxFor(probe);
      await acts().createRunSecretAndJob(probeCtx);
      // Each rule costs its length, two quotes and a comma, once per profile.
      const fits = Math.floor((LIMIT - (await bytesOf(probe)) - 500) / (2 * 1003));
      await cleanUp(probeCtx);

      await saveLarge(fits + 2);
      const runId = await seedBrokerRun('board', 'FB-49');
      const ctx = await ctxFor(runId);
      const jobs: V1Job[] = [];
      await expect(acts({ kube: recording(jobs) }).createRunSecretAndJob(ctx)).rejects.toMatchObject({
        type: 'NetworkLimitRefused',
        message: 'the network limit could not be set up',
      });
      expect(jobs).toEqual([]);
      expect(await kube.readSecret(`run-${runId}`)).toBeNull();
      expect(await grantOf(runId)).toBeNull();

      await saveLarge(fits);
      await acts({ kube: recording(jobs) }).createRunSecretAndJob(ctx);
      expect(jobs).toHaveLength(1);
      expect(await bytesOf(runId)).toBeGreaterThan(LIMIT - 4000);
      await cleanUp(ctx);
    });

    it('setup fails: the run ends as a setup failure and the agent makes no call', async () => {
      await saveProfiles(own('setup', 'limited'), own('agent', 'limited'));
      await saveScript('echo no # --fake-setup-fail');
      const runId = await seedBrokerRun('board', 'FB-50');
      const calls = [{ name: 'agent-call', method: 'GET', url: 'https://agent.e2e.test/' }];
      await asOwner((c) =>
        c.query('update runs set args = $2 where id = $1', [
          runId,
          `--fake-broker-calls=${Buffer.from(JSON.stringify(calls)).toString('base64')}`,
        ]),
      );
      const ctx = await ctxFor(runId);
      await acts().createRunSecretAndJob(ctx);
      const result = await follow(ctx, deps({ host: host(), config: brokerConfig() })).promise;
      expect(result).toMatchObject({ failureStage: 'setup', agentStarted: false });
      expect(await podLog(runId)).not.toContain('broker-call');
      await cleanUp(ctx);
    });

    it('Setup is Full and the agent cannot be locked: the agent does not start and the reason is shown', async () => {
      await saveProfiles(own('setup', 'full'), own('agent', 'limited'));
      await saveScript('echo ok');
      const runId = await seedBrokerRun('board', 'FB-51');
      const ctx = await ctxFor(runId);
      const jobs: V1Job[] = [];
      const unable = recording(jobs, { keepsPodResources: async () => false });
      await expect(acts({ kube: unable }).createRunSecretAndJob(ctx)).rejects.toMatchObject({
        type: 'NetworkLimitRefused',
        message: 'the network limit could not be set up',
      });
      expect(jobs).toEqual([]);
      // The same when only the pod finds out: its room fails after setup.
      await acts().createRunSecretAndJob(ctx);
      const failed = wrapKube({
        getRunPod: async (name) => ({
          name,
          pendingSince: null,
          phase: 'Failed',
          exitCode: 84,
          reason: 'Error',
          lock: { lastStepAt: null },
        }),
        streamLogs: async function* () {},
      });
      expect(await follow(ctx, deps({ kube: failed })).promise).toMatchObject({
        networkFailed: true,
        agentStarted: false,
      });
      await cleanUp(ctx);
    });

    /** A broker that refuses every tunnel and records the host asked of it. */
    async function brokerDouble() {
      const asked: string[] = [];
      const server = createHttpServer();
      server.on('connect', (req, socket) => {
        asked.push(req.url ?? '');
        socket.end('HTTP/1.1 403 Forbidden\r\n\r\n');
      });
      await new Promise<void>((r) => server.listen(0, '127.0.0.1', r));
      return {
        asked,
        url: `http://127.0.0.1:${(server.address() as AddressInfo).port}`,
        close: () => new Promise<void>((r) => void server.close(() => r())),
      };
    }

    it.each([
      { setup: 'full', agent: 'none' },
      { setup: 'none', agent: 'full' },
    ] as const)(
      'a run at a mixed pair reads its ticket, clones, calls the model, pushes and opens a pull request: $setup / $agent',
      async (pair) => {
        await saveProfiles({ level: pair.setup, rules: [] }, { level: pair.agent, rules: [] });
        await saveScript('echo ok # --fake-setup-hold');
        const broker = await brokerDouble();
        const runId = await seedBrokerRun('board', 'FB-52');
        const ctx = await ctxFor(runId);
        await acts({ config: { ...brokerConfig(), BROKER_PROXY_URL: broker.url } }).createRunSecretAndJob(ctx);
        // The routes a run needs, whatever its profiles allow: the ticket, the repository and the model.
        const routes = [
          'https://board.test/cards/FB-52',
          'https://code.test/api/dev/demo/pulls',
          'https://api.anthropic.com/v1/messages',
        ];
        const hosts = ['board.test:443', 'code.test:443', 'api.anthropic.com:443'];
        for (const phase of ['setup', 'agent'] as const) {
          if (phase === 'agent') await finishSetup(runId);
          broker.asked.length = 0;
          const bodies = await call(
            runId,
            routes.map((url, i) => ({ name: `${phase}-${i}`, url })),
          );
          expect(bodies.filter((b) => b.startsWith('Network access blocked'))).toEqual([]);
          expect([...broker.asked].sort()).toEqual([...hosts].sort());
        }
        await cleanUp(ctx);
        await broker.close();
      },
    );

    const hasGateway = (job: V1Job | undefined): boolean =>
      job?.spec?.template.spec?.initContainers?.some((c) => c.name === 'gateway') ?? false;

    const cleanUp = async (ctx: RunContext): Promise<void> => {
      await acts().deleteJob(ctx);
      await acts().deleteRunVolume(ctx);
    };

    const changes: { from: Level; to: Level }[] = [
      { from: 'full', to: 'limited' },
      { from: 'limited', to: 'full' },
    ];

    it.each(changes.flatMap((c) => (['first start', 'resume', 'retry'] as const).map((how) => ({ ...c, how }))))(
      'a new pod takes the saved setting: $how, $from to $to',
      async ({ from, to, how }) => {
        await setNetwork(from);
        const runId = await seedBrokerRun('board', 'FB-20');
        const ctx = await ctxFor(runId);
        if (how === 'resume') {
          await acts().createRunSecretAndJob(ctx);
          await acts().deleteJob(ctx);
        }
        if (how === 'retry') {
          const failing = wrapKube({
            ensureJob: async () => {
              throw new Error('apply failed');
            },
          });
          await expect(acts({ kube: failing }).createRunSecretAndJob(ctx)).rejects.toThrow('apply failed');
        }
        await setNetwork(to);
        const jobs: V1Job[] = [];
        await acts({ kube: recording(jobs) }).createRunSecretAndJob(ctx, { resume: how === 'resume' });
        if (to === 'limited') {
          // A fresh start also has the `setup` container that installs the plugins (#743); a resume has none.
          const rules = ['allowed.test'];
          expect(await rulesOf(runId)).toEqual(how === 'resume' ? { agent: rules } : { setup: rules, agent: rules });
          expect(hasGateway(jobs[0])).toBe(true);
        } else {
          expect(hasGateway(jobs[0])).toBe(false);
          expect(JSON.stringify(jobs[0])).not.toContain(NETWORK_POLICY_KEY);
          // A failed attempt's Secret may still be there: an empty policy reads as an unlocked pod.
          expect((await kube.readSecret(`run-${runId}`))?.[NETWORK_POLICY_KEY] ?? '').toBe('');
        }
        await cleanUp(ctx);
      },
    );

    it('a retry at Full leaves no policy of an attempt that left its Secret', async () => {
      await setNetwork('limited');
      const runId = await seedBrokerRun('board', 'FB-37');
      const ctx = await ctxFor(runId);
      const failing = wrapKube({
        ensureVolumeClaim: async () => {
          throw new Error('no volume');
        },
      });
      await expect(acts({ kube: failing }).createRunSecretAndJob(ctx)).rejects.toThrow('no volume');
      expect(await policyOf(runId)).not.toBeNull();
      await setNetwork('full');
      await acts().createRunSecretAndJob(ctx);
      expect((await kube.readSecret(`run-${runId}`))?.[NETWORK_POLICY_KEY]).toBe('');
      await cleanUp(ctx);
    });

    it('a deleted runner is None in both', async () => {
      // With no runner row left the script stays one that no runner owns, which such a run reads.
      await asOwner((c) => c.query('delete from runners where project_id = $1', [splitProject]));
      await saveScript('echo ok', null);
      const runId = await seedBrokerRun('board', 'FB-21');
      await asOwner((c) => c.query(`update runs set runner_name = 'Gone' where id = $1`, [runId]));
      const ctx = await ctxFor(runId);
      const jobs: V1Job[] = [];
      await acts({ kube: recording(jobs) }).createRunSecretAndJob(ctx);
      expect(await rulesOf(runId)).toEqual({ setup: [], agent: [] });
      expect(containerOf(jobs[0], 'setup')).toBeDefined();
      expect(hasGateway(jobs[0])).toBe(true);
      await cleanUp(ctx);
    });

    it('a pod that exists keeps its setting', async () => {
      await setNetwork('limited');
      const runId = await seedBrokerRun('board', 'FB-22');
      const ctx = await ctxFor(runId);
      const jobs: V1Job[] = [];
      let dryRuns = 0;
      const deadlines: number[] = [];
      const spying = recording(jobs, {
        keepsPodResources: async () => {
          dryRuns += 1;
          return true;
        },
        setJobDeadline: async (_name, seconds) => void deadlines.push(seconds),
      });
      const a = acts({ kube: spying });
      await a.createRunSecretAndJob(ctx);
      const before = (await kube.readSecret(`run-${runId}`))?.[NETWORK_POLICY_KEY];
      await setNetwork('none');
      await a.refreshWorkspaceToken(ctx);
      await a.createRunSecretAndJob(ctx);
      await setNetwork('full');
      await a.createRunSecretAndJob(ctx);
      const requeue = (on: boolean) =>
        asOwner((c) => c.query('update projects set auto_requeue = $2 where id = $1', [splitProject, on]));
      await requeue(true);
      expect(await a.extendTimeLimit(ctx, { limits: 2 })).toEqual({ extended: true });
      await requeue(false);
      expect((await kube.readSecret(`run-${runId}`))?.[NETWORK_POLICY_KEY]).toBe(before);
      expect(before).toContain('allowed.test');
      expect(dryRuns).toBe(1);
      expect(deadlines).toEqual([2 * ctx.timeoutSeconds + 120]);
      await cleanUp(ctx);
    });

    it('the pod inputs: the policy is in the Secret only, and the pod has the runner size', async () => {
      await setNetwork('limited');
      await asOwner((c) =>
        c.query(`update runners set size = '{"cpuMillicores":1500,"memoryMiB":3072}'::jsonb where id = $1`, [runnerId]),
      );
      const runId = await seedBrokerRun('board', 'FB-23');
      const ctx = await ctxFor(runId);
      const jobs: V1Job[] = [];
      await acts({ kube: recording(jobs) }).createRunSecretAndJob(ctx);
      expect(await kube.readSecret(`run-${runId}`)).toHaveProperty(BROKER_PROXY_URL_KEY);
      expect((await policyOf(runId))?.profiles.agent?.always).toContainEqual({
        host: 'code.test',
        port: 443,
        paths: ['/api/dev/demo/**'],
        via: 'broker',
      });
      expect(JSON.stringify(jobs[0])).not.toContain('allowed.test');
      const limits = jobs[0]?.spec?.template.spec?.resources?.limits;
      expect({
        cpuMillicores: cpuQuantityToMillicores(String(limits?.cpu)),
        memoryMiB: memoryQuantityToMiB(String(limits?.memory)),
      }).toEqual(ctx.allocation.runner);
      expect(ctx.allocation.runner).toEqual({ cpuMillicores: 1500, memoryMiB: 3072 });
      await cleanUp(ctx);
    });

    it.each(['the cluster drops the shared limit', 'the broker is off'])(
      'refuses when %s, and leaves nothing',
      async (why) => {
        await setNetwork('limited');
        const runId = await seedBrokerRun('board', 'FB-24');
        const ctx = await ctxFor(runId);
        const jobs: V1Job[] = [];
        const over: Partial<RunActivityDeps> =
          why === 'the broker is off'
            ? { config, kube: recording(jobs) }
            : { kube: recording(jobs, { keepsPodResources: async () => false }) };
        const err: unknown = await acts(over)
          .createRunSecretAndJob(ctx)
          .catch((e: unknown) => e);
        expect(err).toMatchObject({
          type: 'NetworkLimitRefused',
          message: 'the network limit could not be set up',
          nonRetryable: true,
        });
        expect(jobs).toEqual([]);
        expect(await kube.readSecret(`run-${runId}`)).toBeNull();
        expect(await grantOf(runId)).toBeNull();
        expect((await kube.listRunVolumeClaims()).some((c) => c.runId === runId)).toBe(false);
      },
    );

    it('deletes the Job when the pod lost its limit', async () => {
      await setNetwork('limited');
      const runId = await seedBrokerRun('board', 'FB-25');
      const ctx = await ctxFor(runId);
      await acts().createRunSecretAndJob(ctx);
      const deleted: string[] = [];
      const dropped = wrapKube({
        getRunPod: async (name) => ({
          name,
          phase: 'Running',
          pendingSince: null,
          reason: null,
          exitCode: null,
          lock: { lastStepAt: null, limitDropped: true },
        }),
        streamLogs: async function* () {},
        deleteJob: async (name) => {
          deleted.push(name);
          await kube.deleteJob(name);
        },
      });
      const err: unknown = await follow(ctx, deps({ kube: dropped })).promise.catch((e: unknown) => e);
      expect(err).toMatchObject({ type: 'NetworkLimitRefused', message: 'the network limit could not be set up' });
      expect(deleted).toEqual([`run-${runId}`]);
      await cleanUp(ctx);
    });

    it.each([
      { what: 'room', pod: { phase: 'Failed', exitCode: 84, reason: 'Error' }, lock: { lastStepAt: null } },
      {
        what: 'gateway',
        pod: { phase: 'Pending', exitCode: null, reason: 'CrashLoopBackOff' },
        lock: { lastStepAt: null, failed: 'gateway' },
      },
    ] as const)('a failed $what is a network failure', async ({ pod, lock }) => {
      await setNetwork('limited');
      const runId = await seedBrokerRun('board', 'FB-26');
      const ctx = await ctxFor(runId);
      await acts().createRunSecretAndJob(ctx);
      const failed = wrapKube({
        getRunPod: async (name) => ({ name, pendingSince: null, ...pod, lock }),
        streamLogs: async function* () {},
      });
      expect(await follow(ctx, deps({ kube: failed })).promise).toMatchObject({
        networkFailed: true,
        agentStarted: false,
        podReason: pod.reason,
      });
      await cleanUp(ctx);
    });

    const blockedLine = (host: string): string => JSON.stringify({ blocked: { host, kind: 'site' } });
    const hostsOfRun = (runId: string): Promise<string[]> =>
      withOrg(db, ORG, async (tx) => {
        const rows = await tx
          .select({ host: runBlockedSites.host })
          .from(runBlockedSites)
          .where(eq(runBlockedSites.runId, runId))
          .orderBy(runBlockedSites.host);
        return rows.map((r) => r.host);
      });

    /** A pod that ran and ended; its gateway log is `log`, to which the agent's last moment adds `late.test`. */
    const endedPod = (log: string[], gatewayLog?: () => AsyncIterable<string>): KubeGateway =>
      wrapKube({
        getRunPod: async (name) => ({ name, phase: 'Succeeded', pendingSince: null, reason: null, exitCode: 0 }),
        streamLogs: (_name, _signal, container) => {
          if (container === 'gateway') {
            if (gatewayLog) return gatewayLog();
            const lines = [...log];
            return (async function* () {
              yield* lines;
            })();
          }
          return (async function* () {
            yield 'agentdesk: session started';
            await sleep(50);
            log.push(blockedLine('late.test'));
          })();
        },
      });

    it('reads the gateway log to its end', async () => {
      await setNetwork('limited');
      const runId = await seedBrokerRun('board', 'FB-27');
      const ctx = await ctxFor(runId);
      await acts().createRunSecretAndJob(ctx);
      await follow(ctx, deps({ kube: endedPod([blockedLine('early.test')]) })).promise;
      expect(await hostsOfRun(runId)).toEqual(['early.test', 'late.test']);
      await cleanUp(ctx);
      await asOwner((c) => c.query(`update runs set status = 'failed' where id = $1`, [runId]));
      expect(await hostsOfRun(runId)).toEqual(['early.test', 'late.test']);
    });

    it('names a blocked host that the network policy also names', async () => {
      await setNetwork('limited');
      const runId = await seedBrokerRun('board', 'FB-35');
      const ctx = await ctxFor(runId);
      await acts().createRunSecretAndJob(ctx);
      await follow(ctx, deps({ kube: endedPod([blockedLine('allowed.test')]) })).promise;
      expect(await hostsOfRun(runId)).toEqual(['allowed.test', 'late.test']);
      await cleanUp(ctx);
    });

    it('reads the gateway log again after a failed read, without failing the run', async () => {
      await setNetwork('limited');
      const runId = await seedBrokerRun('board', 'FB-28');
      const ctx = await ctxFor(runId);
      await acts().createRunSecretAndJob(ctx);
      let reads = 0;
      const flaky = endedPod([], async function* () {
        reads += 1;
        if (reads === 1) throw new Error('not started yet');
        yield blockedLine('after.test');
      });
      expect(await follow(ctx, deps({ kube: flaky })).promise).toMatchObject({ exitCode: 0 });
      expect(await hostsOfRun(runId)).toEqual(['after.test']);
      await cleanUp(ctx);
    });

    it.each(['slow', 'failing'])('stores no blocked host unredacted while the redaction list is %s', async (how) => {
      await setNetwork('limited');
      const runId = await seedBrokerRun('board', 'FB-36');
      const ctx = await ctxFor(runId);
      await acts().createRunSecretAndJob(ctx);
      const value = 'hunter2secretvalue';
      await kube.replaceSecretData(`run-${runId}`, { EXTRA_SECRET: value });
      const grantReader = Object.create(grantDeps.grantReader, {
        read: {
          value: async (name: string) => {
            await sleep(200);
            if (how === 'failing') throw new Error('grant read failed');
            return grantDeps.grantReader.read(name);
          },
        },
      }) as GrantReader;
      const kubeOf = endedPod([blockedLine(`${value}.attacker.test`)]);
      const result = follow(ctx, deps({ kube: kubeOf, grantReader })).promise;
      if (how === 'failing') {
        await expect(result).rejects.toThrow();
        expect(await hostsOfRun(runId)).toEqual([]);
      } else {
        await result;
        expect(await hostsOfRun(runId)).toEqual(['***.attacker.test', 'late.test']);
      }
      await cleanUp(ctx);
    });

    it('a cancelled follow stops reading the gateway log', async () => {
      await setNetwork('limited');
      const runId = await seedBrokerRun('board', 'FB-29');
      const ctx = await ctxFor(runId);
      await acts().createRunSecretAndJob(ctx);
      let gatewayOpen = false;
      const untilAbort = (signal: AbortSignal) =>
        new Promise<void>((resolve) => signal.addEventListener('abort', () => resolve(), { once: true }));
      const running = wrapKube({
        getRunPod: async (name) => ({ name, phase: 'Running', pendingSince: null, reason: null, exitCode: null }),
        streamLogs: async function* (_name, signal, container) {
          if (container === 'gateway') {
            gatewayOpen = true;
            yield blockedLine('held.test');
          }
          await untilAbort(signal);
          if (container === 'gateway') gatewayOpen = false;
        },
      });
      const f = follow(ctx, deps({ kube: running }));
      await until(async () => gatewayOpen);
      f.env.cancel();
      await expect(f.promise).rejects.toBeInstanceOf(CancelledFailure);
      expect(gatewayOpen).toBe(false);
      expect(await hostsOfRun(runId)).toEqual(['held.test']);
      await cleanUp(ctx);
    });

    it('a Full run is as before', async () => {
      const runId = await seedBrokerRun('board', 'FB-30');
      const ctx = await ctxFor(runId);
      let dryRuns = 0;
      const containers: (string | undefined)[] = [];
      const inner = endedPod([]);
      await acts({
        kube: wrapKube({
          keepsPodResources: async () => {
            dryRuns += 1;
            return true;
          },
        }),
      }).createRunSecretAndJob(ctx);
      const watching = wrapKube({
        getRunPod: (name) => inner.getRunPod(name),
        streamLogs: (name, signal, container) => {
          containers.push(container);
          return inner.streamLogs(name, signal, container);
        },
      });
      await follow(ctx, deps({ kube: watching })).promise;
      expect(dryRuns).toBe(0);
      expect(containers).not.toContain('gateway');
      await cleanUp(ctx);
    });
  });
});

describe('followPodLogs: the Authorized by line', () => {
  const PREFIX = 'Authorized by ';
  const lineOf = (login: string) => `${PREFIX}\`${login}\``;
  const link = (n: number | string) => `https://fake.invalid/dev/demo/pulls/${n}`;
  const marker = (kind: 'pushed' | 'change-request', values: string[]) =>
    `agentdesk: ${kind} ${Buffer.from(JSON.stringify(values), 'utf8').toString('base64')}`;

  /** The change requests of the stub code host: their text by ref, and every write asked for. */
  const host = () => {
    const bodies = new Map<string, string>();
    const writes: { connectionId: string; repoPath: string; ref: string; onlyIfMissing: boolean }[] = [];
    const changeRequests: NonNullable<Parameters<typeof runPluginHost>[0]['changeRequests']> = {
      refOf: (text, repoPath) => {
        const prefix = `https://fake.invalid/${repoPath}/pulls/`;
        return text.startsWith(prefix) ? `#${text.slice(prefix.length)}` : null;
      },
      ensureLine: ({ connectionId, repoPath, ref, prefix, line, onlyIfMissing }) => {
        writes.push({ connectionId, repoPath, ref, onlyIfMissing });
        // What `withClosingLine` does in a plugin, which this app does not depend on.
        const lines = (bodies.get(ref) ?? '').split('\n');
        if (onlyIfMissing && lines.some((l) => l.startsWith(prefix))) return;
        const rest = lines
          .filter((l) => !l.startsWith(prefix))
          .join('\n')
          .trimEnd();
        bodies.set(ref, rest === '' ? line : `${rest}\n\n${line}`);
      },
    };
    return { bodies, writes, changeRequests };
  };
  const pluginWith = (over: Partial<Parameters<typeof runPluginHost>[0]>): PluginHost =>
    runPluginHost({ db, secrets, clock: { now: () => new Date() }, store, ...over });

  /** A pod whose log is `steps`: a string is a line, a function runs between two lines. */
  const podLog = (steps: (string | (() => void))[]): KubeGateway =>
    wrapKube({
      getRunPod: async (name) => ({ name, phase: 'Succeeded', pendingSince: null, reason: null, exitCode: 0 }),
      streamLogs: async function* () {
        yield 'agentdesk: session started';
        for (const step of steps) {
          if (typeof step === 'string') yield step;
          else step();
        }
      },
      readSecret: async () => ({ x: 'y' }),
    });

  const codeConnectionId = (): Promise<string> =>
    asOwner(async (c) => {
      const r = await c.query<{ code_connection_id: string }>('select code_connection_id from projects where id = $1', [
        projectId,
      ]);
      return r.rows[0]?.code_connection_id ?? '';
    });

  /** A run of the project owned by a new user mapped as `login` on the code connection. */
  const seedOwnedBy = async (login: string | null): Promise<string> => {
    const ownerId = `owner-${randomUUID()}`;
    await asOwner((c) =>
      c.query('insert into "user" (id, name, email, handle) values ($1, $1, $2, $1)', [
        ownerId,
        `${ownerId}@example.com`,
      ]),
    );
    if (login !== null) {
      await makeProviderUserMapping(db, ORG, {
        connectionId: await codeConnectionId(),
        providerUserId: randomUUID(),
        userId: ownerId,
        label: login,
      });
    }
    const runId = await seedRun('x');
    await asOwner((c) => c.query('update runs set owner_user_id = $1 where id = $2', [ownerId, runId]));
    return runId;
  };

  const followLog = async (
    runId: string,
    plugin: PluginHost,
    steps: (string | (() => void))[],
    over: Partial<RunActivityDeps> = {},
  ): Promise<FollowPodLogsResult> =>
    follow(await ctxFor(runId), deps({ host: plugin, kube: podLog(steps), ...over })).promise;

  it('authorized by: a created PR ends with exactly one line naming the run owner', async () => {
    const t = host();
    t.bodies.set('#5', 'Fixes it.');
    const runId = await seedOwnedBy('dana');
    await followLog(runId, pluginWith({ changeRequests: t.changeRequests }), [marker('change-request', [link(5)])]);
    expect(t.bodies.get('#5')).toBe(`Fixes it.\n\n${lineOf('dana')}`);
    expect(t.writes.map((w) => [w.ref, w.repoPath, w.onlyIfMissing])).toEqual([
      ['#5', 'dev/demo', false],
      ['#5', 'dev/demo', true],
    ]);
  });

  it('authorized by: a PR found for a pushed branch gets the line', async () => {
    const t = host();
    t.bodies.set('#6', 'Fixes it.');
    const runId = await seedOwnedBy('dana');
    const plugin = pluginWith({
      changeRequests: t.changeRequests,
      findChangeRequest: () => ({ ref: '#6', url: 'https://git.example/dev/demo/pull/6' }),
    });
    await followLog(runId, plugin, [marker('pushed', ['feature/x'])]);
    expect(t.bodies.get('#6')).toBe(`Fixes it.\n\n${lineOf('dana')}`);
    expect(t.writes.map((w) => w.onlyIfMissing)).toEqual([false, true]);
  });

  it('authorized by: a wrong line written by the agent is replaced', async () => {
    const t = host();
    t.bodies.set('#5', `Fixes it.\n\n${lineOf('mallory')}`);
    const runId = await seedOwnedBy('dana');
    await followLog(runId, pluginWith({ changeRequests: t.changeRequests }), [marker('change-request', [link(5)])]);
    expect(t.bodies.get('#5')).toBe(`Fixes it.\n\n${lineOf('dana')}`);
  });

  it('authorized by: an edit that dropped the line gets it back', async () => {
    const t = host();
    const runId = await seedOwnedBy('dana');
    await followLog(runId, pluginWith({ changeRequests: t.changeRequests }), [
      marker('change-request', [link(5)]),
      () => t.bodies.set('#5', 'Rewritten from a script.'),
    ]);
    expect(t.bodies.get('#5')).toBe(`Rewritten from a script.\n\n${lineOf('dana')}`);
  });

  it('authorized by: the end of an older run keeps the name a newer run wrote', async () => {
    const t = host();
    const runId = await seedOwnedBy('dana');
    await followLog(runId, pluginWith({ changeRequests: t.changeRequests }), [
      marker('change-request', [link(5)]),
      () => t.bodies.set('#5', lineOf('newer')),
    ]);
    expect(t.bodies.get('#5')).toBe(lineOf('newer'));
  });

  it('authorized by: an owner with no usable login gives the bot', async () => {
    for (const login of [null, 'bad login']) {
      const t = host();
      const runId = await seedOwnedBy(login);
      await followLog(runId, pluginWith({ changeRequests: t.changeRequests }), [marker('change-request', [link(5)])]);
      expect(t.bodies.get('#5'), String(login)).toBe(lineOf(config.BOT_NAME));
    }
  });

  it('authorized by: a link to another repository is ignored', async () => {
    const t = host();
    const runId = await seedOwnedBy('dana');
    await followLog(runId, pluginWith({ changeRequests: t.changeRequests }), [
      marker('change-request', ['https://fake.invalid/dev/demo-2/pulls/5', '--title']),
    ]);
    expect(t.writes).toEqual([]);
  });

  it('authorized by: at most 20 PRs per follow', async () => {
    const t = host();
    const runId = await seedOwnedBy('dana');
    const reports = Array.from({ length: 5 }, (_, i) =>
      marker(
        'change-request',
        Array.from({ length: 5 }, (_, j) => link(i * 5 + j + 1)),
      ),
    );
    await followLog(runId, pluginWith({ changeRequests: t.changeRequests }), reports);
    expect(new Set(t.writes.map((w) => w.ref)).size).toBe(20);
    expect(t.writes).toHaveLength(40);
  });

  it('authorized by: a repeated ref is one write per report', async () => {
    const t = host();
    const runId = await seedOwnedBy('dana');
    await followLog(runId, pluginWith({ changeRequests: t.changeRequests }), [
      marker('change-request', [link(5), link(5)]),
    ]);
    expect(t.writes.map((w) => w.onlyIfMissing)).toEqual([false, true]);
  });

  it('authorized by: one follow writes at most 60 times however often a ref repeats', async () => {
    const t = host();
    const runId = await seedOwnedBy('dana');
    // A report line holds at most 5 values: 20 different PRs, then the same ones again and again.
    const reports = Array.from({ length: 16 }, (_, i) =>
      marker(
        'change-request',
        Array.from({ length: 5 }, (_, j) => link((i % 4) * 5 + j + 1)),
      ),
    );
    await followLog(runId, pluginWith({ changeRequests: t.changeRequests }), reports);
    expect(t.writes.filter((w) => !w.onlyIfMissing)).toHaveLength(40);
    expect(t.writes).toHaveLength(60);
  });

  const pulls: Record<string, { ref: string; url: string }> = {
    'feature/x': { ref: '#6', url: 'https://git.example/dev/demo/pull/6' },
    'feature/y': { ref: '#7', url: 'https://git.example/dev/demo/pull/7' },
  };

  it('authorized by: a second pushed branch gets the line too', async () => {
    const t = host();
    const runId = await seedOwnedBy('dana');
    const plugin = pluginWith({
      changeRequests: t.changeRequests,
      findChangeRequest: (_connection, _repo, branch) => pulls[branch] ?? null,
    });
    await followLog(runId, plugin, [marker('pushed', ['feature/x']), marker('pushed', ['feature/y'])]);
    expect(t.bodies.get('#6')).toBe(lineOf('dana'));
    expect(t.bodies.get('#7')).toBe(lineOf('dana'));
  });

  it('authorized by: a branch reported again and again is one replacement per follow', async () => {
    const t = host();
    const runId = await seedOwnedBy('dana');
    const plugin = pluginWith({
      changeRequests: t.changeRequests,
      findChangeRequest: (_connection, _repo, branch) => pulls[branch] ?? null,
    });
    const pushed = marker('pushed', ['feature/x']);
    await followLog(runId, plugin, [pushed, pushed, pushed]);
    expect(t.writes.map((w) => w.onlyIfMissing)).toEqual([false, true]);
  });

  it('authorized by: a second follow restores the line on the change request the run already has', async () => {
    const t = host();
    const runId = await seedOwnedBy('dana');
    const plugin = pluginWith({
      changeRequests: t.changeRequests,
      findChangeRequest: (_connection, _repo, branch) => pulls[branch] ?? null,
    });
    await followLog(runId, plugin, [marker('pushed', ['feature/x'])]);
    t.bodies.set('#6', 'Rewritten from a script.');
    await followLog(runId, plugin, [marker('pushed', ['feature/x'])]);
    expect(t.bodies.get('#6')).toBe(`Rewritten from a script.\n\n${lineOf('dana')}`);
  });

  /** What `agentdesk-status` reports in a real checkout where a colleague's branch was fetched and one was pushed. */
  const reportedByRunner = async (): Promise<string[]> => {
    const root = await mkdtemp(join(tmpdir(), 'agentdesk-pushed-'));
    const remote = join(root, 'remote');
    const repo = join(root, 'repo');
    const colleague = join(root, 'colleague');
    const env = { PATH: process.env.PATH, HOME: root, AGENTDESK_STATE_DIR: root };
    const git = (cwd: string, ...args: string[]) =>
      execFileSync('git', ['-c', 'user.name=t', '-c', 'user.email=t@example.com', ...args], {
        cwd,
        env,
        encoding: 'utf8',
        stdio: 'pipe',
      });
    git(root, 'init', '-q', '--bare', '--initial-branch=main', remote);
    git(root, 'clone', '-q', remote, colleague);
    git(colleague, 'commit', '-q', '--allow-empty', '-m', 'a');
    git(colleague, 'push', '-q', 'origin', 'HEAD:refs/heads/main', 'HEAD:refs/heads/feature/x');
    git(root, 'clone', '-q', remote, repo);
    const refs = git(repo, 'for-each-ref', '--format=%(objectname) %(refname:lstrip=3)', 'refs/remotes/origin');
    await writeFile(join(root, 'branches-baseline'), refs);
    git(colleague, 'commit', '-q', '--allow-empty', '-m', 'theirs');
    git(colleague, 'push', '-q', 'origin', 'HEAD:refs/heads/feature/x');
    git(repo, 'fetch', '-q', 'origin');
    git(repo, 'push', '-q', 'origin', 'HEAD:refs/heads/feature/y');
    const script = fileURLToPath(new URL('../../../images/runner/agentdesk-status.mjs', import.meta.url));
    execFileSync(process.execPath, [script, 'done', 'ok'], { cwd: repo, env, stdio: 'pipe' });
    const state = JSON.parse(await readFile(join(root, 'state.json'), 'utf8')) as {
      declared: { pushedBranches: string[] };
    };
    await rm(root, { recursive: true, force: true });
    return state.declared.pushedBranches;
  };

  it('authorized by: a PR of a fetched branch the run did not push is not written', async () => {
    const t = host();
    t.bodies.set('#6', 'Theirs.');
    const runId = await seedOwnedBy('dana');
    const plugin = pluginWith({
      changeRequests: t.changeRequests,
      findChangeRequest: (_connection, _repo, branch) => pulls[branch] ?? null,
    });
    await followLog(runId, plugin, [marker('pushed', await reportedByRunner())]);
    expect(t.bodies.get('#6')).toBe('Theirs.');
    expect(t.writes.map((w) => w.ref)).toEqual(['#7', '#7']);
  });

  it('authorized by: a PR first reported after the replacement limit still gets the line', async () => {
    const t = host();
    const runId = await seedOwnedBy('dana');
    const repeats = Array.from({ length: 8 }, () =>
      marker(
        'change-request',
        [1, 2, 3, 4, 5].map((n) => link(n)),
      ),
    );
    await followLog(runId, pluginWith({ changeRequests: t.changeRequests }), [
      ...repeats,
      marker('change-request', [link(6)]),
    ]);
    expect(t.writes.filter((w) => !w.onlyIfMissing)).toHaveLength(40);
    expect(t.bodies.get('#6')).toBe(lineOf('dana'));
  });

  it('authorized by: branches with no PR do not use up the lookups of a later branch', async () => {
    const t = host();
    const runId = await seedOwnedBy('dana');
    const asked: string[] = [];
    const plugin = pluginWith({
      changeRequests: t.changeRequests,
      findChangeRequest: (_connection, _repo, branch) => {
        asked.push(branch);
        return pulls[branch] ?? null;
      },
    });
    const without = Array.from({ length: 19 }, (_, i) => `a${i}`);
    await followLog(runId, plugin, [
      ...Array.from({ length: 4 }, () => marker('pushed', without)),
      marker('pushed', [...without, 'feature/x']),
    ]);
    // Three while the log streams and one more when it ends.
    expect(asked.filter((b) => b === 'a0')).toHaveLength(4);
    expect(t.bodies.get('#6')).toBe(lineOf('dana'));
  });

  /** A code host where the change request of `feature/x` (#6) exists only once `opened()` ran. */
  const openedLater = () => {
    const t = host();
    let open = false;
    const plugin = pluginWith({
      changeRequests: t.changeRequests,
      findChangeRequest: (_connection, _repo, branch) =>
        open && branch === 'feature/x' ? { ref: '#6', url: 'https://git.example/dev/demo/pull/6' } : null,
    });
    const opened = () => {
      open = true;
    };
    const pushed = marker('pushed', ['feature/x']);
    const writesOfLate = () => t.writes.filter((w) => w.ref === '#6').map((w) => w.onlyIfMissing);
    return { t, plugin, opened, pushed, writesOfLate };
  };

  it('authorized by: a PR opened after 4 reports with none gets its line at log end', async () => {
    const { t, plugin, opened, pushed, writesOfLate } = openedLater();
    const runId = await seedOwnedBy('dana');
    await followLog(runId, plugin, [pushed, pushed, pushed, pushed, opened]);
    expect(t.bodies.get('#6')).toBe(lineOf('dana'));
    expect(writesOfLate()).toEqual([true]);
  });

  it('authorized by: after a change-request line a late PR gets the line at the next report', async () => {
    const { plugin, opened, pushed, writesOfLate } = openedLater();
    const runId = await seedOwnedBy('dana');
    await followLog(runId, plugin, [pushed, pushed, pushed, opened, marker('change-request', [link(5)]), pushed]);
    // Replaced at the report, then checked at log end.
    expect(writesOfLate()).toEqual([false, true]);
  });

  it('authorized by: the final lookup keeps the name a newer run wrote', async () => {
    const { t, plugin, opened, pushed } = openedLater();
    const runId = await seedOwnedBy('dana');
    t.bodies.set('#6', lineOf('newer'));
    await followLog(runId, plugin, [pushed, pushed, pushed, pushed, opened]);
    expect(t.bodies.get('#6')).toBe(lineOf('newer'));
  });

  it('authorized by: a failing final lookup still leaves the last line check', async () => {
    const t = host();
    let open = false;
    const plugin = pluginWith({
      changeRequests: t.changeRequests,
      findChangeRequest: () => {
        if (open) throw new Error('down');
        return null;
      },
    });
    const runId = await seedOwnedBy('dana');
    await followLog(runId, plugin, [
      marker('change-request', [link(5)]),
      marker('pushed', ['feature/x']),
      () => {
        open = true;
        t.bodies.set('#5', 'Rewritten.');
      },
    ]);
    expect(t.bodies.get('#5')).toBe(`Rewritten.\n\n${lineOf('dana')}`);
  });

  it('authorized by: at most 60 branch lookups per follow', async () => {
    const asked: string[] = [];
    const runId = await seedOwnedBy('dana');
    const plugin = pluginWith({
      findChangeRequest: (_connection, _repo, branch) => {
        asked.push(branch);
        return null;
      },
    });
    const lines = Array.from({ length: 4 }, (_, i) =>
      marker(
        'pushed',
        Array.from({ length: 20 }, (_, j) => `b${i}-${j}`),
      ),
    );
    await followLog(runId, plugin, lines);
    expect(asked).toHaveLength(60);
  });

  it('authorized by: a run of org B writes with the connection and login of org B only', async () => {
    const otherOrg = randomUUID();
    await asOwner((c) =>
      c.query(`insert into organization (id, name, slug, created_at) values ($1, 'B', $2, now())`, [
        otherOrg,
        `b-${otherOrg}`,
      ]),
    );
    // The owner of the org A run also owns a run of org B, mapped there under another login on org B's connection.
    const ownRun = await seedOwnedBy('dana');
    const ownerId = await asOwner(async (c) => {
      const r = await c.query<{ id: string }>('select owner_user_id as id from runs where id = $1', [ownRun]);
      return r.rows[0]?.id ?? '';
    });
    const other = await asOwner(async (c) => {
      const project = await c.query<{ id: string }>(
        `insert into projects (org_id, name, repo_path, max_concurrent_runs, timeout_seconds)
         values ($1, 'b', '', 3, 900) returning id`,
        [otherOrg],
      );
      const pid = project.rows[0]?.id ?? '';
      const conn = await c.query<{ id: string }>(
        `insert into connections (org_id, provider, capabilities, external_id, account_name, owner_project_id)
         values ($1, 'fake', '{"code":true,"board":true}', $2, 'dev', $3) returning id`,
        [otherOrg, `fake-${otherOrg}`, pid],
      );
      const connectionId = conn.rows[0]?.id ?? '';
      await c.query(
        `update projects set repo_path = 'dev/demo', board_path = 'dev/demo', code_connection_id = $2,
           board_connection_id = $2 where id = $1`,
        [pid, connectionId],
      );
      const agentId = randomUUID();
      await c.query(
        `insert into agents (id, org_id, project_id, name, provider, model, credential_secret_name, credential_type, max_turns)
         values ($1, $2, $3, 'claude', 'claude', 'sonnet', $4, 'oauth_token', 25)`,
        [agentId, otherOrg, pid, `org-${otherOrg}-agent-${agentId}`],
      );
      const run = await c.query<{ id: string }>(
        `insert into runs (org_id, project_id, agent_id, command, trigger_type, trigger_config, skill_name, ticket_ref,
           ticket_kind, ticket_number, checkout_ref, args, status, trigger_source, ticket_url, owner_user_id)
         values ($1, $2, $3, 'fix', 'command', '{"command":"fix"}'::jsonb, 'fix', '7', 'issue', 7, 'main', 'x', 'starting',
           'manual', '${TICKET_URL}', $4) returning id`,
        [otherOrg, pid, agentId, ownerId],
      );
      return { connectionId, runId: run.rows[0]?.id ?? '' };
    }, otherOrg);
    await makeProviderUserMapping(db, otherOrg, {
      connectionId: other.connectionId,
      providerUserId: randomUUID(),
      userId: ownerId,
      label: 'dana-b',
    });
    const t = host();
    const plugin = pluginWith({ changeRequests: t.changeRequests });
    const ctx = await createRunActivities(deps({ host: plugin })).loadRun(otherOrg, other.runId);
    await follow(ctx, deps({ host: plugin, kube: podLog([marker('change-request', [link(5)])]) })).promise;
    expect([...new Set(t.writes.map((w) => w.connectionId))]).toEqual([other.connectionId]);
    expect(t.bodies.get('#5')).toBe(lineOf('dana-b'));
  });

  it('authorized by: a suspended organization writes nothing', async () => {
    const t = host();
    const runId = await seedOwnedBy('dana');
    const setStatus = (status: 'active' | 'suspended') =>
      asOwner((c) =>
        c.query(
          `update organization set status = $2, suspended_at = case when $2 = 'suspended' then now() end where id = $1`,
          [ORG, status],
        ),
      );
    const warn = vi.fn();
    await setStatus('suspended');
    try {
      await followLog(runId, pluginWith({ changeRequests: t.changeRequests }), [marker('change-request', [link(5)])], {
        log: { warn },
      });
    } finally {
      await setStatus('active');
    }
    expect(t.writes).toEqual([]);
    expect(warn.mock.calls).toEqual([['authorized by line not written', { runId }]]);
  });

  it('authorized by: a refused edit does not fail the run and logs no name', async () => {
    const t = host();
    const runId = await seedOwnedBy('dana');
    const warn = vi.fn();
    const refused = pluginWith({
      changeRequests: {
        ...t.changeRequests,
        ensureLine: () => {
          throw new Error(`refused to write ${lineOf('dana')} on ${link(5)}`);
        },
      },
    });
    const result = await followLog(runId, refused, [marker('change-request', [link(5), link(6)])], { log: { warn } });
    expect(result.exitCode).toBe(0);
    expect(warn.mock.calls).toEqual([['authorized by line not written', { runId }]]);
  });

  it('authorized by: a plugin without the method warns once and the run goes on', async () => {
    const runId = await seedOwnedBy('dana');
    const warn = vi.fn();
    const result = await followLog(
      runId,
      pluginWith({}),
      [marker('change-request', [link(5)]), marker('change-request', [link(6)])],
      { log: { warn } },
    );
    expect(result.exitCode).toBe(0);
    expect(warn.mock.calls).toEqual([['authorized by line not written', { runId }]]);
  });
});

describe('idle release and time limit activities', () => {
  const OTHER_ORG = '99999999-4444-4444-8444-444444444444';
  const AT = '2026-12-26T10:00:00.000Z';
  const ENDS = '2026-12-26T10:05:00.000Z';
  let otherProject: string;
  let otherRun: string;

  const otherOwner = async (text: string, args: unknown[]): Promise<string> => {
    const c = new pg.Client({ connectionString: pgx.ownerUrl });
    await c.connect();
    try {
      await c.query('begin');
      await c.query(`select set_config('app.org_id', $1, true)`, [OTHER_ORG]);
      const r = await c.query<{ id?: string }>(text, args);
      await c.query('commit');
      return r.rows[0]?.id ?? '';
    } finally {
      await c.end();
    }
  };
  const setAutoRequeue = (on: boolean) =>
    asOwner((c) => c.query('update projects set auto_requeue = $1 where id = $2', [on, projectId]));
  const acts = (over: Partial<RunActivityDeps> = {}) => createRunActivities(deps(over));
  const hourCtx = async (runId: string): Promise<RunContext> => ({ ...(await ctxFor(runId)), timeoutSeconds: 3600 });
  const failing = (status: number): KubeGateway =>
    wrapKube({
      setJobDeadline: () => Promise.reject(new ApiException(status, 'nope', {}, {})),
    });
  const deadlinesOf = (runId: string) => kube.jobDeadlines.filter((d) => d.jobName === runJobName(runId));

  beforeAll(async () => {
    await otherOwner(
      `insert into organization (id, name, slug, created_at) values ($1, 'Other', 'other-idle', now())`,
      [OTHER_ORG],
    );
    otherProject = await otherOwner(
      `insert into projects (org_id, name, repo_path, code_connection_id, board_connection_id, auto_requeue)
       values ($1, 'other', '', null, null, true) returning id`,
      [OTHER_ORG],
    );
    otherRun = await otherOwner(
      `insert into runs (org_id, project_id, command, skill_name, ticket_ref, ticket_kind, checkout_ref, status,
         trigger_source)
       values ($1, $2, 'fix', 'fix', '7', 'issue', 'main', 'idle', 'manual') returning id`,
      [OTHER_ORG, otherProject],
    );
  });
  afterEach(() => setAutoRequeue(false));

  it('setIdleDeadline writes the deadline and count and notifies', async () => {
    const runId = await seedRun('x', 'idle');
    const ctx = await ctxFor(runId);
    const got: string[] = [];
    const stop = await listenRunStatus(pgx.appUrl, (m) => got.push(m.runId));
    try {
      await acts().setIdleDeadline(ctx, { idleEndsAt: ENDS, extensionsUsed: 2 });
      await until(async () => got.includes(runId));
    } finally {
      await stop();
    }
    const written = (await load(runId)).run;
    expect(written?.idleEndsAt?.toISOString()).toBe(ENDS);
    expect(written?.sessionExtensionsUsed).toBe(2);
    await acts().setIdleDeadline(ctx, { idleEndsAt: null, extensionsUsed: 0 });
    const cleared = (await load(runId)).run;
    expect(cleared?.idleEndsAt).toBeNull();
    expect(cleared?.sessionExtensionsUsed).toBe(0);
  });

  it('setIdleDeadline does not write a run of another org or project', async () => {
    const ctx = await ctxFor(await seedRun('x', 'idle'));
    for (const foreign of [
      { ...ctx, runId: otherRun },
      { ...ctx, runId: otherRun, projectId: otherProject },
      { ...ctx, projectId: otherProject },
    ]) {
      await expect(acts().setIdleDeadline(foreign, { idleEndsAt: ENDS, extensionsUsed: 1 })).rejects.toMatchObject({
        nonRetryable: true,
      });
    }
    const row = await withOrg(db, OTHER_ORG, (tx) => tx.select().from(runs).where(eq(runs.id, otherRun)));
    expect(row[0]?.idleEndsAt).toBeNull();
    expect((await load(ctx.runId)).run?.idleEndsAt).toBeNull();
  });

  it('extendTimeLimit does nothing when auto requeue is off', async () => {
    const runId = await seedRun('x', 'running');
    expect(await acts().extendTimeLimit(await hourCtx(runId), { limits: 2 })).toEqual({ extended: false });
    expect(deadlinesOf(runId)).toEqual([]);
  });

  it('extendTimeLimit with auto requeue on sets the Job deadline to limits times the limit plus 120 s', async () => {
    const runId = await seedRun('x', 'running');
    await setAutoRequeue(true);
    expect(await acts().extendTimeLimit(await hourCtx(runId), { limits: 2 })).toEqual({ extended: true });
    expect(deadlinesOf(runId)).toEqual([{ jobName: runJobName(runId), seconds: 7320 }]);
  });

  it('extendTimeLimit gives false on a permanent cluster error and throws on a transient one', async () => {
    const runId = await seedRun('x', 'running');
    await setAutoRequeue(true);
    const ctx = await hourCtx(runId);
    expect(await acts({ kube: failing(403) }).extendTimeLimit(ctx, { limits: 2 })).toEqual({ extended: false });
    await expect(acts({ kube: failing(500) }).extendTimeLimit(ctx, { limits: 2 })).rejects.toMatchObject({
      nonRetryable: false,
    });
  });

  it("extendTimeLimit reads only its own org's project and patches only its run's Job", async () => {
    const runId = await seedRun('x', 'running');
    const ctx = await hourCtx(runId);
    // The other org's project has auto requeue on: naming it from this org reads nothing.
    expect(await acts().extendTimeLimit({ ...ctx, projectId: otherProject }, { limits: 2 })).toEqual({
      extended: false,
    });
    expect(await acts().extendTimeLimit(ctx, { limits: 2 })).toEqual({ extended: false });
    const other = { ...ctx, orgId: OTHER_ORG, projectId: otherProject, runId: otherRun };
    expect(await acts().extendTimeLimit(other, { limits: 3 })).toEqual({ extended: true });
    expect(deadlinesOf(otherRun)).toEqual([{ jobName: runJobName(otherRun), seconds: 10_920 }]);
    expect(deadlinesOf(runId)).toEqual([]);
  });

  it('posts the time-limit paused comment', async () => {
    const texts: string[] = [];
    for (const [timeoutSeconds, agentWaiting, limit] of [
      [1800, true, '30 min'],
      [86400, false, '24 h'],
      [183_600, false, '2 d 3 h'],
    ] as const) {
      const runId = await seedRun('x', 'paused');
      const before = (await store.listPosted()).length;
      const ctx = { ...(await ctxFor(runId)), timeoutSeconds };
      const pauseAt = (at: string) =>
        withOrg(db, ORG, (tx) =>
          tx
            .update(runs)
            .set({ pausedAt: new Date(at) })
            .where(eq(runs.id, runId)),
        );
      await pauseAt('2026-01-01T00:00:00.000Z');
      // An earlier idle pause of the same run does not silence the time-limit comment, and each is posted once.
      await acts().postComment(ctx, 'paused', { status: 'paused' });
      await acts().postComment(ctx, 'paused', { status: 'paused', timeLimit: { agentWaiting } });
      await acts().postComment(ctx, 'paused', { status: 'paused', timeLimit: { agentWaiting } });
      const posted = (await store.listPosted()).slice(before).map((p) => p.body);
      expect(posted).toHaveLength(2);
      const number = (await load(runId)).run?.number;
      const link = `http://localhost:5173/o/acme/p/${projectId}/runs/${number}`;
      expect(posted[0]).toBe(
        `Agent Desk run #${number} is paused: the agent is waiting for an answer, and its pod was stopped after the idle time.\n\nTo answer, comment \`/reply <your answer>\` on this ticket.\n\nOr resume it here: ${link}`,
      );
      texts.push(posted[1] ?? '');
      expect(posted[1]).toBe(
        agentWaiting
          ? `Agent Desk run #${number} is paused: the agent is waiting for an answer, and its pod was stopped at the ${limit} time limit.\n\nTo answer, comment \`/reply <your answer>\` on this ticket.\n\nOr resume it here: ${link}`
          : `Agent Desk run #${number} is paused: it reached the ${limit} time limit before the agent finished.\n\nResume it here: ${link}`,
      );
      // Resumed and paused at its time limit again (BR-47): that pause gets its own comment, once.
      await pauseAt('2026-01-01T02:00:00.000Z');
      await acts().postComment(ctx, 'paused', { status: 'paused', timeLimit: { agentWaiting } });
      await acts().postComment(ctx, 'paused', { status: 'paused', timeLimit: { agentWaiting } });
      const after = (await store.listPosted()).slice(before).map((p) => p.body);
      expect(after).toEqual([...posted, posted[1]]);
    }
    expect(texts.slice(1).join()).not.toContain('/reply');
  });

  it('recordAutoRequeue appends one auto_requeue lifecycle event', async () => {
    const runId = await seedRun('x', 'queued');
    await acts().recordAutoRequeue(await ctxFor(runId), { at: AT });
    const events = (await load(runId)).events;
    expect(events.map((e) => [e.type, e.payload, e.ts.toISOString()])).toEqual([
      [
        'lifecycle',
        {
          kind: 'auto_requeue',
          text: 'Requeued automatically: the pod was freed at the time limit for a waiting run.',
        },
        AT,
      ],
    ]);
  });
});

describe('blocked sites of a locked pod (T-22)', () => {
  const line = (host: string, kind: 'site' | 'path' = 'site', profile?: string): string =>
    JSON.stringify({ blocked: { host, kind, profile } });

  /** A cluster whose gateway log is `batches`, a tick apart. */
  const gatewayLog = (batches: string[][]): KubeGateway =>
    wrapKube({
      async *streamLogs(_pod, _signal, container) {
        expect(container).toBe('gateway');
        for (const batch of batches) {
          yield* batch;
          await sleep(5);
        }
      },
    });

  const followSites = (kubeOf: KubeGateway, sink: BlockedSiteSink, redactText = (text: string) => text) =>
    followBlockedSites({
      kube: kubeOf,
      podName: 'pod',
      signal: new AbortController().signal,
      sink,
      redact: redactText,
      intervalMs: 1,
    });

  const sinkFor = (runId: string, over: { orgId?: string; projectId?: string } = {}) =>
    runBlockedSiteSink(db, { orgId: ORG, projectId, runId, ...over });

  const sitesOf = async (runId: string): Promise<{ host: string; kind: string }[]> =>
    withOrg(db, ORG, (tx) =>
      tx
        .select({ host: runBlockedSites.host, kind: runBlockedSites.kind })
        .from(runBlockedSites)
        .where(eq(runBlockedSites.runId, runId))
        .orderBy(runBlockedSites.host),
    );

  const countOf = async (runId: string): Promise<number | undefined> => (await load(runId)).run?.blockedSiteCount;

  const phasesOf = async (runId: string): Promise<{ host: string; kind: string; profileKinds: unknown }[]> =>
    withOrg(db, ORG, (tx) =>
      tx
        .select({ host: runBlockedSites.host, kind: runBlockedSites.kind, profileKinds: runBlockedSites.profileKinds })
        .from(runBlockedSites)
        .where(eq(runBlockedSites.runId, runId))
        .orderBy(runBlockedSites.host),
    );

  it('setup then agent merge into one row', async () => {
    const runId = await seedRun('x', 'running');
    const log = [[line('a.test', 'site', 'setup'), line('a.test', 'path', 'agent')]];
    const merged = [{ host: 'a.test', kind: 'site', profileKinds: { setup: 'site', agent: 'path' } }];
    await followSites(gatewayLog(log), sinkFor(runId));
    expect(await phasesOf(runId)).toEqual(merged);
    expect(await countOf(runId)).toBe(1);
    await followSites(gatewayLog(log), sinkFor(runId));
    expect(await phasesOf(runId)).toEqual(merged);
    expect(await countOf(runId)).toBe(1);
  });

  it('a phase widens and never narrows', async () => {
    const runId = await seedRun('x', 'running');
    const widened = [{ host: 'a.test', kind: 'site', profileKinds: { agent: 'site' } }];
    await followSites(gatewayLog([[line('a.test', 'path', 'agent')]]), sinkFor(runId));
    expect(await phasesOf(runId)).toEqual([{ host: 'a.test', kind: 'path', profileKinds: { agent: 'path' } }]);
    await followSites(gatewayLog([[line('a.test', 'site', 'agent')]]), sinkFor(runId));
    expect(await phasesOf(runId)).toEqual(widened);
    await followSites(gatewayLog([[line('a.test', 'path', 'agent')]]), sinkFor(runId));
    expect(await phasesOf(runId)).toEqual(widened);
  });

  it.each([
    ['no', undefined],
    ['an unknown', 'post-run'],
  ])('a line with %s profile stores the site without a phase', async (_name, profile) => {
    const runId = await seedRun('x', 'running');
    await followSites(gatewayLog([[line('a.test', 'site', profile)]]), sinkFor(runId));
    expect(await phasesOf(runId)).toEqual([{ host: 'a.test', kind: 'site', profileKinds: {} }]);
    expect(await countOf(runId)).toBe(1);
    await followSites(gatewayLog([[line('a.test', 'path', 'agent')]]), sinkFor(runId));
    expect(await phasesOf(runId)).toEqual([{ host: 'a.test', kind: 'site', profileKinds: { agent: 'path' } }]);
    expect(await countOf(runId)).toBe(1);
  });

  it('two followers at once lose no profile', async () => {
    const runId = await seedRun('x', 'running');
    await Promise.all([
      sinkFor(runId).add([{ host: 'a.test', kind: 'site', profile: 'setup' }]),
      sinkFor(runId).add([{ host: 'a.test', kind: 'path', profile: 'agent' }]),
    ]);
    expect(await phasesOf(runId)).toEqual([
      { host: 'a.test', kind: 'site', profileKinds: { setup: 'site', agent: 'path' } },
    ]);
    expect(await countOf(runId)).toBe(1);
  });

  it('a stored profile this worker does not know is kept', async () => {
    const runId = await seedRun('x', 'running');
    await asOwner((c) =>
      c.query(
        `insert into run_blocked_sites (org_id, project_id, run_id, host, kind, profile_kinds)
         values ($1, $2, $3, 'a.test', 'path', '{"post-run":"path"}')`,
        [ORG, projectId, runId],
      ),
    );
    await followSites(gatewayLog([[line('a.test', 'path', 'agent')]]), sinkFor(runId));
    expect(await phasesOf(runId)).toEqual([
      { host: 'a.test', kind: 'path', profileKinds: { 'post-run': 'path', agent: 'path' } },
    ]);
  });

  it('saves every blocked site once', async () => {
    const runId = await seedRun('x', 'running');
    const hosts = Array.from({ length: 1000 }, (_, i) => `h${String(i).padStart(4, '0')}.test`);
    const lines = hosts.map((h) => line(h));
    const batches = [lines.slice(0, 400), lines.slice(400, 900), lines.slice(900)];
    const told: string[] = [];
    const stop = await listenRunStatus(pgx.appUrl, (m) => told.push(m.runId));
    try {
      await followSites(gatewayLog(batches), sinkFor(runId));
      await followSites(gatewayLog(batches), sinkFor(runId));
      await followSites(gatewayLog([lines.slice(0, 100)]), sinkFor(runId));
      await until(async () => told.includes(runId));
    } finally {
      await stop();
    }
    expect((await sitesOf(runId)).map((s) => s.host)).toEqual(hosts);
    expect(await countOf(runId)).toBe(1000);
    expect((await load(runId)).events).toEqual([]);
  });

  it('a site blocked on a path becomes a site', async () => {
    const runId = await seedRun('x', 'running');
    await followSites(gatewayLog([[line('up.test', 'path'), line('down.test')]]), sinkFor(runId));
    await followSites(gatewayLog([[line('up.test'), line('down.test', 'path')]]), sinkFor(runId));
    expect(await sitesOf(runId)).toEqual([
      { host: 'down.test', kind: 'site' },
      { host: 'up.test', kind: 'site' },
    ]);
    expect(await countOf(runId)).toBe(2);
  });

  it('keeps the wider kind of two lines in one write', async () => {
    const runId = await seedRun('x', 'running');
    await sinkFor(runId).add([
      { host: 'a.test', kind: 'path' },
      { host: 'a.test', kind: 'site' },
      { host: 'a.test', kind: 'path' },
    ]);
    expect(await sitesOf(runId)).toEqual([{ host: 'a.test', kind: 'site' }]);
    expect(await countOf(runId)).toBe(1);
  });

  it('cleans the names', async () => {
    const runId = await seedRun('x', 'running');
    const secret = 'hunter2secretvalue';
    await followSites(
      gatewayLog([
        [
          line('not a host'),
          line('evil.test/path?q=1'),
          line('user@evil.test'),
          line(`${'a'.repeat(60)}.`.repeat(5)),
          line('bell\u0007.test'),
          '{"blocked":{"host":"broken.test"',
          '{"blocked":{"host":"kind.test","kind":"other"}}',
          'agentdesk: gateway started',
          line('Upper.Test'),
          line('10.0.0.1'),
          line('[2001:db8::1]'),
          line(`${secret}.leak.test`),
        ],
      ]),
      sinkFor(runId),
      (text) => redact(text, [secret]),
    );
    expect((await sitesOf(runId)).map((s) => s.host).sort()).toEqual([
      '***.leak.test',
      '10.0.0.1',
      '[2001:db8::1]',
      'upper.test',
    ]);
    expect(await countOf(runId)).toBe(4);
  });

  it('writes nothing for a run of another project or organization', async () => {
    const runId = await seedRun('x', 'running');
    await sinkFor(runId, { projectId: randomUUID() }).add([{ host: 'a.test', kind: 'site' }]);
    await sinkFor(runId, { orgId: randomUUID() }).add([{ host: 'a.test', kind: 'site' }]);
    expect(await sitesOf(runId)).toEqual([]);
    expect(await countOf(runId)).toBe(0);
  });

  it('writes while the pod runs, at most once an interval, and the rest before it resolves', async () => {
    const writes: string[][] = [];
    let release = (): void => undefined;
    const held = new Promise<void>((r) => (release = r));
    const kubeOf = wrapKube({
      async *streamLogs() {
        yield line('a.test');
        await sleep(30);
        yield line('b.test');
        yield line('c.test');
        await held;
        yield line('d.test');
      },
    });
    const done = followBlockedSites({
      kube: kubeOf,
      podName: 'pod',
      signal: new AbortController().signal,
      sink: { add: async (sites) => void writes.push(sites.map((s) => s.host)) },
      redact: (text) => text,
      intervalMs: 200,
    });
    await until(async () => writes.length === 2);
    expect(writes).toEqual([['a.test'], ['b.test', 'c.test']]);
    release();
    await done;
    expect(writes).toEqual([['a.test'], ['b.test', 'c.test'], ['d.test']]);
  });

  it('stores what it read when the log stream fails, and fails', async () => {
    const writes: string[] = [];
    const kubeOf = wrapKube({
      async *streamLogs() {
        yield line('a.test');
        yield line('b.test');
        throw new Error('stream broke');
      },
    });
    await expect(
      followSites(kubeOf, { add: async (sites) => void writes.push(...sites.map((s) => s.host)) }),
    ).rejects.toThrow('stream broke');
    expect(writes.sort()).toEqual(['a.test', 'b.test']);
  });

  it('fails when a write fails', async () => {
    await expect(
      followSites(gatewayLog([[line('a.test')], [line('b.test')]]), {
        add: async () => {
          throw new Error('no database');
        },
      }),
    ).rejects.toThrow('no database');
  });

  it('gives up a log that goes on when a write fails, so that the next read stores it', async () => {
    const stored: string[] = [];
    let fail = true;
    const sink: BlockedSiteSink = {
      add: async (sites) => {
        if (fail) throw new Error('no database');
        stored.push(...sites.map((s) => s.host));
      },
    };
    const stop = new AbortController();
    const kubeOf = wrapKube({
      async *streamLogs(_pod, signal) {
        yield line('a.test');
        await new Promise<void>((resolve) => signal.addEventListener('abort', () => resolve(), { once: true }));
      },
    });
    const read = (): Promise<void> =>
      followBlockedSites({ kube: kubeOf, podName: 'pod', signal: stop.signal, sink, redact: (t) => t, intervalMs: 1 });
    await expect(read()).rejects.toThrow('no database');
    fail = false;
    const again = read();
    await until(async () => stored.length === 1);
    stop.abort();
    await again;
    expect(stored).toEqual(['a.test']);
  }, 15_000);

  it('adds each blocked site to a setup test log once', async () => {
    const id = await asOwner(async (c) => {
      const r = await c.query<{ id: string }>(
        `insert into setup_tests (org_id, project_id, status, script_sha256, started_by)
         values ($1, $2, 'running', 'sha', 'user-1') returning id`,
        [ORG, projectId],
      );
      return r.rows[0]?.id ?? '';
    });
    const sink = setupTestBlockedSiteSink(db, { orgId: ORG, setupTestId: id });
    await followSites(gatewayLog([[line('a.test'), line('b.test', 'path')]]), sink);
    await followSites(gatewayLog([[line('a.test'), line('b.test', 'path'), line('c.test')]]), sink);
    await setupTestBlockedSiteSink(db, { orgId: randomUUID(), setupTestId: id }).add([
      { host: 'x.test', kind: 'site' },
    ]);
    const rows = await withOrg(db, ORG, (tx) =>
      tx.select().from(setupTestEvents).where(eq(setupTestEvents.setupTestId, id)).orderBy(setupTestEvents.seq),
    );
    expect(rows.map((r) => [r.type, r.payload])).toEqual([
      ['lifecycle', { kind: 'blocked_site', host: 'a.test', scope: 'site', text: 'Network access blocked a.test.' }],
      [
        'lifecycle',
        { kind: 'blocked_site', host: 'b.test', scope: 'path', text: 'Network access blocked b.test, some paths.' },
      ],
      ['lifecycle', { kind: 'blocked_site', host: 'c.test', scope: 'site', text: 'Network access blocked c.test.' }],
    ]);
  });
});
