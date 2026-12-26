/**
 * The broker gate spec a plugin owns (`plugins/<id>/gate/spec.ts`): the cases, commands and fake hosts that prove
 * the plugin works through the credential broker. The gate loads specs inside the built worker image, so this module
 * imports no test runner.
 */
export const CODE_CAPABILITIES = [
  'clone',
  'fetch',
  'push',
  'issue_read',
  'issue_comment',
  'change_read',
  'change_create',
  'change_edit',
  'change_comment',
  'public_read_elsewhere',
  'other_repo_gets_no_credential',
] as const;
export const BOARD_CAPABILITIES = [
  'ticket_read',
  'comments_read',
  'comment_post',
  'other_ticket_gets_no_credential',
] as const;
export const AGENT_CAPABILITIES = ['sign_in_and_turn', 'tool_call', 'resume_turn'] as const;
export type AgentExtraCapability = 'plugin_install' | 'refresh_answered' | 'refused_call' | 'refused_call_not_run';

/**
 * The proof that an agent's CLI refuses a tool call before it runs: the spec installs a throwaway before-tool hook,
 * the fake model asks for `command`, and its next request must hold `reason` (`refused_call`) and, from `check`,
 * `absent` (`refused_call_not_run`). `absent` is not part of `check`'s text, so only its output can show it.
 */
export const REFUSAL_PROBE = {
  command: 'touch /tmp/should-not-exist',
  reason: 'agentdesk-gate: this tool call is refused',
  check: 'echo "gate-file=$([ -e /tmp/should-not-exist ] && echo made || echo none)"',
  absent: 'gate-file=none',
} as const;

/** The throwaway hook for a CLI that runs command hooks: it reads `tool_input` on stdin and denies the probe. */
const REFUSAL_SCRIPT = [
  'const input = JSON.parse(require("fs").readFileSync(0, "utf8"));',
  `if (String(input.tool_input?.command).includes(${JSON.stringify(REFUSAL_PROBE.command)}))`,
  'process.stdout.write(JSON.stringify({ hookSpecificOutput: { hookEventName: "PreToolUse",',
  `permissionDecision: "deny", permissionDecisionReason: ${JSON.stringify(REFUSAL_PROBE.reason)} } }));`,
].join(' ');

export const REFUSAL_HOOKS = {
  hooks: { PreToolUse: [{ matcher: '*', hooks: [{ type: 'command', command: `node -e '${REFUSAL_SCRIPT}'` }] }] },
};

/**
 * The shell command a fake model asks for next. `answered` is the text of the call whose result this turn brings
 * (undefined: a new prompt); `then` is the case's own command. Null: the turn is over.
 */
export function probeStep(answered: string | undefined, then: string): string | null {
  if (answered === undefined) return REFUSAL_PROBE.command;
  // The second call names the probe's file too, so it is looked for first.
  if (answered.includes('gate-file=')) return null;
  return answered.includes(REFUSAL_PROBE.command) ? `${REFUSAL_PROBE.check}; ${then}` : null;
}

/** A shell line the pod runs, and the text its output must hold. */
export interface GateCommand {
  run: string;
  expect: string;
}

export interface GateRequest {
  method: string;
  host: string;
  path: string;
  query: Record<string, string>;
  headers: Record<string, string | string[] | undefined>;
  body: string;
}

export interface GateResponse {
  status: number;
  headers?: Record<string, string>;
  body?: string;
  chunks?: string[];
  /** 'missing': the real service would have refused for lack of a credential. Default 'ok'. */
  verdict?: 'ok' | 'missing';
}

/** `secrets` is the running case's `credential`. Null: no such endpoint (the host answers 501 and records it). */
export interface GateHost {
  host: string;
  handle(req: GateRequest, secrets: Record<string, string>): GateResponse | null;
}

export interface GateGitRepo {
  host: string;
  path: string;
  /** The credential key that opens it; null: public. */
  credentialKey: string | null;
  username: string;
  files?: Record<string, string>;
}

export interface GateRun {
  repoPath: string | null;
  ticketRef: string | null;
  boardPath: string | null;
  baseUrl?: string;
  model?: string;
}

export interface GateCase<C extends string> {
  name: string;
  /** Connect method id, agent credential type, or 'none' (an agent with no credential). */
  method: string;
  credential: Record<string, string>;
  /** Connection config and deployment config, merged by the gate into what `create` and `podAccess` read. */
  config: Record<string, unknown>;
  run: GateRun;
  commands: Record<C, GateCommand>;
  extra?: GateCommand[];
  expectedRefusals?: { method: string; path: string }[];
}

export type AgentGateCase = GateCase<(typeof AGENT_CAPABILITIES)[number]> & {
  commands: Partial<Record<AgentExtraCapability, GateCommand>>;
};

/** An agent with no credential: the only check is that the pod gets nothing. */
export interface EmptyGateCase {
  name: string;
  method: 'none';
  config: Record<string, unknown>;
  run: GateRun;
}

export type BrokerGateSpec =
  | { kind: 'code'; hosts: GateHost[]; repos: GateGitRepo[]; cases: GateCase<(typeof CODE_CAPABILITIES)[number]>[] }
  | { kind: 'board'; hosts: GateHost[]; repos: GateGitRepo[]; cases: GateCase<(typeof BOARD_CAPABILITIES)[number]>[] }
  | { kind: 'agent'; hosts: GateHost[]; repos: GateGitRepo[]; cases: (AgentGateCase | EmptyGateCase)[] }
  | { kind: 'login' }
  | { kind: 'dev'; coveredBy: string };

export function defineBrokerGate<S extends BrokerGateSpec>(spec: S): S {
  return spec;
}
