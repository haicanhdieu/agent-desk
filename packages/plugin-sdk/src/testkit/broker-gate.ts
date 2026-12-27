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
export type AgentExtraCapability =
  | 'plugin_install'
  | 'refresh_answered'
  | 'refused_call'
  | 'refused_call_not_run'
  | 'visible_comment_call'
  | 'refused_create'
  | 'refused_create_not_run'
  | 'reported_create';

/**
 * The proof that an agent's CLI refuses a comment command that hides its output, with the image's own hooks and the
 * real shared check. The pod gets `commands` as a run whose comment ids are not collected does. The fake model asks
 * for `command`, which hides its output, and its next request must hold the refusal's `reason` (`refused_call`) and,
 * from `check`, `absent`: the redirect made no file (`refused_call_not_run`). The same command in the open
 * (`visible`) runs, so that request holds `ran` (`visible_comment_call`). Neither `absent` nor `ran` is part of the
 * text the model sends, so only the output can show them.
 *
 * The same for a command that creates a change request, as a run whose links are not collected gets it
 * (`changeRequestCommands`, GitHub's and GitLab's own create rules). Before the visible comment command the model
 * asks for each `hiddenCreates` command (`refused_create`, and `createsAbsent` from `createCheck`:
 * `refused_create_not_run`) and then for `visibleCreate`: stand-ins for `gh` and `glab` print a link, since the pod
 * has no code host, and the hook's report of the two links is a line of the pod's log (`reported_create`).
 */
export const REFUSAL_PROBE = {
  /** The fake code plugin's declaration. */
  commands: [{ words: ['fake-scm', 'comment'] }],
  command: 'fake-scm comment 1 >/tmp/should-not-exist',
  reason: 'This command posts a comment but hides its output',
  check: 'echo "gate-file=$([ -e /tmp/should-not-exist ] && echo made || echo none)"',
  absent: 'gate-file=none',
  visible: "fake-scm comment 1 || printf 'gate-comment=%s\\n' ran",
  ran: 'gate-comment=ran',
  changeRequestCommands: [
    {
      words: ['gh', 'pr', 'create'],
      notWith: ['--web', '-w', '--dry-run', '--help'],
      link: 'https://github\\.com/[\\w.-]+/[\\w.-]+/pull/\\d+',
      otherRepo: ['--repo', '-R', 'GH_REPO'],
      creates: true,
      existing: 'a pull request for branch .+ into branch .+ already exists',
    },
    {
      words: ['glab', 'mr', 'create'],
      notWith: ['-h', '--help', '-w', '--web'],
      link: 'https?://[\\w.:-]+/[\\w./-]+/-/merge_requests/\\d+',
      otherRepo: ['--repo', '-R'],
      creates: true,
      existing: 'Another open merge request already exists',
    },
  ],
  hiddenCreates: [
    'gh pr create --fill >/tmp/should-not-create-gh',
    'glab mr create --fill >/tmp/should-not-create-glab',
  ] as const,
  createReason: 'This command creates a change request, but its link could not be read',
  createCheck:
    'echo "gate-creates=$([ -e /tmp/should-not-create-gh ] || [ -e /tmp/should-not-create-glab ] && echo made || echo none)"',
  createsAbsent: 'gate-creates=none',
  /** Writes the stand-ins (quietly, so the guard allows the call) and runs the two creates in the open. */
  visibleCreate: [
    'mkdir -p /tmp/gate-bin',
    "printf '#!/bin/sh\\necho https://github.com/gate/board/pull/1\\n' >/tmp/gate-bin/gh",
    "printf '#!/bin/sh\\necho https://gitlab.com/gate/board/-/merge_requests/1\\n' >/tmp/gate-bin/glab",
    'chmod +x /tmp/gate-bin/gh /tmp/gate-bin/glab >/dev/null',
    'PATH=/tmp/gate-bin:$PATH gh pr create --fill',
    'PATH=/tmp/gate-bin:$PATH glab mr create --fill',
  ].join('; '),
  /** The runner's report of exactly the two links above: base64 of their JSON list. */
  createdLine:
    'agentdesk: change-request-created WyJodHRwczovL2dpdGh1Yi5jb20vZ2F0ZS9ib2FyZC9wdWxsLzEiLCJodHRwczovL2dpdGxhYi5jb20vZ2F0ZS9ib2FyZC8tL21lcmdlX3JlcXVlc3RzLzEiXQ==',
};

/**
 * The shell command a fake model asks for next. `answered` is the text of the call whose result this turn brings
 * (undefined: a new prompt); `then` is the case's own command. Null: the turn is over.
 */
export function probeStep(answered: string | undefined, then: string): string | null {
  if (answered === undefined) return REFUSAL_PROBE.command;
  // `answered` may hold the command JSON-escaped, so each call is known by a part with nothing to escape. A later
  // call names an earlier one's files, so the latest is looked for first.
  const [gh, glab] = REFUSAL_PROBE.hiddenCreates;
  if (answered.includes('gate-file=')) return null;
  if (answered.includes('/tmp/gate-bin')) {
    return `${REFUSAL_PROBE.visible}; ${REFUSAL_PROBE.check}; ${REFUSAL_PROBE.createCheck}; ${then}`;
  }
  if (answered.includes(glab)) return REFUSAL_PROBE.visibleCreate;
  if (answered.includes(gh)) return glab;
  return answered.includes(REFUSAL_PROBE.command) ? gh : null;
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
