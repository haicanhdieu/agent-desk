import { ApplicationFailure } from '@temporalio/common';
import { and, eq, inArray, sql } from 'drizzle-orm';
import { z } from 'zod';
import {
  BROKER_CA_KEY,
  BROKER_PROXY_URL_KEY,
  BUILTIN_AGENT_PACKAGES,
  PodAccessInvalidError,
  ProjectEnvClashError,
  REPO_URL_KEY,
  SetupLogTracker,
  WORKSPACE_TOKEN_KEY,
  buildSetupTestJob,
  compileGrant,
  grantHosts,
  createAgentRegistry,
  createRunCa,
  fitsSecret,
  grantSecretName,
  hashProxyKey,
  newPlaceholder,
  newProxyKey,
  runPodConfigFrom,
  setupTestJobName,
  setupTestLabels,
  type AgentRegistry,
  type Clock,
  type BrokerInput,
  type Config,
  type ContainerProfiles,
  type Grant,
  type GrantReader,
  type GrantWriter,
  type KubeGateway,
  type PluginHost,
  type SecretStore,
  MIN_SECRET_LENGTH,
  NETWORK_POLICY_KEY,
  ROOM_FAILED_EXIT_CODE,
  alwaysReachable,
  credentialMatchesAddress,
  credentialSecretName,
  lockedContainers,
  networkPolicyOf,
  networkProfilesOfRunner,
  parseCredentialSecret,
  parsePodAccess,
  readNetworkProfiles,
  redact,
  type ReachPart,
  type RunPod,
} from '@agentdesk/core';
import { agents, projects, runners, setupTestEvents, setupTests, withOrg, type Db } from '@agentdesk/db';
import { agentPluginIdOf } from './run.activities.impl';
import { guarded, safeError, secretValues, sleep } from './activity-utils';
import { gatewayAccessOf, loadProjectEnv, refuseForbiddenExposed, setupOnlyKey } from './project-env';
import { followPodLog, outputBudget } from './follow-core';
import { followBlockedSites, setupTestBlockedSiteSink } from './blocked-sites';
import { NETWORK_LIMIT_REASON, NETWORK_LIMIT_REFUSED } from './run.activities';
import { appendSetupTestEvent, storeSetupLineEvent } from './setup-test-events';
import type { SetupTestActivities, SetupTestRef, SetupTestResult } from './setup-test.activities';

export type SetupTestActivityConfig = Pick<
  Config,
  | 'RUNNER_IMAGE'
  | 'BOT_NAME'
  | 'BOT_EMAIL'
  | 'RUN_SETUP_TIMEOUT_SECONDS'
  | 'RUN_CREDENTIAL_BROKER'
  | 'NODE_ENV'
  | 'BROKER_PROXY_URL'
  | 'RUN_EGRESS_ALLOW_CIDRS'
  | 'PUBLIC_ORIGIN'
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
  /** The credential broker's grant store (ADR 0107); needed when `RUN_CREDENTIAL_BROKER` is on. */
  grants?: GrantWriter;
  /** Reads grants back, for redaction. */
  grantReader?: GrantReader;
  /** Names the runner kind of an agent; defaults to every built-in agent plugin. */
  agents?: Pick<AgentRegistry, 'get'>;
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

/** A setup test's Job lives at most its setup timeout plus this (Pending, clone, plugins), as job-spec allows. */
const BROKER_CA_MARGIN_SECONDS = 2000;

type PodAccess = NonNullable<ReturnType<typeof parsePodAccess>>;

/** The longest wait before the gateway log of a locked pod is read again. */
const GATEWAY_LOG_RETRY_MAX_MS = 5000;
/** How long the gateway log may take to hand over its last lines; the log of a pod that still runs never ends. */
const GATEWAY_LOG_DRAIN_MS = 3000;
const NOT_STARTED = `The setup test did not start: ${NETWORK_LIMIT_REASON}.`;
const networkRefused = (): ApplicationFailure =>
  ApplicationFailure.nonRetryable(NETWORK_LIMIT_REASON, NETWORK_LIMIT_REFUSED);
const isNetworkRefusal = (err: unknown): boolean =>
  err instanceof ApplicationFailure && err.type === NETWORK_LIMIT_REFUSED;

/** The pod could not be locked: its room failed, or a start step of the lock did (no exit code comes then). */
const lockFailed = (pod: RunPod): boolean =>
  pod.exitCode === ROOM_FAILED_EXIT_CODE ||
  ((pod.lock?.failed === 'gateway' || pod.lock?.failed === 'tools') && pod.phase !== 'Running');

const isLive = (status: string): boolean => status === 'queued' || status === 'running';

export function createSetupTestActivities(deps: SetupTestActivityDeps): SetupTestActivities {
  const { db, kube, clock } = deps;
  const pendingLimitMs = deps.timing?.pendingLimitMs ?? PENDING_LIMIT_MS;
  const pollMs = deps.timing?.pollMs ?? POLL_MS;
  const heartbeatMs = deps.timing?.heartbeatMs ?? HEARTBEAT_MS;
  const reconnectWindowMs = deps.timing?.reconnectWindowMs ?? deps.config.RUN_RECONNECT_WINDOW_SECONDS * 1000;

  const agentRegistry =
    deps.agents ??
    createAgentRegistry({
      enabled: BUILTIN_AGENT_PACKAGES.map((p) => agentPluginIdOf(p.manifest.id)),
      packages: BUILTIN_AGENT_PACKAGES,
      log: { warn: () => undefined },
    });

  function runtimeOf(provider: string | null) {
    const agentPackage = provider === null ? undefined : agentRegistry.get(provider);
    return agentPackage?.create({
      config: {},
      fetch: globalThis.fetch,
      now: () => clock.now(),
      publicOrigin: deps.config.PUBLIC_ORIGIN,
      log: { warn: () => undefined },
    });
  }

  /**
   * The `AGENT` value a run of this agent kind would get, so the plugin step is the tested agent's. Only the kind is
   * taken: a test gets no model, address or credential. No agent (or no plugin for it) leaves the image's default.
   */
  function runnerKindOf(provider: string | null): string | undefined {
    const runtime = runtimeOf(provider);
    if (!runtime) return undefined;
    const env = runtime.launchEnv({ model: '', effort: null, baseUrl: null, credentialType: null });
    return env.find((e) => e.name === 'AGENT')?.value;
  }

  /**
   * The hosts and paths of the model API of the tested agent, for the policy of a locked test only: the test gets no
   * credential of it. Null when there is no agent or no usable credential.
   */
  async function agentAccessOf(
    orgId: string,
    agent: { id: string; provider: string; baseUrl: string | null } | null,
  ): Promise<{ access: PodAccess; value: string } | null> {
    if (!agent) return null;
    let data: Record<string, string> | null;
    try {
      data = await deps.secrets.get(credentialSecretName(orgId, agent.id));
    } catch (err) {
      // A store error may quote stored content (a parse error over a corrupt value): keep only its name.
      throw ApplicationFailure.retryable('credential store read failed', err instanceof Error ? err.name : 'Error');
    }
    const stored = parseCredentialSecret(data);
    if (!stored || !credentialMatchesAddress(stored, agent.baseUrl)) return null;
    try {
      const declared = runtimeOf(agent.provider)?.podAccess?.({ credential: stored, baseUrl: agent.baseUrl });
      const access = parsePodAccess(declared);
      return access === null ? null : { access, value: stored.value };
    } catch (err) {
      if (!(err instanceof PodAccessInvalidError)) throw err;
      return null;
    }
  }

  /** Removes the test's grant (a missing one is fine); the real token leaves the broker with the test. */
  async function removeGrant(ref: SetupTestRef): Promise<void> {
    await deps.grants?.remove(ref.orgId, 'setup-test', ref.setupTestId);
  }

  // ---- createSetupTestJob

  async function createSetupTestJob(ref: SetupTestRef): Promise<void> {
    const row = await withOrg(db, ref.orgId, async (tx) => {
      const [r] = await tx
        .select({
          status: setupTests.status,
          endedAt: setupTests.endedAt,
          projectId: setupTests.projectId,
          runnerId: setupTests.runnerId,
          // Null when no runner of this project has that id.
          joinedRunnerId: runners.id,
          runnerSize: runners.size,
          reservedCpu: setupTests.reservedCpuMillicores,
          reservedMemory: setupTests.reservedMemoryMib,
          script: setupTests.scriptBody,
          repoPath: projects.repoPath,
          defaultBranch: projects.defaultBranch,
          codeConnectionId: projects.codeConnectionId,
          savedAgentId: setupTests.agentId,
          // The agent the test was started with, never the current default. Null when none was saved or it is gone.
          agent: { id: agents.id, provider: agents.provider, baseUrl: agents.baseUrl },
          networkLevel: runners.networkLevel,
          allowedRules: runners.allowedRules,
          allowPackageManagers: runners.allowPackageManagers,
        })
        .from(setupTests)
        .innerJoin(projects, eq(projects.id, setupTests.projectId))
        .leftJoin(runners, and(eq(runners.id, setupTests.runnerId), eq(runners.projectId, setupTests.projectId)))
        .leftJoin(agents, and(eq(agents.projectId, setupTests.projectId), eq(agents.id, setupTests.agentId)))
        .where(eq(setupTests.id, ref.setupTestId));
      if (!r) return undefined;
      const { joinedRunnerId: id, networkLevel, allowedRules, allowPackageManagers } = r;
      // No runner of this project to read the setting from: None.
      let networkProfiles = networkProfilesOfRunner(null);
      if (id !== null && networkLevel !== null && allowedRules !== null && allowPackageManagers !== null) {
        const columns = { id, networkLevel, allowedRules, allowPackageManagers };
        networkProfiles = (await readNetworkProfiles(tx, r.projectId, [columns])).get(id) ?? networkProfiles;
      }
      return { ...r, networkProfiles };
    });
    if (!row) throw ApplicationFailure.nonRetryable('setup test not found');
    // Ended (or already finished) while the workflow was starting: nothing to create, and no token to mint.
    if (row.endedAt !== null || !isLive(row.status)) return;
    // The runner was deleted after the test started: there is no environment to test the script in.
    if (row.runnerId === null) throw ApplicationFailure.nonRetryable('the runner of this setup test was deleted');
    // Another agent's plugins would be reported under the saved agent's name.
    if (row.savedAgentId !== null && row.agent === null) {
      throw ApplicationFailure.nonRetryable('the agent of this setup test was deleted');
    }
    // A project whose repository was removed has nothing to check out.
    if (row.codeConnectionId === null) throw ApplicationFailure.nonRetryable('no repository connected');
    if (!row.defaultBranch) throw ApplicationFailure.nonRetryable('the project has no default branch to check out');
    const script = row.script ?? '';
    // A setup test follows Setup in every container it has; with no script there is no `setup` container.
    const containers: ContainerProfiles = script ? { setup: 'setup', agent: 'setup' } : { agent: 'setup' };
    const lockedProfiles = lockedContainers(containers, row.networkProfiles);
    const locked = lockedProfiles !== null;
    const name = setupTestJobName(ref.setupTestId);
    // Redaction list for any error below: the script is untrusted text and must not leak through one either.
    let known = script.length >= MIN_SECRET_LENGTH ? [script] : [];
    // Gateway secrets the script names: a test never gets them, so its log says which (names only).
    let excludedGateway: string[] = [];
    try {
      // The gateway of a locked pod reaches the broker's hosts through the broker: with none there is no locked pod.
      if (locked && deps.config.RUN_CREDENTIAL_BROKER !== 'on') throw networkRefused();
      const connection = await deps.host.load(ref.orgId, row.codeConnectionId);
      if (!connection) throw ApplicationFailure.nonRetryable('the code connection of the project was not found');
      const code = connection.code();
      // A test only receives the secrets its script names, so only a named Exposed secret is refused (BR-19).
      await refuseForbiddenExposed(db, { orgId: ref.orgId, projectId: row.projectId, runnerId: row.runnerId }, (n) =>
        namedIn(script, n),
      );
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
      known = [...known, ...secretValues(loadedEnv.secrets), ...secretValues(loadedEnv.setupOnly)];
      // Only the project secrets the script names reach the pod; the rest stay in the store. Gateway secrets never do.
      const projectEnv = { ...loadedEnv, secrets: secretsNamedBy(script, loadedEnv.secrets) };
      const setupOnly = secretsNamedBy(script, loadedEnv.setupOnly);
      excludedGateway = loadedEnv.gateway
        .map((g) => g.name)
        .filter((n) => namedIn(script, n))
        .sort();
      const setupOnlySecrets = Object.keys(setupOnly).map((n) => ({ name: n, key: setupOnlyKey(n) }));
      const setupOnlyData = Object.fromEntries(setupOnlySecrets.map((e) => [e.key, setupOnly[e.name] ?? '']));
      const secretData: Record<string, string> = {
        [REPO_URL_KEY]: repoUrl,
        [WORKSPACE_TOKEN_KEY]: token,
      };
      // The credential broker (ADR 0107): the token goes into a grant the broker reads; the Secret and the pod hold a
      // placeholder, the broker's address (with this test's proxy key) and the test's CA certificate.
      let broker: BrokerInput | undefined;
      let brokerKeys: Record<string, string> = {};
      let grant: Grant | undefined;
      let grantKept = false;
      if (deps.config.RUN_CREDENTIAL_BROKER === 'on') {
        if (!deps.grants || !deps.grantReader) {
          throw ApplicationFailure.nonRetryable('the credential broker is on, but this worker has no grant store');
        }
        const run = { repoPath: row.repoPath === '' ? null : row.repoPath, ticketRef: null, boardPath: null };
        const access = await connection.codePodAccess({ run, workspaceToken: token }).catch((err: unknown) => {
          if (!(err instanceof PodAccessInvalidError)) throw err;
          throw ApplicationFailure.nonRetryable(
            'the code plugin gave a malformed pod access declaration',
            'PodAccessInvalid',
          );
        });
        // With the broker on the real token never reaches the pod: a plugin with no pod access for this test (none
        // declared, or no repository path) leaves only a placeholder that matches nothing (BR-40).
        secretData[WORKSPACE_TOKEN_KEY] = newPlaceholder();
        // A locked pod's gateway needs the broker even when the code part has no route.
        if (access !== null || locked) {
          const parts = access === null ? [] : [{ partKey: 'code' as const, access }];
          const compiled = compileGrant({ parts, run });
          known = [...known, ...secretValues(compiled.values)];
          const proxyBase = deps.config.BROKER_PROXY_URL;
          if (proxyBase === undefined) {
            throw ApplicationFailure.nonRetryable('the credential broker is on, but BROKER_PROXY_URL is not set');
          }
          const grantName = grantSecretName(ref.orgId, 'setup-test', ref.setupTestId);
          const proxyKey = newProxyKey();
          const proxyUrl = new URL(proxyBase);
          proxyUrl.username = grantName;
          proxyUrl.password = proxyKey;
          const ca = await createRunCa({
            clock,
            validForMs: (deps.config.RUN_SETUP_TIMEOUT_SECONDS + BROKER_CA_MARGIN_SECONDS) * 1000,
          });
          grant = {
            version: 1,
            orgId: ref.orgId,
            projectId: row.projectId,
            subject: 'setup-test',
            subjectId: ref.setupTestId,
            routes: compiled.routes,
            values: compiled.values,
            placeholders: compiled.placeholders,
            proxyKeySha256: hashProxyKey(proxyKey),
            ca,
            createdAt: clock.now().toISOString(),
          };
          const first = access?.env[0];
          const credential =
            (first && !('template' in first) ? first.credentialId : undefined) ?? access?.credentials[0]?.id;
          // A code part with no route for this test keeps a placeholder that matches nothing.
          const tokenPlaceholder =
            (credential === undefined ? undefined : compiled.placeholders[`code:${credential}`]) ?? newPlaceholder();
          brokerKeys = {
            [WORKSPACE_TOKEN_KEY]: tokenPlaceholder,
            [BROKER_PROXY_URL_KEY]: proxyUrl.toString(),
            [BROKER_CA_KEY]: ca.certPem,
          };
          if (locked) {
            // The test's policy also opens the model API and the Gateway sites a run would reach: hosts and paths
            // only. Their values are dropped here and reach no grant, Secret or pod.
            const agent = await agentAccessOf(ref.orgId, row.agent);
            known = [...known, ...(agent ? [agent.value] : []), ...loadedEnv.gateway.map((g) => g.value)];
            const reach: ReachPart[] = [
              ...parts.map((part) => ({ ...part, via: 'broker' as const })),
              ...(agent ? [{ partKey: 'agent', access: agent.access, via: 'direct' as const }] : []),
              ...loadedEnv.gateway.map((g) => ({
                partKey: `secret.${g.id}`,
                access: gatewayAccessOf(g),
                via: 'direct' as const,
              })),
            ];
            const policy = networkPolicyOf({ setup: row.networkProfiles.setup }, alwaysReachable(reach, run));
            if (policy !== null) brokerKeys[NETWORK_POLICY_KEY] = JSON.stringify(policy);
          }
          Object.assign(secretData, brokerKeys);
          broker = {
            placeholderEnv: [...compiled.env, ...compiled.vars],
            hosts: grantHosts(compiled.routes),
            allowCidrs: deps.config.RUN_EGRESS_ALLOW_CIDRS,
          };
          // A retry while this test's Job is already there keeps the grant and the Secret its pod was started with.
          grantKept = (await kube.getRunPod(name)) !== null && (await deps.grantReader.readFresh(grantName)) !== null;
        }
      }
      // A project secret must not overwrite a platform key of the test Secret.
      for (const key of Object.keys(projectEnv.secrets)) {
        if (Object.hasOwn(secretData, key)) throw new ProjectEnvClashError(key);
      }
      const agent = runnerKindOf(row.agent?.provider ?? null);
      const job = buildSetupTestJob({
        setupTestId: ref.setupTestId,
        orgId: ref.orgId,
        projectId: row.projectId,
        image: deps.config.RUNNER_IMAGE,
        checkoutRef: row.defaultBranch,
        ...(agent !== undefined ? { agent } : {}),
        script,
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
        ...(setupOnlySecrets.length > 0 ? { setupOnlySecrets } : {}),
        // As a run (ADR 0107), on the runner's whole Setup only set, not only the secrets the script names.
        ...(runtimeOf(row.agent?.provider ?? null)?.installsPluginsWithoutRunningCode === true &&
        Object.keys(loadedEnv.setupOnly).length === 0
          ? { pluginsInSetup: true }
          : {}),
        ...(broker ? { broker } : {}),
        ...(lockedProfiles
          ? { locked: { allowCidrs: deps.config.RUN_EGRESS_ALLOW_CIDRS.join(','), profiles: lockedProfiles } }
          : {}),
      });
      // Asked before anything is written, so a refusal leaves nothing. A pod that is there already keeps its own lock.
      if (locked && !grantKept) {
        if (!(await kube.keepsPodResources(job))) throw networkRefused();
        // The Secret as the writes below leave it: a key that is there keeps its value, this grant's keys replace theirs.
        const there = (await kube.readSecret(name)) ?? {};
        if (!fitsSecret({ ...projectEnv.secrets, ...setupOnlyData, ...secretData, ...there, ...brokerKeys })) {
          throw networkRefused();
        }
      }
      // Repo URL and workspace token only (plus project env): a setup test never gets the agent credential. It is not
      // refreshed; the test lives well under the token's hour.
      // Written before the Job exists.
      if (grant && !grantKept) await deps.grants?.write(grant);
      const projectSecretData = { ...projectEnv.secrets, ...setupOnlyData };
      await kube.ensureSecret(name, { ...projectSecretData, ...secretData }, labels);
      // A Secret left by a failed attempt holds that attempt's placeholders and proxy key: this grant's replace them.
      if (grant && !grantKept) await kube.replaceSecretData(name, brokerKeys);
      // A Secret left by a failed attempt keeps its old keys (create is a no-op on 409): add only the project secret
      // keys it lacks, so every secretKeyRef of the Job below finds its key. An existing value is never overwritten (a
      // surviving pod holds it and the redaction list is built from the Secret); platform keys are not touched.
      const existing = (await kube.readSecret(name)) ?? {};
      const missing = Object.fromEntries(
        Object.entries(projectSecretData).filter(([key]) => !Object.hasOwn(existing, key)),
      );
      if (Object.keys(missing).length > 0) await kube.replaceSecretData(name, missing);
      // A policy left by a failed Limited attempt would make this Full pod read as locked. A pod that is there keeps its
      // own lock.
      if (!locked && existing[NETWORK_POLICY_KEY] && (await kube.getRunPod(name)) === null) {
        await kube.replaceSecretData(name, { [NETWORK_POLICY_KEY]: '' });
      }
      try {
        await kube.ensureJob(job);
      } catch (err) {
        // Do not leave a Secret with a live token behind; the next attempt recreates it with a fresh token.
        await kube.deleteSecret(name).catch(() => undefined);
        if (grant && !grantKept) await removeGrant(ref).catch(() => undefined);
        throw err;
      }
    } catch (err) {
      // Without this the test would only end, and the person would not learn why.
      if (err instanceof ApplicationFailure && err.type === 'ExposedSecretsForbidden') {
        await recordRefusal(ref, err.message);
      }
      if (isNetworkRefusal(err)) await recordRefusal(ref, NOT_STARTED);
      if (err instanceof ProjectEnvClashError) {
        // A name clash never clears by retrying. Only the variable name is in the message.
        await kube.deleteSecret(name).catch(() => undefined);
        await removeGrant(ref).catch(() => undefined);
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
        if (excludedGateway.length > 0) {
          // Written before the log is followed; pod log lines are numbered from 1, so key 0 is free.
          await storeSetupLineEvent(tx, ref.orgId, ref.setupTestId, 0, {
            kind: 'setup_output',
            text: `Setup tests do not get Gateway secrets, so these are not set here: ${excludedGateway.join(', ')}. A run sets a placeholder for each.`,
            truncated: false,
          });
        }
      }
    });
  }

  /**
   * A refused test is failed, with the reason (variable names only) as its log. `line` is the dedupe key of that log
   * line: 0 before a pod ran; a negative one once the log may hold the note about Gateway secrets under 0.
   */
  async function recordRefusal(ref: SetupTestRef, reason: string, line = 0): Promise<void> {
    await withOrg(db, ref.orgId, async (tx) => {
      const moved = await tx
        .update(setupTests)
        .set({ status: 'failed', finishedAt: clock.now() })
        .where(and(eq(setupTests.id, ref.setupTestId), inArray(setupTests.status, ['queued', 'running'])))
        .returning({ id: setupTests.id });
      if (moved.length === 0) return;
      // Pod log lines are numbered from 1, so no log line takes this key.
      await storeSetupLineEvent(tx, ref.orgId, ref.setupTestId, line, {
        kind: 'setup_output',
        text: reason,
        truncated: false,
      });
      await appendSetupTestEvent(tx, ref.orgId, {
        setupTestId: ref.setupTestId,
        type: 'status',
        payload: { status: 'failed' },
      });
    });
  }

  // ---- followSetupTestLogs

  /** Values to redact from output; fails closed like the run path (a read error propagates, retryable). */
  async function redactionList(ref: SetupTestRef): Promise<string[]> {
    const secret = await kube.readSecret(setupTestJobName(ref.setupTestId));
    // The CA certificate is public, and the network policy (host names and paths) holds no credential. The real token of
    // a broker test lives in its grant, not in the Secret.
    const masked = Object.fromEntries(
      Object.entries(secret ?? {}).filter(([k]) => k !== BROKER_CA_KEY && k !== NETWORK_POLICY_KEY),
    );
    const grant = deps.grantReader
      ? await deps.grantReader.read(grantSecretName(ref.orgId, 'setup-test', ref.setupTestId))
      : null;
    return [...new Set([...secretValues(masked), ...secretValues(grant?.values)])];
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

  /** Whether the test's pod was started locked: only then does its Secret hold a network policy. */
  async function isLocked(ref: SetupTestRef): Promise<boolean> {
    return Boolean((await kube.readSecret(setupTestJobName(ref.setupTestId)))?.[NETWORK_POLICY_KEY]);
  }

  /**
   * Reads the gateway log of a locked pod beside the follow of the pod. A read that fails or ends early is made again,
   * and the last one begins after `stop` was asked: every line written by then is read. `stop(true)` gives up at
   * once.
   */
  function followSites(ref: SetupTestRef): { stop(now: boolean): Promise<void> } {
    const abort = new AbortController();
    const ended = new AbortController();
    const sink = setupTestBlockedSiteSink(db, ref);
    const read = async (): Promise<void> => {
      let wait = pollMs;
      while (!abort.signal.aborted) {
        const last = ended.signal.aborted;
        try {
          // A Full pod has no gateway, and this pod never gets one: there is nothing to come back for.
          if (!(await isLocked(ref))) return;
          const pod = await kube.getRunPod(setupTestJobName(ref.setupTestId));
          if (pod) {
            const secrets = await redactionList(ref);
            await followBlockedSites({
              kube,
              podName: pod.name,
              signal: abort.signal,
              sink,
              redact: (text) => redact(text, secrets),
            });
          }
        } catch {
          // Never the error: it may quote the log. The test goes on; only its blocked sites are late.
        }
        if (last) return;
        await sleep(wait, AbortSignal.any([abort.signal, ended.signal]));
        wait = Math.min(wait * 2, GATEWAY_LOG_RETRY_MAX_MS);
      }
    };
    const reading = read();
    return {
      async stop(now) {
        if (now) abort.abort();
        ended.abort();
        const timer = setTimeout(() => abort.abort(), GATEWAY_LOG_DRAIN_MS);
        try {
          await reading;
        } finally {
          clearTimeout(timer);
        }
      },
    };
  }

  /**
   * Writes the result once (only while the test is still queued/running; a finished or ended test is left alone).
   * `before` runs when there is a result to write, ahead of it.
   */
  async function recordResult(ref: SetupTestRef, before: () => Promise<void>): Promise<SetupTestResult> {
    const summary = await storedSummary(ref);
    const passed = summary.setup === 'passed' || summary.setup === 'skipped';
    const failed = summary.setup === 'failed' || summary.setup === 'timed_out';
    if (!passed && !failed) return null;
    await before();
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

    const sites = followSites(ref);
    // The blocked sites are in the log before the result closes the test.
    const storeSites = (): Promise<void> => sites.stop(false);
    const followed = followPodLog<SetupTestResult>(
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
          const result = await recordResult(ref, storeSites);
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
          const result = await recordResult(ref, storeSites);
          // No result at all from a pod that could not be locked: its script never ran.
          if (!result && pod && lockFailed(pod) && (await isLocked(ref))) {
            await storeSites();
            await recordRefusal(ref, NOT_STARTED, -1);
            return { done: { status: 'failed' } };
          }
          pass.markDurable(pass.index);
          pass.beat();
          return { done: result };
        },
      },
    );
    let finished = false;
    try {
      const result = await followed;
      finished = true;
      return result;
    } catch (err) {
      if (isNetworkRefusal(err)) {
        await recordRefusal(ref, NOT_STARTED, -1);
        // The pod runs without the limit it was built with: it must not run on.
        await kube.deleteJob(setupTestJobName(ref.setupTestId)).catch(() => undefined);
      }
      throw err;
    } finally {
      // A cancel or an error gives up at once.
      await sites.stop(!finished);
    }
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
    // The grant goes first: the broker stops serving the token before the pod is gone.
    await removeGrant(ref);
    await kube.deleteJob(name);
    await kube.deleteSecret(name);
  }

  return {
    createSetupTestJob: guarded('create setup test Job', createSetupTestJob),
    followSetupTestLogs: guarded('follow setup test logs', followSetupTestLogs),
    finalizeSetupTest: guarded('finalize setup test', finalizeSetupTest),
  };
}
