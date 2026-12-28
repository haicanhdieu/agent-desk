import { createHash } from 'node:crypto';
import { execFile, spawn, type ChildProcess } from 'node:child_process';
import { appendFileSync, existsSync, readFileSync } from 'node:fs';
import { appendFile, mkdir, open, readdir, readFile, rm, writeFile } from 'node:fs/promises';
import { dirname, isAbsolute, join, resolve } from 'node:path';
import { StringDecoder } from 'node:string_decoder';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';
import { NetworkProfile } from '@agentdesk/contracts';
import { z } from 'zod';
import { findWorkspaceRoot } from '../config';
import { createBlockedLog, loadOrCreateCa, NetworkPolicySchema, startGateway } from '../gateway';
import { systemClock } from '../clock';
import type { ResourceVector } from '../resources/types';
import { assertSecretName } from '../secrets/secret-store';
import {
  CONNECTION_ID_RE,
  GATEWAY_CONTAINER,
  TMUX_ATTACH,
  END_COMMAND,
  RUN_CONTAINER,
  TMUX_KILL,
  runRefFromLabels,
  sameCommand,
  setupTestRefFromLabels,
  type ExecSession,
  type KubeGateway,
  type RunJobRef,
  type RunPod,
  type RunSecretRef,
  type RunVolumeRef,
  type SetupTestJobRef,
  type SetupTestSecretRef,
  type V1Container,
  type V1Job,
} from './gateway';
import {
  BROKER_CA_KEY,
  BROKER_PROXY_URL_KEY,
  GATEWAY_SHARED_DIR,
  NETWORK_POLICY_KEY,
  SETUP_CONTAINER,
  WORKSPACE_TOKEN_KEY,
  cpuQuantityToMillicores,
  gatewaySharedVolume,
  memoryQuantityToMiB,
} from './job-spec';

const FAKE_POD = fileURLToPath(new URL('./fake-pod.mjs', import.meta.url));
/**
 * A relative FAKE_AGENT_RUNNER_DIR is from the repo root (.env.example), so it is resolved against the workspace root
 * like FAKE_STATE_DIR: the api and the worker run from apps/*, where the raw value would point nowhere.
 */
function resolveRunnerDir(dir: string): string {
  return isAbsolute(dir) ? dir : resolve(findWorkspaceRoot(process.cwd()) ?? process.cwd(), dir);
}

const FAKE_POD_FILE = 'fake-pod.mjs';
const JOB_NAME = /^(run|setup-test)-[a-z0-9-]{1,60}$/;
const RUN_JOB_NAME = /^run-[a-z0-9-]{1,60}$/;
const SETUP_TEST_JOB_NAME = /^setup-test-[a-z0-9-]{1,60}$/;
const TICK_MS = 50;
const SECRETS_DIR = '.secrets';
const VOLUMES_DIR = '.volumes';
const OUTAGE_FILE = '.outage';
/** What a locked pod's gateways need to start again, on the same ports, after this process restarted. */
const GATEWAY_FILE = 'gateway.json';
const GATEWAY_LOG = 'gateway-log';
/** What a pod saved on its volume (session marker, conversation), one directory per claim. */
const VOLUME_DATA_DIR = '.volume-data';

const JobFile = z.object({
  labels: z.record(z.string(), z.string()),
  createdAt: z.string(),
  /** The Job's cpu and memory limits, kept for the capacity check. */
  limits: z.object({ cpuMillicores: z.number(), memoryMiB: z.number() }).optional(),
  /** The Job has a `setup` init container (its log is `setup-log`, ended once the pod has `started` or `exit`). */
  setup: z.boolean().optional(),
  /** `--fake-pending`: the pod never starts, so its `setup` container never does either. */
  neverStarts: z.boolean().optional(),
});
const GatewayFile = z.object({
  secretName: z.string(),
  allowCidrs: z.string(),
  /** One per locked profile in use; 0 before the gateway first listens. */
  ports: z.partialRecord(NetworkProfile, z.number().int()),
});
const SecretFile = z.object({ labels: z.record(z.string(), z.string()), data: z.record(z.string(), z.string()) });
const VolumeFile = z.object({ labels: z.record(z.string(), z.string()), size: z.string() });
const execFileAsync = promisify(execFile);

export interface FakeKubeOptions {
  /** FAKE_TURN_MS for spawned pods (the pod's default is 2000). */
  turnMs?: number;
  /** Total cpu and memory the fake cluster can hold; a Job whose limits do not fit fails to create. Absent: unlimited. */
  capacity?: ResourceVector;
  /** Where the dev fake hosts listen, for `*.e2e.test` names (default FAKE_HOSTS_PORT, else 3443). */
  hostsPort?: number;
  /** Port of the dev Gateway host on localhost; default `FAKE_GATEWAY_HOST_PORT`, else 3444. */
  gatewayHostPort?: number;
}

/** All the gateways of one locked pod. */
interface PodGateways {
  ports: Partial<Record<NetworkProfile, number>>;
  close(): Promise<void>;
}

/** The profile whose gateway socket the container mounts; none for a Full container. */
function lockedProfile(container: V1Container | undefined): NetworkProfile | undefined {
  return NetworkProfile.options.find((profile) =>
    container?.volumeMounts?.some((m) => m.name === gatewaySharedVolume(profile) && m.mountPath === GATEWAY_SHARED_DIR),
  );
}

function assertJobName(name: string): void {
  if (!JOB_NAME.test(name)) throw new Error('fake kube: invalid job name');
}

const sleep = (ms: number, signal?: AbortSignal): Promise<void> =>
  new Promise((resolve) => {
    if (signal?.aborted) return resolve();
    const t = setTimeout(done, ms);
    function done(): void {
      clearTimeout(t);
      signal?.removeEventListener('abort', done);
      resolve();
    }
    signal?.addEventListener('abort', done, { once: true });
  });

async function readOrNull(file: string): Promise<string | null> {
  try {
    return await readFile(file, 'utf8');
  } catch (err) {
    if (err instanceof Error && 'code' in err && err.code === 'ENOENT') return null;
    throw err;
  }
}

/** Reads bytes [offset, end) of a file; empty when the file is missing. */
async function readFrom(file: string, offset: number): Promise<Buffer> {
  let fh;
  try {
    fh = await open(file, 'r');
  } catch {
    return Buffer.alloc(0);
  }
  try {
    const { size } = await fh.stat();
    if (size <= offset) return Buffer.alloc(0);
    const buf = Buffer.alloc(size - offset);
    await fh.read(buf, 0, buf.length, offset);
    return buf;
  } finally {
    await fh.close();
  }
}

function isAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
}

/**
 * The process's command line, or null when there is no such process. Linux: `/proc/<pid>/cmdline` (the runner image
 * has no procps); elsewhere (macOS): `ps -o command=`. `procDir` is a test seam.
 */
export async function commandLine(pid: number, procDir = '/proc'): Promise<string | null> {
  if (existsSync(procDir)) {
    // Any read error (no such pid, or it exited mid-read) means "not our process".
    const raw = await readFile(join(procDir, String(pid), 'cmdline'), 'utf8').catch(() => null);
    return raw === null ? null : raw.split('\0').join(' ').trim() || null;
  }
  try {
    const { stdout } = await execFileAsync('ps', ['-o', 'command=', '-p', String(pid)]);
    return stdout.trim() || null;
  } catch {
    return null; // ps exits 1 when the pid does not exist
  }
}

async function readPid(dir: string): Promise<number | null> {
  const pid = Number.parseInt((await readOrNull(join(dir, 'pid'))) ?? '', 10);
  return Number.isInteger(pid) && pid > 1 ? pid : null;
}

function killGroup(pid: number): void {
  for (const target of [-pid, pid]) {
    try {
      process.kill(target, 'SIGKILL');
    } catch {
      // already gone
    }
  }
}

/** The pod state for a pod whose `exit` file holds `raw`. */
function exitedPod(jobName: string, raw: string): RunPod {
  const code = Number.parseInt(raw, 10);
  return {
    name: jobName,
    phase: code === 0 ? 'Succeeded' : 'Failed',
    pendingSince: null,
    reason: code === 0 ? null : 'Error',
    exitCode: Number.isNaN(code) ? 1 : code,
  };
}

/**
 * KUBE_MODE=fake: each Job is a detached child process running `fake-pod.mjs` with file-backed state under
 * `<dir>/<jobName>/`, so the whole run flow (logs, attach, kill-session, exit codes) works without a cluster.
 * Run Secrets are files under `<dir>/.secrets/` (mode 0600; local development only).
 */
const limitsOf = (c: Pick<V1Container, 'resources'>) => ({
  cpuMillicores: cpuQuantityToMillicores(String(c.resources?.limits?.cpu ?? '0')),
  memoryMiB: memoryQuantityToMiB(String(c.resources?.limits?.memory ?? '0')),
});

/**
 * What the cluster admits a pod at: every container and native sidecar (an init container with restartPolicy Always)
 * added up, but a plain init container only by the max rule (it runs alone, so it counts only if larger than the sum).
 * Pod-level limits, when set, are the pod's size instead.
 */
function podTotalLimits(spec: V1Job): { cpuMillicores: number; memoryMiB: number } {
  const pod = spec.spec?.template.spec;
  if (pod?.resources?.limits) return limitsOf(pod);
  const init = pod?.initContainers ?? [];
  const running = [...(pod?.containers ?? []), ...init.filter((c) => c.restartPolicy === 'Always')].map(limitsOf);
  const plain = init.filter((c) => c.restartPolicy !== 'Always').map(limitsOf);
  const total = (pick: (l: ReturnType<typeof limitsOf>) => number) =>
    Math.max(
      running.reduce((n, l) => n + pick(l), 0),
      ...plain.map(pick),
    );
  return { cpuMillicores: total((l) => l.cpuMillicores), memoryMiB: total((l) => l.memoryMiB) };
}

export class FakeKubeGateway implements KubeGateway {
  private readonly children = new Map<string, ChildProcess>();
  /** Connection ids `agentdesk-detach` ran for, in order (test observation). */
  readonly detachedIds: string[] = [];
  private readonly envs = new Map<string, Record<string, string>>();
  /** Every `setJobDeadline` call, in order (test observation; the fake enforces no Job deadline). */
  readonly jobDeadlines: { jobName: string; seconds: number }[] = [];
  /** The gateways of locked pods that this process serves. */
  private readonly gateways = new Map<string, Promise<PodGateways>>();

  constructor(
    private readonly dir: string,
    private readonly opts: FakeKubeOptions = {},
  ) {}

  /**
   * Test switch for a lost cluster connection: while `<dir>/.outage` exists, cluster calls fail the way a refused
   * connection does (the error the real client throws), so the worker's reconnect path can be exercised end to end.
   */
  private assertReachable(): void {
    if (existsSync(join(this.dir, OUTAGE_FILE))) {
      throw Object.assign(new TypeError('fetch failed'), { cause: { code: 'ECONNREFUSED' } });
    }
  }

  private jobDir(name: string): string {
    assertJobName(name);
    return join(this.dir, name);
  }

  private secretFile(name: string): string {
    assertSecretName(name);
    return join(this.dir, SECRETS_DIR, `${name}.json`);
  }

  async ensureSecret(name: string, data: Record<string, string>, labels: Record<string, string>): Promise<void> {
    this.assertReachable();
    const file = this.secretFile(name);
    await mkdir(join(this.dir, SECRETS_DIR), { recursive: true, mode: 0o700 });
    try {
      await writeFile(file, JSON.stringify({ labels, data }), { flag: 'wx', mode: 0o600 });
    } catch (err) {
      if (err instanceof Error && 'code' in err && err.code === 'EEXIST') return; // already exists → success
      throw err;
    }
  }

  async replaceSecretData(name: string, data: Record<string, string>): Promise<void> {
    const file = this.secretFile(name);
    const raw = await readOrNull(file);
    if (raw === null) throw new Error('fake kube: secret not found');
    const parsed = SecretFile.safeParse(JSON.parse(raw));
    if (!parsed.success) throw new Error('fake kube: corrupt secret file');
    await writeFile(file, JSON.stringify({ labels: parsed.data.labels, data: { ...parsed.data.data, ...data } }), {
      mode: 0o600,
    });
  }

  async readSecret(name: string): Promise<Record<string, string> | null> {
    this.assertReachable();
    const raw = await readOrNull(this.secretFile(name));
    if (raw === null) return null;
    const parsed = SecretFile.safeParse(JSON.parse(raw));
    if (!parsed.success) throw new Error('fake kube: corrupt secret file');
    return parsed.data.data;
  }

  async deleteSecret(name: string): Promise<void> {
    await rm(this.secretFile(name), { force: true });
  }

  private volumeFile(name: string): string {
    if (!RUN_JOB_NAME.test(name)) throw new Error('fake kube: invalid volume name');
    return join(this.dir, VOLUMES_DIR, `${name}.json`);
  }

  async ensureVolumeClaim(
    name: string,
    spec: { size: string; storageClass?: string },
    labels: Record<string, string>,
  ): Promise<void> {
    const file = this.volumeFile(name);
    await mkdir(join(this.dir, VOLUMES_DIR), { recursive: true });
    try {
      await writeFile(file, JSON.stringify({ labels, size: spec.size }), { flag: 'wx' });
    } catch (err) {
      if (err instanceof Error && 'code' in err && err.code === 'EEXIST') return; // already exists → success
      throw err;
    }
  }

  async deleteVolumeClaim(name: string): Promise<void> {
    await rm(this.volumeFile(name), { force: true });
    await rm(join(this.dir, VOLUME_DATA_DIR, name), { recursive: true, force: true });
  }

  async listRunVolumeClaims(): Promise<RunVolumeRef[]> {
    let files: string[];
    try {
      files = await readdir(join(this.dir, VOLUMES_DIR));
    } catch {
      return [];
    }
    const out: RunVolumeRef[] = [];
    for (const file of files) {
      const name = file.replace(/\.json$/, '');
      if (!RUN_JOB_NAME.test(name)) continue;
      const raw = await readOrNull(join(this.dir, VOLUMES_DIR, file));
      const parsed = raw === null ? null : VolumeFile.safeParse(JSON.parse(raw));
      const ref = parsed?.success ? runRefFromLabels(parsed.data.labels) : null;
      if (ref) out.push({ name, ...ref });
    }
    return out;
  }

  /** cpu and memory limits of every other Job in the fake cluster (its own dir holds no job.json yet). */
  private async usedLimits(except: string): Promise<ResourceVector> {
    const used = { cpuMillicores: 0, memoryMiB: 0 };
    let names: string[];
    try {
      names = await readdir(this.dir);
    } catch {
      return used;
    }
    for (const n of names) {
      if (n === except || !JOB_NAME.test(n)) continue;
      const raw = await readOrNull(join(this.dir, n, 'job.json'));
      if (raw === null) continue;
      const parsed = JobFile.safeParse(JSON.parse(raw));
      if (!parsed.success || !parsed.data.limits) continue;
      used.cpuMillicores += parsed.data.limits.cpuMillicores;
      used.memoryMiB += parsed.data.limits.memoryMiB;
    }
    return used;
  }

  /** No cluster here to drop the field. */
  async keepsPodResources(_spec: V1Job): Promise<boolean> {
    this.assertReachable();
    return true;
  }

  async ensureJob(spec: V1Job): Promise<void> {
    this.assertReachable();
    const name = spec.metadata?.name ?? '';
    const dir = this.jobDir(name);
    await mkdir(this.dir, { recursive: true });
    try {
      await mkdir(dir); // atomic: a second ensureJob sees EEXIST and does nothing
    } catch (err) {
      if (err instanceof Error && 'code' in err && err.code === 'EEXIST') return;
      throw err;
    }
    const container = spec.spec?.template.spec?.containers[0];
    const sidecar = spec.spec?.template.spec?.initContainers?.find((c) => c.name === GATEWAY_CONTAINER);
    const limits = podTotalLimits(spec);
    if (this.opts.capacity) {
      const used = await this.usedLimits(name);
      if (
        used.cpuMillicores + limits.cpuMillicores > this.opts.capacity.cpuMillicores ||
        used.memoryMiB + limits.memoryMiB > this.opts.capacity.memoryMiB
      ) {
        await rm(dir, { recursive: true, force: true });
        throw new Error(
          `Job ${name} exceeds the cluster capacity: needs ${limits.cpuMillicores}m cpu and ${limits.memoryMiB}Mi memory, ` +
            `${used.cpuMillicores}m and ${used.memoryMiB}Mi of ${this.opts.capacity.cpuMillicores}m and ${this.opts.capacity.memoryMiB}Mi in use`,
        );
      }
    }
    await writeFile(
      join(dir, 'job.json'),
      JSON.stringify({
        labels: spec.metadata?.labels ?? {},
        createdAt: new Date().toISOString(),
        limits,
        ...(spec.spec?.template.spec?.initContainers?.some((c) => c.name === SETUP_CONTAINER) ? { setup: true } : {}),
        ...(container?.env?.some((e) => e.name === 'PROMPT' && e.value?.includes('--fake-pending'))
          ? { neverStarts: true }
          : {}),
      }),
    );

    // The setup init container's own env (its Setup only secretKeyRefs, such as E2E_ names) is not the agent's env: the
    // fake pod gets one process env, which must stay the agent's. The fake records what the setup phase saw as the
    // pod's prepare lines would (a hash, never the value), ahead of the pod's own setup-log lines.
    const setupContainer = spec.spec?.template.spec?.initContainers?.find((c) => c.name === SETUP_CONTAINER);
    for (const e of setupContainer?.env ?? []) {
      if (!e.name.startsWith('E2E_')) continue;
      const ref = e.valueFrom?.secretKeyRef;
      const value =
        e.value !== undefined
          ? e.value
          : ref?.name && ref.key
            ? (await this.readSecret(ref.name))?.[ref.key]
            : undefined;
      if (value === undefined) continue;
      const hash = createHash('sha256').update(value).digest('hex').slice(0, 12);
      await appendFile(join(dir, 'setup-log'), `agentdesk: setup-env ${e.name} ${hash}\n`);
    }

    const env = await this.containerEnv(container);
    // The cluster mounts the run CA from the Job's Secret volume; the fake pod has no mounts, so it gets the same
    // bytes as a file in its Job dir and the path in BROKER_CA_PATH (what the fake pod's broker calls trust).
    const caItem = spec.spec?.template.spec?.volumes?.find((v) =>
      v.secret?.items?.some((i) => i.key === BROKER_CA_KEY),
    )?.secret;
    let brokerCaFile: string | undefined;
    if (caItem?.secretName) {
      const pem = (await this.readSecret(caItem.secretName))?.[BROKER_CA_KEY];
      if (pem !== undefined) {
        const caFile = join(dir, 'broker-ca.crt');
        await writeFile(caFile, pem);
        env.BROKER_CA_PATH = caFile;
        brokerCaFile = caFile;
      }
      // A direct call to a dev host (not through the broker) trusts the dev hosts' own CA, kept beside the state dir.
      const directCa = join(dirname(this.dir), 'dev-hosts', 'ca.crt');
      if (existsSync(directCa)) env.FAKE_DIRECT_CA_PATH = directCa;
    }
    // The cluster mounts the workspace token from the Job's Secret volume at an absolute path the fake pod does not
    // have: give it the Secret's token as a file in its Job dir, or drop the variable so it never reads a host path.
    const tokenSecret = spec.spec?.template.spec?.volumes?.find((v) =>
      v.secret?.items?.some((i) => i.key === WORKSPACE_TOKEN_KEY),
    )?.secret;
    const token = tokenSecret?.secretName
      ? (await this.readSecret(tokenSecret.secretName))?.[WORKSPACE_TOKEN_KEY]
      : undefined;
    if (token !== undefined) {
      const tokenFile = join(dir, 'workspace-token');
      await writeFile(tokenFile, token, { mode: 0o600 });
      env.AGENTDESK_TOKEN_FILE = tokenFile;
    } else {
      delete env.AGENTDESK_TOKEN_FILE;
    }
    const agentProfile = lockedProfile(container);
    const setupProfile = lockedProfile(setupContainer);
    const locked = new Map<NetworkProfile, Record<string, string>>();
    if (sidecar) {
      const profiles = NetworkProfile.options.filter((n) => n === agentProfile || n === setupProfile);
      try {
        for (const [profile, route] of await this.lockPod(name, dir, sidecar, profiles)) locked.set(profile, route);
      } catch (err) {
        await rm(dir, { recursive: true, force: true }); // so a retry starts over
        throw err;
      }
    }
    if (agentProfile !== undefined) {
      Object.assign(env, locked.get(agentProfile));
      // The room reaches nothing but the gateway, and the fake pod calls its proxy itself.
      delete env.AGENTDESK_BROKER_HOSTS;
      delete env.NODE_USE_ENV_PROXY;
    }
    // A pod with a gateway may have a Full phase too: its direct calls reach the dev fake hosts, as the gateway's do.
    if (sidecar) env.FAKE_DEV_HOSTS_PORT = String(this.hostsPort());
    // The fake pod is one process: setup's route goes beside the agent container's env, which stays the pod's own.
    if (setupContainer) {
      const route = setupProfile !== undefined ? locked.get(setupProfile) : undefined;
      env.FAKE_SETUP_ROUTE = JSON.stringify(route ?? (await this.directRoute(setupContainer, brokerCaFile)));
    }
    this.envs.set(name, env);

    // The Job's claim (if its claim exists) is where the pod keeps its session; set after the Job's own env so the
    // spec cannot point the pod elsewhere.
    const claim = spec.spec?.template.spec?.volumes?.find((v) => v.persistentVolumeClaim)?.persistentVolumeClaim
      ?.claimName;
    const volumeEnv: Record<string, string> =
      claim !== undefined && RUN_JOB_NAME.test(claim) && existsSync(this.volumeFile(claim))
        ? { FAKE_VOLUME_DIR: join(this.dir, VOLUME_DATA_DIR, claim) }
        : {};

    // Env values reach the child as data; there is no shell anywhere on this path.
    const child = spawn(process.execPath, [FAKE_POD, dir], {
      detached: true,
      stdio: 'ignore',
      env: {
        PATH: process.env.PATH ?? '',
        ...(this.opts.turnMs !== undefined ? { FAKE_TURN_MS: String(this.opts.turnMs) } : {}),
        // The one variable the pod needs from this process: where the agent plugin's runner dir is. Never the whole
        // process env. Before the Job env so the Job's own keys still win.
        ...(process.env.FAKE_AGENT_RUNNER_DIR
          ? { FAKE_AGENT_RUNNER_DIR: resolveRunnerDir(process.env.FAKE_AGENT_RUNNER_DIR) }
          : {}),
        ...env,
        ...volumeEnv,
      },
    });
    child.on('error', () => undefined);
    child.on('exit', () => this.children.delete(name));
    child.unref();
    if (child.pid !== undefined) {
      this.children.set(name, child);
      await writeFile(join(dir, 'pid'), String(child.pid));
    }
  }

  /** The env a container starts with. */
  private async containerEnv(container: V1Container | undefined): Promise<Record<string, string>> {
    const env: Record<string, string> = {};
    // Like the cluster: env comes from literal values and explicit secretKeyRefs only, so the workspace token key (a
    // mounted file) never becomes an env var.
    for (const e of container?.env ?? []) {
      // Mirrors the kubelet: `$$` in a plain value is an escaped `$`. Pairs with `literalEnv` in job-spec.ts, which
      // doubles every `$`, so the pod sees the original value. No `$(VAR)` expansion here.
      if (e.value !== undefined) env[e.name] = e.value.replaceAll('$$', () => '$');
      const ref = e.valueFrom?.secretKeyRef;
      if (ref?.name && ref.key) {
        const value = (await this.readSecret(ref.name))?.[ref.key];
        if (value !== undefined) env[e.name] = value;
      }
    }
    return env;
  }

  private hostsPort(): number {
    return this.opts.hostsPort ?? (Number(process.env.FAKE_HOSTS_PORT) || 3443);
  }

  /** How a Full container reaches the broker itself: the variables of its own env that decide a call's route. */
  private async directRoute(container: V1Container, caFile: string | undefined): Promise<Record<string, string>> {
    const { HTTPS_PROXY, AGENTDESK_BROKER_HOSTS } = await this.containerEnv(container);
    return {
      ...(HTTPS_PROXY !== undefined ? { HTTPS_PROXY } : {}),
      ...(caFile !== undefined ? { BROKER_CA_PATH: caFile } : {}),
      ...(AGENTDESK_BROKER_HOSTS !== undefined ? { AGENTDESK_BROKER_HOSTS } : {}),
    };
  }

  /** Starts the gateways of a new locked pod; returns, per profile, the env that points a container at its own. */
  private async lockPod(
    jobName: string,
    dir: string,
    sidecar: V1Container,
    profiles: readonly NetworkProfile[],
  ): Promise<Map<NetworkProfile, Record<string, string>>> {
    const envOf = (name: string) => sidecar.env?.find((e) => e.name === name);
    const config = {
      secretName: envOf('GATEWAY_BROKER_URL')?.valueFrom?.secretKeyRef?.name ?? '',
      allowCidrs: envOf('GATEWAY_ALLOW_CIDRS')?.value ?? '',
      ports: Object.fromEntries(profiles.map((profile): [NetworkProfile, number] => [profile, 0])),
    };
    const starting = this.startPodGateways(dir, config);
    this.gateways.set(jobName, starting);
    const { ports } = await starting.catch((err: unknown) => {
      this.gateways.delete(jobName);
      throw err;
    });
    await writeFile(join(dir, GATEWAY_FILE), JSON.stringify({ ...config, ports }));
    const caFile = join(dir, 'gateway-ca.crt');
    await writeFile(caFile, (await loadOrCreateCa(join(dir, 'gateway-state'), systemClock)).certPem);
    return new Map(
      profiles.map((profile): [NetworkProfile, Record<string, string>] => {
        const proxy = `http://127.0.0.1:${ports[profile]}`;
        return [profile, { HTTPS_PROXY: proxy, https_proxy: proxy, BROKER_CA_PATH: caFile }];
      }),
    );
  }

  /**
   * The real gateway, in this process, one per profile. Only here do `*.e2e.test` names reach the dev fake hosts, and
   * only here does the dev Gateway host on localhost get the dev CA. One that fails to start closes the others.
   */
  private async startPodGateways(dir: string, config: z.infer<typeof GatewayFile>): Promise<PodGateways> {
    const secret = await this.readSecret(config.secretName);
    const policy = secret?.[NETWORK_POLICY_KEY];
    const url = secret?.[BROKER_PROXY_URL_KEY];
    const brokerCa = secret?.[BROKER_CA_KEY];
    if (policy === undefined || url === undefined || brokerCa === undefined) {
      throw new Error('fake kube: the gateway Secret is incomplete');
    }
    const hostsPort = this.hostsPort();
    const gatewayHostPort = this.opts.gatewayHostPort ?? (Number(process.env.FAKE_GATEWAY_HOST_PORT) || 3444);
    const devCa = join(dirname(this.dir), 'dev-hosts', 'ca.crt');
    /** A dev host is served on loopback with a `localhost` leaf of the dev CA. */
    const devHost = (port: number) => ({
      address: '127.0.0.1',
      port,
      servername: 'localhost',
      ...(existsSync(devCa) ? { ca: readFileSync(devCa, 'utf8') } : {}),
    });
    const { profiles } = NetworkPolicySchema.parse(JSON.parse(policy));
    const ca = await loadOrCreateCa(join(dir, 'gateway-state'), systemClock);
    const ports: PodGateways['ports'] = {};
    const started: Awaited<ReturnType<typeof startGateway>>[] = [];
    const close = async () => {
      await Promise.all(started.map((gateway) => gateway.close()));
    };
    try {
      for (const name of NetworkProfile.options) {
        const listenPort = config.ports[name];
        if (listenPort === undefined) continue;
        const profile = profiles[name];
        if (!profile) throw new Error('fake kube: the network policy lacks a profile of the pod');
        const gateway = await startGateway({
          policy: profile,
          listen: { host: '127.0.0.1', port: listenPort },
          ca,
          broker: { url, ca: brokerCa },
          allowCidrs: config.allowCidrs,
          onBlocked: createBlockedLog((line) => appendFileSync(join(dir, GATEWAY_LOG), `${line}\n`), name),
          dial: (host, port) => {
            // A setup test has no Gateway secret in its grant, so it calls the dev Gateway host from here.
            if (host === 'gw.e2e.test' && port === 443) return devHost(gatewayHostPort);
            if (host.endsWith('.e2e.test')) return devHost(hostsPort);
            return host === 'localhost' && port === gatewayHostPort ? devHost(port) : undefined;
          },
        });
        started.push(gateway);
        if (gateway.port !== null) ports[name] = gateway.port;
      }
    } catch (err) {
      await close();
      throw err;
    }
    return { ports, close };
  }

  /** A pod that outlived the process that served its gateways gets them again, on the same ports and with the same CA. */
  private async reviveGateway(jobName: string, dir: string): Promise<void> {
    let starting = this.gateways.get(jobName);
    if (!starting) {
      const raw = await readOrNull(join(dir, GATEWAY_FILE));
      if (raw === null || (await this.ownedPid(jobName, dir)) === null) return;
      starting = this.gateways.get(jobName) ?? this.startPodGateways(dir, GatewayFile.parse(JSON.parse(raw)));
      this.gateways.set(jobName, starting);
    }
    try {
      await starting;
    } catch (err) {
      this.gateways.delete(jobName);
      // A port is taken: another process (the api beside the worker) serves this pod. A later read tries again.
      if (!(err instanceof Error && 'code' in err && err.code === 'EADDRINUSE')) throw err;
    }
  }

  private async closeGateway(jobName: string): Promise<void> {
    const starting = this.gateways.get(jobName);
    this.gateways.delete(jobName);
    // A gateway that failed to start has nothing to close; its caller got the error.
    await (await starting?.catch(() => undefined))?.close();
  }

  async setJobDeadline(jobName: string, seconds: number): Promise<void> {
    this.assertReachable();
    assertJobName(jobName);
    this.jobDeadlines.push({ jobName, seconds });
  }

  async getRunPod(jobName: string): Promise<RunPod | null> {
    const pod = await this.readRunPod(jobName);
    if (pod === null) return null;
    // The fake has no init phase of its own: a setup container counts as started as soon as the Job exists, unless
    // the pod never starts.
    const raw = await readOrNull(join(this.jobDir(jobName), 'job.json'));
    const job = raw === null ? undefined : JobFile.safeParse(JSON.parse(raw)).data;
    return job?.setup === true ? { ...pod, setup: job.neverStarts ? 'pending' : 'started' } : pod;
  }

  private async readRunPod(jobName: string): Promise<RunPod | null> {
    this.assertReachable();
    const dir = this.jobDir(jobName);
    const jobRaw = await readOrNull(join(dir, 'job.json'));
    if (jobRaw === null) return null;
    const exit = await readOrNull(join(dir, 'exit'));
    if (exit !== null) return exitedPod(jobName, exit);
    await this.reviveGateway(jobName, dir);
    const pid = await readPid(dir);
    if (pid !== null && (await this.ownedPid(jobName, dir)) === null) {
      // The pod may have written `exit` and died after the read above; only a pod with no exit file was killed.
      const late = await readOrNull(join(dir, 'exit'));
      if (late !== null) return exitedPod(jobName, late);
      return { name: jobName, phase: 'Failed', pendingSince: null, reason: 'Killed', exitCode: 137 };
    }
    if (existsSync(join(dir, 'started'))) {
      return { name: jobName, phase: 'Running', pendingSince: null, reason: null, exitCode: null };
    }
    const job = JobFile.parse(JSON.parse(jobRaw));
    return {
      name: jobName,
      phase: 'Pending',
      pendingSince: new Date(job.createdAt),
      reason: 'ContainerCreating: fake pod has not started',
      exitCode: null,
    };
  }

  async *streamLogs(podName: string, signal: AbortSignal, container: string = RUN_CONTAINER): AsyncIterable<string> {
    const dir = this.jobDir(podName);
    const isSetup = container === SETUP_CONTAINER;
    const logFile = join(dir, isSetup ? 'setup-log' : container === GATEWAY_CONTAINER ? GATEWAY_LOG : 'log');
    let offset = 0;
    let partial = '';
    const decoder = new StringDecoder('utf8'); // a multi-byte character may straddle two reads
    await this.reviveGateway(podName, dir);
    while (!signal.aborted) {
      this.assertReachable();
      // Check for the exit marker before reading: everything logged before it is then read in this pass.
      const exited = existsSync(join(dir, 'exit')) || !existsSync(dir) || (isSetup && existsSync(join(dir, 'started')));
      const buf = await readFrom(logFile, offset);
      offset += buf.length;
      partial += decoder.write(buf);
      const lines = partial.split('\n');
      partial = lines.pop() ?? '';
      for (const l of lines) {
        if (signal.aborted) return;
        yield l.replace(/\r$/, '');
      }
      if (exited) {
        partial += decoder.end();
        if (partial.length > 0) yield partial;
        return;
      }
      await sleep(TICK_MS, signal);
    }
  }

  async exec(podName: string, command: string[], _opts: { tty: boolean }): Promise<ExecSession> {
    this.assertReachable();
    const dir = this.jobDir(podName);
    if (!existsSync(join(dir, 'job.json'))) throw new Error('fake kube: pod not found');
    if (sameCommand(command, END_COMMAND)) {
      await writeFile(join(dir, 'stop'), '');
      return closedSession(0);
    }
    if (sameCommand(command, TMUX_KILL)) {
      await writeFile(join(dir, 'kill'), '');
      return closedSession(0);
    }
    if (sameCommand(command, TMUX_ATTACH)) return attachSession(dir);
    const attachId = idArg(command, 'agentdesk-attach');
    if (attachId !== null) {
      // Like the runner script: no agent session left means exit 3, without attaching.
      return existsSync(join(dir, 'exit')) ? closedSession(3) : attachSession(dir);
    }
    const detachId = idArg(command, 'agentdesk-detach');
    if (detachId !== null) {
      this.detachedIds.push(detachId);
      return closedSession(0);
    }
    throw new Error('fake kube: exec command not supported');
  }

  async deleteJob(jobName: string): Promise<void> {
    this.assertReachable();
    const dir = this.jobDir(jobName);
    const pid = await this.ownedPid(jobName, dir);
    if (pid !== null) killGroup(pid);
    this.children.delete(jobName);
    this.envs.delete(jobName);
    await this.closeGateway(jobName);
    await rm(dir, { recursive: true, force: true });
  }

  async listRunJobs(): Promise<RunJobRef[]> {
    let names: string[];
    try {
      names = await readdir(this.dir);
    } catch {
      return [];
    }
    const out: RunJobRef[] = [];
    for (const name of names) {
      if (!RUN_JOB_NAME.test(name)) continue;
      const raw = await readOrNull(join(this.dir, name, 'job.json'));
      if (raw === null) continue;
      const parsed = JobFile.safeParse(JSON.parse(raw));
      if (!parsed.success) continue;
      const ref = runRefFromLabels(parsed.data.labels);
      if (ref) out.push({ jobName: name, ...ref });
    }
    return out;
  }

  async listSetupTestJobs(): Promise<SetupTestJobRef[]> {
    let names: string[];
    try {
      names = await readdir(this.dir);
    } catch {
      return [];
    }
    const out: SetupTestJobRef[] = [];
    for (const name of names) {
      if (!SETUP_TEST_JOB_NAME.test(name)) continue;
      const raw = await readOrNull(join(this.dir, name, 'job.json'));
      if (raw === null) continue;
      const parsed = JobFile.safeParse(JSON.parse(raw));
      if (!parsed.success) continue;
      const ref = setupTestRefFromLabels(parsed.data.labels);
      if (ref) out.push({ jobName: name, ...ref });
    }
    return out;
  }

  async listSetupTestSecrets(): Promise<SetupTestSecretRef[]> {
    let files: string[];
    try {
      files = await readdir(join(this.dir, SECRETS_DIR));
    } catch {
      return [];
    }
    const out: SetupTestSecretRef[] = [];
    for (const file of files) {
      const secretName = file.replace(/\.json$/, '');
      if (!SETUP_TEST_JOB_NAME.test(secretName)) continue;
      const raw = await readOrNull(join(this.dir, SECRETS_DIR, file));
      const parsed = raw === null ? null : SecretFile.safeParse(JSON.parse(raw));
      const ref = parsed?.success ? setupTestRefFromLabels(parsed.data.labels) : null;
      if (ref) out.push({ secretName, ...ref });
    }
    return out;
  }

  async listRunSecrets(): Promise<RunSecretRef[]> {
    let files: string[];
    try {
      files = await readdir(join(this.dir, SECRETS_DIR));
    } catch {
      return [];
    }
    const out: RunSecretRef[] = [];
    for (const file of files) {
      const secretName = file.replace(/\.json$/, '');
      if (!JOB_NAME.test(secretName)) continue;
      const raw = await readOrNull(join(this.dir, SECRETS_DIR, file));
      const parsed = raw === null ? null : SecretFile.safeParse(JSON.parse(raw));
      const ref = parsed?.success ? runRefFromLabels(parsed.data.labels) : null;
      if (ref) out.push({ secretName, ...ref });
    }
    return out;
  }

  /**
   * The pid of this job's fake pod if it is still running and really is ours. Never trusts the pid file alone: after
   * the pod exited (`exit` written) or died, the pid may belong to an unrelated process (pid reuse). Ownership is the
   * live child handle, or a command line naming fake-pod.mjs and this job's dir.
   */
  private async ownedPid(jobName: string, dir: string): Promise<number | null> {
    if (existsSync(join(dir, 'exit'))) return null;
    const pid = await readPid(dir);
    if (pid === null || !isAlive(pid)) return null;
    if (this.children.get(jobName)?.pid === pid) return pid;
    const cmd = await commandLine(pid);
    return cmd !== null && cmd.includes(FAKE_POD_FILE) && cmd.includes(dir) ? pid : null;
  }

  // ---- test helpers

  /** Processes this gateway spawned that are still running. */
  async processIds(): Promise<{ jobName: string; pid: number }[]> {
    const out: { jobName: string; pid: number }[] = [];
    for (const [jobName, c] of this.children) if (c.pid !== undefined) out.push({ jobName, pid: c.pid });
    return out;
  }

  /** The env a pod was started with (in memory only). */
  async podEnv(jobName: string): Promise<Record<string, string> | undefined> {
    return this.envs.get(jobName);
  }

  /** Stops the gateways this process serves, as its exit would. */
  async closeGateways(): Promise<void> {
    await Promise.all([...this.gateways.keys()].map((jobName) => this.closeGateway(jobName)));
  }

  /** Kills every fake pod under the state dir (test teardown). */
  async killAll(): Promise<void> {
    let names: string[] = [];
    try {
      names = await readdir(this.dir);
    } catch {
      // nothing started
    }
    for (const name of names) {
      if (!JOB_NAME.test(name)) continue;
      const pid = await this.ownedPid(name, join(this.dir, name));
      if (pid !== null) killGroup(pid);
    }
    // Live child handles are ours by construction (exited children leave the map).
    for (const c of this.children.values()) if (c.pid !== undefined && c.exitCode === null) killGroup(c.pid);
    this.children.clear();
    await this.closeGateways();
  }
}

/** The id of `<name> <uuid>` when the command is exactly that and the id is valid; else null. */
function idArg(command: string[], name: string): string | null {
  const [cmd, id, ...rest] = command;
  return cmd === name && id !== undefined && rest.length === 0 && CONNECTION_ID_RE.test(id) ? id : null;
}

function closedSession(code: number): ExecSession {
  return {
    write: () => undefined,
    resize: () => undefined,
    onData: () => undefined,
    onClose: (cb) => queueMicrotask(() => cb(code)),
    close: () => undefined,
  };
}

/** `tmux attach`: the full pane, then appended bytes; writes go to `input`. Ends when the pod exits or on close(). */
function attachSession(dir: string): ExecSession {
  const dataCbs: ((d: Uint8Array) => void)[] = [];
  const closeCbs: ((code: number) => void)[] = [];
  const ac = new AbortController();
  let closed = false;
  let writes = Promise.resolve();
  const close = (code: number): void => {
    if (closed) return;
    closed = true;
    ac.abort();
    for (const cb of closeCbs.splice(0)) cb(code);
  };
  void (async () => {
    let offset = 0;
    // Let the caller register onData before the first bytes.
    await sleep(0);
    while (!ac.signal.aborted) {
      const exited = existsSync(join(dir, 'exit')) || !existsSync(dir);
      const buf = await readFrom(join(dir, 'pane'), offset);
      offset += buf.length;
      if (buf.length > 0) for (const cb of dataCbs) cb(new Uint8Array(buf));
      if (exited) return close(0);
      await sleep(TICK_MS, ac.signal);
    }
  })().catch(() => close(1));
  return {
    write: (data) => {
      if (closed) return;
      const chunk = Buffer.from(data);
      writes = writes.then(() => appendFile(join(dir, 'input'), chunk)).catch(() => undefined);
    },
    resize: () => undefined,
    onData: (cb) => void dataCbs.push(cb),
    onClose: (cb) => {
      if (closed) queueMicrotask(() => cb(0));
      else closeCbs.push(cb);
    },
    close: () => close(0),
  };
}
