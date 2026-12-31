import {
  defineBrokerGate,
  probeStep,
  REFUSAL_PROBE,
  type GateRequest,
  type GateResponse,
} from '@agentdesk/plugin-sdk/testkit/broker-gate';

/**
 * The fake GitHub, Copilot and own-provider hosts answer what the pinned CLI asked a fake host for
 * (test/fixtures/spike.json: hosts). Any other path is an unknown request and fails the case: a session upload and a
 * token exchange among them. telemetry.githubusercontent.com is not listed: a run pod starts the CLI with
 * COPILOT_TELEMETRY_DISABLED=true (runner/prepare.sh). No route declares that host, so a dial to it would not reach
 * these hosts or the broker's log, and no gate case can prove that there is none.
 */
interface Message {
  role?: string;
  content?: string | { text?: string }[] | null;
  tool_calls?: unknown[];
}

interface Turn {
  model?: string;
  messages?: Message[];
  tools?: { function?: { name?: string } }[];
  stream?: boolean;
}

/** What the model says in a new conversation, and must find again after a resume. */
const MARKER = 'gate-remembers-7f3';
/** A part of the fixed resume prompt (runner/commands.sh): only a resumed session holds it. */
const RESUMED = 'a reply to your question is saved in the file';

const DONE_COMMAND = 'agentdesk-status done "gate ok"';

const OWN_HOST = 'models.gate.test';
const OWN_MODEL = 'gate-model';
const COPILOT_MODEL = 'claude-sonnet-5.5';

const textOf = (m: Message): string =>
  typeof m.content === 'string' ? m.content : (m.content ?? []).map((p) => p.text ?? '').join('');

interface Reply {
  content: string;
  command?: string;
}

/**
 * A new prompt makes the call the hook refuses; its result, the file check and the status command; then it ends. A
 * resumed conversation gets its calls only when it still holds what the model said before.
 */
function decide(turn: Turn): Reply {
  const messages = turn.messages ?? [];
  if (!turn.tools?.some((t) => t.function?.name === 'bash')) return { content: 'ok' };

  const resumed = messages.some((m) => m.role === 'user' && textOf(m).includes(RESUMED));
  const said = messages.some((m) => m.role === 'assistant' && textOf(m).includes(MARKER));
  if (resumed && !said) return { content: 'ok' };

  const afterTool = messages.at(-1)?.role === 'tool';
  const called = messages.filter((m) => m.role === 'assistant').at(-1);
  const command = probeStep(afterTool ? JSON.stringify(called?.tool_calls) : undefined, DONE_COMMAND);
  if (command === null) return { content: 'ok' };
  return { content: resumed ? '' : MARKER, command };
}

const json = (body: unknown): GateResponse => ({
  status: 200,
  headers: { 'content-type': 'application/json' },
  body: JSON.stringify(body),
});

/** One chat completion, whole or as server-sent events. */
function complete(turn: Turn): GateResponse {
  const { content, command } = decide(turn);
  // Each call has its own id: the CLI matches results to calls by it, across a resume too.
  const id = `call_gate_${turn.messages?.length ?? 0}`;
  const calls =
    command === undefined
      ? {}
      : {
          tool_calls: [
            {
              index: 0,
              id,
              type: 'function',
              function: { name: 'bash', arguments: JSON.stringify({ command, description: 'gate' }) },
            },
          ],
        };
  const message = { role: 'assistant', content, ...calls };
  const finish_reason = command === undefined ? 'stop' : 'tool_calls';
  const head = { id: 'gate-response', created: 0, model: turn.model ?? OWN_MODEL };
  const usage = { prompt_tokens: 1, completion_tokens: 1, total_tokens: 2 };
  if (turn.stream !== true) {
    return json({ ...head, object: 'chat.completion', choices: [{ index: 0, message, finish_reason }], usage });
  }
  const chunk = (delta: unknown, finish: string | null, extra: object = {}): string =>
    `data: ${JSON.stringify({
      ...head,
      object: 'chat.completion.chunk',
      choices: [{ index: 0, delta, finish_reason: finish }],
      ...extra,
    })}\n\n`;
  return {
    status: 200,
    headers: { 'content-type': 'text/event-stream' },
    chunks: [chunk(message, null), chunk({}, finish_reason, { usage }), 'data: [DONE]\n\n'],
  };
}

const REFUSED: GateResponse = { status: 401, body: 'unauthorized', verdict: 'missing' };
/** GitHub marks its answers; without the header the CLI reports a proxy in the way. */
const notFound = (): GateResponse => ({
  status: 404,
  headers: { 'content-type': 'application/json', 'x-github-request-id': 'gate' },
  body: JSON.stringify({ message: 'Not Found' }),
});

/** True in the GitHub token case: the other case has no GitHub or Copilot host at all. */
const isToken = (secrets: Record<string, string>): boolean => secrets.value?.startsWith('github_pat_') === true;
/** The scheme in either case, as GitHub takes it: the CLI asks for the managed settings with `bearer`. */
const signedIn = (req: GateRequest, secrets: Record<string, string>): boolean =>
  String(req.headers.authorization).replace(/^bearer /, 'Bearer ') === `Bearer ${secrets.value}`;

const model = (id: string): Record<string, unknown> => ({
  id,
  name: id,
  object: 'model',
  vendor: 'gate',
  version: id,
  model_picker_enabled: true,
  policy: { state: 'enabled' },
  supported_endpoints: ['/chat/completions'],
  capabilities: {
    type: 'chat',
    family: id,
    limits: { max_prompt_tokens: 128_000, max_output_tokens: 8_000, max_context_window_tokens: 136_000 },
    supports: { tool_calls: true, streaming: true },
  },
});

/** Who the token is: its plan, its Copilot host, and session storage on, so that only the run's flag stops an upload. */
const ACCOUNT = {
  login: 'gate',
  copilot_plan: 'individual',
  access_type_sku: 'copilot_pro',
  chat_enabled: true,
  cli_enabled: true,
  cloud_session_storage_enabled: true,
  endpoints: { api: 'https://api.githubcopilot.com' },
};

/** The calls with a repository or GraphQL path, which no route of the broker table gives the Copilot token. */
const NO_TOKEN_PATHS = [
  /^GET \/repos\/github\/copilot-cli\/releases$/,
  /^GET \/repos\/[\w.-]+\/[\w.-]+\/(issues|pulls)$/,
  /^GET \/repos\/[\w.-]+\/[\w.-]+\/copilot_internal\/embeddings_index$/,
  /^POST \/graphql$/,
];

/**
 * api.github.com. The token's own user paths need it. A repository or GraphQL call must arrive with no credential, and
 * is turned away as GitHub turns away a stranger; with a credential it is an unknown request.
 */
function github(req: GateRequest, secrets: Record<string, string>): GateResponse | null {
  if (!isToken(secrets)) return null;
  const call = `${req.method} ${req.path}`;
  if (NO_TOKEN_PATHS.some((p) => p.test(call))) return req.headers.authorization === undefined ? notFound() : null;
  const user = /^GET \/copilot_internal\/(user|managed_settings|team_customizations)$/.exec(call)?.[1];
  if (user === undefined) return null;
  if (!signedIn(req, secrets)) return REFUSED;
  return json(user === 'user' ? ACCOUNT : {});
}

function copilot(req: GateRequest, secrets: Record<string, string>): GateResponse | null {
  if (!isToken(secrets)) return null;
  const call = `${req.method} ${req.path}`;
  const list = json({ data: [model(COPILOT_MODEL)] });
  let answer: () => GateResponse;
  // A gate case's run has no repository, so the route for its custom agents names none: no credential arrives.
  if (/^GET \/agents\/swe\/custom-agents\/[\w.-]+\/[\w.-]+$/.test(call)) {
    return req.headers.authorization === undefined ? notFound() : null;
  }
  if (call === 'POST /chat/completions') answer = () => complete(JSON.parse(req.body) as Turn);
  else if (call === 'GET /models') answer = () => list;
  else if (call === 'GET /meta') answer = () => json({ models: { data: [model(COPILOT_MODEL)] } });
  else if (call === 'GET /agents/swe/internal/memory/v0/enabled') answer = () => json({ enabled: false });
  else if (/^GET \/agents\/tasks\/[\w-]+$/.test(call)) answer = notFound;
  else return null;
  return signedIn(req, secrets) ? answer() : REFUSED;
}

function ownProvider(req: GateRequest, secrets: Record<string, string>): GateResponse | null {
  if (isToken(secrets) || req.method !== 'POST' || req.path !== '/v1/chat/completions') return null;
  return signedIn(req, secrets) ? complete(JSON.parse(req.body) as Turn) : REFUSED;
}

const done = 'agentdesk: state done declared';
const commands = {
  sign_in_and_turn: { run: 'Report that the gate ran.', expect: done },
  tool_call: { run: 'bash', expect: 'status recorded: done' },
  resume_turn: { run: 'Carry on.', expect: done },
  refused_call: { run: REFUSAL_PROBE.command, expect: REFUSAL_PROBE.reason },
  refused_call_not_run: { run: REFUSAL_PROBE.check, expect: REFUSAL_PROBE.absent },
  visible_comment_call: { run: REFUSAL_PROBE.visible, expect: REFUSAL_PROBE.ran },
  refused_create: { run: REFUSAL_PROBE.hiddenCreates[0], expect: REFUSAL_PROBE.createReason },
  refused_create_not_run: { run: REFUSAL_PROBE.createCheck, expect: REFUSAL_PROBE.createsAbsent },
  reported_create: { run: REFUSAL_PROBE.visibleCreate, expect: REFUSAL_PROBE.createdLine },
};

const run = { repoPath: null, ticketRef: null, boardPath: null };

export default defineBrokerGate({
  kind: 'agent',
  hosts: [
    { host: 'api.github.com', handle: github },
    { host: 'api.githubcopilot.com', handle: copilot },
    { host: OWN_HOST, handle: ownProvider },
  ],
  repos: [],
  cases: [
    {
      name: 'oauth_token',
      method: 'oauth_token',
      credential: { value: 'github_pat_invented0gate0copilot0token' },
      config: {},
      run: { ...run, model: COPILOT_MODEL },
      commands,
    },
    {
      name: 'api_key',
      method: 'api_key',
      credential: { value: 'sk-invented0gate0provider0key' },
      config: {},
      run: { ...run, baseUrl: `https://${OWN_HOST}/v1`, model: OWN_MODEL },
      commands,
    },
  ],
});
