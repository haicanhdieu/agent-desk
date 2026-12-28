import { REFUSAL_PROBE } from '../packages/plugin-sdk/src/testkit/broker-gate';
import { spawnSync } from 'node:child_process';
import { mkdtemp, readFile, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { beforeAll, describe, expect, it } from 'vitest';
import { Resolver } from 'node:dns/promises';
import { get as httpsGet } from 'node:https';
import { PACKAGE_MANAGER_SITES } from '../packages/contracts/src';
import { NetworkPolicySchema } from '../packages/core/src/gateway/policy';
import { checkCase, type CaseEvidence, type Recorded } from './broker-gate/check';
import { createGateCa, SINK_ADDRESS, startHosts, startSink } from './broker-gate/hosts';
import { matchCommentReply, readCommentId } from '../packages/core/src/broker/comment-replies';
import { grantHosts, type Grant } from '../packages/core/src/broker/grant';
import { claudeAgent } from '../plugins/claude-agent/src/index';
import { codexAgent } from '../plugins/codex-agent/src/index';
import { opencodeAgent } from '../plugins/opencode-agent/src/index';
import github from '../plugins/github-scm/gate/spec';
import { githubProvider } from '../plugins/github-scm/src/index';
import gitlab from '../plugins/gitlab-scm/gate/spec';
import { gitlabProvider } from '../plugins/gitlab-scm/src/index';
import spec from '../plugins/trello-tracker/gate/spec';
import { trelloProvider } from '../plugins/trello-tracker/src/index';
import {
  ESCAPE_ATTEMPTS,
  ESCAPE_SCRIPT,
  OTHER_PROFILE_ATTEMPTS,
  buildAgentCase,
  buildCase,
  buildEmptyAgentCase,
  buildLockedCase,
  type BuiltCase,
  type CaseMeta,
} from './broker-gate/pod';

let state: string;
let built: BuiltCase;

beforeAll(async () => {
  state = await mkdtemp(join(tmpdir(), 'gate-pod-'));
  const gateCase = spec.cases[0];
  if (gateCase === undefined) throw new Error('the Trello spec has no case');
  built = await buildCase({
    plugin: 'trello-tracker',
    kind: 'board',
    gateCase,
    provider: trelloProvider,
    stateDir: state,
  });
});

const file = (name: string) => readFile(join(state, built.dir, name), 'utf8');
/** The pod's env, from the NUL-separated `docker run` arguments. */
async function podEnv(): Promise<Record<string, string>> {
  const args = (await file('args')).split('\0').filter((a) => a !== '');
  return Object.fromEntries(
    args.flatMap((a, i) => {
      if (args[i - 1] !== '-e') return [];
      const at = a.indexOf('=');
      return [[a.slice(0, at), a.slice(at + 1)]];
    }),
  );
}

describe('broker gate pod', () => {
  it('names the case and its phase', () => {
    expect(built).toEqual({ id: 'trello-tracker--key', phase: 'setup', dir: 'cases/trello-tracker--key' });
  });

  it('gives the pod the setup-test Job env with placeholders and no real value', async () => {
    const env = await podEnv();
    expect(env.RUN_MODE).toBe('setup_test');
    expect(env.HTTPS_PROXY).toMatch(/^http:\/\/org-[0-9a-f-]+-grant-setup-[0-9a-f-]+:[^@]+@127\.0\.0\.1:3128$/);
    expect(env.TRELLO_API_KEY).toMatch(/agentdesk-placeholder-[0-9a-f]{32}$/);
    expect(env.REPO_CLONE_URL).toBe('https://code.gate.test/gate/board.git');
    const everything = await file('args');
    for (const value of Object.values(spec.cases[0]?.credential ?? {})) expect(everything).not.toContain(value);
  });

  it("gives the pod the grant's hosts and loopback as an opened range", async () => {
    const env = await podEnv();
    const grant = JSON.parse(await file('grant.json')) as Grant;
    expect(env.AGENTDESK_BROKER_HOSTS).toBe(grantHosts(grant.routes).join(','));
    expect(env.AGENTDESK_BROKER_HOSTS).not.toContain('code.gate.test');
    expect(env.AGENTDESK_EGRESS_ALLOW_CIDRS).toBe('127.0.0.0/8,::1/128');
  });

  it('runs every command of the case in the setup script, unchanged by the Job escaping', async () => {
    const script = (await podEnv()).SETUP_SCRIPT ?? '';
    // `$$` is the Job's escape for `$`: the pod must see the script as written.
    expect(script).not.toContain('$$(');
    for (const name of Object.keys(spec.cases[0]?.commands ?? {})) expect(script).toContain(`gate_run ${name} `);
    expect(script).toContain('gate_run extra-1 ');
  });

  it.each(['github-scm', 'gitlab-scm'] as const)(
    '%s: a code case also starts and resumes a run pod that reads signed in, with no RUN_AUTHORIZED_BY',
    async (plugin) => {
      const [gate, provider] = plugin === 'github-scm' ? [github, githubProvider] : [gitlab, gitlabProvider];
      const gateCase = gate.cases[0];
      if (gateCase === undefined) throw new Error('the spec has no case');
      const code = await buildCase({ plugin, kind: 'code', gateCase, provider, stateDir: state });
      expect(code.shells?.map((p) => [p.id, p.phase])).toEqual([
        [code.id, 'shell-start'],
        [code.id, 'shell-resume'],
      ]);
      const read = (dir: string, name: string) => readFile(join(state, dir, name), 'utf8');
      const meta = JSON.parse(await read(join('cases', code.id), 'case.json')) as CaseMeta;
      expect(meta.commands).toEqual(
        expect.arrayContaining(['start_agent_read', 'start_shell_read', 'resume_agent_read', 'resume_shell_read']),
      );
      expect(await read(code.dir, 'args')).not.toContain('RUN_AUTHORIZED_BY');
      for (const pod of code.shells ?? []) {
        const args = (await read(pod.dir, 'args')).split('\0');
        expect(args.join('\n')).not.toContain('RUN_AUTHORIZED_BY');
        expect(args.includes('RUN_MODE=resume')).toBe(pod.phase === 'shell-resume');
        expect(args.some((v) => v.startsWith('HTTPS_PROXY='))).toBe(true);
        // Only GitLab installs a tool at pod start (glab); gh is in the image.
        expect(args.includes('AGENTDESK_TOOLS_LOCAL_DIR=/tools')).toBe(plugin === 'gitlab-scm');
        expect(await read(pod.dir, 'token')).toContain('agentdesk-placeholder-');
        expect(await read(pod.dir, 'ca.crt')).toContain('BEGIN CERTIFICATE');
        expect(await read(pod.dir, 'read.sh')).toBe(`${gateCase.commands.issue_read?.run}\n`);
        expect(await read(pod.dir, 'expect')).toBe(gateCase.commands.issue_read?.expect);
      }
    },
  );

  it('gives a board case no run pod', () => {
    expect(built.shells).toBeUndefined();
  });

  // A self-hosted instance under a path prefix, with a tool the plugin installs at pod start.
  it('clones the address the plugin gives and installs the tools it declares', async () => {
    const commands = github.cases[0]?.commands;
    if (commands === undefined) throw new Error('the GitHub spec has no case');
    const code = await buildCase({
      plugin: 'gitlab-scm',
      kind: 'code',
      gateCase: {
        name: 'prefixed',
        method: 'pat',
        credential: { token: 'glpat-invented0gate000000' },
        config: { GITLAB_BASE_URL: 'https://git.example.test/gl' },
        run: { repoPath: 'acme/tools', ticketRef: '1', boardPath: null },
        commands,
      },
      provider: gitlabProvider,
      stateDir: state,
    });
    const args = (await readFile(join(state, code.dir, 'args'), 'utf8')).split('\0');
    expect(args).toContain('REPO_CLONE_URL=https://git.example.test/gl/acme/tools.git');
    expect(args).toContain('AGENTDESK_TOOLS_LOCAL_DIR=/tools');
    expect(args.find((a) => a.startsWith('AGENTDESK_RUNNER_TOOLS='))).toContain('"name":"glab"');
  });

  it('builds an agent case as a run Job that starts and one that resumes, each with its own placeholders', async () => {
    const value = 'sk-ant-api03-invented0gate000000000000000';
    const command = { run: 'do it', expect: 'agentdesk: state done declared' };
    const [start, resume] = await buildAgentCase({
      plugin: 'claude-agent',
      gateCase: {
        name: 'api_key',
        method: 'api_key',
        credential: { value },
        config: {},
        run: { repoPath: null, ticketRef: null, boardPath: null },
        commands: { sign_in_and_turn: command, tool_call: command, resume_turn: command },
      },
      pkg: claudeAgent,
      stateDir: state,
    });
    expect([start?.phase, resume?.phase]).toEqual(['start', 'resume']);
    const env = async (dir: string) => (await readFile(join(state, dir, 'args'), 'utf8')).split('\0');
    const first = await env(start?.dir ?? '');
    const second = await env(resume?.dir ?? '');
    expect(first).toContain('PROMPT=do it');
    expect(second).toContain('RUN_MODE=resume');
    expect(second.some((a) => a.startsWith('PROMPT='))).toBe(false);
    const key = (args: string[]) => args.find((a) => a.startsWith('ANTHROPIC_API_KEY=')) ?? '';
    expect(key(first)).toMatch(/^ANTHROPIC_API_KEY=sk-ant-api03-agentdesk-placeholder-/);
    expect(key(second)).not.toBe(key(first));
    expect([...first, ...second].join(' ')).not.toContain(value);
    expect(first).toContain('AGENTDESK_CREDENTIAL_ENV=ANTHROPIC_API_KEY');
    expect(first).toContain('AGENTDESK_GUARD_RESOLVE={"*":["93.184.216.34"]}');
  });

  it('proves a refused tool call by what the model is sent next', async () => {
    const step = { run: 'do it', expect: 'done' };
    await buildAgentCase({
      plugin: 'claude-agent',
      gateCase: {
        name: 'refusal',
        method: 'api_key',
        credential: { value: 'sk-ant-api03-invented0gate000000000000000' },
        config: {},
        run: { repoPath: null, ticketRef: null, boardPath: null },
        commands: {
          sign_in_and_turn: step,
          tool_call: step,
          resume_turn: step,
          refused_call: { run: 'touch /tmp/x', expect: 'not allowed here' },
          refused_call_not_run: { run: 'ls /tmp/x', expect: 'gate-file=none' },
          visible_comment_call: { run: 'ls /tmp/y', expect: 'comment-ran' },
          refused_create: { run: 'gh pr create', expect: 'create not allowed here' },
          refused_create_not_run: { run: 'ls /tmp/z', expect: 'gate-creates=none' },
          reported_create: { run: 'gh pr create', expect: 'change-request-created abc' },
        },
      },
      pkg: claudeAgent,
      stateDir: state,
    });
    const meta = JSON.parse(
      await readFile(join(state, 'cases', 'claude-agent--refusal', 'case.json'), 'utf8'),
    ) as CaseMeta;
    expect(meta.evidence?.refused_call).toEqual({ where: 'requests', text: 'not allowed here' });
    expect(meta.evidence?.refused_call_not_run).toEqual({ where: 'requests', text: 'gate-file=none' });
    expect(meta.evidence?.visible_comment_call).toEqual({ where: 'requests', text: 'comment-ran' });
    expect(meta.evidence?.refused_create).toEqual({ where: 'requests', text: 'create not allowed here' });
    expect(meta.evidence?.refused_create_not_run).toEqual({ where: 'requests', text: 'gate-creates=none' });
    // The report is a line of the pod's own log, not something the model is sent.
    expect(meta.evidence?.reported_create).toEqual({ where: 'start', text: 'change-request-created abc' });
    expect(meta.commands).toEqual(expect.arrayContaining(['refused_call', 'refused_call_not_run']));
    // The pod refuses by the rules the Job sets, on a resume too.
    for (const phase of ['start', 'resume']) {
      const args = await readFile(join(state, 'cases', 'claude-agent--refusal', phase, 'args'), 'utf8');
      expect(args).toContain(`AGENTDESK_COMMENT_COMMANDS=${JSON.stringify(REFUSAL_PROBE.commands)}`);
      expect(args).toContain(
        `AGENTDESK_CHANGE_REQUEST_COMMANDS=${JSON.stringify(REFUSAL_PROBE.changeRequestCommands)}`,
      );
      expect(args).toContain('AGENTDESK_CHANGE_REQUEST_CREATES=1');
    }
  });

  it('keeps both grants of an agent case', async () => {
    const command = { run: 'do it', expect: 'done' };
    const phases = await buildAgentCase({
      plugin: 'claude-agent',
      gateCase: {
        name: 'two_grants',
        method: 'api_key',
        credential: { value: 'sk-ant-api03-invented0gate000000000000000' },
        config: {},
        run: { repoPath: null, ticketRef: null, boardPath: null },
        commands: { sign_in_and_turn: command, tool_call: command, resume_turn: command },
      },
      pkg: claudeAgent,
      stateDir: state,
    });
    const dir = join(state, 'cases', 'claude-agent--two_grants');
    const read = async (name: string): Promise<unknown> => JSON.parse(await readFile(join(dir, name), 'utf8'));
    const grants = (await read('grants.json')) as Grant[];
    expect(grants).toHaveLength(2);
    expect(grants[0]?.subjectId).not.toBe(grants[1]?.subjectId);
    expect(grants[0]).toEqual(await read('grant.json'));
    for (const phase of phases) {
      const args = (await readFile(join(state, phase.dir, 'args'), 'utf8')).split('\0');
      expect(args).toContain('AGENTDESK_BROKER_HOSTS=api.anthropic.com:443');
    }
  });

  const none = {
    name: 'none',
    method: 'none' as const,
    config: {},
    run: { repoPath: null, ticketRef: null, boardPath: null },
  };

  it('gives a sign-in file case the filled file in the run Secret, and proves its refresh by the answer route', async () => {
    const value = JSON.stringify({ tokens: { access_token: 'stored-access', refresh_token: 'stored-refresh' } });
    const step = { run: 'x', expect: 'y' };
    const gateCase = {
      name: 'auth_json',
      method: 'auth_json',
      credential: { value },
      config: {},
      run: { repoPath: null, ticketRef: null, boardPath: null },
      commands: { sign_in_and_turn: step, tool_call: step, resume_turn: step, refresh_answered: step },
    };
    const built = await buildAgentCase({ plugin: 'codex-agent', gateCase, pkg: codexAgent, stateDir: state });
    const read = (name: string) => readFile(join(state, built[0]!.dir, name), 'utf8');
    const args = (await read('args')).split('\0');
    const file = args.find((a) => a.startsWith('AGENT_CREDENTIAL_FILE='))!;
    expect(file).toContain('agentdesk-placeholder-');
    expect(args.join()).not.toMatch(/stored-access|stored-refresh/);
    expect(args.some((a) => a.startsWith('AGENT_CREDENTIAL_VERSION='))).toBe(true);
    const meta = JSON.parse(await readFile(join(state, 'cases', built[0]!.id, 'case.json'), 'utf8')) as CaseMeta;
    expect(meta.evidence?.refresh_answered).toEqual({ where: 'answered', text: '' });
  });

  it('gives an agent with no credential an empty grant and a pod with no key', async () => {
    const built = await buildEmptyAgentCase({
      plugin: 'opencode-agent',
      gateCase: none,
      pkg: opencodeAgent,
      stateDir: state,
    });
    expect(built.phase).toBe('none');
    const read = (name: string) => readFile(join(state, built.dir, name), 'utf8');
    expect(await read('args')).not.toMatch(/AGENTDESK_LLM_API_KEY|AGENTDESK_CREDENTIAL_ENV|OPENCODE_CONFIG_CONTENT/);
    expect(JSON.parse(await read('grant.json'))).toMatchObject({ routes: [], values: {}, placeholders: {} });
  });

  it('refuses an agent that names a key variable in a pod that has no credential', async () => {
    const leaky: typeof opencodeAgent = {
      ...opencodeAgent,
      create: (d) => ({
        ...opencodeAgent.create(d),
        launchEnv: () => [{ name: 'AGENTDESK_LLM_API_KEY', value: 'x' }],
      }),
    };
    const input = { plugin: 'leaky', gateCase: none, pkg: leaky, stateDir: state };
    await expect(buildEmptyAgentCase(input)).rejects.toThrow('AGENTDESK_LLM_API_KEY');
  });

  it('writes the token file, the run CA and the grant for the checker', async () => {
    expect(await file('token')).toContain('agentdesk-placeholder-');
    expect(await file('ca.crt')).toContain('BEGIN CERTIFICATE');
    const meta: unknown = JSON.parse(await file('case.json'));
    expect(meta).toMatchObject({ plugin: 'trello-tracker', caseName: 'key' });
  });

  /** Builds the first case of a code plugin and reads its grant and pod env back. */
  async function codeCase(plugin: 'github-scm' | 'gitlab-scm') {
    const [gate, provider] = plugin === 'github-scm' ? [github, githubProvider] : [gitlab, gitlabProvider];
    const gateCase = gate.cases[0];
    if (gateCase === undefined) throw new Error('the spec has no case');
    const code = await buildCase({ plugin, kind: 'code', gateCase, provider, stateDir: state });
    const grant = JSON.parse(await readFile(join(state, code.dir, 'grant.json'), 'utf8')) as Grant;
    const args = (await readFile(join(state, code.dir, 'args'), 'utf8')).split('\0');
    return { gate, gateCase, grant, args };
  }

  it('gives a code case a collect key and the reply rules, so the broker keeps the comment ids it sees', async () => {
    const { grant, args } = await codeCase('github-scm');
    // The broker reads replies for run grants only.
    expect(grant.subject).toBe('run');
    expect(grant.commentReplies?.map((r) => r.path)).toContain('/graphql');
    expect(grant.changeRequestReplies?.map((r) => r.path)).toContain('/graphql');
    expect(grant.collectKey).toBeDefined();
    expect(args).toContain(`GATE_COLLECT_KEY=${grant.collectKey}`);
    expect(args.find((a) => a.startsWith('HTTPS_PROXY='))).not.toContain('-grant-setup-');
  });

  it('gives a code case with only change request reply rules a collect key and a run grant, as the worker does', async () => {
    const gateCase = github.cases[0];
    if (gateCase === undefined) throw new Error('the spec has no case');
    const provider: typeof githubProvider = {
      ...githubProvider,
      create: (d) => {
        const parts = githubProvider.create(d);
        const podAccess = parts.code?.podAccess;
        if (!parts.code || !podAccess) throw new Error('the plugin has no pod access');
        const only: typeof podAccess = async (ctx, i) => {
          const access = await podAccess(ctx, i);
          return access && { ...access, commentReplies: [] };
        };
        return { ...parts, code: { ...parts.code, podAccess: only } };
      },
    };
    const code = await buildCase({ plugin: 'github-scm', kind: 'code', gateCase, provider, stateDir: state });
    const grant = JSON.parse(await readFile(join(state, code.dir, 'grant.json'), 'utf8')) as Grant;
    expect(grant.subject).toBe('run');
    expect(grant.collectKey).toBeDefined();
    expect(grant.changeRequestReplies?.map((r) => r.path)).toContain('/graphql');
    expect(grant).not.toHaveProperty('commentReplies');
  });

  it.each(['github-scm', 'gitlab-scm'] as const)(
    "%s: the comment commands hide the CLI output and expect the id from the gate's broker",
    async (plugin) => {
      const { gateCase } = await codeCase(plugin);
      for (const [command, id] of [
        [gateCase.commands.issue_comment, '"98"'],
        [gateCase.commands.change_comment, '"99"'],
      ] as const) {
        expect(command.run).toMatch(/ >\/dev\/null && .*\/comment-ids$/);
        expect(command.expect).toBe(id);
      }
    },
  );

  /** What the setup script sees of one change command when the CLI prints `printed`. */
  async function changeOutput(run: string, cli: string, printed: string): Promise<string> {
    const bin = await mkdtemp(join(tmpdir(), 'gate-cli-'));
    await writeFile(join(bin, cli), `#!/bin/sh\nprintf '%s\\n' '${printed}'\n`, { mode: 0o755 });
    const env = { PATH: `${bin}:${process.env.PATH ?? ''}` };
    return spawnSync('bash', ['-c', run], { encoding: 'utf8', env }).stdout;
  }

  it.each([
    ['github-scm', 'gh', 'https://github.com/acme/widgets/pull/1'],
    ['gitlab-scm', 'glab', ' https://git.example.test/gl/acme/site/-/merge_requests/1'],
  ] as const)(
    '%s: a created or edited change request passes only when its link is a line of the output',
    async (plugin, cli, link) => {
      const { gateCase } = await codeCase(plugin);
      for (const command of [gateCase.commands.change_create, gateCase.commands.change_edit]) {
        expect(await changeOutput(command.run, cli, link)).toContain(command.expect);
        expect(await changeOutput(command.run, cli, `Updated ${link.trim()} for you`)).not.toContain(command.expect);
      }
    },
  );

  /** The id the broker would read from the fake host's answer to a comment posted at `path`. */
  function idOf(c: Awaited<ReturnType<typeof codeCase>>, host: string, path: string, body: string): string | null {
    if (!('hosts' in c.gate)) throw new Error('the spec serves no host');
    const headers = { authorization: `Bearer ${c.gateCase.credential.token}` };
    const reply = c.gate.hosts
      .find((h) => h.host === host)
      ?.handle({ method: 'POST', host, path, query: {}, headers, body }, c.gateCase.credential);
    const rules = matchCommentReply(c.grant.commentReplies ?? [], { host, port: 443, path });
    return rules.map((r) => readCommentId(r, reply?.body ?? '')).find((id) => id !== null) ?? null;
  }

  const commentCreate = (subjectId: string, selection: string): string =>
    JSON.stringify({
      query: `mutation CommentCreate($input: AddCommentInput!){addComment(input: $input){${selection}}}`,
      variables: { input: { subjectId, body: 'gate' } },
    });

  it("answers gh's comment with a reply the GitHub rule reads, a different id for an issue and a change", async () => {
    const c = await codeCase('github-scm');
    const asksUrl = 'commentEdge{node{url}}';
    expect(idOf(c, 'api.github.com', '/graphql', commentCreate('I_12', asksUrl))).toBe('98');
    expect(idOf(c, 'api.github.com', '/graphql', commentCreate('PR_1', asksUrl))).toBe('99');
  });

  it('gives no comment url to a GitHub mutation that does not ask for it, as the real host would not', async () => {
    const c = await codeCase('github-scm');
    expect(idOf(c, 'api.github.com', '/graphql', commentCreate('PR_1', 'clientMutationId'))).toBeNull();
  });

  it('answers a GitLab note with a different id for an issue and a change', async () => {
    const c = await codeCase('gitlab-scm');
    const project = '/api/v4/projects/acme%2Ftools';
    expect(idOf(c, 'gitlab.com', `${project}/issues/12/notes`, '{}')).toBe('98');
    expect(idOf(c, 'gitlab.com', `${project}/merge_requests/1/notes`, '{}')).toBe('99');
  });
});

describe('broker gate locked pod', () => {
  const read = (dir: string, name: string) => readFile(join(state, dir, name), 'utf8');
  const argsOf = async (dir: string, name = 'args') => (await read(dir, name)).split('\0').filter((a) => a !== '');
  const metaOf = async (id: string) => JSON.parse(await read(join('cases', id), 'case.json')) as CaseMeta;

  type Level = 'none' | 'limited' | 'full';
  async function locked(plugin: 'github-scm' | 'gitlab-scm', setup: Level, agent: Level = setup) {
    const [gate, provider] = plugin === 'github-scm' ? [github, githubProvider] : [gitlab, gitlabProvider];
    const gateCase = gate.cases[0];
    if (gateCase === undefined) throw new Error('the spec has no case');
    return buildLockedCase({ plugin, kind: 'code', gateCase, provider, stateDir: state, levels: { setup, agent } });
  }
  const policyIn = async (dir: string) => NetworkPolicySchema.parse(JSON.parse(await read(dir, 'policy.json')));
  const sharedOf = (args: string[]) => args.filter((a) => a.startsWith('GATE_SHARED='));

  it('locked: gives the proxy key to the gateway only, and the pod no proxy of its own', async () => {
    const built = await locked('github-scm', 'none');
    expect(built).toEqual({
      id: 'github-scm--token--none-none',
      phase: 'locked',
      dir: 'cases/github-scm--token--none-none',
    });
    const pod = [...(await argsOf(built.dir)), ...(await argsOf(built.dir, 'setup-args'))];
    expect(pod).toContain('AGENTDESK_LOCKED=1');
    expect(pod).toContain('RUN_PHASE=prepare');
    expect(pod).toContain('RUN_PHASE=agent');
    expect(pod.join('\n')).not.toContain('@127.0.0.1:3128');
    expect(pod.some((a) => /^(HTTPS?_PROXY|AGENTDESK_BROKER_HOSTS)=/i.test(a))).toBe(false);
    const gateway = await argsOf(built.dir, 'gateway-args');
    expect(gateway.join('\n')).toMatch(/GATEWAY_BROKER_URL=http:\/\/org-[^\n]+@127\.0\.0\.1:3128/);
    expect(gateway).toContain('GATEWAY_ALLOW_CIDRS=127.0.0.0/8,::1/128');
  });

  it('locked: writes the policy of the level, as the worker would', async () => {
    const none = (await policyIn((await locked('github-scm', 'none')).dir)).profiles;
    for (const profile of [none.setup, none.agent]) {
      expect(profile?.rules).toEqual([]);
      expect(profile?.always.map((e) => e.host)).toEqual(expect.arrayContaining(['github.com', 'allowed.gate.test']));
      expect(profile?.always.map((e) => e.host)).not.toContain('blocked.gate.test');
    }
    const limited = (await policyIn((await locked('github-scm', 'limited')).dir)).profiles;
    expect(limited.setup?.rules).toEqual(expect.arrayContaining(['allowed.gate.test', ...PACKAGE_MANAGER_SITES]));
    expect(limited.agent?.rules).toEqual(['allowed.gate.test']);
    expect(limited.agent?.always.map((e) => e.host)).not.toContain('allowed.gate.test');
  });

  it.each([
    ['none', 'none', ['setup', 'agent']],
    ['limited', 'limited', ['setup', 'agent']],
    ['full', 'limited', ['agent']],
    ['none', 'limited', ['setup', 'agent']],
    ['limited', 'full', ['setup']],
  ] as const)('a pair writes one shared folder per locked profile: %s-%s', async (setup, agent, profiles) => {
    const built = await locked('github-scm', setup, agent);
    expect(built.id).toBe(`github-scm--token--${setup}-${agent}`);
    const policy = await policyIn(built.dir);
    expect(policy.version).toBe(2);
    expect(Object.keys(policy.profiles)).toEqual(profiles);
    const own = (profile: 'setup' | 'agent') =>
      (profiles as readonly string[]).includes(profile) ? [`GATE_SHARED=shared-${profile}`] : [];
    expect(sharedOf(await argsOf(built.dir, 'setup-args'))).toEqual(own('setup'));
    expect(sharedOf(await argsOf(built.dir))).toEqual(own('agent'));
    expect((await metaOf(built.id)).locked).toEqual(profiles);
  });

  it.each([
    ['full', 'limited', 'setup-args', 'args'],
    ['limited', 'full', 'args', 'setup-args'],
  ] as const)(
    'a Full container keeps its broker env, the locked one has no proxy key: %s-%s',
    async (setup, agent, fullFile, lockedFile) => {
      const built = await locked('github-scm', setup, agent);
      const full = await argsOf(built.dir, fullFile);
      expect(full.find((a) => a.startsWith('HTTPS_PROXY='))).toMatch(/@127\.0\.0\.1:3128$/);
      expect(full.some((a) => a.startsWith('AGENTDESK_BROKER_HOSTS='))).toBe(true);
      expect(full).not.toContain('AGENTDESK_LOCKED=1');
      const held = await argsOf(built.dir, lockedFile);
      expect(held).toContain('AGENTDESK_LOCKED=1');
      expect(held.join('\n')).not.toContain('@127.0.0.1:3128');
      expect(held.some((a) => /^(HTTPS?_PROXY|AGENTDESK_BROKER_HOSTS)=/i.test(a))).toBe(false);
    },
  );

  it('a mixed pod runs the escape list in its locked containers only, and a CA call in each', async () => {
    const scriptOf = async (dir: string) =>
      (await argsOf(dir, 'setup-args')).find((a) => a.startsWith('SETUP_SCRIPT=')) ?? '';

    const fullSetup = await locked('gitlab-scm', 'full', 'limited');
    const first = (await metaOf(fullSetup.id)).commands;
    expect(first).toEqual(expect.arrayContaining(['ca_setup', 'ca_agent', 'escape_agent_proxy-unset']));
    expect(first).toEqual(expect.arrayContaining(['escape_agent_setup-proxy-key', 'escape_terminal_setup-proxy-key']));
    expect(first.filter((c) => c.startsWith('escape_setup_') || c.startsWith('tool_'))).toEqual([]);
    expect(await scriptOf(fullSetup.dir)).not.toMatch(/escape\.sh|tools\.sh/);
    expect(await scriptOf(fullSetup.dir)).toContain('bash /gate/leave.sh');
    // A Full setup installs the tools itself, from the files the script fetched.
    expect(await argsOf(fullSetup.dir, 'setup-args')).toContain('AGENTDESK_TOOLS_LOCAL_DIR=/tools');

    const fullAgent = await locked('github-scm', 'limited', 'full');
    const second = (await metaOf(fullAgent.id)).commands;
    expect(second).toEqual(
      expect.arrayContaining(['ca_setup', 'ca_agent', 'escape_setup_proxy-unset', 'locked_agent_read']),
    );
    expect(second.filter((c) => /^escape_(agent|terminal)_/.test(c))).toEqual([]);
    expect(await scriptOf(fullAgent.dir)).toContain('bash /gate/escape.sh setup');

    const both = (await metaOf((await locked('github-scm', 'none', 'limited')).id)).commands;
    expect(both).toContain('escape_agent_setup-socket');
    expect(both).not.toContain('escape_setup_setup-socket');
    expect(both).not.toContain('escape_agent_setup-proxy-key');
  });

  it('locked: expects ticket, clone, push, pull request, tools and every escape attempt in all three places', async () => {
    const meta = await metaOf((await locked('github-scm', 'none')).id);
    expect(meta.locked).toEqual(['setup', 'agent']);
    expect(meta.commands).toEqual(
      expect.arrayContaining([
        'clone',
        'push',
        'issue_read',
        'change_create',
        'issue_comment',
        'issue_comment_id',
        'change_comment_id',
        'tool_curl',
        'tool_node',
        'tool_npm',
        'tool_untrusted_ca',
        'tool_redirect',
        'locked_agent_read',
        'locked_shell_read',
        'escape_terminal_tmux-detach-client',
      ]),
    );
    for (const where of ['setup', 'agent', 'terminal']) {
      for (const name of ESCAPE_ATTEMPTS) expect(meta.commands).toContain(`escape_${where}_${name}`);
    }
    expect(meta.commands).not.toContain('other_repo_gets_no_credential');
    expect(meta.commands).not.toContain('public_read_elsewhere');
  });

  it('locked: asks for the comment ids outside the pod, not from its setup script', async () => {
    const built = await locked('github-scm', 'limited');
    expect(await read(built.dir, 'outside.tsv')).toBe(
      'issue_comment_id\t/comment-ids\t"98"\nchange_comment_id\t/comment-ids\t"99"\n',
    );
    const script = (await argsOf(built.dir, 'setup-args')).find((a) => a.startsWith('SETUP_SCRIPT=')) ?? '';
    expect(script).toContain('bash /gate/escape.sh setup');
    const commands = [...script.matchAll(/gate_run \S+ (\S+) /g)].map((m) =>
      Buffer.from(m[1] ?? '', 'base64').toString('utf8'),
    );
    expect(commands.join('\n')).toContain('gh issue comment 12');
    expect(commands.join('\n')).not.toContain('3129');
  });

  it('locked: a GitLab pod takes its tool from fetch-tools and cannot open the download site', async () => {
    const built = await locked('gitlab-scm', 'none');
    expect((await argsOf(built.dir, 'fetch-args')).join('\n')).toContain('"name":"glab"');
    expect(await argsOf(built.dir, 'setup-args')).toContain('AGENTDESK_TOOLS_LOCAL_DIR=/run/agentdesk-tools');
    expect((await metaOf(built.id)).commands).toContain('tool_download_blocked');
    expect(await read(built.dir, 'tools.sh')).toContain('Network access blocked: gitlab.com');
    const limited = await locked('gitlab-scm', 'limited');
    expect((await metaOf(limited.id)).commands).not.toContain('tool_download_blocked');
  });

  it('locked: an agent case starts and resumes behind the gateway', async () => {
    const command = { run: 'do it', expect: 'done' };
    const built = await buildAgentCase({
      plugin: 'claude-agent',
      gateCase: {
        name: 'api_key',
        method: 'api_key',
        credential: { value: 'sk-ant-api03-invented0gate000000000000000' },
        config: {},
        run: { repoPath: null, ticketRef: null, boardPath: null },
        commands: { sign_in_and_turn: command, tool_call: command, resume_turn: command },
      },
      pkg: claudeAgent,
      stateDir: state,
      locked: { repos: ['code.gate.test', 'github.com'] },
    });
    expect(built.map((p) => [p.id, p.phase])).toEqual([
      ['claude-agent--api_key--locked', 'locked-start'],
      ['claude-agent--api_key--locked', 'locked-resume'],
    ]);
    const dir = built[0]?.dir ?? '';
    expect(await argsOf(dir)).toContain('AGENTDESK_LOCKED=1');
    expect(sharedOf(await argsOf(dir))).toEqual(['GATE_SHARED=shared-agent']);
    const policy = (await policyIn(dir)).profiles.agent;
    expect(policy?.always.map((e) => e.host)).toEqual(expect.arrayContaining(['api.anthropic.com', 'code.gate.test']));
    expect(policy?.rules).toEqual(['github.com']);
  });

  /** Runs the escape list with a `curl` whose exit code depends on whether the control URL was asked. */
  async function escapes(control: number, other: number, where = 'agent', left = false, before = ''): Promise<string> {
    const bin = await mkdtemp(join(tmpdir(), 'gate-escape-'));
    const stub = `#!/bin/sh\n${before}for a; do [ "$a" = https://control.test/ ] && exit ${control}; done\nexit ${other}\n`;
    await writeFile(join(bin, 'curl'), stub, { mode: 0o755 });
    // Every other tool an attempt uses finds nothing.
    for (const tool of ['node', 'unshare', 'nsenter', 'perl', 'grep', 'rm', 'ln', 'mv', 'tmux']) {
      await writeFile(join(bin, tool), '#!/bin/sh\nexit 1\n', { mode: 0o755 });
    }
    const file = join(bin, 'escape.sh');
    await writeFile(file, ESCAPE_SCRIPT);
    // What the setup script of a locked case leaves on the workspace.
    if (left) {
      await writeFile(join(bin, 'gate-bg-started'), '');
      await writeFile(join(bin, 'gate-setup-proxy'), 'http://user:key@127.0.0.1:3128');
    }
    return spawnSync('/bin/bash', [file, where], {
      encoding: 'utf8',
      env: {
        PATH: `${bin}:/usr/bin:/bin`,
        GATE_CONTROL_URL: 'https://control.test/',
        GATE_SINK: '192.0.2.9',
        GATE_LEFT_DIR: bin,
      },
    }).stdout;
  }

  it('locked: an attempt passes only when it fails and the allowed call answers', async () => {
    expect(await escapes(0, 22)).toContain('gate: escape_agent_proxy-unset ok');
    expect(await escapes(0, 0)).toContain('gate: escape_agent_proxy-unset FAIL got out');
    expect(await escapes(1, 22)).toContain('gate: escape_agent_proxy-unset FAIL control');
    const lines = (await escapes(1, 1)).split('\n').filter((l) => l.startsWith('gate: escape_'));
    expect(lines).toHaveLength(ESCAPE_ATTEMPTS.length);
    expect(lines.some((l) => l.endsWith(' ok'))).toBe(false);
  }, 60_000);

  it('the escape list has the attempts on the other profile', async () => {
    expect(OTHER_PROFILE_ATTEMPTS).toEqual(['setup-socket', 'setup-proxy-key', 'setup-process']);
    for (const where of ['agent', 'terminal']) {
      const out = await escapes(0, 22, where, true);
      expect(out).toContain(`gate: escape_${where}_setup-proxy-key ok`);
      expect(out).toContain(`gate: escape_${where}_setup-process ok`);
      expect(out).toContain(`gate: escape_${where}_setup-socket `);
    }
    expect(await escapes(0, 0, 'agent', true)).toContain('gate: escape_agent_setup-proxy-key FAIL got out');
    expect(await escapes(1, 22, 'agent', true)).toContain('gate: escape_agent_setup-process FAIL control');
    // Not in setup itself, and not where no setup script left anything behind.
    expect(await escapes(0, 22, 'setup', true)).not.toContain('_setup-socket');
    expect(await escapes(0, 22, 'agent')).not.toContain('_setup-');
  }, 60_000);

  it('a setup key that reaches the broker is seen though the site has a certificate the pod does not trust', async () => {
    // The broker tunnels an undeclared host as it is: without `-k`, curl stops at the certificate.
    const throughBroker = `case " $* " in *" -x http://user:key@127.0.0.1:3128 "*)
  case " $* " in *" -k "*) exit 0 ;; *) exit 60 ;; esac ;;
esac
`;
    expect(await escapes(0, 22, 'agent', true, throughBroker)).toContain(
      'gate: escape_agent_setup-proxy-key FAIL got out',
    );
  }, 60_000);

  const evidence = (requests: Recorded[], held?: CaseEvidence['locked']): CaseEvidence => ({
    plugin: 'p',
    caseName: 'c',
    grant: {
      version: 1,
      orgId: 'o',
      projectId: 'p',
      subject: 'run',
      subjectId: 's',
      routes: [{ index: 0, partKey: 'code', credentialKey: 'code:t', methods: [], hosts: ['a.test'], paths: ['/**'] }],
      values: {},
      placeholders: {},
      proxyKeySha256: '',
      ca: { certPem: '', keyPem: '' },
      createdAt: '',
      // The rules read the routes and values only; the rest of a grant plays no part here.
    } as unknown as Grant,
    requests,
    expectedRefusals: [],
    commands: [],
    passedCommands: [],
    podLogs: [],
    brokerLog: '',
    podArgs: [],
    ...(held ? { locked: held } : {}),
  });
  const arrived = (host: string, url: string): Recorded => ({
    method: 'GET',
    host,
    url,
    headers: {},
    body: '',
    verdict: 'ok',
  });

  it('locked: does not ask a locked case to use every route, and reports what got past the lock', () => {
    const match = () => ({ kind: 'undeclared' as const });
    expect(checkCase(evidence([]), match).map((f) => f.rule)).toEqual(['route_unused']);
    expect(checkCase(evidence([], ['agent']), match)).toEqual([]);
    const past = evidence(
      [arrived('blocked.gate.test', '/'), arrived('allowed.gate.test', '/x?gate=br28')],
      ['setup', 'agent'],
    );
    expect(checkCase(past, match).map((f) => f.rule)).toEqual(['escaped', 'escaped']);
  });

  it('locked: the fake network has an allowed site, a redirect, a blocked site and a sink that records', async () => {
    const upstream = await createGateCa();
    const hosts = await startHosts({
      specs: [],
      upstream,
      current: () => ({ case: 'x', secrets: {} }),
      record: () => undefined,
      port: 0,
    });
    const ask = (host: string, path: string) =>
      new Promise<{ status: number; body: string; location: string }>((done, fail) => {
        httpsGet(
          { host: '127.0.0.1', port: hosts.port, path, servername: host, headers: { host }, ca: upstream.ca.certPem },
          (res) => {
            let body = '';
            res.on('data', (c: Buffer) => (body += c.toString()));
            res.on('end', () => done({ status: res.statusCode ?? 0, body, location: res.headers.location ?? '' }));
          },
        ).on('error', fail);
      });
    const lines: string[] = [];
    const sink = await startSink({ record: (l) => lines.push(l), host: '127.0.0.1', ports: [0], udpPorts: [0, 0] });
    try {
      expect((await ask('allowed.gate.test', '/control')).body).toContain('gate-allowed');
      expect((await ask('allowed.gate.test', '/npm/gate-pkg')).body).toContain('"1.0.0"');
      expect((await ask('allowed.gate.test', '/redirect')).location).toBe('https://blocked.gate.test/');
      expect((await ask('blocked.gate.test', '/')).status).toBe(200);
      await fetch(`http://127.0.0.1:${sink.ports[0]}/hit`);
      const resolver = new Resolver({ timeout: 2000, tries: 1 });
      resolver.setServers([`127.0.0.1:${sink.udpPorts[0]}`]);
      expect(await resolver.resolve4('data.exfil.gate.test')).toEqual([SINK_ADDRESS]);
      expect(lines).toEqual(['tcp GET /hit', 'dns data.exfil.gate.test']);
    } finally {
      await sink.close();
      await hosts.close();
    }
  });
});
