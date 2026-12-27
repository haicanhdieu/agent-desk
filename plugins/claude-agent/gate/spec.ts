import {
  defineBrokerGate,
  probeStep,
  REFUSAL_PROBE,
  type GateRequest,
  type GateResponse,
} from '@agentdesk/plugin-sdk/testkit/broker-gate';

const MARKETPLACE = 'https://github.com/acme/plugins.git';

/** Each credential goes in its own header: an API key as `x-api-key`, a subscription token as a bearer. */
function signedIn(req: GateRequest, value: string): boolean {
  return value.startsWith('sk-ant-oat01-')
    ? req.headers.authorization === `Bearer ${value}`
    : req.headers['x-api-key'] === value;
}

interface Block {
  type: 'text' | 'tool_use';
  text?: string;
  id?: string;
  name?: string;
  input?: Record<string, unknown>;
}

interface Turn {
  stream?: boolean;
  model?: string;
  tools?: { name: string }[];
  messages?: { role: string; content: unknown }[];
}

/**
 * How many replies were made, for their ids. The CLI joins assistant messages that share an id and drops a tool call
 * whose id it has seen, so a repeated id stops the history from growing and the same call is asked for ever.
 */
let replies = 0;

/** A new prompt makes the call the hook refuses; its result, the file check and the status command; then it ends. */
function answer(turn: Turn): Block {
  // The CLI may add messages of its own after a tool result, so look at everything since the model last spoke.
  const messages = turn.messages ?? [];
  const spoke = messages.map((m) => m.role).lastIndexOf('assistant');
  const since = messages.slice(spoke + 1);
  const afterTool = since.some(
    ({ content }) => Array.isArray(content) && content.some((c: { type?: string }) => c.type === 'tool_result'),
  );
  const command = turn.tools?.some((t) => t.name === 'Bash')
    ? probeStep(afterTool ? JSON.stringify(messages[spoke]?.content) : undefined, 'agentdesk-status done "gate ok"')
    : null;
  if (command === null) return { type: 'text', text: 'ok' };
  const input = { command, description: 'Report the gate turn' };
  return { type: 'tool_use', id: `toolu_gate_${replies}`, name: 'Bash', input };
}

function message(turn: Turn, block: Block): GateResponse {
  const stop = block.type === 'tool_use' ? 'tool_use' : 'end_turn';
  const body = {
    id: `msg_gate_${replies}`,
    type: 'message',
    role: 'assistant',
    model: turn.model ?? 'claude-gate',
    content: [] as Block[],
    stop_reason: null as string | null,
    stop_sequence: null,
    usage: { input_tokens: 1, output_tokens: 1 },
  };
  if (!turn.stream) {
    return { status: 200, body: JSON.stringify({ ...body, content: [block], stop_reason: stop }) };
  }
  const start = block.type === 'tool_use' ? { ...block, input: {} } : { type: 'text', text: '' };
  const delta =
    block.type === 'tool_use'
      ? { type: 'input_json_delta', partial_json: JSON.stringify(block.input) }
      : { type: 'text_delta', text: block.text };
  const events: [string, Record<string, unknown>][] = [
    ['message_start', { message: body }],
    ['content_block_start', { index: 0, content_block: start }],
    ['content_block_delta', { index: 0, delta }],
    ['content_block_stop', { index: 0 }],
    ['message_delta', { delta: { stop_reason: stop, stop_sequence: null }, usage: { output_tokens: 1 } }],
    ['message_stop', {}],
  ];
  return {
    status: 200,
    headers: { 'content-type': 'text/event-stream' },
    chunks: events.map(([type, data]) => `event: ${type}\ndata: ${JSON.stringify({ type, ...data })}\n\n`),
  };
}

/** What else the CLI asks of api.anthropic.com. None of it is needed for a run: "not found" is a fine answer. */
const SIDE_PATHS = [
  '/api/claude_cli/bootstrap',
  '/api/artifacts/mcp',
  '/api/claude_code_penguin_mode',
  '/api/claude_code/policy_limits',
  '/api/claude_code/settings',
  '/api/directory/server-urls',
  '/api/event_logging/v2/batch',
];
const isSidePath = (path: string): boolean => SIDE_PATHS.includes(path) || path.startsWith('/api/eval/');

function api(prefix: string) {
  return (req: GateRequest, secrets: Record<string, string>): GateResponse | null => {
    if (isSidePath(req.path)) return { status: 404, body: '{}' };
    if (req.method !== 'POST' || req.path !== `${prefix}/v1/messages`) return null;
    if (!signedIn(req, secrets.value ?? '')) return { status: 401, body: 'unauthorized', verdict: 'missing' };
    const turn = JSON.parse(req.body) as Turn;
    replies += 1;
    return message(turn, answer(turn));
  };
}

const done = 'agentdesk: state done declared';
const commands = {
  sign_in_and_turn: { run: 'Report that the gate ran.', expect: done },
  tool_call: { run: 'Bash', expect: 'status recorded: done' },
  resume_turn: { run: 'Carry on.', expect: done },
  refused_call: { run: REFUSAL_PROBE.command, expect: REFUSAL_PROBE.reason },
  refused_call_not_run: { run: REFUSAL_PROBE.check, expect: REFUSAL_PROBE.absent },
  visible_comment_call: { run: REFUSAL_PROBE.visible, expect: REFUSAL_PROBE.ran },
  refused_create: { run: REFUSAL_PROBE.hiddenCreates[0], expect: REFUSAL_PROBE.createReason },
  refused_create_not_run: { run: REFUSAL_PROBE.createCheck, expect: REFUSAL_PROBE.createsAbsent },
  reported_create: { run: REFUSAL_PROBE.visibleCreate, expect: REFUSAL_PROBE.createdLine },
  plugin_install: { run: 'gate-plugin@acme', expect: 'agentdesk: plugin installed gate-plugin@acme' },
};

const gateCase = (name: string, method: string, value: string, baseUrl?: string) => ({
  name,
  method,
  credential: { value },
  config: {},
  run: { repoPath: null, ticketRef: null, boardPath: null, ...(baseUrl ? { baseUrl } : {}) },
  commands,
});

const json = (value: unknown): string => JSON.stringify(value);

export default defineBrokerGate({
  kind: 'agent',
  hosts: [
    { host: 'api.anthropic.com', handle: api('') },
    { host: 'llm.gate.test', handle: api('/anthropic') },
  ],
  repos: [
    // The CLI adds Anthropic's own plugin marketplace by itself; an empty one answers it.
    {
      host: 'github.com',
      path: 'anthropics/claude-plugins-official',
      credentialKey: null,
      username: 'gate',
      files: {
        '.claude-plugin/marketplace.json': JSON.stringify({
          name: 'claude-plugins-official',
          owner: { name: 'Anthropic' },
          plugins: [],
        }),
      },
    },
    {
      host: 'code.gate.test',
      path: 'gate/board',
      credentialKey: null,
      username: 'gate',
      files: {
        '.claude/settings.json': json({
          extraKnownMarketplaces: { acme: { source: { source: 'git', url: MARKETPLACE } } },
          enabledPlugins: { 'gate-plugin@acme': true },
        }),
      },
    },
    {
      host: 'github.com',
      path: 'acme/plugins',
      credentialKey: null,
      username: 'gate',
      files: {
        '.claude-plugin/marketplace.json': json({
          name: 'acme',
          owner: { name: 'Acme' },
          plugins: [{ name: 'gate-plugin', source: './gate-plugin', description: 'For the broker gate' }],
        }),
        'gate-plugin/.claude-plugin/plugin.json': json({ name: 'gate-plugin', version: '1.0.0' }),
        'gate-plugin/commands/gate.md': 'Report the gate.\n',
      },
    },
  ],
  cases: [
    gateCase('api_key', 'api_key', 'sk-ant-api03-invented0gate0key0000000000000000'),
    gateCase('oauth_token', 'oauth_token', 'sk-ant-oat01-invented0gate0oauth00000000000000'),
    gateCase(
      'custom_address',
      'api_key',
      'sk-ant-api03-invented0gate0custom00000000000',
      'https://llm.gate.test/anthropic',
    ),
  ],
});
