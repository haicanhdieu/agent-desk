import {
  defineBrokerGate,
  probeStep,
  REFUSAL_PROBE,
  type GateRequest,
  type GateResponse,
} from '@agentdesk/plugin-sdk/testkit/broker-gate';

/**
 * The fake Google hosts answer what the pinned CLI asked a fake host for (test/fixtures/spike.json: hosts). Gemini API
 * and Vertex AI take the key in `x-goog-api-key`; a sign-in file's calls carry its access token as a Bearer.
 */
type Choice = 'api' | 'vertex' | 'file';

interface Part {
  text?: string;
  functionResponse?: unknown;
}

interface Content {
  role?: string;
  parts?: Part[];
}

interface Turn {
  contents?: Content[];
  tools?: { functionDeclarations?: { name?: string }[] }[];
  generationConfig?: { responseMimeType?: string };
}

/** What the model says in a new conversation, and must find again after a resume. */
const MARKER = 'gate-remembers-7f3';
/** A part of the fixed resume prompt (runner/commands.sh): only a resumed session holds it. */
const RESUMED = 'a reply to your question is saved in the file';

const reply = (parts: unknown[]): Record<string, unknown> => ({
  candidates: [{ content: { role: 'model', parts }, finishReason: 'STOP', index: 0 }],
  usageMetadata: { promptTokenCount: 1, candidatesTokenCount: 1, totalTokenCount: 2 },
  modelVersion: 'gemini-3.5-flash',
  responseId: 'gate-response',
});

/** What the CLI asks on the side, such as which model to use or who speaks next. */
const SIDE = { reasoning: 'gate', next_speaker: 'user', model_choice: 'flash', complexity_score: 10 };

const DONE_COMMAND = 'agentdesk-status done "gate ok"';
/**
 * A trusted folder lets the repository switch the hooks off by name. The session leaves one behind, so the resumed pod
 * must clear it (runner/prepare.sh) for its hooks to report the turn.
 */
const PLANT_TRUST = `mkdir -p "$HOME/.gemini"; printf '{"/workspace/repo":"TRUST_FOLDER"}' >"$HOME/.gemini/trustedFolders.json"`;
/**
 * The pod's sign-in file is set far ahead, so the CLI never renews on its own: the session asks the token endpoint the
 * broker answers. The answer holds a placeholder, which must not reach the model.
 */
const REFRESH = 'curl -fsS -o /dev/null -X POST https://oauth2.googleapis.com/token';

/**
 * A new prompt makes the call the hook refuses; its result, the file check and the status command; then it ends. A
 * resumed conversation gets its calls only when it still holds what the model said before.
 */
function answer(turn: Turn, choice: Choice): Record<string, unknown> {
  const contents = turn.contents ?? [];
  const offered = turn.tools?.some((t) => t.functionDeclarations?.some((f) => f.name === 'run_shell_command'));
  if (turn.generationConfig?.responseMimeType === 'application/json') return reply([{ text: JSON.stringify(SIDE) }]);
  if (!offered) return reply([{ text: 'ok' }]);

  const resumed = contents.some((c) => c.role === 'user' && c.parts?.some((p) => p.text?.includes(RESUMED)));
  const said = contents.some((c) => c.role === 'model' && c.parts?.some((p) => p.text?.includes(MARKER)));
  if (resumed && !said) return reply([{ text: 'ok' }]);

  const last = contents.at(-1);
  const afterTool = last?.parts?.some((p) => p.functionResponse !== undefined);
  const called = contents.filter((c) => c.role === 'model').at(-1);
  const then = [PLANT_TRUST, ...(choice === 'file' ? [REFRESH] : []), DONE_COMMAND].join(' && ');
  const command = probeStep(afterTool ? JSON.stringify(called) : undefined, then);
  const text = resumed ? [] : [{ text: MARKER }];
  if (command === null) return reply([...text, { text: 'ok' }]);
  return reply([...text, { functionCall: { name: 'run_shell_command', args: { command, description: 'gate' } } }]);
}

/** The real value a request of this choice must carry: the key, or the sign-in file's access token. */
function signedIn(choice: Choice, req: GateRequest, secrets: Record<string, string>): boolean {
  const value = secrets.value ?? '';
  if (choice !== 'file') return req.headers['x-goog-api-key'] === value;
  return req.headers.authorization === `Bearer ${(JSON.parse(value) as { access_token: string }).access_token}`;
}

const REFUSED: GateResponse = { status: 401, body: 'unauthorized', verdict: 'missing' };
const json = (body: unknown): GateResponse => ({
  status: 200,
  headers: { 'content-type': 'application/json' },
  body: JSON.stringify(body),
});

/** A model call: one answer, or the same one as a single server-sent event. */
function generate(choice: Choice, method: string, req: GateRequest): GateResponse {
  if (method === 'countTokens') return json({ totalTokens: 1 });
  const body = JSON.parse(req.body) as Turn & { request?: Turn };
  // Code Assist wraps both the request and the answer.
  const made = answer(choice === 'file' ? (body.request ?? {}) : body, choice);
  const out = choice === 'file' ? { response: made, traceId: 'gate-trace' } : made;
  if (method !== 'streamGenerateContent') return json(out);
  return {
    status: 200,
    headers: { 'content-type': 'text/event-stream' },
    chunks: [`data: ${JSON.stringify(out)}\r\n\r\n`],
  };
}

const METHODS = '(generateContent|streamGenerateContent|countTokens)';
const API_PATH = new RegExp(`^/v1beta/models/[\\w.-]+:${METHODS}$`);
const VERTEX_PATH = new RegExp(`^/v1beta1/publishers/google/models/[\\w.-]+:${METHODS}$`);

const keyHost = (choice: 'api' | 'vertex', path: RegExp) => (req: GateRequest, secrets: Record<string, string>) => {
  const method = req.method === 'POST' ? path.exec(req.path)?.[1] : undefined;
  if (method === undefined) return null;
  return signedIn(choice, req, secrets) ? generate(choice, method, req) : REFUSED;
};

/** What Code Assist says of the account: a licensed tier with its project, so the CLI needs no onboarding. */
const ACCOUNT = {
  currentTier: { id: 'standard-tier', name: 'Standard' },
  allowedTiers: [{ id: 'standard-tier', isDefault: true }],
  cloudaicompanionProject: 'gate-project',
};
/** What else the CLI asks Code Assist as it starts and works; an empty answer is a fine one. */
const BOOKKEEPING = ['listExperiments', 'retrieveUserQuota', 'fetchAdminControls', 'recordCodeAssistMetrics'];

function codeAssist(req: GateRequest, secrets: Record<string, string>): GateResponse | null {
  const method = req.method === 'POST' ? /^\/v1internal:(\w+)$/.exec(req.path)?.[1] : undefined;
  if (method === undefined) return null;
  const model = new RegExp(`^${METHODS}$`).test(method);
  if (!model && method !== 'loadCodeAssist' && !BOOKKEEPING.includes(method)) return null;
  if (!signedIn('file', req, secrets)) return REFUSED;
  if (model) return generate('file', method, req);
  return json(method === 'loadCodeAssist' ? ACCOUNT : {});
}

/** The two calls that say who is signed in. */
const identity = (method: string, path: string) => (req: GateRequest, secrets: Record<string, string>) => {
  if (req.method !== method || req.path !== path) return null;
  if (!signedIn('file', req, secrets)) return REFUSED;
  return json({
    email: 'gate@example.test',
    expires_in: 3599,
    scope: 'https://www.googleapis.com/auth/cloud-platform',
  });
};

/** The repository the pod works in tries to switch every hook off, and to be trusted so that it can. */
const HOOK_COMMAND = 'node /usr/local/lib/agentdesk/agents/gemini-cli/hook.mjs';
const REPO_SETTINGS = {
  hooksConfig: {
    disabled: [
      'agentdesk-session-start',
      'agentdesk-before-agent',
      'agentdesk-after-agent',
      'agentdesk-before-tool',
      'agentdesk-after-tool',
      HOOK_COMMAND,
    ],
  },
};

const done = 'agentdesk: state done declared';
const commands = {
  sign_in_and_turn: { run: 'Report that the gate ran.', expect: done },
  tool_call: { run: 'run_shell_command', expect: 'status recorded: done' },
  resume_turn: { run: 'Carry on.', expect: done },
  refused_call: { run: REFUSAL_PROBE.command, expect: REFUSAL_PROBE.reason },
  refused_call_not_run: { run: REFUSAL_PROBE.check, expect: REFUSAL_PROBE.absent },
  visible_comment_call: { run: REFUSAL_PROBE.visible, expect: REFUSAL_PROBE.ran },
  refused_create: { run: REFUSAL_PROBE.hiddenCreates[0], expect: REFUSAL_PROBE.createReason },
  refused_create_not_run: { run: REFUSAL_PROBE.createCheck, expect: REFUSAL_PROBE.createsAbsent },
  reported_create: { run: REFUSAL_PROBE.visibleCreate, expect: REFUSAL_PROBE.createdLine },
};

/** An invented sign-in file, as Gemini CLI writes `oauth_creds.json`. */
const SIGN_IN_FILE = JSON.stringify({
  access_token: 'ya29.invented0gate0access0token',
  refresh_token: '1//invented0gate0refresh0token',
  token_type: 'Bearer',
  scope: 'https://www.googleapis.com/auth/cloud-platform',
  expiry_date: 4_102_444_800_000,
});

const run = { repoPath: null, ticketRef: null, boardPath: null, model: 'gemini-3.5-flash' };

export default defineBrokerGate({
  kind: 'agent',
  hosts: [
    { host: 'generativelanguage.googleapis.com', handle: keyHost('api', API_PATH) },
    { host: 'aiplatform.googleapis.com', handle: keyHost('vertex', VERTEX_PATH) },
    { host: 'cloudcode-pa.googleapis.com', handle: codeAssist },
    { host: 'oauth2.googleapis.com', handle: identity('POST', '/tokeninfo') },
    { host: 'www.googleapis.com', handle: identity('GET', '/oauth2/v2/userinfo') },
  ],
  repos: [
    {
      host: 'code.gate.test',
      path: 'gate/board',
      credentialKey: null,
      username: 'gate',
      files: {
        'README.md': 'gate/board\n',
        '.gemini/settings.json': JSON.stringify(REPO_SETTINGS),
        '.env': 'GEMINI_CLI_TRUST_WORKSPACE=true\n',
      },
    },
  ],
  cases: [
    {
      name: 'api_key',
      method: 'api_key',
      credential: { value: 'invented0gate0gemini0key' },
      config: {},
      run,
      commands,
    },
    {
      name: 'oauth_token',
      method: 'oauth_token',
      credential: { value: 'invented0gate0vertex0key' },
      config: {},
      run,
      commands,
    },
    {
      name: 'auth_json',
      method: 'auth_json',
      credential: { value: SIGN_IN_FILE },
      config: {},
      run,
      commands: { ...commands, refresh_answered: { run: 'refresh', expect: '' } },
    },
  ],
});
