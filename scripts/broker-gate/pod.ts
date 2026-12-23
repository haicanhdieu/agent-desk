/**
 * One gate case as the worker would start it: the grant compiled from the plugin's own `podAccess`, and the pod's env
 * taken from the real Job spec, so the gate cannot drift from a run pod (ADR 0107).
 */
import { randomUUID } from 'node:crypto';
import { mkdir, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import type { ProviderPackage, PluginDeps } from '../../packages/plugin-sdk/src/plugins';
import { parsePodAccess } from '../../packages/core/src/providers/host';
import { createRunCa } from '../../packages/core/src/broker/ca';
import {
  compileGrant,
  grantSecretName,
  hashProxyKey,
  newPlaceholder,
  newProxyKey,
  type Grant,
  type GrantPartKey,
} from '../../packages/core/src/broker/grant';
import { FileGrantBackend, GrantWriter } from '../../packages/core/src/broker/grant-store';
import {
  BROKER_CA_KEY,
  BROKER_PROXY_URL_KEY,
  REPO_URL_KEY,
  WORKSPACE_TOKEN_KEY,
  buildSetupTestJob,
} from '../../packages/core/src/kube/job-spec';
import type { GateCase, GateCommand, GateGitRepo } from '../../packages/plugin-sdk/src/testkit/broker-gate';

/** The repository the gate adds for a board case's pod to clone: public, on no plugin's host. */
export const GATE_REPO: GateGitRepo = {
  host: 'code.gate.test',
  path: 'gate/board',
  credentialKey: null,
  username: 'gate',
};

const AUTHORIZED_BY = 'gate-user';

/** Longest one command may run, and the whole setup script. */
const COMMAND_SECONDS = 60;
const SETUP_SECONDS = 600;

export interface BuiltCase {
  id: string;
  phase: 'setup';
  /** Relative to the state dir. */
  dir: string;
}

export interface CaseMeta {
  id: string;
  plugin: string;
  caseName: string;
  commands: string[];
  expectedRefusals: { method: string; path: string }[];
}

export interface BuildCaseInput {
  plugin: string;
  kind: 'code' | 'board';
  gateCase: GateCase<string>;
  provider: ProviderPackage;
  stateDir: string;
}

const base64 = (text: string): string => Buffer.from(text).toString('base64');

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

  const orgId = randomUUID();
  const projectId = randomUUID();
  const setupTestId = randomUUID();
  const proxyKey = newProxyKey();
  const ca = await createRunCa({ clock: { now: () => new Date() }, validForMs: 3_600_000 });
  const grant: Grant = {
    version: 1,
    orgId,
    projectId,
    subject: 'setup-test',
    subjectId: setupTestId,
    routes: compiled.routes,
    values: compiled.values,
    placeholders: compiled.placeholders,
    proxyKeySha256: hashProxyKey(proxyKey),
    ca,
    createdAt: new Date().toISOString(),
  };
  await new GrantWriter(new FileGrantBackend(join(o.stateDir, 'grants'), 'agentdesk-broker')).write(grant);

  const code = o.kind === 'code' ? parts.code : undefined;
  if (o.kind === 'code' && repoPath === null) throw new Error(`${id}: a code case needs a repository`);
  // A code case clones the address the plugin gives a run; a board case clones the gate's own public repository.
  const repoUrl =
    code && repoPath !== null
      ? await code.repoUrl(ctx, { repoPath })
      : `https://${GATE_REPO.host}/${GATE_REPO.path}.git`;
  const credential = o.kind === 'code' ? (access.env[0]?.credentialId ?? access.credentials[0]?.id) : undefined;
  const tokenPlaceholder =
    (credential === undefined ? undefined : compiled.placeholders[`${partKey}:${credential}`]) ?? newPlaceholder();
  const secret: Record<string, string> = {
    [REPO_URL_KEY]: repoUrl,
    [WORKSPACE_TOKEN_KEY]: tokenPlaceholder,
    [BROKER_PROXY_URL_KEY]: `http://${grantSecretName(orgId, 'setup-test', setupTestId)}:${proxyKey}@127.0.0.1:3128`,
    [BROKER_CA_KEY]: ca.certPem,
  };
  const commands: [string, GateCommand][] = [
    ...Object.entries(gateCase.commands),
    ...(gateCase.extra ?? []).map((c, i): [string, GateCommand] => [`extra-${i + 1}`, c]),
  ];
  const job = buildSetupTestJob({
    setupTestId,
    orgId,
    projectId,
    image: 'runner',
    checkoutRef: 'main',
    script: setupScript(commands),
    pluginMarketplaces: {},
    setupTimeoutSeconds: SETUP_SECONDS,
    botName: 'agentdesk',
    botEmail: 'agentdesk@example.test',
    gitUsername: code?.gitCredentialUsername() ?? GATE_REPO.username,
    gitHost: new URL(repoUrl).host,
    cliTokenEnvName: code?.cliTokenEnvName() ?? 'GATE_TOKEN',
    pod: {
      cpuRequest: '1',
      cpuLimit: '2',
      memoryRequest: '1Gi',
      memoryLimit: '4Gi',
      ephemeralStorageLimit: '4Gi',
      workspaceSizeLimit: '1Gi',
    },
    broker: { placeholderEnv: [...compiled.env, ...compiled.vars] },
  });

  const args: string[] = [];
  for (const e of job.spec?.template.spec?.containers[0]?.env ?? []) {
    const key = e.valueFrom?.secretKeyRef?.key;
    // `$$` is the Job's escape for a literal `$`; the kubelet undoes it, so the gate does too.
    const value = key === undefined ? e.value?.replaceAll('$$', () => '$') : secret[key];
    if (value === undefined) throw new Error(`${id}: the Job reads ${e.name}, which the gate has no value for`);
    args.push('-e', `${e.name}=${value}`);
  }

  const meta: CaseMeta = {
    id,
    plugin: o.plugin,
    caseName: gateCase.name,
    commands: commands.map(([name]) => name),
    expectedRefusals: gateCase.expectedRefusals ?? [],
  };
  // A run pod names who authorized it; a setup test does not, and the `gh` wrapper needs it for its "Authorized by" line.
  if (o.kind === 'code') args.push('-e', `RUN_AUTHORIZED_BY=${AUTHORIZED_BY}`);
  // Only a run Job installs the plugin's tools; the gate fetched and checked them before the pod, which has no route out.
  if (code && code.runnerTools.length > 0) {
    args.push(
      '-e',
      `AGENTDESK_RUNNER_TOOLS=${JSON.stringify(code.runnerTools)}`,
      '-e',
      'AGENTDESK_TOOLS_LOCAL_DIR=/tools',
    );
  }
  await writeFile(join(out, 'args'), args.map((a) => `${a}\0`).join(''));
  await writeFile(join(out, 'token'), tokenPlaceholder);
  await writeFile(join(out, 'ca.crt'), ca.certPem);
  await writeFile(join(out, 'case.json'), JSON.stringify(meta));
  await writeFile(join(out, 'grant.json'), JSON.stringify(grant), { mode: 0o600 });
  return { id, phase: 'setup', dir };
}
