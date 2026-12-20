import { ApplicationFailure } from '@temporalio/common';
import { and, eq, inArray, sql } from 'drizzle-orm';
import { z } from 'zod';
import {
  ProjectEnvClashError,
  REPO_URL_KEY,
  SetupLogTracker,
  WORKSPACE_TOKEN_KEY,
  buildSetupTestJob,
  runPodConfigFrom,
  setupTestJobName,
  setupTestLabels,
  type Clock,
  type Config,
  type KubeGateway,
  type PluginHost,
  type SecretStore,
  MIN_SECRET_LENGTH,
} from '@agentdesk/core';
import { projects, runners, setupTestEvents, setupTests, withOrg, type Db } from '@agentdesk/db';
import { guarded, safeError, secretValues, sleep } from './activity-utils';
import { loadProjectEnv } from './project-env';
import { followPodLog, outputBudget } from './follow-core';
import { appendSetupTestEvent, storeSetupLineEvent } from './setup-test-events';
import type { SetupTestActivities, SetupTestRef, SetupTestResult } from './setup-test.activities';

export type SetupTestActivityConfig = Pick<
  Config,
  | 'RUNNER_IMAGE'
  | 'BOT_NAME'
  | 'BOT_EMAIL'
  | 'RUN_PLUGIN_MARKETPLACES'
  | 'RUN_SETUP_TIMEOUT_SECONDS'
  | 'RUN_RECONNECT_WINDOW_SECONDS'
  | 'RUN_POD_CPU_REQUEST'
  | 'RUN_POD_CPU_LIMIT'
  | 'RUN_POD_MEMORY_REQUEST'
  | 'RUN_POD_MEMORY_LIMIT'
  | 'RUN_POD_EPHEMERAL_STORAGE_LIMIT'
  | 'RUN_POD_WORKSPACE_SIZE_LIMIT'
  | 'RUN_POD_NODE_SELECTOR'
  | 'RUN_POD_TOLERATIONS'
  | 'RUN_POD_RUNTIME_CLASS'
  | 'RUN_POD_USER_NAMESPACE'
>;

export interface SetupTestActivityTiming {
  /** Pod Pending limit (same as runs: 2 min). */
  pendingLimitMs?: number;
  pollMs?: number;
  /** followSetupTestLogs heartbeat interval. */
  heartbeatMs?: number;
  /** How long the cluster may stay unreachable before the follower gives up (default: `RUN_RECONNECT_WINDOW_SECONDS`). */
  reconnectWindowMs?: number;
}

export interface SetupTestActivityDeps {
  db: Db;
  kube: KubeGateway;
  secrets: SecretStore;
  /** The code connection of the project mints the workspace token. */
  host: PluginHost;
  clock: Clock;
  config: SetupTestActivityConfig;
  timing?: SetupTestActivityTiming;
}

const PENDING_LIMIT_MS = 2 * 60 * 1000;
const POLL_MS = 1000;
const HEARTBEAT_MS = 10_000;

/** The runner's marker lines that carry setup state (the tracker emits each of these as an `event` effect). */
const MARKER_KINDS = [
  'checkout',
  'plugins_begin',
  'plugin_installed',
  'plugin_skipped',
  'plugin_failed',
  'plugins_end',
  'setup_begin',
  'setup_skipped',
  'setup_passed',
  'setup_failed',
  'setup_timed_out',
] as const;

const MarkerPayload = z.object({
  kind: z.enum(MARKER_KINDS),
  text: z.string(),
  pluginId: z.string().optional(),
  exitCode: z.number().int().optional(),
  sha: z.string().optional(),
});

/** A variable name used as a whole word in the script text (never a substring of a longer name). */
const namedIn = (script: string, name: string): boolean => {
  for (let at = script.indexOf(name); at !== -1; at = script.indexOf(name, at + 1)) {
    const before = script[at - 1];
    const after = script[at + name.length];
    if (!(before !== undefined && /\w/.test(before)) && !(after !== undefined && /\w/.test(after))) return true;
  }
  return false;
};

/** The project secrets a setup script names (a setup test gets no others). */
export function secretsNamedBy(script: string, secrets: Record<string, string>): Record<string, string> {
  return Object.fromEntries(Object.entries(secrets).filter(([name]) => namedIn(script, name)));
}

const isLive = (status: string): boolean => status === 'queued' || status === 'running';

export function createSetupTestActivities(deps: SetupTestActivityDeps): SetupTestActivities {
  const { db, kube, clock } = deps;
  const pendingLimitMs = deps.timing?.pendingLimitMs ?? PENDING_LIMIT_MS;
  const pollMs = deps.timing?.pollMs ?? POLL_MS;
  const heartbeatMs = deps.timing?.heartbeatMs ?? HEARTBEAT_MS;
  const reconnectWindowMs = deps.timing?.reconnectWindowMs ?? deps.config.RUN_RECONNECT_WINDOW_SECONDS * 1000;

  // ---- createSetupTestJob

  async function createSetupTestJob(ref: SetupTestRef): Promise<void> {
    const row = await withOrg(db, ref.orgId, async (tx) => {
      const [r] = await tx
        .select({
          status: setupTests.status,
          endedAt: setupTests.endedAt,
          projectId: setupTests.projectId,
          runnerId: setupTests.runnerId,
          runnerSize: runners.size,
          reservedCpu: setupTests.reservedCpuMillicores,
          reservedMemory: setupTests.reservedMemoryMib,
          script: setupTests.scriptBody,
          repoPath: projects.repoPath,
          defaultBranch: projects.defaultBranch,
          codeConnectionId: projects.codeConnectionId,
        })
        .from(setupTests)
        .innerJoin(projects, eq(projects.id, setupTests.projectId))
        .leftJoin(runners, eq(runners.id, setupTests.runnerId))
        .where(eq(setupTests.id, ref.setupTestId));
      return r;
    });
    if (!row) throw ApplicationFailure.nonRetryable('setup test not found');
    // Ended (or already finished) while the workflow was starting: nothing to create, and no token to mint.
    if (row.endedAt !== null || !isLive(row.status)) return;
    // The runner was deleted after the test started: there is no environment to test the script in.
    if (row.runnerId === null) throw ApplicationFailure.nonRetryable('the runner of this setup test was deleted');
    // A project whose repository was removed has nothing to check out.
    if (row.codeConnectionId === null) throw ApplicationFailure.nonRetryable('no repository connected');
    if (!row.defaultBranch) throw ApplicationFailure.nonRetryable('the project has no default branch to check out');
    const script = row.script ?? '';
    const name = setupTestJobName(ref.setupTestId);
    // Redaction list for any error below: the script is untrusted text and must not leak through one either.
    let known = script.length >= MIN_SECRET_LENGTH ? [script] : [];
    try {
      const connection = await deps.host.load(ref.orgId, row.codeConnectionId);
      if (!connection) throw ApplicationFailure.nonRetryable('the code connection of the project was not found');
      const code = connection.code();
      // The token stays inside this activity: it goes into the test Secret and nowhere else (ruling R19).
      const { token } = await code.mintWorkspaceToken({ repoPath: row.repoPath });
      const repoUrl = await code.repoUrl({ repoPath: row.repoPath });
      known = [...known, token];
      const labels = setupTestLabels({
        setupTestId: ref.setupTestId,
        orgId: ref.orgId,
        projectId: row.projectId,
      });
      // The test's own runner's variables: plain values go into the Job env, secrets into the test Secret; none
      // leaves this activity. The pod gets the runner's size (the setup test default when it has none).
      const loadedEnv = await loadProjectEnv(db, deps.secrets, {
        orgId: ref.orgId,
        projectId: row.projectId,
        runnerId: row.runnerId,
      });
      known = [...known, ...secretValues(loadedEnv.secrets)];
      // Only the project secrets the script names reach the pod; the rest stay in the store.
      const projectEnv = { ...loadedEnv, secrets: secretsNamedBy(script, loadedEnv.secrets) };
      const secretData: Record<string, string> = {
        [REPO_URL_KEY]: repoUrl,
        [WORKSPACE_TOKEN_KEY]: token,
      };
      // A project secret must not overwrite a platform key of the test Secret.
      for (const key of Object.keys(projectEnv.secrets)) {
        if (Object.hasOwn(secretData, key)) throw new ProjectEnvClashError(key);
      }
      // Repo URL and workspace token only (plus project env): a setup test never gets the agent credential. It is not
      // refreshed; the test lives well under the token's hour.
      await kube.ensureSecret(name, { ...projectEnv.secrets, ...secretData }, labels);
      // A Secret left by a failed attempt keeps its old keys (create is a no-op on 409): add only the project secret
      // keys it lacks, so every secretKeyRef of the Job below finds its key. An existing value is never overwritten (a
      // surviving pod holds it and the redaction list is built from the Secret); platform keys are not touched.
      const existing = (await kube.readSecret(name)) ?? {};
      const missing = Object.fromEntries(
        Object.entries(projectEnv.secrets).filter(([key]) => !Object.hasOwn(existing, key)),
      );
      if (Object.keys(missing).length > 0) await kube.replaceSecretData(name, missing);
      const job = buildSetupTestJob({
        setupTestId: ref.setupTestId,
        orgId: ref.orgId,
        projectId: row.projectId,
        image: deps.config.RUNNER_IMAGE,
        checkoutRef: row.defaultBranch,
        script,
        pluginMarketplaces: deps.config.RUN_PLUGIN_MARKETPLACES,
        setupTimeoutSeconds: deps.config.RUN_SETUP_TIMEOUT_SECONDS,
        botName: deps.config.BOT_NAME,
        botEmail: deps.config.BOT_EMAIL,
        gitUsername: code.gitCredentialUsername(),
        gitHost: new URL(repoUrl).host,
        cliTokenEnvName: code.cliTokenEnvName(),
        pod: runPodConfigFrom(deps.config),
        // The size the gate granted at admission; a test admitted before it was recorded falls back to its runner's size.
        runnerSize:
          row.reservedCpu !== null && row.reservedMemory !== null
            ? { cpuMillicores: row.reservedCpu, memoryMiB: row.reservedMemory }
            : (row.runnerSize ?? null),
        projectEnv: { plain: projectEnv.plain, secretNames: Object.keys(projectEnv.secrets) },
      });
      try {
        await kube.ensureJob(job);
      } catch (err) {
        // Do not leave a Secret with a live token behind; the next attempt recreates it with a fresh token.
        await kube.deleteSecret(name).catch(() => undefined);
        throw err;
      }
    } catch (err) {
      if (err instanceof ProjectEnvClashError) {
        // A name clash never clears by retrying. Only the variable name is in the message.
        await kube.deleteSecret(name).catch(() => undefined);
        throw ApplicationFailure.nonRetryable(
          `project env variable ${err.envName} clashes with a platform variable or another entry; rename it`,
          'ProjectEnvClash',
        );
      }
      throw safeError(err, known, 'create setup test Job');
    }
    await withOrg(db, ref.orgId, async (tx) => {
      const moved = await tx
        .update(setupTests)
        .set({ status: 'running' })
        .where(and(eq(setupTests.id, ref.setupTestId), eq(setupTests.status, 'queued')))
        .returning({ id: setupTests.id });
      if (moved.length > 0) {
        await appendSetupTestEvent(tx, ref.orgId, {
          setupTestId: ref.setupTestId,
          type: 'status',
          payload: { status: 'running' },
        });
      }
    });
  }

  // ---- followSetupTestLogs

  /** Values to redact from output; fails closed like the run path (a read error propagates, retryable). */
  async function redactionList(ref: SetupTestRef): Promise<string[]> {
    return secretValues(await kube.readSecret(setupTestJobName(ref.setupTestId)));
  }

  async function currentResult(ref: SetupTestRef): Promise<{ status: string; ended: boolean } | null> {
    const row = await withOrg(db, ref.orgId, async (tx) => {
      const [r] = await tx
        .select({ status: setupTests.status, endedAt: setupTests.endedAt })
        .from(setupTests)
        .where(eq(setupTests.id, ref.setupTestId));
      return r;
    });
    return row ? { status: row.status, ended: row.endedAt !== null } : null;
  }

  /** Output already stored for the test (all passes and attempts): characters spent and whether it was truncated. */
  async function storedOutputBudget(ref: SetupTestRef): Promise<{ chars: number; truncated: boolean }> {
    const rows = await withOrg(db, ref.orgId, (tx) =>
      tx
        .select({ payload: setupTestEvents.payload })
        .from(setupTestEvents)
        .where(
          and(
            eq(setupTestEvents.setupTestId, ref.setupTestId),
            eq(setupTestEvents.type, 'lifecycle'),
            sql`${setupTestEvents.payload} ->> 'kind' in ('setup_output', 'plugin_output')`,
          ),
        ),
    );
    return outputBudget(rows.map((r) => r.payload));
  }

  /**
   * The checkout sha, plugin lists and setup outcome, rebuilt from the stored marker events (not from this attempt's
   * memory), so a retry that skipped already-durable lines still reports everything.
   */
  async function storedSummary(ref: SetupTestRef): Promise<SetupLogTracker['summary']> {
    const rows = await withOrg(db, ref.orgId, (tx) =>
      tx
        .select({ payload: setupTestEvents.payload })
        .from(setupTestEvents)
        .where(
          and(
            eq(setupTestEvents.setupTestId, ref.setupTestId),
            eq(setupTestEvents.type, 'lifecycle'),
            inArray(sql`${setupTestEvents.payload} ->> 'kind'`, [...MARKER_KINDS]),
          ),
        )
        .orderBy(setupTestEvents.seq),
    );
    const tracker = new SetupLogTracker({ chunkLines: 1, maxChars: 1 });
    for (const r of rows) {
      const p = MarkerPayload.safeParse(r.payload);
      if (!p.success) continue;
      tracker.push({
        kind: p.data.kind,
        text: p.data.text,
        ...(p.data.pluginId !== undefined ? { pluginId: p.data.pluginId } : {}),
        ...(p.data.exitCode !== undefined ? { exitCode: p.data.exitCode } : {}),
        ...(p.data.sha !== undefined ? { sha: p.data.sha } : {}),
      });
    }
    return tracker.summary;
  }

  /** Writes the result once (only while the test is still queued/running; a finished or ended test is left alone). */
  async function recordResult(ref: SetupTestRef): Promise<SetupTestResult> {
    const summary = await storedSummary(ref);
    const passed = summary.setup === 'passed' || summary.setup === 'skipped';
    const failed = summary.setup === 'failed' || summary.setup === 'timed_out';
    if (!passed && !failed) return null;
    const status = passed ? 'passed' : 'failed';
    await withOrg(db, ref.orgId, async (tx) => {
      const moved = await tx
        .update(setupTests)
        .set({
          status,
          exitCode: summary.exitCode,
          checkoutSha: summary.checkoutSha,
          plugins: summary.plugins,
          finishedAt: clock.now(),
        })
        .where(and(eq(setupTests.id, ref.setupTestId), inArray(setupTests.status, ['queued', 'running'])))
        .returning({ id: setupTests.id });
      if (moved.length > 0) {
        await appendSetupTestEvent(tx, ref.orgId, {
          setupTestId: ref.setupTestId,
          type: 'status',
          payload: { status },
        });
      }
    });
    const after = await currentResult(ref);
    return after && (after.status === 'passed' || after.status === 'failed') ? { status: after.status } : null;
  }

  async function followSetupTestLogs(ref: SetupTestRef): Promise<SetupTestResult> {
    const start = await currentResult(ref);
    if (!start) throw ApplicationFailure.nonRetryable('setup test not found');
    if (start.status === 'passed' || start.status === 'failed') return { status: start.status };
    if (start.ended) return null;

    return followPodLog<SetupTestResult>(
      {
        kube,
        clock,
        pendingLimitMs,
        pollMs,
        heartbeatMs,
        reconnectWindowMs,
      },
      {
        what: 'follow setup test logs',
        // A setup test keeps nothing to park: an unreachable cluster fails it for good (finalize cleans up).
        onContactLost: async () => {
          throw ApplicationFailure.nonRetryable('lost contact with the cluster');
        },
        jobName: setupTestJobName(ref.setupTestId),
        secrets: () => redactionList(ref),
        storedBudget: () => storedOutputBudget(ref),
        storeLifecycle: async (line, payload) => {
          await withOrg(db, ref.orgId, (tx) => storeSetupLineEvent(tx, ref.orgId, ref.setupTestId, line, payload));
        },
        onParsed: async (pass, parsed) => {
          // The result is taken at "session started", from the LAST result marker stored before it. A process that
          // writes to the container log directly (not through the "setup| " prefix) can print a marker, so the first
          // one is not trusted; by "session started" the script's process group is gone. A "session started" with no
          // result marker before it cannot be the runner's own (it always prints one first): keep following.
          if (parsed.kind !== 'session_started') return undefined;
          // Durable only once the result is written: a retry must see this marker again if the write failed.
          const result = await recordResult(ref);
          if (!result) return undefined;
          pass.markDurable(pass.index);
          pass.beat();
          return { done: result };
        },
        afterStream: async (pass) => {
          await pass.throwIfCancelled();
          const pod = await pass.cluster(() => kube.getRunPod(setupTestJobName(ref.setupTestId)));
          // The log stream dropped while the container still runs: re-attach.
          if (pod && pod.exitCode === null && pod.phase === 'Running') {
            await sleep(pollMs, pass.signal);
            await pass.throwIfCancelled();
            return 'reattach';
          }
          // The pod ended before "session started": keep what it printed and take the last result marker it stored, if
          // any. With none the result is null and finalize ends the test.
          await pass.flushPending();
          const result = await recordResult(ref);
          pass.markDurable(pass.index);
          pass.beat();
          return { done: result };
        },
      },
    );
  }

  // ---- finalizeSetupTest

  async function finalizeSetupTest(ref: SetupTestRef): Promise<void> {
    // The database first: `ended_at` marks the Job and Secret for reconcile even if the deletes below keep failing.
    await withOrg(db, ref.orgId, async (tx) => {
      const [cur] = await tx
        .select({ status: setupTests.status })
        .from(setupTests)
        .where(eq(setupTests.id, ref.setupTestId))
        .for('update');
      if (!cur) return;
      const ending = isLive(cur.status);
      await tx
        .update(setupTests)
        .set({
          scriptBody: null,
          endedAt: sql`coalesce(${setupTests.endedAt}, ${clock.now().toISOString()}::timestamptz)`,
          ...(ending ? { status: 'ended' } : {}),
        })
        .where(eq(setupTests.id, ref.setupTestId));
      if (ending) {
        await appendSetupTestEvent(tx, ref.orgId, {
          setupTestId: ref.setupTestId,
          type: 'status',
          payload: { status: 'ended' },
        });
      }
    });
    const name = setupTestJobName(ref.setupTestId);
    await kube.deleteJob(name);
    await kube.deleteSecret(name);
  }

  return {
    createSetupTestJob: guarded('create setup test Job', createSetupTestJob),
    followSetupTestLogs: guarded('follow setup test logs', followSetupTestLogs),
    finalizeSetupTest: guarded('finalize setup test', finalizeSetupTest),
  };
}
