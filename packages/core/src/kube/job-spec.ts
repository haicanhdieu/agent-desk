import type { V1Container, V1EnvVar, V1Job, V1Toleration } from '@kubernetes/client-node';
import { CommentIdShapes, type CommentIdShape, type RunnerTool } from '@agentdesk/plugin-sdk';
import { z } from 'zod';
import type { Config } from '../config';
import { runnerSizeOrDefault } from '../resources/reservation';
import type { ResourceVector } from '../resources/types';
import {
  RUN_CONTAINER,
  RUN_LABELS,
  SETUP_TEST_KIND,
  SETUP_TEST_LABELS,
  runJobName,
  runVolumeName,
  setupTestJobName,
} from './gateway';

const CPU_QUANTITY = /^(\d+(?:\.\d+)?)(m?)$/;
const MEMORY_QUANTITY = /^(\d+(?:\.\d+)?)(Ki|Mi|Gi|Ti|k|K|M|G|T)?$/;
const MEMORY_BYTES: Record<string, number> = {
  Ki: 1024,
  Mi: 1024 ** 2,
  Gi: 1024 ** 3,
  Ti: 1024 ** 4,
  k: 1e3,
  K: 1e3,
  M: 1e6,
  G: 1e9,
  T: 1e12,
};

/** A Kubernetes CPU quantity (`2`, `0.5`, `500m`) in millicores. Throws on a form the platform does not accept. */
export function cpuQuantityToMillicores(q: string): number {
  const m = CPU_QUANTITY.exec(q);
  if (!m?.[1]) throw new Error(`Unsupported CPU quantity: ${q}`);
  return Math.round(Number(m[1]) * (m[2] === 'm' ? 1 : 1000));
}

/** A Kubernetes memory quantity (`512Mi`, `4Gi`, bytes) in MiB, rounded up. Throws on an unsupported form. */
export function memoryQuantityToMiB(q: string): number {
  const m = MEMORY_QUANTITY.exec(q);
  if (!m?.[1]) throw new Error(`Unsupported memory quantity: ${q}`);
  const bytes = Number(m[1]) * (m[2] ? (MEMORY_BYTES[m[2]] ?? 1) : 1);
  return Math.ceil(bytes / 1024 ** 2);
}

const cpuQuantity = (millicores: number): string =>
  millicores % 1000 === 0 ? String(millicores / 1000) : `${millicores}m`;
const memoryQuantity = (mib: number): string => (mib % 1024 === 0 ? `${mib / 1024}Gi` : `${mib}Mi`);

/**
 * What a run reserves at the gate, and the pod's cpu and memory limits: the project's runner size, or the RUN_POD_*
 * limits when it has none. One function, so the reservation and the pod can never differ.
 */
export function runPodReservation(o: { runnerSize?: ResourceVector | null; pod: RunPodConfig }): ResourceVector {
  return runnerSizeOrDefault(o.runnerSize ?? null, {
    cpuMillicores: cpuQuantityToMillicores(o.pod.cpuLimit),
    memoryMiB: memoryQuantityToMiB(o.pod.memoryLimit),
  });
}

/** The memory limit of a setup-test pod, MiB: a test implements nothing, so it does not take a run-sized pod. */
export const SETUP_TEST_MEMORY_MIB = 2048;

/**
 * What a setup test reserves at the gate, and its pod's limits: the size of the runner it tests, or, for a runner with
 * no size, the run CPU limit and a fixed 2Gi of memory.
 */
export function setupTestReservation(pod: RunPodConfig, runnerSize?: ResourceVector | null): ResourceVector {
  return runnerSize ?? { cpuMillicores: cpuQuantityToMillicores(pod.cpuLimit), memoryMiB: SETUP_TEST_MEMORY_MIB };
}

/** Container cpu and memory: limits are the reservation; requests are the env request, capped at the limit. */
function podCpuMemory(o: { runnerSize?: ResourceVector | null; pod: RunPodConfig }) {
  const limit = runPodReservation(o);
  const cpuRequest = Math.min(cpuQuantityToMillicores(o.pod.cpuRequest), limit.cpuMillicores);
  const memoryRequest = Math.min(memoryQuantityToMiB(o.pod.memoryRequest), limit.memoryMiB);
  return {
    requests: { cpu: cpuQuantity(cpuRequest), memory: memoryQuantity(memoryRequest) },
    limits: { cpu: cpuQuantity(limit.cpuMillicores), memory: memoryQuantity(limit.memoryMiB) },
  };
}

export interface RunPodConfig {
  cpuRequest: string;
  cpuLimit: string;
  memoryRequest: string;
  memoryLimit: string;
  ephemeralStorageLimit: string;
  workspaceSizeLimit: string;
  nodeSelector?: Record<string, string>;
  tolerations?: V1Toleration[];
  runtimeClassName?: string;
  /** `hostUsers: false`: the pod gets its own user namespace. */
  userNamespace?: boolean;
}

/**
 * A project's env for a Job: plain entries become literal env values; each secret name becomes a `secretKeyRef` into
 * the Job's Secret under the same key (values are never an input here). Names are validated upstream; here they only
 * must not clash with platform env.
 */
export interface ProjectEnvInput {
  plain: ReadonlyArray<{ name: string; value: string }>;
  secretNames: readonly string[];
}

/** A project env name equals a platform env name or another project name. Names the variable only, never a value. */
export class ProjectEnvClashError extends Error {
  constructor(readonly envName: string) {
    super(`project env name clashes with another env var: ${envName}`);
    this.name = 'ProjectEnvClashError';
  }
}

/** Key in the run Secret that holds the broker proxy URL (with the run's proxy credentials); only ever a `secretKeyRef`. */
export const BROKER_PROXY_URL_KEY = 'broker-proxy-url';
/** Key in the run Secret that holds the run CA the broker's TLS interception is trusted through. */
export const BROKER_CA_KEY = 'broker-ca';
/** Where the run CA is mounted in the pod (inside the in-memory run dir). */
export const BROKER_CA_PATH = '/run/agentdesk/broker-ca.crt';
const BROKER_CA_VOLUME = 'broker-ca';
const BROKER_CA_FILE_MODE = 0o444;
const BROKER_CA_FILE = 'broker-ca.crt';
const BROKER_NO_PROXY = '127.0.0.1,localhost,::1';
// Same rule as the provider host's podAccess env names (providers/host.ts).
const BROKER_PLACEHOLDER_NAME = /^[A-Z][A-Z0-9_]*$/;

/** Send the pod's HTTPS through the credential broker; the real credentials never reach the pod (ADR 0107). */
export interface BrokerInput {
  /** Placeholder values the tools read in place of credentials: literal env values, never secrets. */
  placeholderEnv: { name: string; value: string }[];
}

export interface RunJobInput {
  runId: string;
  orgId: string;
  projectId: string;
  image: string;
  /** Untrusted text (contains the comment's args): passed only as an env value. */
  prompt: string;
  checkoutRef: string;
  /** Keys of the agent credential in the run Secret (e.g. `CLAUDE_CODE_OAUTH_TOKEN`); each reaches the pod as an env var. */
  credentialEnvKeys: string[];
  /** Username git sends with the workspace token (from the code host adapter). */
  gitUsername: string;
  /** Host the git credential helper may answer for (from the adapter's repo URL); any other host gets no token. */
  gitHost: string;
  /** Env var name the code host's CLI reads its token from (from the adapter). */
  cliTokenEnvName: string;
  maxTurns: number | null;
  /**
   * Agent launch env from the agent adapter (kind, model, address), added to the pod env verbatim and in order.
   * Values are untrusted text: env values only, never part of a command.
   */
  agentEnv: { name: string; value: string }[];
  /** The pod's time allowance in seconds; `activeDeadlineSeconds` is this + 120 (a backstop to the workflow's timer). */
  deadlineSeconds: number;
  /** True for a resumed pod: the runner continues the saved session from the volume (no prompt, checkout or setup). */
  resume: boolean;
  /** Fixed note text from resumeNoteText; env RESUME_NOTE on a resume only. */
  resumeNote?: string;
  botName: string;
  botEmail: string;
  /**
   * Who the run's commits are credited to and who authorized the run. Always set: the bot's own identity when no
   * person can be credited. Plain env values only (the login is untrusted text).
   */
  author: { name: string; email: string; authorizedBy: string };
  /** Approved plugin stores (store -> source) from platform config; reaches the pod as one JSON env value. */
  pluginMarketplaces: Record<string, string>;
  /** Cap on the repo setup script, from platform config. */
  setupTimeoutSeconds: number;
  /** The project's saved setup script (untrusted text): an env value only. Null or empty means none. */
  setupScript: string | null;
  pod: RunPodConfig;
  /** The project's runner size (pod cpu and memory limits, and the gate reservation); null or absent uses the RUN_POD_* defaults. */
  runnerSize?: ResourceVector | null;
  /** The project's env vars and secret names; absent means none. */
  projectEnv?: ProjectEnvInput;
  /** CLI tools the connection plugins declare; installed at pod start (ADR 0107). Default none. */
  runnerTools?: readonly RunnerTool[];
  /** How the code plugin spells a posted comment's id; the runner reports ids by these shapes. Default none. */
  commentIdShapes?: readonly CommentIdShape[];
  /** The pod's credential proxy for the agent credential (ADR 0107); absent: the agent holds the credential itself. */
  credentialProxy?: CredentialProxyInput;
  /** Route the pod through the credential broker; absent is the spec without it. */
  broker?: BrokerInput;
}

/**
 * The run pod's credential proxy: the agent credential `key` of the run Secret reaches only the proxy's own container;
 * the agent container gets `placeholder` under the same name and calls the proxy on the pod's loopback.
 */
export interface CredentialProxyInput {
  /** The credential's key in the run Secret, which is also the env var name the agent reads. */
  key: string;
  placeholder: string;
  /** Where the proxy sends requests: the agent's custom address, else the agent's default (https). */
  upstream: string;
  auth: 'x-api-key' | 'bearer';
  /** The agent's custom address, for the runner's launch line and its pod-start check; null for the default. */
  customEndpoint: string | null;
}

/** The loopback port the credential proxy listens on, and the address the agent is given instead of its API's. */
export const CREDENTIAL_PROXY_PORT = 8787;
export const CREDENTIAL_PROXY_URL = `http://127.0.0.1:${CREDENTIAL_PROXY_PORT}`;
/** The proxy container: a native sidecar (an init container that keeps running), so the Job still ends with the agent. */
export const CREDENTIAL_PROXY_CONTAINER = 'credential-proxy';
/** The proxy runs as its own user: nothing in the agent container (uid 10001) can read its environment. */
const CREDENTIAL_PROXY_UID = 10002;
const CREDENTIAL_PROXY_SCRIPT = '/usr/local/lib/agentdesk/agents/credential-proxy.mjs';

// Re-validated here, not trusted from the plugin: a name or version reaches the pod as a path component and a
// tokenEnv as an env var name (ADR 0107). Only https downloads with a pinned sha256.
const runnerToolsSchema = z.array(
  z.object({
    name: z.string().regex(/^[a-z][a-z0-9-]{0,31}$/),
    version: z.string().regex(/^[0-9A-Za-z.+-]{1,32}$/),
    tokenEnv: z.string().regex(/^[A-Z][A-Z0-9_]{0,63}$/),
    artifacts: z.array(
      z.object({
        arch: z.enum(['amd64', 'arm64']),
        url: z.string().regex(/^https:\/\/[^\s]+$/),
        sha256: z.string().regex(/^[0-9a-f]{64}$/),
      }),
    ),
  }),
);

/** Key in the run Secret that holds the repo URL (no credentials in it); reaches the pod as env `REPO_CLONE_URL`. */
export const REPO_URL_KEY = 'REPO_CLONE_URL';
/**
 * Key in the run Secret that holds the workspace token. It is mounted as a file, never an env var, so the worker can
 * rotate it in the running pod (ADR 0107). The kubelet refreshes the mounted file; a container's env never changes.
 */
export const WORKSPACE_TOKEN_KEY = 'workspace-token';
/** In-memory dir for the runner's terminal pid files (`agentdesk-attach` / `agentdesk-detach`). */
export const RUN_DIR = '/run/agentdesk';
const RUN_VOLUME = 'agentdesk-run';
const TOKEN_VOLUME = 'workspace-token';
const TOKEN_DIR = '/var/run/agentdesk/workspace-token';
const TOKEN_FILE = 'token';
/** The mounted Secret file is readable by the pod's group (`fsGroup`) only. */
const TOKEN_FILE_MODE = 0o440;

/** `activeDeadlineSeconds` = deadline + this, a backstop to the workflow's hard timer. */
const DEADLINE_MARGIN_SECONDS = 120;
/**
 * Setup-test `activeDeadlineSeconds` = setup timeout + this: Pending and the clone (420 s), ten plugin commands at
 * the runner's 120 s limit each (1200 s), and the setup kill grace (10 s). A backstop only: the workflow deletes the Job.
 */
const SETUP_TEST_DEADLINE_MARGIN_SECONDS = 420 + 10 * 120 + 10;
const TTL_AFTER_FINISHED_SECONDS = 3600;
const RUNNER_UID = 10001;

export function runLabels(input: { runId: string; orgId: string; projectId: string }): Record<string, string> {
  return {
    'app.kubernetes.io/managed-by': 'agentdesk',
    [RUN_LABELS.runId]: input.runId,
    [RUN_LABELS.projectId]: input.projectId,
    [RUN_LABELS.orgId]: input.orgId,
  };
}

/** Run pod settings from `RUN_POD_*` config (the infra chart supplies the values). */
export function runPodConfigFrom(
  c: Pick<
    Config,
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
  >,
): RunPodConfig {
  return {
    cpuRequest: c.RUN_POD_CPU_REQUEST,
    cpuLimit: c.RUN_POD_CPU_LIMIT,
    memoryRequest: c.RUN_POD_MEMORY_REQUEST,
    memoryLimit: c.RUN_POD_MEMORY_LIMIT,
    ephemeralStorageLimit: c.RUN_POD_EPHEMERAL_STORAGE_LIMIT,
    workspaceSizeLimit: c.RUN_POD_WORKSPACE_SIZE_LIMIT,
    ...(c.RUN_POD_NODE_SELECTOR ? { nodeSelector: c.RUN_POD_NODE_SELECTOR } : {}),
    ...(c.RUN_POD_TOLERATIONS ? { tolerations: c.RUN_POD_TOLERATIONS } : {}),
    ...(c.RUN_POD_RUNTIME_CLASS ? { runtimeClassName: c.RUN_POD_RUNTIME_CLASS } : {}),
    ...(c.RUN_POD_USER_NAMESPACE ? { userNamespace: true } : {}),
  };
}

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

function assertUuid(value: string, what: string): void {
  if (!UUID.test(value)) throw new Error(`invalid ${what} id`);
}

/**
 * The kubelet expands `$(NAME)` in an env `value` against env entries defined earlier in the list (a `secretKeyRef`
 * entry counts), and `$$` is the escape for a literal `$` anywhere in a value. Project values and untrusted text
 * (prompt, setup script, refs) must reach the pod unchanged, so every `$` in a plain value is doubled. No platform
 * value relies on expansion.
 */
function literalEnv(e: V1EnvVar): V1EnvVar {
  return e.value === undefined ? e : { ...e, value: e.value.replaceAll('$', () => '$$') };
}

/**
 * Project env entries as container env (plain first, then secret refs into `secretName`). Rejects a name that is
 * reserved by the platform or repeated. Values are only ever `value:` fields.
 */
function projectEnvVars(
  projectEnv: ProjectEnvInput | undefined,
  secretName: string,
  reserved: readonly string[],
): V1EnvVar[] {
  if (!projectEnv) return [];
  const seen = new Set(reserved);
  const claim = (n: string): void => {
    if (seen.has(n)) throw new ProjectEnvClashError(n);
    seen.add(n);
  };
  const plain = projectEnv.plain.map((e): V1EnvVar => {
    claim(e.name);
    return { name: e.name, value: e.value };
  });
  const secret = projectEnv.secretNames.map((key): V1EnvVar => {
    claim(key);
    return { name: key, valueFrom: { secretKeyRef: { name: secretName, key } } };
  });
  return [...plain, ...secret];
}

/** Proxy variables (from the run Secret, never literal) and the placeholders, for a pod behind the broker. */
function brokerEnvVars(secretName: string, broker: BrokerInput): V1EnvVar[] {
  for (const p of broker.placeholderEnv) {
    if (!BROKER_PLACEHOLDER_NAME.test(p.name)) throw new Error(`invalid broker placeholder env name: ${p.name}`);
  }
  const proxyRef = (name: string): V1EnvVar => ({
    name,
    valueFrom: { secretKeyRef: { name: secretName, key: BROKER_PROXY_URL_KEY } },
  });
  return [
    proxyRef('HTTPS_PROXY'),
    proxyRef('https_proxy'),
    { name: 'NO_PROXY', value: BROKER_NO_PROXY },
    { name: 'no_proxy', value: BROKER_NO_PROXY },
    ...broker.placeholderEnv.map((p) => ({ name: p.name, value: p.value })),
  ];
}

/**
 * The one place a sandbox Job's pod shape lives (security context, resources, volumes, scheduling), so run Jobs and
 * setup-test Jobs cannot drift. `name` is also the Secret the pod reads: the repo URL and `secretEnvKeys` become env
 * vars through explicit `secretKeyRef`s (no `envFrom`, so the workspace token key is never an env var), and the
 * workspace token key is mounted read-only as a file.
 */
function podJob(o: {
  name: string;
  labels: Record<string, string>;
  image: string;
  env: V1EnvVar[];
  secretEnvKeys: string[];
  gitUsername: string;
  gitHost: string;
  cliTokenEnvName: string;
  activeDeadlineSeconds: number;
  /** A per-run claim to mount as the workspace; without it the workspace is an `emptyDir` (setup-test pods). */
  workspaceClaim?: string;
  pod: RunPodConfig;
  runnerSize?: ResourceVector | null;
  projectEnv?: ProjectEnvInput;
  credentialProxy?: CredentialProxyInput;
  broker?: BrokerInput;
}): V1Job {
  const { name, labels, pod: p, credentialProxy: proxy } = o;
  const sized = podCpuMemory(o);
  // With a proxy the credential key is never a secretKeyRef of the agent container: only the placeholder is.
  const secretEnv: V1EnvVar[] = [REPO_URL_KEY, ...o.secretEnvKeys]
    .filter((key) => key !== proxy?.key)
    .map((key) => ({ name: key, valueFrom: { secretKeyRef: { name, key } } }));
  const proxyEnv: V1EnvVar[] = proxy
    ? [
        { name: proxy.key, value: proxy.placeholder },
        { name: 'AGENTDESK_CREDENTIAL_PROXY_PORT', value: String(CREDENTIAL_PROXY_PORT) },
        ...(proxy.customEndpoint !== null ? [{ name: 'AGENTDESK_AGENT_ENDPOINT', value: proxy.customEndpoint }] : []),
      ]
    : [];
  const brokerEnv: V1EnvVar[] = o.broker ? brokerEnvVars(name, o.broker) : [];
  const platformEnv: V1EnvVar[] = [
    ...secretEnv,
    ...proxyEnv,
    ...brokerEnv,
    { name: 'AGENTDESK_TOKEN_FILE', value: `${TOKEN_DIR}/${TOKEN_FILE}` },
    { name: 'AGENTDESK_GIT_USERNAME', value: o.gitUsername },
    { name: 'AGENTDESK_GIT_HOST', value: o.gitHost },
    { name: 'AGENTDESK_CLI_TOKEN_ENV', value: o.cliTokenEnvName },
    ...o.env,
  ];
  const projectEnv = projectEnvVars(o.projectEnv, name, [
    ...platformEnv.map((e) => e.name),
    o.cliTokenEnvName,
    WORKSPACE_TOKEN_KEY,
  ]);
  return {
    apiVersion: 'batch/v1',
    kind: 'Job',
    metadata: { name, labels },
    spec: {
      backoffLimit: 0,
      activeDeadlineSeconds: o.activeDeadlineSeconds,
      ttlSecondsAfterFinished: TTL_AFTER_FINISHED_SECONDS,
      template: {
        metadata: { labels },
        spec: {
          restartPolicy: 'Never',
          automountServiceAccountToken: false,
          enableServiceLinks: false,
          securityContext: {
            runAsNonRoot: true,
            runAsUser: RUNNER_UID,
            runAsGroup: RUNNER_UID,
            fsGroup: RUNNER_UID,
            seccompProfile: { type: 'RuntimeDefault' },
          },
          ...(p.nodeSelector ? { nodeSelector: p.nodeSelector } : {}),
          ...(p.tolerations ? { tolerations: p.tolerations } : {}),
          ...(p.runtimeClassName ? { runtimeClassName: p.runtimeClassName } : {}),
          ...(p.userNamespace ? { hostUsers: false } : {}),
          ...(proxy ? { initContainers: [credentialProxyContainer(name, o.image, proxy)] } : {}),
          containers: [
            {
              name: RUN_CONTAINER,
              image: o.image,
              env: [...projectEnv, ...platformEnv].map(literalEnv),
              resources: {
                requests: sized.requests,
                limits: { ...sized.limits, 'ephemeral-storage': p.ephemeralStorageLimit },
              },
              securityContext: {
                allowPrivilegeEscalation: false,
                runAsNonRoot: true,
                runAsUser: RUNNER_UID,
                capabilities: { drop: ['ALL'] },
                seccompProfile: { type: 'RuntimeDefault' },
              },
              volumeMounts: [
                { name: 'workspace', mountPath: '/workspace' },
                { name: TOKEN_VOLUME, mountPath: TOKEN_DIR, readOnly: true },
                { name: RUN_VOLUME, mountPath: RUN_DIR },
                ...(o.broker
                  ? [{ name: BROKER_CA_VOLUME, mountPath: BROKER_CA_PATH, subPath: BROKER_CA_FILE, readOnly: true }]
                  : []),
              ],
            },
          ],
          volumes: [
            {
              name: 'workspace',
              ...(o.workspaceClaim !== undefined
                ? { persistentVolumeClaim: { claimName: o.workspaceClaim } }
                : { emptyDir: { sizeLimit: p.workspaceSizeLimit } }),
            },
            {
              name: TOKEN_VOLUME,
              secret: {
                secretName: name,
                items: [{ key: WORKSPACE_TOKEN_KEY, path: TOKEN_FILE }],
                defaultMode: TOKEN_FILE_MODE,
              },
            },
            { name: RUN_VOLUME, emptyDir: { medium: 'Memory', sizeLimit: '1Mi' } },
            ...(o.broker
              ? [
                  {
                    name: BROKER_CA_VOLUME,
                    secret: {
                      secretName: name,
                      items: [{ key: BROKER_CA_KEY, path: BROKER_CA_FILE }],
                      defaultMode: BROKER_CA_FILE_MODE,
                    },
                  },
                ]
              : []),
          ],
        },
      },
    },
  };
}

/**
 * The credential proxy container (ADR 0107): the same image, its own user, no volumes, a read-only root, and the one
 * secretKeyRef for the credential. `restartPolicy: Always` makes it a native sidecar (Kubernetes 1.29+): it starts
 * before the agent and stops when the agent's container ends, so the Job still completes.
 */
function credentialProxyContainer(secretName: string, image: string, proxy: CredentialProxyInput): V1Container {
  return {
    name: CREDENTIAL_PROXY_CONTAINER,
    image,
    restartPolicy: 'Always',
    command: ['node', CREDENTIAL_PROXY_SCRIPT],
    env: [
      { name: 'AGENTDESK_PROXY_PORT', value: String(CREDENTIAL_PROXY_PORT) },
      { name: 'AGENTDESK_PROXY_UPSTREAM', value: proxy.upstream },
      { name: 'AGENTDESK_PROXY_AUTH', value: proxy.auth },
      { name: 'AGENTDESK_PROXY_CREDENTIAL', valueFrom: { secretKeyRef: { name: secretName, key: proxy.key } } },
    ].map(literalEnv),
    resources: {
      requests: { cpu: '50m', memory: '64Mi' },
      limits: { cpu: '500m', memory: '128Mi', 'ephemeral-storage': '64Mi' },
    },
    securityContext: {
      allowPrivilegeEscalation: false,
      readOnlyRootFilesystem: true,
      runAsNonRoot: true,
      runAsUser: CREDENTIAL_PROXY_UID,
      runAsGroup: CREDENTIAL_PROXY_UID,
      capabilities: { drop: ['ALL'] },
      seccompProfile: { type: 'RuntimeDefault' },
    },
  };
}

/**
 * The run Job. The image's entrypoint runs the agent; nothing here builds a command line,
 * so untrusted values (the prompt, refs) are only ever env values. The repo URL and the agent credential come from
 * Secret `run-{runId}` through `secretKeyRef`s; the workspace token is a mounted file (see `podJob`).
 */
export function buildRunJob(input: RunJobInput): V1Job {
  // No cap here: the contract bounds the limit (7 days) and the workspace token is refreshed in the pod (ADR 0107).
  const deadline = Math.max(1, Math.floor(input.deadlineSeconds));
  // Invalid tools throw before any spec is built.
  const runnerTools = runnerToolsSchema.parse(input.runnerTools ?? []);
  const commentIdShapes = CommentIdShapes.parse(input.commentIdShapes ?? []);
  // The agent's home lives on the volume so a resumed pod finds the conversation.
  const home: V1EnvVar = { name: 'HOME', value: '/workspace/home' };
  // Where the runner scripts keep their state (agentdesk-status, hooks, the branches baseline): one path for writer and readers.
  const stateDir: V1EnvVar = { name: 'AGENTDESK_STATE_DIR', value: '/workspace/home/.agentdesk' };
  const common: V1EnvVar[] = [
    home,
    stateDir,
    { name: 'AGENTDESK_COMMENT_ID_SHAPES', value: JSON.stringify(commentIdShapes) },
    { name: 'BOT_NAME', value: input.botName },
    { name: 'BOT_EMAIL', value: input.botEmail },
    { name: 'RUN_AUTHOR_NAME', value: input.author.name },
    { name: 'RUN_AUTHOR_EMAIL', value: input.author.email },
    { name: 'RUN_AUTHORIZED_BY', value: input.author.authorizedBy },
    { name: 'SETUP_TIMEOUT_SECONDS', value: String(input.setupTimeoutSeconds) },
    ...(input.maxTurns !== null ? [{ name: 'MAX_TURNS', value: String(input.maxTurns) }] : []),
    ...input.agentEnv.map((e) => ({ name: e.name, value: e.value })),
  ];
  const env: V1EnvVar[] = input.resume
    ? [
        { name: 'RUN_MODE', value: 'resume' },
        ...(input.resumeNote ? [{ name: 'RESUME_NOTE', value: input.resumeNote }] : []),
        ...common,
      ]
    : [
        { name: 'CHECKOUT_REF', value: input.checkoutRef },
        { name: 'PROMPT', value: input.prompt },
        { name: 'PLUGIN_MARKETPLACES', value: JSON.stringify(input.pluginMarketplaces) },
        { name: 'AGENTDESK_RUNNER_TOOLS', value: JSON.stringify(runnerTools) },
        ...(input.setupScript ? [{ name: 'SETUP_SCRIPT', value: input.setupScript }] : []),
        ...common,
      ];
  return podJob({
    name: runJobName(input.runId),
    labels: runLabels(input),
    image: input.image,
    env,
    secretEnvKeys: input.credentialEnvKeys,
    gitUsername: input.gitUsername,
    gitHost: input.gitHost,
    cliTokenEnvName: input.cliTokenEnvName,
    activeDeadlineSeconds: deadline + DEADLINE_MARGIN_SECONDS,
    workspaceClaim: runVolumeName(input.runId),
    pod: input.pod,
    runnerSize: input.runnerSize ?? null,
    projectEnv: input.projectEnv,
    ...(input.credentialProxy ? { credentialProxy: input.credentialProxy } : {}),
    ...(input.broker ? { broker: input.broker } : {}),
  });
}

export interface SetupTestJobInput {
  setupTestId: string;
  orgId: string;
  projectId: string;
  image: string;
  checkoutRef: string;
  /** The script under test (untrusted text): an env value only. Empty means none. */
  script: string;
  pluginMarketplaces: Record<string, string>;
  setupTimeoutSeconds: number;
  botName: string;
  botEmail: string;
  /** Username git sends with the workspace token (from the code host adapter). */
  gitUsername: string;
  /** Host the git credential helper may answer for (from the adapter's repo URL); any other host gets no token. */
  gitHost: string;
  /** Env var name the code host's CLI reads its token from (from the adapter). */
  cliTokenEnvName: string;
  pod: RunPodConfig;
  /** The size of the runner under test; null or absent means the setup test default. */
  runnerSize?: ResourceVector | null;
  /** The project's env vars and secret names; absent means none. */
  projectEnv?: ProjectEnvInput;
  /** Route the pod through the credential broker; absent is the spec without it. */
  broker?: BrokerInput;
}

export function setupTestLabels(input: {
  setupTestId: string;
  orgId: string;
  projectId: string;
}): Record<string, string> {
  return {
    'app.kubernetes.io/managed-by': 'agentdesk',
    [SETUP_TEST_LABELS.kind]: SETUP_TEST_KIND,
    [SETUP_TEST_LABELS.setupTestId]: input.setupTestId,
    [RUN_LABELS.projectId]: input.projectId,
    [RUN_LABELS.orgId]: input.orgId,
  };
}

/** Setup-test Job: the runner in `RUN_MODE=setup_test` (plugins, setup, then an idle shell). No agent credential, no prompt. */
export function buildSetupTestJob(input: SetupTestJobInput): V1Job {
  assertUuid(input.setupTestId, 'setup test');
  assertUuid(input.orgId, 'org');
  assertUuid(input.projectId, 'project');
  const env: V1EnvVar[] = [
    { name: 'RUN_MODE', value: 'setup_test' },
    { name: 'CHECKOUT_REF', value: input.checkoutRef },
    { name: 'BOT_NAME', value: input.botName },
    { name: 'BOT_EMAIL', value: input.botEmail },
    { name: 'PLUGIN_MARKETPLACES', value: JSON.stringify(input.pluginMarketplaces) },
    { name: 'SETUP_TIMEOUT_SECONDS', value: String(input.setupTimeoutSeconds) },
    ...(input.script ? [{ name: 'SETUP_SCRIPT', value: input.script }] : []),
  ];
  return podJob({
    name: setupTestJobName(input.setupTestId),
    labels: setupTestLabels(input),
    image: input.image,
    env,
    secretEnvKeys: [],
    gitUsername: input.gitUsername,
    gitHost: input.gitHost,
    cliTokenEnvName: input.cliTokenEnvName,
    activeDeadlineSeconds: input.setupTimeoutSeconds + SETUP_TEST_DEADLINE_MARGIN_SECONDS,
    pod: input.pod,
    runnerSize: setupTestReservation(input.pod, input.runnerSize),
    projectEnv: input.projectEnv,
    ...(input.broker ? { broker: input.broker } : {}),
  });
}
