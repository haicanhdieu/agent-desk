import type { V1Container, V1EnvVar, V1Job, V1Toleration, V1Volume, V1VolumeMount } from '@kubernetes/client-node';
import { NetworkProfile } from '@agentdesk/contracts';
import {
  ChangeRequestCommands,
  CommentCommands,
  CommentIdShapes,
  PodAccessHostSchema,
  type ChangeRequestCommand,
  type CommentCommand,
  type CommentIdShape,
  type RunnerTool,
} from '@agentdesk/plugin-sdk';
import { z } from 'zod';
import type { Config } from '../config';
import { runnerSizeOrDefault } from '../resources/reservation';
import type { ResourceVector } from '../resources/types';
import {
  FETCH_TOOLS_CONTAINER,
  GATEWAY_CONTAINER,
  ROOM_SECCOMP_PROFILE,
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

/** The init container of a fresh start (RUN_PHASE=prepare): the setup script and, when asked, the plugin install. */
export const SETUP_CONTAINER = 'setup';
/** Set to `1` on both containers when `setup` installs the repository's plugins and `agent` must not again. */
const PLUGINS_IN_SETUP_ENV = 'AGENTDESK_PLUGINS_IN_SETUP';

/** A Setup only secret: the env var name and the key in the Job's Secret it reads. Only the setup container gets it. */
export interface SetupOnlySecret {
  name: string;
  key: string;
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
  /** Hosts that go through the broker (`grantHosts`); absent sends everything to it. */
  hosts?: readonly string[];
  /** Private ranges the operator opened (`RUN_EGRESS_ALLOW_CIDRS`). */
  allowCidrs?: readonly string[];
}

/** Key in the run Secret that holds the network policy of a locked pod (JSON); only the gateway mounts it. */
export const NETWORK_POLICY_KEY = 'network-policy';

/** A pod with a None or Limited container: that one runs in a locked room whose only way out is the `gateway` sidecar. */
export interface LockedPodInput {
  /** Private ranges the operator opened, as the gateway reads them (comma separated; empty for none). */
  allowCidrs: string;
  /** Container name -> its profile, only for locked containers; a container the pod does not have does not count. */
  profiles: { setup?: NetworkProfile; agent?: NetworkProfile };
}

/** Where a locked container finds its own gateway socket and CA; the gateway has each profile's folder under it. */
export const GATEWAY_SHARED_DIR = '/run/agentdesk-gateway';
export const gatewaySharedVolume = (profile: NetworkProfile): string => `gateway-shared-${profile}`;

const SECRET_MAX_BYTES = 1_048_576;

/** Kubernetes refuses a Secret whose values are together over 1,048,576 bytes. */
export function fitsSecret(data: Readonly<Record<string, string>>): boolean {
  return Object.values(data).reduce((sum, value) => sum + Buffer.byteLength(value), 0) <= SECRET_MAX_BYTES;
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
  /** An auto requeue: env RUN_CONTINUE=1 on a resume only, and no RESUME_NOTE (the runner adds its fixed prompt). */
  continueTask?: true;
  botName: string;
  botEmail: string;
  /**
   * Who the run's commits are credited to and who authorized the run. Always set: the bot's own identity when no
   * person can be credited. Plain env values only (the login is untrusted text).
   */
  author: { name: string; email: string; authorizedBy: string };
  /** Setup only secrets: `secretKeyRef`s in the `setup` init container only (a fresh start with a setup script). */
  setupOnlySecrets?: SetupOnlySecret[];
  /**
   * Install the repository's plugins in the `setup` container, under the Setup profile: a fresh start only, and only
   * for a runner with no Setup only secrets whose agent installs plugins without running code. It gives a run with no
   * setup script that container too. Ignored on a resume and whenever Setup only secrets are given.
   */
  pluginsInSetup?: boolean;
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
  /**
   * The code plugin's commands that post a comment. Given only when the run's comment ids are not collected: the runner
   * then refuses one that hides its output.
   */
  commentCommands?: readonly CommentCommand[];
  /** The code plugin's commands that create or edit a change request; the runner reports which one. Default none. */
  changeRequestCommands?: readonly ChangeRequestCommand[];
  /**
   * The run's created change request links are not collected: the runner reports them and refuses a create whose link it
   * could not read.
   */
  reportCreatedChangeRequests?: boolean;
  /** Route the pod through the credential broker; absent is the spec without it. */
  broker?: BrokerInput;
  /** Lock the pod's network (needs `broker`); absent is the Full pod. */
  locked?: LockedPodInput;
}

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
 * Setup-test `activeDeadlineSeconds` = setup timeout + this: Pending and the clone (420 s), the runner's plugin phase
 * (600 s in total, then up to 130 s to trust plugin hooks and 10 s kill grace) and the setup kill grace (10 s). A backstop
 * only: the workflow deletes the Job.
 */
const SETUP_TEST_DEADLINE_MARGIN_SECONDS = 420 + 600 + 130 + 10 + 10;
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

/**
 * Proxy variables (from the run Secret, never literal), the placeholders, and what the pod needs to send only the
 * credential hosts to the broker. A locked pod gets the placeholders only: its gateway holds the route to the broker.
 */
function brokerEnvVars(secretName: string, broker: BrokerInput, locked: boolean): V1EnvVar[] {
  for (const p of broker.placeholderEnv) {
    if (!BROKER_PLACEHOLDER_NAME.test(p.name)) throw new Error(`invalid broker placeholder env name: ${p.name}`);
  }
  // A plugin names these hosts; each is re-checked so a comma or a URL cannot change the list the pod reads.
  const hosts = broker.hosts?.map((h) => PodAccessHostSchema.parse(h));
  const proxyRef = (name: string): V1EnvVar => ({
    name,
    valueFrom: { secretKeyRef: { name: secretName, key: BROKER_PROXY_URL_KEY } },
  });
  const placeholders = broker.placeholderEnv.map((p) => ({ name: p.name, value: p.value }));
  if (locked) return placeholders;
  return [
    proxyRef('HTTPS_PROXY'),
    proxyRef('https_proxy'),
    { name: 'NO_PROXY', value: BROKER_NO_PROXY },
    { name: 'no_proxy', value: BROKER_NO_PROXY },
    ...placeholders,
    // Set but empty means everything goes direct; absent means everything goes to the broker.
    ...(hosts !== undefined ? [{ name: 'AGENTDESK_BROKER_HOSTS', value: hosts.join(',') }] : []),
    ...(broker.allowCidrs?.length
      ? [{ name: 'AGENTDESK_EGRESS_ALLOW_CIDRS', value: broker.allowCidrs.join(',') }]
      : []),
  ];
}

const ROOM_COMMAND = ['/usr/local/bin/room.sh', '/usr/local/bin/entrypoint.sh'];
const LIB_DIR = '/usr/local/lib/agentdesk';
const GATEWAY_UID = 10002;
const GATEWAY_COMMAND = ['node', `${LIB_DIR}/gateway.mjs`];
const GATEWAY_STATE_VOLUME = 'gateway-state';
const GATEWAY_STATE_DIR = '/run/gateway-state';
const GATEWAY_CONFIG_VOLUME = 'gateway-config';
const GATEWAY_CONFIG_DIR = '/etc/agentdesk-gateway';
const GATEWAY_POLICY_FILE = 'policy.json';
/** Group-readable only: the gateway shares the pod's group, and no other container mounts it. */
const GATEWAY_CONFIG_FILE_MODE = 0o440;
/** The system roots plus the gateway CA, written by the gateway; mounted over the image's CA file. */
const GATEWAY_CA_BUNDLE_FILE = 'ca-bundle.crt';
const SYSTEM_CA_BUNDLE = '/etc/ssl/certs/ca-certificates.crt';
const TOOLS_VOLUME = 'tools-cache';
const TOOLS_DIR = '/run/agentdesk-tools';
/** Names the room sets itself: a project env must not use them, as with the broker's proxy variables. */
const ROOM_PROXY_ENV_NAMES = ['HTTP_PROXY', 'http_proxy', 'HTTPS_PROXY', 'https_proxy', 'NO_PROXY', 'no_proxy'];
/** gVisor shares a socket between the containers only with these; other runtimes ignore them. */
function gvisorSharedMountAnnotations(profiles: readonly NetworkProfile[]): Record<string, string> {
  return Object.fromEntries(
    profiles.flatMap((profile) => {
      const prefix = `dev.gvisor.spec.mount.${gatewaySharedVolume(profile)}`;
      return [
        [`${prefix}.share`, 'pod'],
        [`${prefix}.type`, 'tmpfs'],
        [`${prefix}.options`, 'rw'],
      ];
    }),
  );
}

/**
 * The native sidecar that is a locked pod's only way out. It alone gets the broker proxy key, the broker's CA and the
 * policy. It takes no cpu or memory of its own: the pod-level limit covers it.
 */
function gatewayContainer(o: {
  image: string;
  secretName: string;
  allowCidrs: string;
  profiles: readonly NetworkProfile[];
}): V1Container {
  return {
    name: GATEWAY_CONTAINER,
    image: o.image,
    restartPolicy: 'Always',
    command: GATEWAY_COMMAND,
    startupProbe: { exec: { command: [...GATEWAY_COMMAND, '--probe'] }, periodSeconds: 1, failureThreshold: 60 },
    env: [
      { name: 'GATEWAY_POLICY_FILE', value: `${GATEWAY_CONFIG_DIR}/${GATEWAY_POLICY_FILE}` },
      { name: 'GATEWAY_SHARED_DIR', value: GATEWAY_SHARED_DIR },
      { name: 'GATEWAY_STATE_DIR', value: GATEWAY_STATE_DIR },
      {
        name: 'GATEWAY_BROKER_URL',
        valueFrom: { secretKeyRef: { name: o.secretName, key: BROKER_PROXY_URL_KEY } },
      },
      { name: 'GATEWAY_BROKER_CA_FILE', value: `${GATEWAY_CONFIG_DIR}/${BROKER_CA_FILE}` },
      { name: 'GATEWAY_ALLOW_CIDRS', value: o.allowCidrs },
    ].map(literalEnv),
    securityContext: {
      allowPrivilegeEscalation: false,
      runAsNonRoot: true,
      runAsUser: GATEWAY_UID,
      runAsGroup: RUNNER_UID,
      capabilities: { drop: ['ALL'] },
      seccompProfile: { type: 'RuntimeDefault' },
    },
    volumeMounts: [
      ...o.profiles.map((profile) => ({
        name: gatewaySharedVolume(profile),
        mountPath: `${GATEWAY_SHARED_DIR}/${profile}`,
      })),
      { name: GATEWAY_STATE_VOLUME, mountPath: GATEWAY_STATE_DIR },
      { name: GATEWAY_CONFIG_VOLUME, mountPath: GATEWAY_CONFIG_DIR, readOnly: true },
    ],
  };
}

function gatewayVolumes(secretName: string, profiles: readonly NetworkProfile[]): V1Volume[] {
  return [
    ...profiles.map((profile) => ({ name: gatewaySharedVolume(profile), emptyDir: {} })),
    { name: GATEWAY_STATE_VOLUME, emptyDir: { medium: 'Memory', sizeLimit: '1Mi' } },
    {
      name: GATEWAY_CONFIG_VOLUME,
      secret: {
        secretName,
        items: [
          { key: NETWORK_POLICY_KEY, path: GATEWAY_POLICY_FILE },
          { key: BROKER_CA_KEY, path: BROKER_CA_FILE },
        ],
        defaultMode: GATEWAY_CONFIG_FILE_MODE,
      },
    },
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
  /** Every env var name a CLI in the pod reads its token from; the first is the code host CLI's. */
  cliTokenEnvNames: readonly string[];
  activeDeadlineSeconds: number;
  /** A per-run claim to mount as the workspace; without it the workspace is an `emptyDir` (setup-test pods). */
  workspaceClaim?: string;
  pod: RunPodConfig;
  runnerSize?: ResourceVector | null;
  projectEnv?: ProjectEnvInput;
  broker?: BrokerInput;
  /**
   * A `setup` init container (same image and resources) with these Setup only secrets; `plugins` asks it to install
   * the repository's plugins, which only a container without such secrets may do.
   */
  setup?: { secrets: readonly SetupOnlySecret[]; plugins?: boolean };
  locked?: LockedPodInput;
  /** The tools the `fetch-tools` init container downloads before the room closes, if their installer is locked. */
  fetchTools?: readonly RunnerTool[];
}): V1Job {
  const { name, labels, pod: p, locked } = o;
  if (locked && !o.broker) throw new Error('a locked pod needs the broker');
  // Only containers the pod really has count. Each is asked on its own whether it is locked, and by which profile.
  const setupProfile = o.setup ? locked?.profiles.setup : undefined;
  const agentProfile = locked?.profiles.agent;
  const profiles = NetworkProfile.options.filter((n) => n === setupProfile || n === agentProfile);
  const anyLocked = profiles.length > 0;
  // `setup` installs the tools when the pod has it, else `agent`: they are fetched only when that one is locked.
  const installerProfile = o.setup ? setupProfile : agentProfile;
  const fetchTools = installerProfile !== undefined && o.fetchTools?.length ? o.fetchTools : undefined;
  const sized = podCpuMemory(o);
  const secretEnv: V1EnvVar[] = [REPO_URL_KEY, ...o.secretEnvKeys].map((key) => ({
    name: key,
    valueFrom: { secretKeyRef: { name, key } },
  }));
  const roomEnv: V1EnvVar[] = [
    { name: 'AGENTDESK_LOCKED', value: '1' },
    { name: 'NODE_USE_ENV_PROXY', value: '1' },
    // The room copies the gateway CA here, so the entrypoint builds its bundle as for the broker's CA.
    { name: 'BROKER_CA_PATH', value: BROKER_CA_PATH },
    ...(fetchTools ? [{ name: 'AGENTDESK_TOOLS_LOCAL_DIR', value: TOOLS_DIR }] : []),
  ];
  const platformEnv = (isLocked: boolean): V1EnvVar[] => [
    ...secretEnv,
    ...(o.broker ? brokerEnvVars(name, o.broker, isLocked) : []),
    ...(isLocked ? roomEnv : []),
    { name: 'AGENTDESK_TOKEN_FILE', value: `${TOKEN_DIR}/${TOKEN_FILE}` },
    { name: 'AGENTDESK_GIT_USERNAME', value: o.gitUsername },
    { name: 'AGENTDESK_GIT_HOST', value: o.gitHost },
    // A comma list: the runner exports the workspace token under each (images/runner/shell/token-env.sh).
    { name: 'AGENTDESK_CLI_TOKEN_ENV', value: o.cliTokenEnvNames.join(',') },
    ...o.env,
  ];
  const agentPlatformEnv = platformEnv(agentProfile !== undefined);
  const setupPlatformEnv = o.setup ? platformEnv(setupProfile !== undefined) : [];
  // A mixed pod reserves the names of both shapes.
  const platformNames = [
    ...new Set([...agentPlatformEnv, ...setupPlatformEnv].map((e) => e.name)),
    ...(anyLocked ? ROOM_PROXY_ENV_NAMES : []),
    ...o.cliTokenEnvNames,
    WORKSPACE_TOKEN_KEY,
    PLUGINS_IN_SETUP_ENV,
  ];
  const setupOnlyNames = (o.setup?.secrets ?? []).map((s) => s.name);
  const clash = setupOnlyNames.find((n, i) => platformNames.includes(n) || setupOnlyNames.indexOf(n) !== i);
  if (clash !== undefined) throw new ProjectEnvClashError(clash);
  const projectEnv = projectEnvVars(o.projectEnv, name, [...platformNames, ...setupOnlyNames]);
  const setupEnv: V1EnvVar[] = (o.setup?.secrets ?? []).map((s): V1EnvVar => ({
    name: s.name,
    valueFrom: { secretKeyRef: { name, key: s.key } },
  }));
  // A pod with a locked container has one cpu and memory limit, on the pod: the gateway and the agent share it (ADR-0109).
  const resources = {
    requests: sized.requests,
    limits: { ...(anyLocked ? {} : sized.limits), 'ephemeral-storage': p.ephemeralStorageLimit },
  };
  const securityContext = {
    allowPrivilegeEscalation: false,
    runAsNonRoot: true,
    runAsUser: RUNNER_UID,
    capabilities: { drop: ['ALL'] },
    seccompProfile: { type: 'RuntimeDefault' as const },
  };
  // `setup` and `agent`: a locked one starts in the room, under the profile that lets it be made, and mounts only its
  // own profile's volume. A Full one reaches the broker itself, also in a pod whose other container is locked.
  const sandbox = (profile: NetworkProfile | undefined) => {
    const volumeMounts: V1VolumeMount[] = [
      { name: 'workspace', mountPath: '/workspace' },
      { name: TOKEN_VOLUME, mountPath: TOKEN_DIR, readOnly: true },
      { name: RUN_VOLUME, mountPath: RUN_DIR },
    ];
    if (profile === undefined) {
      if (o.broker) {
        volumeMounts.push({
          name: BROKER_CA_VOLUME,
          mountPath: BROKER_CA_PATH,
          subPath: BROKER_CA_FILE,
          readOnly: true,
        });
      }
      return { resources, securityContext, volumeMounts };
    }
    const shared = gatewaySharedVolume(profile);
    volumeMounts.push(
      { name: shared, mountPath: GATEWAY_SHARED_DIR, readOnly: true },
      { name: shared, mountPath: SYSTEM_CA_BUNDLE, subPath: GATEWAY_CA_BUNDLE_FILE, readOnly: true },
      ...(fetchTools ? [{ name: TOOLS_VOLUME, mountPath: TOOLS_DIR, readOnly: true }] : []),
    );
    return {
      resources,
      securityContext: {
        ...securityContext,
        seccompProfile: { type: 'Localhost' as const, localhostProfile: ROOM_SECCOMP_PROFILE },
      },
      volumeMounts,
      command: ROOM_COMMAND,
    };
  };
  const brokerCaMount =
    o.broker !== undefined && (agentProfile === undefined || (o.setup !== undefined && setupProfile === undefined));
  const pluginsEnv: V1EnvVar[] =
    o.setup?.plugins && o.setup.secrets.length === 0 ? [{ name: PLUGINS_IN_SETUP_ENV, value: '1' }] : [];
  const initContainers: V1Container[] = [
    ...(locked && anyLocked
      ? [gatewayContainer({ image: o.image, secretName: name, allowCidrs: locked.allowCidrs, profiles })]
      : []),
    // Outside the room, before any repository code exists: the room would refuse the download host.
    ...(fetchTools
      ? [
          {
            name: FETCH_TOOLS_CONTAINER,
            image: o.image,
            command: ['node', `${LIB_DIR}/install-tools.mjs`, '--fetch', TOOLS_DIR],
            env: [{ name: 'AGENTDESK_RUNNER_TOOLS', value: JSON.stringify(fetchTools) }].map(literalEnv),
            resources,
            securityContext,
            volumeMounts: [{ name: TOOLS_VOLUME, mountPath: TOOLS_DIR }],
          },
        ]
      : []),
    ...(o.setup
      ? [
          {
            name: SETUP_CONTAINER,
            image: o.image,
            env: [
              ...projectEnv,
              ...setupPlatformEnv,
              ...setupEnv,
              { name: 'RUN_PHASE', value: 'prepare' },
              ...pluginsEnv,
            ].map(literalEnv),
            ...sandbox(setupProfile),
          },
        ]
      : []),
  ];
  const agentContainerEnv = [...projectEnv, ...agentPlatformEnv];
  return {
    apiVersion: 'batch/v1',
    kind: 'Job',
    metadata: { name, labels },
    spec: {
      backoffLimit: 0,
      activeDeadlineSeconds: o.activeDeadlineSeconds,
      ttlSecondsAfterFinished: TTL_AFTER_FINISHED_SECONDS,
      template: {
        metadata: { labels, ...(anyLocked ? { annotations: gvisorSharedMountAnnotations(profiles) } : {}) },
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
          ...(anyLocked ? { resources: { limits: sized.limits } } : {}),
          // The room's DNS answers any name. With the cluster's `ndots:5`, `example.com` would be asked for under a
          // search suffix first, and the gateway would refuse the connection as one for that other site.
          ...(anyLocked ? { dnsConfig: { options: [{ name: 'ndots', value: '1' }] } } : {}),
          ...(initContainers.length > 0 ? { initContainers } : {}),
          containers: [
            {
              name: RUN_CONTAINER,
              image: o.image,
              env: (o.setup
                ? [...agentContainerEnv, { name: 'RUN_PHASE', value: 'agent' }, ...pluginsEnv]
                : agentContainerEnv
              ).map(literalEnv),
              ...sandbox(agentProfile),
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
            ...(brokerCaMount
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
            ...(anyLocked ? gatewayVolumes(name, profiles) : []),
            ...(fetchTools ? [{ name: TOOLS_VOLUME, emptyDir: {} }] : []),
          ],
        },
      },
    },
  };
}

/**
 * HOME on the workspace volume (a resumed run finds the conversation there), and where the runner scripts keep their
 * state (agentdesk-status, hooks, the branches baseline): one path for writer and readers.
 */
const VOLUME_HOME_ENV: readonly V1EnvVar[] = [
  { name: 'HOME', value: '/workspace/home' },
  { name: 'AGENTDESK_STATE_DIR', value: '/workspace/home/.agentdesk' },
];

/** A resume has no `setup` container; a fresh start has one for a setup script or for the plugins. */
function setupContainerOf(input: RunJobInput): { setup?: { secrets: readonly SetupOnlySecret[]; plugins: boolean } } {
  if (input.resume) return {};
  const secrets = input.setupOnlySecrets ?? [];
  const plugins = input.pluginsInSetup === true && secrets.length === 0;
  return input.setupScript || plugins ? { setup: { secrets, plugins } } : {};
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
  const commentCommands = input.commentCommands && CommentCommands.parse(input.commentCommands);
  const changeRequestCommands = ChangeRequestCommands.parse(input.changeRequestCommands ?? []);
  const common: V1EnvVar[] = [
    ...VOLUME_HOME_ENV,
    { name: 'AGENTDESK_CHANGE_REQUEST_COMMANDS', value: JSON.stringify(changeRequestCommands) },
    ...(input.reportCreatedChangeRequests ? [{ name: 'AGENTDESK_CHANGE_REQUEST_CREATES', value: '1' }] : []),
    { name: 'AGENTDESK_COMMENT_ID_SHAPES', value: JSON.stringify(commentIdShapes) },
    ...(commentCommands ? [{ name: 'AGENTDESK_COMMENT_COMMANDS', value: JSON.stringify(commentCommands) }] : []),
    { name: 'BOT_NAME', value: input.botName },
    { name: 'BOT_EMAIL', value: input.botEmail },
    { name: 'RUN_AUTHOR_NAME', value: input.author.name },
    { name: 'RUN_AUTHOR_EMAIL', value: input.author.email },
    { name: 'SETUP_TIMEOUT_SECONDS', value: String(input.setupTimeoutSeconds) },
    ...(input.maxTurns !== null ? [{ name: 'MAX_TURNS', value: String(input.maxTurns) }] : []),
    ...input.agentEnv.map((e) => ({ name: e.name, value: e.value })),
  ];
  const env: V1EnvVar[] = input.resume
    ? [
        { name: 'RUN_MODE', value: 'resume' },
        ...(input.continueTask
          ? [{ name: 'RUN_CONTINUE', value: '1' }]
          : input.resumeNote
            ? [{ name: 'RESUME_NOTE', value: input.resumeNote }]
            : []),
        ...common,
      ]
    : [
        { name: 'CHECKOUT_REF', value: input.checkoutRef },
        { name: 'PROMPT', value: input.prompt },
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
    // Tools are installed on a fresh start only, but a resumed pod still has them on its volume.
    cliTokenEnvNames: [...new Set([input.cliTokenEnvName, ...runnerTools.map((t) => t.tokenEnv)])],
    activeDeadlineSeconds: deadline + DEADLINE_MARGIN_SECONDS,
    workspaceClaim: runVolumeName(input.runId),
    pod: input.pod,
    runnerSize: input.runnerSize ?? null,
    projectEnv: input.projectEnv,
    ...(input.broker ? { broker: input.broker } : {}),
    ...(input.locked ? { locked: input.locked } : {}),
    // A resumed pod has the tools on its volume and only relinks them.
    ...(input.resume ? {} : { fetchTools: runnerTools }),
    ...setupContainerOf(input),
  });
}

export interface SetupTestJobInput {
  setupTestId: string;
  orgId: string;
  projectId: string;
  image: string;
  checkoutRef: string;
  /** The runner's kind folder of the project's default agent (`AGENT`); absent means the image's default. */
  agent?: string;
  /** The script under test (untrusted text): an env value only. Empty means none. */
  script: string;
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
  /** Setup only secrets: `secretKeyRef`s in the `setup` init container only. */
  setupOnlySecrets?: SetupOnlySecret[];
  /** As for a run, but only for a test with a script: a scriptless test has one container. */
  pluginsInSetup?: boolean;
  /** Route the pod through the credential broker; absent is the spec without it. */
  broker?: BrokerInput;
  /** Lock the pod's network (needs `broker`); absent is the Full pod. */
  locked?: LockedPodInput;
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

/** Setup-test Job: the runner in `RUN_MODE=setup_test` (setup, the agent's plugins, then an idle shell). No agent credential, no prompt. */
export function buildSetupTestJob(input: SetupTestJobInput): V1Job {
  assertUuid(input.setupTestId, 'setup test');
  assertUuid(input.orgId, 'org');
  assertUuid(input.projectId, 'project');
  const env: V1EnvVar[] = [
    { name: 'RUN_MODE', value: 'setup_test' },
    ...(input.agent !== undefined ? [{ name: 'AGENT', value: input.agent }] : []),
    { name: 'CHECKOUT_REF', value: input.checkoutRef },
    { name: 'BOT_NAME', value: input.botName },
    { name: 'BOT_EMAIL', value: input.botEmail },
    { name: 'SETUP_TIMEOUT_SECONDS', value: String(input.setupTimeoutSeconds) },
    // With a script the pod has two containers: what `setup` leaves in HOME (tools, the prepared marker) must be on the
    // volume the `agent` container shares, which then installs the plugins there.
    ...(input.script ? [{ name: 'SETUP_SCRIPT', value: input.script }, ...VOLUME_HOME_ENV] : []),
  ];
  return podJob({
    name: setupTestJobName(input.setupTestId),
    labels: setupTestLabels(input),
    image: input.image,
    env,
    secretEnvKeys: [],
    gitUsername: input.gitUsername,
    gitHost: input.gitHost,
    cliTokenEnvNames: [input.cliTokenEnvName],
    activeDeadlineSeconds: input.setupTimeoutSeconds + SETUP_TEST_DEADLINE_MARGIN_SECONDS,
    pod: input.pod,
    runnerSize: setupTestReservation(input.pod, input.runnerSize),
    projectEnv: input.projectEnv,
    ...(input.broker ? { broker: input.broker } : {}),
    ...(input.locked ? { locked: input.locked } : {}),
    ...(input.script
      ? { setup: { secrets: input.setupOnlySecrets ?? [], plugins: input.pluginsInSetup === true } }
      : {}),
  });
}
