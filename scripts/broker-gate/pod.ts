/**
 * One gate case as the worker would start it: the grant compiled from the plugin's own `podAccess`, and the pod's env
 * taken from the real Job spec, so the gate cannot drift from a run pod (ADR 0107).
 */
import { randomUUID } from 'node:crypto';
import { mkdir, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import type { AgentPackage } from '../../packages/plugin-sdk/src/agent';
import type { AgentCredentialType } from '../../packages/plugin-sdk/src/agent';
import type { ProviderPackage, PluginDeps } from '../../packages/plugin-sdk/src/plugins';
import { parsePodAccess } from '../../packages/core/src/providers/host';
import { createRunCa } from '../../packages/core/src/broker/ca';
import {
  compileGrant,
  grantHosts,
  grantSecretName,
  hashProxyKey,
  newCollectKey,
  newPlaceholder,
  newProxyKey,
  type CompiledGrant,
  type Grant,
  type GrantPartKey,
  type GrantSubject,
} from '../../packages/core/src/broker/grant';
import { FileGrantBackend, GrantWriter } from '../../packages/core/src/broker/grant-store';
import {
  BROKER_CA_KEY,
  BROKER_PROXY_URL_KEY,
  REPO_URL_KEY,
  WORKSPACE_TOKEN_KEY,
  buildRunJob,
  buildSetupTestJob,
  type RunJobInput,
} from '../../packages/core/src/kube/job-spec';
import { REFUSAL_PROBE } from '../../packages/plugin-sdk/src/testkit/broker-gate';
import type {
  AgentGateCase,
  EmptyGateCase,
  GateCase,
  GateCommand,
  GateGitRepo,
} from '../../packages/plugin-sdk/src/testkit/broker-gate';

/** The repository the gate adds for a board case's pod to clone: public, on no plugin's host. */
export const GATE_REPO: GateGitRepo = {
  host: 'code.gate.test',
  path: 'gate/board',
  credentialKey: null,
  username: 'gate',
};

const AUTHORIZED_BY = 'gate-user';

/** The fake hosts are on loopback, which the pod proxy refuses unless it is opened, as for the broker. */
const ALLOW_CIDRS = ['127.0.0.0/8', '::1/128'];

/** Longest one command may run, and the whole setup script. */
const COMMAND_SECONDS = 60;
const SETUP_SECONDS = 600;

export interface BuiltCase {
  id: string;
  /**
   * `setup` runs a setup-test Job; an agent case is a run Job that starts, then one that resumes; `none` runs no pod.
   * `shell-start` and `shell-resume` are a code case's run Jobs: its read command is run in shells of the live session.
   */
  phase: 'setup' | 'start' | 'resume' | 'none' | 'shell-start' | 'shell-resume';
  /** Relative to the state dir. */
  dir: string;
  /** A code case's run pods, which follow its setup pod. */
  shells?: BuiltCase[];
}

export interface CaseMeta {
  id: string;
  plugin: string;
  caseName: string;
  commands: string[];
  expectedRefusals: { method: string; path: string }[];
  /** An agent case: where each command's proof shows. A setup case prints its own verdicts instead. */
  evidence?: Record<string, { where: 'start' | 'resume' | 'requests' | 'answered'; text: string }>;
}

export interface BuildCaseInput {
  plugin: string;
  kind: 'code' | 'board';
  gateCase: GateCase<string>;
  provider: ProviderPackage;
  stateDir: string;
}

const base64 = (text: string): string => Buffer.from(text).toString('base64');

/** The shells of a run pod the smoke script reads in: the agent's own, and one like the attached terminal's. */
const RUN_SHELLS = ['agent_read', 'shell_read'] as const;

/** A setup script that runs each command, bounded, and prints `gate: <name> ok|FAIL`. */
function setupScript(commands: [string, GateCommand][]): string {
  const calls = commands.map(([name, c]) => `gate_run ${name} ${base64(c.run)} ${base64(c.expect)}`);
  return `gate_run() {
  local out
  echo "gate: start $1"
  printf '%s' "$2" | base64 -d > "/tmp/gate-$1.sh"
  out="$(timeout ${COMMAND_SECONDS} bash "/tmp/gate-$1.sh" 2>&1)"
  printf '%s\\n' "$out" | tail -n 20 | sed 's/^/gate-out| /'
  if grep -qF -- "$(printf '%s' "$3" | base64 -d)" <<< "$out"; then echo "gate: $1 ok"; else echo "gate: $1 FAIL"; fi
}
${calls.join('\n')}
`;
}

const deps = (config: Record<string, unknown>): PluginDeps => ({
  config,
  fetch: () => Promise.reject(new Error('the gate gives a plugin no network')),
  now: () => new Date(),
  publicOrigin: 'https://desk.gate.test',
  log: { warn: () => undefined },
});

const POD = {
  cpuRequest: '1',
  cpuLimit: '2',
  memoryRequest: '1Gi',
  memoryLimit: '4Gi',
  ephemeralStorageLimit: '4Gi',
  workspaceSizeLimit: '1Gi',
};

/** The worker writes a collect key when the access declares either kind of reply. */
const collects = (c: CompiledGrant): boolean => c.commentReplies.length + c.changeRequestReplies.length > 0;

/** Compiled access as the worker stores it for one pod: a grant the broker reads, and the pod's proxy and CA. */
async function writeGrant(o: { compiled: CompiledGrant; subject: GrantSubject; stateDir: string }) {
  const orgId = randomUUID();
  const projectId = randomUUID();
  const subjectId = randomUUID();
  const proxyKey = newProxyKey();
  const ca = await createRunCa({ clock: { now: () => new Date() }, validForMs: 3_600_000 });
  const grant: Grant = {
    version: 1,
    orgId,
    projectId,
    subject: o.subject,
    subjectId,
    routes: o.compiled.routes,
    values: o.compiled.values,
    placeholders: o.compiled.placeholders,
    proxyKeySha256: hashProxyKey(proxyKey),
    // As the worker writes it when collecting is on: the broker keeps the ids of the comments the pod creates, and the
    // links of the change requests it opens.
    ...(collects(o.compiled) ? { collectKey: newCollectKey() } : {}),
    ...(o.compiled.commentReplies.length > 0 ? { commentReplies: o.compiled.commentReplies } : {}),
    ...(o.compiled.changeRequestReplies.length > 0 ? { changeRequestReplies: o.compiled.changeRequestReplies } : {}),
    ca,
    createdAt: new Date().toISOString(),
  };
  await new GrantWriter(new FileGrantBackend(join(o.stateDir, 'grants'), 'agentdesk-broker')).write(grant);
  const secret: Record<string, string> = {
    [BROKER_PROXY_URL_KEY]: `http://${grantSecretName(orgId, o.subject, subjectId)}:${proxyKey}@127.0.0.1:3128`,
    [BROKER_CA_KEY]: ca.certPem,
  };
  return { grant, secret, orgId, projectId, subjectId };
}

/** The `-e` pairs of a Job's env, as the kubelet would give them to the container. */
function dockerEnv(job: ReturnType<typeof buildRunJob>, secret: Record<string, string>, id: string): string[] {
  const args: string[] = [];
  for (const e of job.spec?.template.spec?.containers[0]?.env ?? []) {
    const key = e.valueFrom?.secretKeyRef?.key;
    // `$$` is the Job's escape for a literal `$`; the kubelet undoes it, so the gate does too.
    const value = key === undefined ? e.value?.replaceAll('$$', () => '$') : secret[key];
    if (value === undefined) throw new Error(`${id}: the Job reads ${e.name}, which the gate has no value for`);
    args.push('-e', `${e.name}=${value}`);
  }
  return args;
}

/** What the smoke script gives one pod: its env, its workspace token file and its run CA. */
async function writePod(dir: string, args: string[], secret: Record<string, string>): Promise<void> {
  await mkdir(dir, { recursive: true });
  await writeFile(join(dir, 'args'), args.map((a) => `${a}\0`).join(''));
  await writeFile(join(dir, 'token'), secret[WORKSPACE_TOKEN_KEY] ?? '');
  await writeFile(join(dir, 'ca.crt'), secret[BROKER_CA_KEY] ?? '');
}

/** `grant.json` holds the case's first grant, `grants.json` every one. */
async function writeCase(dir: string, meta: CaseMeta, grants: [Grant, ...Grant[]]): Promise<void> {
  await mkdir(dir, { recursive: true });
  await writeFile(join(dir, 'case.json'), JSON.stringify(meta));
  await writeFile(join(dir, 'grant.json'), JSON.stringify(grants[0]), { mode: 0o600 });
  await writeFile(join(dir, 'grants.json'), JSON.stringify(grants), { mode: 0o600 });
}

export async function buildCase(o: BuildCaseInput): Promise<BuiltCase> {
  const { gateCase } = o;
  const id = `${o.plugin}--${gateCase.name}`;
  const dir = join('cases', id);
  const out = join(o.stateDir, dir);
  await mkdir(out, { recursive: true });

  const parts = o.provider.create(deps(gateCase.config));
  const ctx = {
    connectionId: 'gate-connection',
    externalId: 'gate-account',
    config: gateCase.config,
    credential: gateCase.credential,
  };
  const { repoPath, ticketRef, boardPath } = gateCase.run;
  const run = { repoPath, ticketRef, boardPath };
  const workspaceToken = gateCase.credential.workspaceToken ?? gateCase.credential.token ?? '';
  const declared =
    o.kind === 'code'
      ? await parts.code?.podAccess?.(ctx, { run, workspaceToken })
      : await parts.board?.podAccess?.(ctx, { run });
  const access = parsePodAccess(declared);
  if (access === null) throw new Error(`${id}: the plugin declared no pod access`);
  const partKey: GrantPartKey = o.kind;
  const compiled = compileGrant({ parts: [{ partKey, access }], run });

  // The broker reads "created" replies for run grants only, so a case that declares them gets one.
  const subject: GrantSubject = collects(compiled) ? 'run' : 'setup-test';
  const stored = await writeGrant({ compiled, subject, stateDir: o.stateDir });

  const code = o.kind === 'code' ? parts.code : undefined;
  if (o.kind === 'code' && repoPath === null) throw new Error(`${id}: a code case needs a repository`);
  // A code case clones the address the plugin gives a run; a board case clones the gate's own public repository.
  const repoUrl =
    code && repoPath !== null
      ? await code.repoUrl(ctx, { repoPath })
      : `https://${GATE_REPO.host}/${GATE_REPO.path}.git`;
  const first = access.env[0];
  const named = first !== undefined && 'credentialId' in first ? first.credentialId : access.credentials[0]?.id;
  const credential = o.kind === 'code' ? named : undefined;
  const tokenPlaceholder =
    (credential === undefined ? undefined : compiled.placeholders[`${partKey}:${credential}`]) ?? newPlaceholder();
  const secret: Record<string, string> = {
    [REPO_URL_KEY]: repoUrl,
    [WORKSPACE_TOKEN_KEY]: tokenPlaceholder,
    ...stored.secret,
  };
  const commands: [string, GateCommand][] = [
    ...Object.entries(gateCase.commands),
    ...(gateCase.extra ?? []).map((c, i): [string, GateCommand] => [`extra-${i + 1}`, c]),
  ];
  const job = buildSetupTestJob({
    setupTestId: stored.subjectId,
    orgId: stored.orgId,
    projectId: stored.projectId,
    image: 'runner',
    checkoutRef: 'main',
    script: setupScript(commands),
    setupTimeoutSeconds: SETUP_SECONDS,
    botName: 'agentdesk',
    botEmail: 'agentdesk@example.test',
    gitUsername: code?.gitCredentialUsername() ?? GATE_REPO.username,
    gitHost: new URL(repoUrl).host,
    cliTokenEnvName: code?.cliTokenEnvName() ?? 'GATE_TOKEN',
    pod: POD,
    broker: {
      placeholderEnv: [...compiled.env, ...compiled.vars],
      hosts: grantHosts(compiled.routes),
      allowCidrs: ALLOW_CIDRS,
    },
  });

  const args = dockerEnv(job, secret, id);

  // A code case's CLI must also sign in from a run pod, on a start and on a resume.
  const read = o.kind === 'code' ? gateCase.commands.issue_read : undefined;
  const meta: CaseMeta = {
    id,
    plugin: o.plugin,
    caseName: gateCase.name,
    commands: [
      ...commands.map(([name]) => name),
      ...(read ? ['start', 'resume'].flatMap((p) => RUN_SHELLS.map((s) => `${p}_${s}`)) : []),
    ],
    expectedRefusals: gateCase.expectedRefusals ?? [],
  };
  // Only the gate hands the pod its collect key, so a command can ask the broker which comment ids it saw.
  if (stored.grant.collectKey !== undefined) args.push('-e', `GATE_COLLECT_KEY=${stored.grant.collectKey}`);
  // Only a run Job installs the plugin's tools; the gate fetched and checked them before the pod, which has no route out.
  const tools = code?.runnerTools ?? [];
  const toolsDir = ['-e', 'AGENTDESK_TOOLS_LOCAL_DIR=/tools'];
  if (tools.length > 0) args.push('-e', `AGENTDESK_RUNNER_TOOLS=${JSON.stringify(tools)}`, ...toolsDir);
  await writePod(out, args, secret);
  await writeCase(out, meta, [stored.grant]);
  if (!code || !read) return { id, phase: 'setup', dir };

  const shells: BuiltCase[] = [];
  for (const phase of PHASES) {
    const runJob = buildRunJob({
      runId: stored.subjectId,
      orgId: stored.orgId,
      projectId: stored.projectId,
      image: 'runner',
      prompt: 'gate',
      checkoutRef: 'main',
      credentialEnvKeys: [],
      gitUsername: code.gitCredentialUsername(),
      gitHost: new URL(repoUrl).host,
      cliTokenEnvName: code.cliTokenEnvName(),
      runnerTools: tools,
      maxTurns: null,
      agentEnv: [],
      deadlineSeconds: SETUP_SECONDS,
      resume: phase === 'resume',
      botName: 'agentdesk',
      botEmail: 'agentdesk@example.test',
      author: { name: AUTHORIZED_BY, email: `${AUTHORIZED_BY}@example.test`, authorizedBy: AUTHORIZED_BY },
      setupTimeoutSeconds: SETUP_SECONDS,
      setupScript: null,
      pod: POD,
      broker: {
        placeholderEnv: [...compiled.env, ...compiled.vars],
        hosts: grantHosts(compiled.routes),
        allowCidrs: ALLOW_CIDRS,
      },
    });
    const podDir = join(dir, `shell-${phase}`);
    const podOut = join(o.stateDir, podDir);
    await writePod(podOut, [...dockerEnv(runJob, secret, id), ...(tools.length > 0 ? toolsDir : [])], secret);
    await writeFile(join(podOut, 'read.sh'), `${read.run}\n`);
    await writeFile(join(podOut, 'expect'), read.expect);
    shells.push({ id, phase: `shell-${phase}`, dir: podDir });
  }
  return { id, phase: 'setup', dir, shells };
}

export interface BuildAgentCaseInput {
  plugin: string;
  gateCase: AgentGateCase;
  pkg: AgentPackage;
  stateDir: string;
}

const PHASES = ['start', 'resume'] as const;

/** An agent case: the run Job that starts a session and the one that resumes it, each as the worker would build it. */
export async function buildAgentCase(o: BuildAgentCaseInput): Promise<BuiltCase[]> {
  const { gateCase } = o;
  const id = `${o.plugin}--${gateCase.name}`;
  const runtime = o.pkg.create(deps(gateCase.config));
  const type = gateCase.method as AgentCredentialType;
  const baseUrl = gateCase.run.baseUrl ?? null;
  const credential = { type, value: gateCase.credential.value ?? '' };
  const access = parsePodAccess(runtime.podAccess?.({ credential, baseUrl }) ?? null);
  if (access === null) throw new Error(`${id}: the agent declared no pod access`);
  const envKey = runtime.credentialEnv(type);
  const noRepo = { repoPath: null, ticketRef: null, boardPath: null };
  const { commands } = gateCase;
  const { sign_in_and_turn: signIn, tool_call: toolCall, resume_turn: resumeTurn, plugin_install } = commands;

  const built: BuiltCase[] = [];
  const grants: Grant[] = [];
  for (const phase of PHASES) {
    // A resumed pod gets a new grant: new placeholders, proxy key and CA, on the same volume.
    const compiled = compileGrant({ parts: [{ partKey: 'agent', access }], run: noRepo });
    const stored = await writeGrant({ compiled, subject: 'run', stateDir: o.stateDir });
    grants.push(stored.grant);
    // A credential reaches the pod as the agent's variable holding a placeholder, or as a filled template (a sign-in
    // file). Both go in the run Secret.
    const keyed = envKey === null ? undefined : compiled.env.find((e) => e.name === envKey);
    if (envKey !== null && keyed === undefined) {
      throw new Error(`${id}: the pod access names another variable than ${envKey}`);
    }
    const credentialEnv = [...(keyed ? [keyed] : []), ...compiled.secretEnv];
    if (credentialEnv.length === 0) throw new Error(`${id}: nothing carries the credential into the pod`);
    const secret: Record<string, string> = {
      [REPO_URL_KEY]: `https://${GATE_REPO.host}/${GATE_REPO.path}.git`,
      [WORKSPACE_TOKEN_KEY]: newPlaceholder(),
      ...Object.fromEntries(credentialEnv.map((e) => [e.name, e.value])),
      ...stored.secret,
    };
    const input: RunJobInput = {
      runId: stored.subjectId,
      orgId: stored.orgId,
      projectId: stored.projectId,
      image: 'runner',
      prompt: signIn.run,
      checkoutRef: 'main',
      credentialEnvKeys: credentialEnv.map((e) => e.name),
      gitUsername: GATE_REPO.username,
      gitHost: GATE_REPO.host,
      cliTokenEnvName: 'GATE_TOKEN',
      // As the worker does for a run whose comment ids are not collected: an agent case has no code host to collect.
      commentCommands: REFUSAL_PROBE.commands,
      // And for one whose change request links are not collected.
      changeRequestCommands: REFUSAL_PROBE.changeRequestCommands,
      reportCreatedChangeRequests: true,
      maxTurns: null,
      agentEnv: [
        ...(compiled.env.length > 0
          ? [{ name: 'AGENTDESK_CREDENTIAL_ENV', value: compiled.env.map((e) => e.name).join(',') }]
          : []),
        // A sign-in file is written again only when its version changes.
        ...(compiled.secretEnv.length > 0 ? [{ name: 'AGENT_CREDENTIAL_VERSION', value: 'gate-1' }] : []),
        ...runtime.launchEnv({ model: gateCase.run.model ?? '', baseUrl, effort: null, credentialType: type }),
      ],
      deadlineSeconds: SETUP_SECONDS,
      resume: phase === 'resume',
      ...(phase === 'resume' ? { resumeNote: resumeTurn.run } : {}),
      botName: 'agentdesk',
      botEmail: 'agentdesk@example.test',
      author: { name: AUTHORIZED_BY, email: `${AUTHORIZED_BY}@example.test`, authorizedBy: AUTHORIZED_BY },
      setupTimeoutSeconds: SETUP_SECONDS,
      setupScript: null,
      pod: POD,
      broker: {
        placeholderEnv: [...compiled.env.filter((e) => e.name !== envKey), ...compiled.vars],
        hosts: grantHosts(compiled.routes),
        allowCidrs: ALLOW_CIDRS,
      },
    };
    const args = dockerEnv(buildRunJob(input), secret, id);
    // The endpoint guard's own test seam: fake custom hosts resolve to loopback, which it rightly refuses.
    args.push('-e', `AGENTDESK_GUARD_RESOLVE=${JSON.stringify({ '*': ['93.184.216.34'] })}`);
    const dir = join('cases', id, phase);
    await writePod(join(o.stateDir, dir), args, secret);
    built.push({ id, phase, dir });
  }

  const evidence: NonNullable<CaseMeta['evidence']> = {
    sign_in_and_turn: { where: 'start', text: signIn.expect },
    tool_call: { where: 'requests', text: toolCall.expect },
    resume_turn: { where: 'resume', text: resumeTurn.expect },
    ...(plugin_install ? { plugin_install: { where: 'start' as const, text: plugin_install.expect } } : {}),
    // A refused call shows in what the CLI sends the model next: the hook's reason, and no file.
    ...(commands.refused_call
      ? { refused_call: { where: 'requests' as const, text: commands.refused_call.expect } }
      : {}),
    ...(commands.refused_call_not_run
      ? { refused_call_not_run: { where: 'requests' as const, text: commands.refused_call_not_run.expect } }
      : {}),
    ...(commands.visible_comment_call
      ? { visible_comment_call: { where: 'requests' as const, text: commands.visible_comment_call.expect } }
      : {}),
    ...(commands.refused_create
      ? { refused_create: { where: 'requests' as const, text: commands.refused_create.expect } }
      : {}),
    ...(commands.refused_create_not_run
      ? { refused_create_not_run: { where: 'requests' as const, text: commands.refused_create_not_run.expect } }
      : {}),
    // The hook's report goes to the pod's log, not to the model.
    ...(commands.reported_create
      ? { reported_create: { where: 'start' as const, text: commands.reported_create.expect } }
      : {}),
    // The broker answers a refresh itself, so its own log is the proof.
    ...(commands.refresh_answered ? { refresh_answered: { where: 'answered' as const, text: '' } } : {}),
  };
  const [first, ...rest] = grants;
  if (first === undefined) throw new Error(`${id}: no phase was built`);
  const meta: CaseMeta = {
    id,
    plugin: o.plugin,
    caseName: gateCase.name,
    commands: Object.keys(evidence),
    expectedRefusals: gateCase.expectedRefusals ?? [],
    evidence,
  };
  await writeCase(join(o.stateDir, 'cases', id), meta, [first, ...rest]);
  return built;
}

export interface BuildEmptyAgentCaseInput {
  plugin: string;
  gateCase: EmptyGateCase;
  pkg: AgentPackage;
  stateDir: string;
}

const CREDENTIAL_TYPES: AgentCredentialType[] = ['api_key', 'oauth_token', 'auth_json'];

/**
 * An agent with no credential: the worker compiles no agent part, so there is no pod to run. What can go wrong is the
 * agent's own launch env naming a credential variable, or the config that reads one.
 */
export async function buildEmptyAgentCase(o: BuildEmptyAgentCaseInput): Promise<BuiltCase> {
  const { gateCase } = o;
  const id = `${o.plugin}--${gateCase.name}`;
  const runtime = o.pkg.create(deps(gateCase.config));
  const env = runtime.launchEnv({
    model: gateCase.run.model ?? '',
    baseUrl: gateCase.run.baseUrl ?? null,
    effort: null,
    credentialType: null,
  });
  const keys = CREDENTIAL_TYPES.map((type) => runtime.credentialEnv(type)).filter((k) => k !== null);
  const named = env.find((e) => keys.some((k) => e.name === k || e.value.includes(k)));
  if (named) throw new Error(`${id}: with no credential the pod env names one in ${named.name}`);

  const compiled = compileGrant({ parts: [], run: { repoPath: null, ticketRef: null, boardPath: null } });
  const stored = await writeGrant({ compiled, subject: 'run', stateDir: o.stateDir });
  const dir = join('cases', id);
  const out = join(o.stateDir, dir);
  const args = env.flatMap((e) => ['-e', `${e.name}=${e.value}`]);
  await writePod(out, args, stored.secret);
  await writeCase(
    out,
    { id, plugin: o.plugin, caseName: gateCase.name, commands: [], expectedRefusals: [], evidence: {} },
    [stored.grant],
  );
  return { id, phase: 'none', dir };
}
