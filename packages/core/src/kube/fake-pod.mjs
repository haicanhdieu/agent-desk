// Fake run pod for KUBE_MODE=fake (spawned detached by FakeKubeGateway.ensureJob with the Job's env).
//
// State dir (argv[2]): log (stdout lines), pane (the tmux screen), input (keystrokes), stop and kill (markers), exit (exit code),
// started (marker: the container runs). Protocol, mirroring the real runner:
//   - log `agentdesk: git identity <RUN_AUTHOR_NAME> <RUN_AUTHOR_EMAIL>` when the Job carries both (the real entrypoint
//     logs the identity it gives git, on a resume too; the fake pod runs no git, so this line is how a test sees the
//     trigger person reach the pod), then `agentdesk: checkout <sha>`, `plugins begin`, `plugins end` (with RUN_PHASE after the setup markers), the setup markers (`setup skipped (no script)`, or
//     `setup begin` + `setup passed` | `setup failed exit=1` when SETUP_SCRIPT contains `--fake-setup-fail`; the script is
//     never executed; each `--fake-plugin-installed=<id>` or `--fake-plugin-failed=<id>` in the script logs
//     `agentdesk: plugin installed|failed <id>` between `plugins begin` and `plugins end`; with `--fake-setup-hold` in the script the result line waits for a `release-setup` file in the
//     state dir, so a test can inspect the live setup-test pod before it ends), then `agentdesk: session started`, write a banner and PROMPT to `pane`;
//   - for every env name starting `E2E_` log `agentdesk: env <NAME> <first 12 hex of sha256(value)>` (an empty value is
//     allowed), right after the identity line, so a test sees which project env reached the pod without the value ever
//     being logged; only when PROMPT contains `--fake-echo-env=<NAME>` is that variable's raw value also printed to the
//     pane and the log stream (a test seam for a value that must reach the agent's shell). A name listed in
//     AGENTDESK_CREDENTIAL_ENV is echoed too, but only when its value is a broker placeholder
//     (`[prefix]agentdesk-placeholder-<32 hex>`); a real value or any other non-E2E_ name is refused. The pod never executes env
//     or prompt text;
//   - credential hash lines: for every name in AGENTDESK_CREDENTIAL_ENV (comma list the worker sets) the same `env <NAME> <hash>`
//     line, and `agentdesk: file workspace-token <12 hex>` for the file AGENTDESK_TOKEN_FILE names; never a value;
//   - broker calls (test seam): `--fake-broker-calls=<b64 JSON list of { name, method, url, headers?, body? }>` in PROMPT, and
//     later lists (same encoding) in a `broker-calls` file in the state dir, each make an HTTPS request. When
//     AGENTDESK_BROKER_HOSTS (comma list of host:port) is set and does not list the URL's host:port (443 when it has no
//     port), the call goes direct, trusting the PEM at FAKE_DIRECT_CA_PATH when set. Otherwise it goes through HTTPS_PROXY
//     (an HTTP CONNECT tunnel), even for a host in NO_PROXY (the one known difference from a real pod), trusting
//     BROKER_CA_PATH. A direct call to *.e2e.test dials FAKE_DEV_HOSTS_PORT on loopback when set (server name
//     localhost), as the gateway does. Calls of one list with the same `session` go in order over one TLS connection; a `Host` in
//     `headers` is sent as given. A call with `h2: true` goes over HTTP/2. Each logs `agentdesk: broker-call <name> <status|error> <b64 body>`; a setup test also writes
//     `setup| broker-call <name> <status|error>` to its prepare log. The prompt is data, never executed;
//   - FAKE_SETUP_ROUTE (JSON of HTTPS_PROXY, BROKER_CA_PATH and AGENTDESK_BROKER_HOSTS, each optional; set for a Job
//     with a `setup` container) is the route of every call until setup has passed, then the pod's own env; the calls of
//     PROMPT are made at that switch (a failed setup of a real run makes none), and connections kept from setup close;
//   - a failed setup in a real run exits 78 before `session started`, like the runner;
//   - RUN_MODE=setup_test: session started after the setup markers (pass or fail), the pane is a shell that echoes typed
//     lines, and no turn markers are ever logged;
//   - a turn logs `agentdesk: state working` and, after FAKE_TURN_MS (default 2000), ends with
//     `agentdesk: state needs_input declared <b64>` (or `state done declared <b64>` when PROMPT contains `--fake-done`);
//     with `--fake-long-turn` a turn stays open until a `release-turn` file exists in the state dir;
//     with `--fake-background` the turn first logs `state waiting background`, then after FAKE_TURN_MS a wake-up
//     `state working`, and after another FAKE_TURN_MS the normal end;
//   - each `\r`-terminated line appended to `input` is echoed to `pane` and queues another turn after the current one;
//   - FAKE_VOLUME_DIR is the run's volume (the gateway sets it from the Job's claim): a fresh start saves a
//     `session-started` marker there and mirrors the pane to `pane`; RUN_MODE=resume with no marker logs
//     `agentdesk: resume failed (no saved session)` and exits 79, otherwise logs `agentdesk: session resumed`, replays
//     the saved pane, then writes RESUME_NOTE (when set) plus `\r\n` to the pane as the continued session's first message
//     (never executed), and waits for input (no checkout, plugins, setup or first turn), like the real runner; with RUN_CONTINUE=1 (an
//     auto requeue) it writes the continue prompt of $FAKE_AGENT_RUNNER_DIR/commands.sh plus `\r\n` to the pane and starts a
//     turn at once, without input; a RESUME_NOTE that is a ticket answer starts a turn too, and
//     in a run started with `--fake-long-turn` (kept as $FAKE_VOLUME_DIR/long-turn) that pod's turns stay open again;
//   - on `stop` (the worker's `agentdesk-end`): log the scrollback, then the runner's end line
//     `agentdesk: session ended reason=stop_request code=0`, write `exit` 0 and exit;
//   - on `kill` (the old `tmux kill-session` fallback): log the scrollback (begin marker, pane lines, end marker), write
//     `exit` 0 and exit, with no end line.
//   - lifecycle controls (prompt flags plus files in the state dir): `--fake-hold-start` waits for a `release-start` file
//     before logging `session started`; `--fake-slow-end` makes `stop` wait for a `release-end` file; `--fake-hang-on-stop`
//     ignores `stop` (only `kill` ends the pod); `--fake-exit-ok` ends after the first turn with
//     `session ended reason=agent_exit code=0`; a `hardkill` file writes `exit` 137 and exits 137 at once, with no flush,
//     scrollback or end line.
//   - PROMPT containing `--fake-fail`: exit 3 after the first turn (with the scrollback, then the runner's end line
//     `agentdesk: session ended reason=agent_exit code=3`, so the workflow sees a crashed agent, not a lost pod);
//     `--fake-pending`: never start (the pod stays Pending) until killed.
//   - transcript (Part A): with FAKE_VOLUME_DIR set and the adapter file present (FAKE_TRANSCRIPT_ADAPTER, default
//     $FAKE_AGENT_RUNNER_DIR/transcript.mjs; empty or missing means an old image: nothing is written or sent),
//     the pod keeps a Claude-format session file under $FAKE_VOLUME_DIR/home/.claude/projects/<slug of
//     $FAKE_VOLUME_DIR/workspace>/<session>.jsonl: the prompt as a `user` entry at a fresh start, each typed line as a
//     `user` entry, and an `assistant` text "Fake agent reply <n>" at each turn end. It runs `<adapter> flush` (cwd the
//     workspace, HOME=$FAKE_VOLUME_DIR/home, AGENTDESK_STATE_DIR=$HOME/.agentdesk, AGENTDESK_STATUS_OUT=<state dir>/log)
//     after `session started`, when a typed line arrives, at each turn end and at the start of finish() before the
//     scrollback. Prompt flags: --fake-no-transcript (send nothing), --fake-thinking (first reply has a thinking block
//     "THINKING-MARKER"), --fake-tools (first turn adds Bash/Edit/Write/Read/two Grep tool steps, the last two with 200
//     and 201 chars of arguments, a failed Bash step, and what each gave back: "OUTPUT-MARKER" and 1,000 lines for the
//     first), --fake-subagent (first turn starts a subagent, which has its own log, and says that it finished),
//     --fake-long-replies (first turn adds 8,000 and 8,001 byte
//     replies), --fake-api-error (first turn writes "API Error: 401 invalid credential" and ends like --fake-fail),
//     --fake-transcript-bulk=<n> (the first session file holds exactly n entries, sent by one flush at the first turn
//     end), --fake-unflushed (the first typed line is sent, then one more reply "UNFLUSHED-MARKER" is appended unflushed; the next
//     flush, a turn end or the end flush, sends it; that turn stays open until a `release-turn` file exists),
//     --fake-bad-transcript-lines (after `session started`, three malformed transcript lines go to log and pane),
//     --fake-usage (the first turn also writes Claude-shaped usage rows that the adapter turns into `agentdesk: usage`
//     lines: msg_fake_1 as a placeholder then final row, msg_fake_2, its retry msg_fake_2r and msg_fake_3 on a second
//     model, 3050 tokens in all; every later turn writes one fake-model-a call with fresh ids, 240 tokens; the mode is kept
//     in $FAKE_VOLUME_DIR/usage-mode because a resumed pod gets no prompt),
//     --fake-usage-unpriced (like --fake-usage with fake-model-unpriced as the second model).
// The launch line is `agentdesk: agent <AGENT, default claude> model <AGENT_MODEL or default> effort <AGENT_EFFORT or default> endpoint <scheme://host[:port] of
// ANTHROPIC_BASE_URL or default>`, built by the same rules as the runner's. The fake pod prints it first (before the
// resume-failed exit 79 and the setup-failed exit 78, where the real runner prints none) so the e2e can read the first
// log line; the real runner prints it just before the tmux session starts. setup_test prints none, like the runner.
//   - RUN_PHASE (a fresh start of a Job with a `setup` init container; the gateway passes the agent container's env, so
//     `agent`): the prepare lines (git identity, `setup-env <NAME> <12 hex>` for each E2E_ name, checkout and the
//     setup markers) go to `setup-log` (the init container's log), the `started` marker is created only after the setup result
//     (a failed setup exits 78 with no `started`), and `log` holds the agent's lines (launch line, env hashes, plugins,
//     session started, turns). `prepare` alone writes only the prepare lines, no launch line, and exits 0 (no `started`). Unset keeps one
//     log and `started` at once. A resume ignores it.
//   - AGENTDESK_PLUGINS_IN_SETUP=1 (two phases only): the plugin step is in `setup-log`, after the checkout and before the
//     setup markers, and not in `log`, as in the runner. `--fake-plugin-fetch=<https URL>` in PROMPT makes the plugin step
//     GET the URL over the route of the phase it runs in (nothing else is downloaded) and log
//     `agentdesk: plugin installed|failed fetched@e2e`: installed on a 200 answer only.
// PROMPT is untrusted text: it is only written to files and searched with `includes`, never executed.
import { spawnSync } from 'node:child_process';
import { createHash, randomUUID } from 'node:crypto';
import { request as httpRequest } from 'node:http';
import { connect as h2Connect } from 'node:http2';
import { Agent as HttpsAgent, request as httpsRequest } from 'node:https';
import { connect as tlsConnect } from 'node:tls';
import {
  appendFileSync,
  existsSync,
  mkdirSync,
  readFileSync,
  realpathSync,
  statSync,
  unlinkSync,
  writeFileSync,
} from 'node:fs';
import { join } from 'node:path';
import { StringDecoder } from 'node:string_decoder';
import { pathToFileURL } from 'node:url';

// The agent plugin's runner dir (FAKE_AGENT_RUNNER_DIR, e.g. plugins/claude-agent/runner) holds the pieces the pod
// borrows from the real agent: `transcript.mjs` (the adapter) and `fake/fake-claude-log.mjs` (builders for the agent's
// session log). Unset or missing means an old image: no session log, nothing sent. There is no default path into the image.
const runnerDir = process.env.FAKE_AGENT_RUNNER_DIR ?? '';
const logLibPath = runnerDir === '' ? '' : join(runnerDir, 'fake', 'fake-claude-log.mjs');
const noEntry = () => ({});
const logLib =
  logLibPath !== '' && existsSync(logLibPath)
    ? await import(pathToFileURL(logLibPath).href)
    : { appendEntry: () => {}, replyEntry: noEntry, toolResultEntry: noEntry, usageEntry: noEntry, userEntry: noEntry };
const { agentFinishedEntry, appendEntry, replyEntry, toolResultEntry, usageEntry, userEntry, writeSubagentLog } =
  logLib;

const dir = process.argv[2];
if (!dir) process.exit(64);
const file = (n) => join(dir, n);
const prompt = process.env.PROMPT ?? '';
const setupScript = process.env.SETUP_SCRIPT ?? '';
const setupTest = process.env.RUN_MODE === 'setup_test';
const resume = process.env.RUN_MODE === 'resume';
const phase = resume ? '' : (process.env.RUN_PHASE ?? '');
const twoPhase = phase === 'prepare' || phase === 'agent';
const authorName = process.env.RUN_AUTHOR_NAME ?? '';
const authorEmail = process.env.RUN_AUTHOR_EMAIL ?? '';
const volumeDir = process.env.FAKE_VOLUME_DIR ?? '';
const volumeFile = (n) => join(volumeDir, n);
const turnMs = Number.parseInt(process.env.FAKE_TURN_MS ?? '', 10) || 2000;
const maxLifeMs = Number.parseInt(process.env.FAKE_MAX_LIFE_MS ?? '', 10) || 60 * 60 * 1000;
const TICK_MS = 50;
const adapterPath =
  process.env.FAKE_TRANSCRIPT_ADAPTER ??
  (logLibPath !== '' && existsSync(logLibPath) ? join(runnerDir, 'transcript.mjs') : '');
// A resumed pod gets no prompt (the real job spec sets none), so the usage mode is kept on the volume.
const usageFile = volumeDir === '' ? '' : volumeFile('usage-mode');
const usageMode = resume
  ? usageFile !== '' && existsSync(usageFile)
    ? readFileSync(usageFile, 'utf8')
    : ''
  : prompt.includes('--fake-usage-unpriced')
    ? 'unpriced'
    : prompt.includes('--fake-usage')
      ? 'priced'
      : '';
if (!resume && usageMode !== '' && usageFile !== '') {
  mkdirSync(volumeDir, { recursive: true });
  writeFileSync(usageFile, usageMode);
}
const usageOn = usageMode !== '';
const usageModelB = usageMode === 'unpriced' ? 'fake-model-unpriced' : 'fake-model-b';
const bulkMatch = /--fake-transcript-bulk=(\d+)/.exec(prompt);
const transcriptOn =
  volumeDir !== '' &&
  !setupTest &&
  adapterPath !== '' &&
  existsSync(adapterPath) &&
  !prompt.includes('--fake-no-transcript');

const b64 = (t) => Buffer.from(t, 'utf8').toString('base64');
const log = (line) => appendFileSync(file('log'), `${line}\n`);
// The prepare phase's lines: the setup init container's log when the Job has one, else the one log.
const prepLog = (line) => appendFileSync(file(twoPhase ? 'setup-log' : 'log'), `${line}\n`);

// Run activity (a fresh pod only; a resumed pod reports none of its own). The prompt flag picks the scenario, written as
// `agentdesk: activity <base64 JSON>` lines (wire shape: contracts ActivityWireLine) with one seq counter:
//   --fake-activity              one running task, three subagents (two end at half the turn), one background job;
//                                every item still open closes just before the turn-end state line
//   --fake-activity-background   a task plus a helper "ABC" that is never closed: it outlives the main agent's Stop
//   --fake-activity-no-subagents the capabilities are reported but only a task runs
//   --fake-question              like no-subagents, for a turn that ends on a question with no helper
//   --fake-question-helper       a task plus the helper, which is still running when the question is asked
const activityMode =
  resume || setupTest
    ? ''
    : prompt.includes('--fake-activity-background')
      ? 'background'
      : prompt.includes('--fake-activity-no-subagents')
        ? 'no-subagents'
        : prompt.includes('--fake-activity')
          ? 'full'
          : prompt.includes('--fake-question-helper')
            ? 'question-helper'
            : prompt.includes('--fake-question')
              ? 'question'
              : '';
const HELPER_ID = 'fake-helper';
const activityOpen = new Map(); // id -> { kind, text, source, startedAt }
let activitySeq = 0;
const activityOp = (kind, id, text, status, source) => {
  activitySeq += 1;
  const now = new Date().toISOString();
  const known = activityOpen.get(id);
  const startedAt = known?.startedAt ?? now;
  if (status === 'running') activityOpen.set(id, { kind, text, source, startedAt });
  else activityOpen.delete(id);
  return {
    kind,
    id,
    text,
    status,
    source,
    seq: activitySeq,
    startedAt,
    ...(status === 'running' ? {} : { endedAt: now }),
  };
};
const emitActivity = (ops, caps) =>
  log(`agentdesk: activity ${b64(JSON.stringify({ v: 1, ...(caps ? { caps } : {}), ops }))}`);
const closeActivity = (ids) =>
  emitActivity(
    ids.flatMap((id) => {
      const o = activityOpen.get(id);
      return o ? [activityOp(o.kind, id, o.text, 'completed', o.source)] : [];
    }),
  );
let activityStarted = false;
// Called as the first turn starts: opens the scenario's items and schedules the mid-turn endings.
function startActivity() {
  if (activityMode === '' || activityStarted) return;
  activityStarted = true;
  const ops = [activityOp('task', 'fake-task-1', 'Fake task', 'running', 'declared')];
  if (activityMode === 'full') {
    for (const n of [1, 2, 3])
      ops.push(activityOp('subagent', `fake-sub-${n}`, `Fake subagent ${n}`, 'running', 'delegated'));
    ops.push(activityOp('background', 'fake-bg-1', 'Fake background job', 'running', 'observed'));
    setTimeout(() => closeActivity(['fake-sub-1', 'fake-sub-2']), turnMs / 2);
  }
  if (activityMode === 'background' || activityMode === 'question-helper') {
    ops.push(activityOp('subagent', HELPER_ID, 'ABC', 'running', 'delegated'));
  }
  emitActivity(ops, { tasks: 'reported', subagents: 'reported', background: 'reported' });
}
// Called as the turn ends: everything still open closes, except a helper that outlives the main agent's Stop.
function endActivity() {
  const keepHelper = activityMode === 'background' || activityMode === 'question-helper';
  const ids = [...activityOpen.keys()].filter((id) => !(keepHelper && id === HELPER_ID));
  if (ids.length > 0) closeActivity(ids);
}
// Same rules as the launch line in images/runner/entrypoint.sh, so a line that passes here is one the runner prints:
// the model and the address keep only the characters of a model id / address (letters, digits and . _ : / @ [ ] + -),
// anything else becomes ?. The address is cut from the typed text (no URL parsing, so host case and a default port stay)
// to scheme://host[:port]; userinfo, an odd scheme or host, or no `://` print as default.
const LAUNCH_SAFE = /[^A-Za-z0-9._:/@+[\]-]/gu;
const launchEndpoint = (address) => {
  const sep = address.indexOf('://');
  if (sep < 0) return 'default';
  const scheme = address.slice(0, sep);
  const rest = address.slice(sep + 3).split(/[/?#]/u)[0];
  if (!/^[A-Za-z][A-Za-z0-9+.-]*$/u.test(scheme)) return 'default';
  if (!/^([A-Za-z0-9._-]+|\[[0-9A-Fa-f:.]+\])(:[0-9]+)?$/u.test(rest)) return 'default';
  return `${scheme}://${rest}`;
};
// Where each agent kind keeps its address (spike.json of each kind): claude reads ANTHROPIC_BASE_URL; codex has no address
// field, and neither has gemini-cli; github-copilot-cli reads AGENTDESK_COPILOT_BASE_URL (its own provider only); opencode has no env variable, only the inline provider config (provider.agentdesk.options.baseURL), which never
// holds the key. A kind not in this table is refused.
const inlineBaseUrl = (raw) => {
  try {
    const url = JSON.parse(raw)?.provider?.agentdesk?.options?.baseURL;
    return typeof url === 'string' ? url : '';
  } catch {
    return '';
  }
};
const ENDPOINT_OF = {
  claude: () => process.env.ANTHROPIC_BASE_URL ?? '',
  codex: () => '',
  'gemini-cli': () => '',
  'github-copilot-cli': () => process.env.AGENTDESK_COPILOT_BASE_URL ?? '',
  opencode: () => inlineBaseUrl(process.env.OPENCODE_CONFIG_CONTENT ?? ''),
};
const agentKind = process.env.AGENT || 'claude';
// Like the runner's entrypoint: an unknown kind (antigravity included) exits 2 before anything starts; the value is never logged.
if (!Object.hasOwn(ENDPOINT_OF, agentKind)) {
  log('agentdesk: unsupported agent');
  process.exit(2);
}
const launchLine = () => {
  // Like the runner's agent_launch_model for OpenCode: the inline provider's agentdesk/ prefix is not shown.
  const raw = process.env.AGENT_MODEL ?? '';
  const shown =
    agentKind === 'opencode' && (process.env.OPENCODE_CONFIG_CONTENT ?? '') !== ''
      ? raw.replace(/^agentdesk\//, '')
      : raw;
  const model = shown || 'default';
  const effort = (process.env.AGENT_EFFORT ?? '') || 'default';
  const address = ENDPOINT_OF[agentKind]();
  const endpoint = launchEndpoint(address);
  log(
    `agentdesk: agent ${agentKind} model ${model.replace(LAUNCH_SAFE, '?')} effort ${effort.replace(LAUNCH_SAFE, '?')} endpoint ${endpoint.replace(LAUNCH_SAFE, '?')}`,
  );
};
const logIdentity = () => {
  if (authorName !== '' && authorEmail !== '') prepLog(`agentdesk: git identity ${authorName} ${authorEmail}`);
};
// A test seam for project env: the hash of each E2E_ variable and of FAKE_BOARD_TOKEN (never the value), and the raw value of one variable only
// when the prompt names it. The value is data: hashed or printed, never executed.
const logSetupEnv = () => {
  for (const [name, value] of Object.entries(process.env)) {
    if (!name.startsWith('E2E_')) continue;
    prepLog(
      `agentdesk: setup-env ${name} ${createHash('sha256')
        .update(value ?? '')
        .digest('hex')
        .slice(0, 12)}`,
    );
  }
};
// The env and file hash lines of logEnv, kept so the final scrollback shows them too (the only log a person reads).
const seamLines = [];
const logEnv = () => {
  const hash12 = (v) => createHash('sha256').update(v).digest('hex').slice(0, 12);
  const credentialNames = new Set(
    (process.env.AGENTDESK_CREDENTIAL_ENV ?? '')
      .split(',')
      .map((n) => n.trim())
      .filter((n) => n !== ''),
  );
  const tokenFile = process.env.AGENTDESK_TOKEN_FILE ?? '';
  if (tokenFile !== '' && existsSync(tokenFile)) {
    const fileLine = `agentdesk: file workspace-token ${hash12(readFileSync(tokenFile))}`;
    log(fileLine);
    seamLines.push(fileLine);
  }
  for (const [name, value] of Object.entries(process.env)) {
    // FAKE_BOARD_TOKEN is what the fake board plugin hands the pod (ADR 0107): proof it arrived, never its value.
    if (!name.startsWith('E2E_') && name !== 'FAKE_BOARD_TOKEN' && !credentialNames.has(name)) continue;
    const envLine = `agentdesk: env ${name} ${createHash('sha256')
      .update(value ?? '')
      .digest('hex')
      .slice(0, 12)}`;
    log(envLine);
    seamLines.push(envLine);
  }
};
// Logs the raw value now and returns its pane write; a fresh start runs that write only after the volume dir exists
// (and its pane copy is reset), because pane() mirrors to the volume.
const echoEnv = () => {
  const m = /--fake-echo-env=([A-Za-z0-9_]+)/.exec(prompt);
  const name = m ? m[1] : '';
  const listed = (process.env.AGENTDESK_CREDENTIAL_ENV ?? '').split(',').map((n) => n.trim());
  // E2E_ names echo any value; a listed credential name echoes only a broker placeholder, never a real value.
  const allowed =
    name.startsWith('E2E_') ||
    (listed.includes(name) && /^\S*agentdesk-placeholder-[0-9a-f]{32}$/.test(process.env[name] ?? ''));
  const value = allowed ? process.env[name] : undefined;
  if (value === undefined) return () => {};
  log(value);
  return () => pane(`${value}\r\n`);
};
// Broker calls: a host the pod's list does not name is called direct; the rest go through HTTPS_PROXY with an HTTP
// CONNECT tunnel, even for a NO_PROXY host, trusting BROKER_CA_PATH. An unset list sends everything through the proxy.
const callFieldOk = (v) => typeof v === 'string' && v !== '';
// Where calls go now: setup's route until setup has passed, then the pod's own env (the agent container's). Its proxy
// URL holds the proxy key, so a route is never logged.
let route = !resume && process.env.FAKE_SETUP_ROUTE ? JSON.parse(process.env.FAKE_SETUP_ROUTE) : process.env;
// Connections that outlive one call, made in setup: in a real pod they end with the setup container.
const setupConnections = [];
function switchToAgentRoute() {
  route = process.env;
  for (const connection of setupConnections.splice(0)) connection.destroy();
}
const tunnelTo = (proxyUrl, target) =>
  new Promise((resolve, reject) => {
    const proxy = new URL(proxyUrl);
    // Like a real client, send the credentials of the proxy URL (the grant name and the proxy key) as Basic proxy auth.
    const proxyAuth =
      proxy.username === '' && proxy.password === ''
        ? {}
        : {
            'Proxy-Authorization': `Basic ${Buffer.from(`${decodeURIComponent(proxy.username)}:${decodeURIComponent(proxy.password)}`).toString('base64')}`,
          };
    const req = httpRequest({
      host: proxy.hostname.replace(/^\[|\]$/g, ''),
      port: proxy.port,
      method: 'CONNECT',
      path: `${target.hostname}:${target.port || '443'}`,
      headers: proxyAuth,
    });
    req.on('connect', (res, socket) => {
      if (res.statusCode === 200) resolve(socket);
      else {
        socket.destroy();
        reject(new Error(`proxy ${res.statusCode}`));
      }
    });
    req.on('error', reject);
    req.setTimeout(5000, () => req.destroy(new Error('proxy timeout')));
    req.end();
  });
// How a call reaches its host: the TLS trust and server name, where to connect (the CONNECT tunnel's socket unless
// the host is called direct), and `ownDial` when a plain request to the URL would connect somewhere else.
const routeTo = async (target) => {
  if (target.protocol !== 'https:') throw new Error('https only');
  const listed = route.AGENTDESK_BROKER_HOSTS;
  const direct = listed !== undefined && !listed.split(',').includes(`${target.hostname}:${target.port || '443'}`);
  const caPath = (direct ? process.env.FAKE_DIRECT_CA_PATH : route.BROKER_CA_PATH) ?? '';
  const trust = caPath !== '' ? { ca: readFileSync(caPath) } : {};
  if (direct) {
    // As the gateway dials a dev host: on loopback, with the `localhost` leaf of the dev CA (FAKE_DIRECT_CA_PATH).
    const devPort = Number(process.env.FAKE_DEV_HOSTS_PORT ?? 0);
    if (devPort > 0 && target.hostname.endsWith('.e2e.test')) {
      return { trust, to: { host: '127.0.0.1', port: devPort }, servername: 'localhost', ownDial: true };
    }
    const to = { host: target.hostname, port: Number(target.port || 443) };
    return { trust, to, servername: target.hostname, ownDial: false };
  }
  const proxyUrl = route.HTTPS_PROXY ?? '';
  if (proxyUrl === '') throw new Error('no HTTPS_PROXY');
  const to = { socket: await tunnelTo(proxyUrl, target) };
  return { trust, to, servername: target.hostname, ownDial: true };
};
// An agent that has one TLS connection for every call it is given; once that closes, its calls fail.
const oneConnection = async (target) => {
  const openedOn = route;
  const { trust, to, servername } = await routeTo(target);
  const connection = tlsConnect({ ...to, servername, ...trust });
  const agent = new HttpsAgent({ keepAlive: true, maxSockets: 1 });
  agent.createConnection = () => {
    if (connection.destroyed) throw new Error('connection closed'); // a request on it would never end
    return connection;
  };
  if (openedOn !== process.env) {
    if (route === openedOn) setupConnections.push(connection);
    else connection.destroy(); // the switch came while the tunnel was opening
  }
  return agent;
};
// One HTTP/2 request on a TLS connection of its own. It has no total limit: only 15 s without data ends it.
const h2Call = async (call, target) => {
  const { trust, to, servername } = await routeTo(target);
  const session = h2Connect(target.origin, {
    createConnection: () => tlsConnect({ ...to, servername, ALPNProtocols: ['h2'], ...trust }),
  });
  return new Promise((resolve, reject) => {
    session.on('error', reject);
    const path = `${target.pathname}${target.search}`;
    const stream = session.request({ ':method': call.method, ':path': path, ...call.headers });
    let status = 0;
    const chunks = [];
    stream.on('response', (headers) => (status = headers[':status']));
    stream.on('data', (c) => chunks.push(c));
    stream.on('error', reject);
    stream.on('close', () => {
      session.close();
      if (stream.rstCode === 0 && status !== 0) resolve({ status, body: Buffer.concat(chunks) });
      else reject(new Error(`stream closed early (${stream.rstCode})`));
    });
    stream.setTimeout(15_000, () => stream.destroy(new Error('call timeout')));
    stream.end(typeof call.body === 'string' ? call.body : undefined);
  });
};
const brokerCall = async (given, agent) => {
  // Padded here: a body of many MiB is too large to pass in the list of calls.
  const call = given.padTo ? { ...given, body: String(given.body ?? '').padEnd(given.padTo, ' ') } : given;
  const target = new URL(call.url);
  if (target.protocol !== 'https:') throw new Error('https only');
  if (call.h2 === true) return h2Call(call, target);
  let route = { agent };
  if (!agent) {
    const { trust, to, servername, ownDial } = await routeTo(target);
    // A connection of our own leaves the URL's host in the Host header; without an agent Node takes 80 as the default port.
    route = ownDial ? { createConnection: () => tlsConnect({ ...to, servername, ...trust }), defaultPort: 443 } : trust;
  }
  return new Promise((resolve, reject) => {
    const req = httpsRequest(target, { method: call.method, headers: call.headers ?? {}, ...route }, (res) => {
      const chunks = [];
      res.on('data', (c) => chunks.push(c));
      res.on('end', () => resolve({ status: res.statusCode ?? 0, body: Buffer.concat(chunks) }));
      res.on('error', reject);
    });
    req.on('error', reject);
    req.setTimeout(call.waitMs ?? 5000, () => req.destroy(new Error('call timeout')));
    req.end(typeof call.body === 'string' ? call.body : undefined);
  });
};
const runBrokerCalls = (encoded) => {
  let calls;
  try {
    calls = JSON.parse(Buffer.from(encoded, 'base64').toString('utf8'));
  } catch {
    log('agentdesk: broker-calls invalid');
    return;
  }
  if (!Array.isArray(calls)) {
    log('agentdesk: broker-calls invalid');
    return;
  }
  const sessions = new Map(); // session name -> { agent, last }
  const inSession = (call) => {
    let session = sessions.get(call.session);
    if (!session) sessions.set(call.session, (session = { agent: null, last: Promise.resolve() }));
    const done = session.last.then(async () => {
      session.agent ??= await oneConnection(new URL(call.url));
      return brokerCall(call, session.agent);
    });
    session.last = done.catch(() => {}); // the caller reports the failure
    return done;
  };
  for (const call of calls) {
    if (!call || !callFieldOk(call.name) || !callFieldOk(call.method) || !callFieldOk(call.url)) {
      log('agentdesk: broker-calls invalid');
      continue;
    }
    const name = call.name.replace(LAUNCH_SAFE, '?').replace(/\s/g, '?');
    // A setup test's log shows a person only the `setup| ` lines, so the result (never the body) goes there too.
    const report = (result, body) => {
      log(`agentdesk: broker-call ${name} ${result} ${body}`);
      if (setupTest) prepLog(`setup| broker-call ${name} ${result}`);
    };
    (callFieldOk(call.session) ? inSession(call) : brokerCall(call)).then(
      (r) => report(r.status, r.body.toString('base64')),
      (err) => report('error', b64(String(err?.message ?? err))),
    );
  }
};
// The prompt's calls are the agent's, so they wait for its phase.
const runPromptCalls = () => {
  const m = /--fake-broker-calls=([A-Za-z0-9+/=]+)/.exec(prompt);
  if (m) runBrokerCalls(m[1]);
};
const startBrokerCalls = () => {
  // Calls a test queues later in the run: the file is read once, then removed.
  setInterval(() => {
    const f = file('broker-calls');
    if (!existsSync(f)) return;
    const encoded = readFileSync(f, 'utf8').trim();
    unlinkSync(f);
    runBrokerCalls(encoded);
  }, TICK_MS);
};
const pane = (text) => {
  appendFileSync(file('pane'), text);
  if (volumeDir !== '' && !setupTest) appendFileSync(volumeFile('pane'), text);
};

// The prompt a requeued run gets, read from the agent's commands.sh (`${RUN_CONTINUE:+"..."}`, with `-i ` before the
// text for Gemini CLI), never copied here.
const continuePrompt = () => {
  const commands = runnerDir === '' ? '' : join(runnerDir, 'commands.sh');
  if (commands === '' || !existsSync(commands)) return '';
  return /\$\{RUN_CONTINUE:\+(?:-i )?"([^"]*)"\}/.exec(readFileSync(commands, 'utf8'))?.[1] ?? '';
};

// Claude-shaped session log on the fake volume (nothing when the transcript is off, like an old image).
const workspaceDir = () => volumeFile('workspace');
let sessionPath = '';
let flushSuppressed = false;
function initSession() {
  if (!transcriptOn) return;
  mkdirSync(workspaceDir(), { recursive: true });
  const slug = realpathSync(workspaceDir()).replace(/[^A-Za-z0-9]/g, '-');
  const projectDir = join(volumeFile('home'), '.claude', 'projects', slug);
  mkdirSync(projectDir, { recursive: true });
  const idFile = volumeFile('claude-session-id');
  if (!existsSync(idFile)) writeFileSync(idFile, randomUUID());
  sessionPath = join(projectDir, `${readFileSync(idFile, 'utf8').trim()}.jsonl`);
}
const record = (entry) => {
  if (sessionPath !== '') appendEntry(sessionPath, entry);
};
function flushTranscript() {
  if (sessionPath === '' || flushSuppressed) return;
  const home = volumeFile('home');
  const stateDir = join(home, '.agentdesk');
  spawnSync(process.execPath, [adapterPath, 'flush'], {
    cwd: workspaceDir(),
    env: { ...process.env, HOME: home, AGENTDESK_STATE_DIR: stateDir, AGENTDESK_STATUS_OUT: file('log') },
    timeout: 5000,
    stdio: 'ignore',
  });
}
// Turns are counted on the volume so a resumed pod continues "Fake agent reply <n>".
function nextTurnNo() {
  if (volumeDir === '') return 1;
  const f = volumeFile('turns');
  const n = (existsSync(f) ? Number.parseInt(readFileSync(f, 'utf8'), 10) || 0 : 0) + 1;
  writeFileSync(f, String(n));
  return n;
}
// --fake-tools: what each call gave back, in the shapes the CLI prints from.
function recordResults() {
  const lines = Array.from({ length: 1000 }, (_, i) => `output line ${i + 1}`).join('\n');
  const patch = [{ oldStart: 7, oldLines: 2, newStart: 7, newLines: 2, lines: [' same', '-old', '+new'] }];
  record(toolResultEntry('toolu_bash', 'ok', { result: { stdout: `OUTPUT-MARKER\n${lines}`, stderr: '' } }));
  record(toolResultEntry('toolu_edit', 'ok', { result: { structuredPatch: patch } }));
  record(toolResultEntry('toolu_write', 'ok', { result: { type: 'create', content: 'one\ntwo\n' } }));
  record(toolResultEntry('toolu_read', 'READ-MARKER', { result: { type: 'text', file: { content: 'READ-MARKER' } } }));
  record(toolResultEntry('toolu_failed', 'Exit code 2\nno such folder', { failed: true }));
}
// --fake-subagent: its own log beside the session's, and the notice that it finished.
function recordSubagent() {
  record(toolResultEntry('toolu_agent', 'started', { result: { status: 'async_launched' } }));
  writeSubagentLog(sessionPath, 'toolu_agent', [
    userEntry('SUBAGENT-TASK'),
    replyEntry('Searching.', {
      tools: [{ id: 'toolu_child', name: 'Bash', input: { command: 'grep -rn total src' } }],
    }),
    toolResultEntry('toolu_child', 'ok', { result: { stdout: 'src/a.cs:3', stderr: '' } }),
    replyEntry('SUBAGENT-ANSWER'),
  ]);
  record(agentFinishedEntry('Find callers'));
}
// --fake-usage rows: the first turn of a fresh pod writes the fixed set, every later turn one call with fresh ids.
function recordUsage(first) {
  const call = (id, model, input, output, extra = {}) =>
    record(usageEntry({ messageId: `msg_${id}`, requestId: `req_${id}`, model, input, output, ...extra }));
  if (!first) {
    const id = randomUUID();
    call(id, 'fake-model-a', 200, 40);
    return;
  }
  call('fake_1', 'fake-model-a', 1000, 1, { cacheRead: 500, cacheCreation5m: 100 });
  call('fake_2', 'fake-model-a', 300, 50);
  call('fake_2r', 'fake-model-a', 300, 50);
  call('fake_3', usageModelB, 400, 100, { cacheCreation1h: 50 });
  call('fake_1', 'fake-model-a', 1000, 200, { cacheRead: 500, cacheCreation5m: 100 });
}
function afterSessionStarted(fresh) {
  if (fresh && bulkMatch) {
    const total = Number.parseInt(bulkMatch[1], 10);
    for (let i = 1; i < total; i += 1) record(replyEntry(`bulk reply ${i}`));
    flushSuppressed = true;
  }
  flushTranscript();
  if (prompt.includes('--fake-bad-transcript-lines')) {
    for (const body of ['A'.repeat(12001), '!!!', b64('{"id":"a b","kind":"agent","text":"x"}')]) {
      log(`agentdesk: transcript ${body}`);
      pane(`agentdesk: transcript ${body}\r\n`);
    }
  }
}

let finished = false;
function finish(code, endReason) {
  if (finished) return;
  finished = true;
  flushSuppressed = false;
  flushTranscript();
  log('agentdesk: final scrollback begin');
  const screen = existsSync(file('pane')) ? readFileSync(file('pane'), 'utf8') : '';
  for (const line of screen.split(/\r?\n/)) if (line.length > 0) log(line);
  // The fake pod's seam: it simulates what the pane shows by repeating its hash lines here. The real runner prints no
  // such lines.
  for (const line of seamLines) log(line);
  log('agentdesk: final scrollback end');
  if (endReason) log(`agentdesk: session ended reason=${endReason} code=${code}`);
  writeFileSync(file('exit'), String(code));
  process.exit(code);
}

// A pod killed from outside (OOM, node loss): no flush, no scrollback and no end line.
function hardKill() {
  writeFileSync(file('exit'), '137');
  process.exit(137);
}

const bornAt = Date.now();
const expired = () => Date.now() - bornAt > maxLifeMs;

if (prompt.includes('--fake-pending')) {
  // Never starts. Ends when killed (deleteJob kills the process group) or after the max lifetime.
  setInterval(() => {
    if (existsSync(file('kill')) || expired()) process.exit(0);
  }, TICK_MS);
} else {
  if (!twoPhase) writeFileSync(file('started'), new Date().toISOString());
  let settleSetup = () => {}; // logs the setup result (and ends a failed real run); held by `--fake-setup-hold`
  // The fake installs nothing: the script names the results a test wants to see.
  const named = [...setupScript.matchAll(/--fake-plugin-(installed|failed)=([A-Za-z0-9._@-]+)/g)];
  const pluginsInSetup = twoPhase && process.env.AGENTDESK_PLUGINS_IN_SETUP === '1';
  const pluginUrl = /--fake-plugin-fetch=(https:\/\/[A-Za-z0-9._/-]+)/.exec(prompt)?.[1];
  // Synchronous unless the step has a URL to fetch: the caller awaits only then.
  const logPlugins = (write, fetched) => {
    write('agentdesk: plugins begin');
    for (const [, state, id] of named) write(`agentdesk: plugin ${state} ${id}`);
    if (fetched !== undefined) write(`agentdesk: plugin ${fetched} fetched@e2e`);
    write('agentdesk: plugins end');
  };
  const fetchPlugin = () =>
    brokerCall({ name: 'plugin', method: 'GET', url: pluginUrl }).then(
      (r) => (r.status === 200 ? 'installed' : 'failed'),
      () => 'failed',
    );
  let setupResult = '';
  let startFresh = null; // the fresh start's tail, from the volume marker to the pane banner
  if (!setupTest && phase !== 'prepare') launchLine();
  startBrokerCalls();
  if (resume) {
    if (volumeDir === '' || !existsSync(volumeFile('session-started'))) {
      log('agentdesk: resume failed (no saved session)');
      writeFileSync(file('exit'), '79');
      process.exit(79);
    }
    logIdentity();
    logEnv();
    initSession();
    log('agentdesk: session resumed');
    log('agentdesk: session started');
    afterSessionStarted(false);
    // Replay the saved conversation into this pod's pane (not mirrored again: the volume already holds it).
    if (existsSync(volumeFile('pane'))) writeFileSync(file('pane'), readFileSync(volumeFile('pane')));
    // RESUME_NOTE is the continued session's first message (the runner passes it to `claude --continue`): pane text only.
    const resumeNote = process.env.RESUME_NOTE ?? '';
    if (resumeNote !== '') appendFileSync(file('pane'), `${resumeNote}\r\n`);
    // RUN_CONTINUE: the runner's fixed prompt is the continued session's first message: pane text only, like the note.
    if (process.env.RUN_CONTINUE === '1') {
      const text = continuePrompt();
      if (text !== '') appendFileSync(file('pane'), `${text}\r\n`);
    }
    echoEnv()();
  } else {
    logIdentity();
    if (twoPhase) logSetupEnv();
    if (phase !== 'prepare') logEnv();
    const echoToPane = echoEnv();
    prepLog(`agentdesk: checkout ${'0'.repeat(40)}`);
    // With a setup container the plugins step runs in the agent container, after setup, unless the Job says `setup`
    // installs them (the runner's order).
    if (!twoPhase || pluginsInSetup) {
      logPlugins(pluginsInSetup ? prepLog : log, pluginUrl === undefined ? undefined : await fetchPlugin());
    }
    if (setupScript === '') {
      prepLog('agentdesk: setup skipped (no script)');
    } else {
      prepLog('agentdesk: setup begin');
      settleSetup = () => {
        const setupFailed = setupScript.includes('--fake-setup-fail');
        setupResult = setupFailed ? 'agentdesk: setup failed exit=1' : 'agentdesk: setup passed';
        prepLog(setupResult);
        if (setupFailed && !setupTest) {
          writeFileSync(file('exit'), '78');
          process.exit(78);
        }
      };
    }
    startFresh = () => {
      if (volumeDir !== '' && !setupTest) {
        mkdirSync(volumeDir, { recursive: true });
        writeFileSync(volumeFile('pane'), '');
        writeFileSync(volumeFile('session-started'), new Date().toISOString());
        if (prompt.includes('--fake-long-turn')) writeFileSync(volumeFile('long-turn'), '');
      }
      echoToPane();
      initSession();
      if (!setupTest) record(userEntry(prompt));
      log('agentdesk: session started');
      afterSessionStarted(true);
      if (setupTest) pane('$ ');
      else {
        pane('\u001b[1mFake Claude Code\u001b[0m (agentdesk fake pod)\r\n> ');
        pane(`${prompt.split(/\r?\n/).join('\r\n')}\r\n`);
      }
    };
  }

  function runTurns() {
    const apiError = !resume && prompt.includes('--fake-api-error');
    const fail = prompt.includes('--fake-fail') || apiError;
    const exitOk = !resume && prompt.includes('--fake-exit-ok');
    const hangOnStop = prompt.includes('--fake-hang-on-stop');
    const slowEnd = prompt.includes('--fake-slow-end');
    const done = prompt.includes('--fake-done');
    const background = prompt.includes('--fake-background');
    // A resume whose note is a person's answer from the ticket starts a turn, as `claude --continue "<answer>"` does.
    const replyResume = resume && /^Agent Desk: .* answered on the ticket:\n/.test(process.env.RESUME_NOTE ?? '');
    // A resumed pod gets no prompt: an answered agent is still working when the run was started with --fake-long-turn.
    const longTurn = prompt.includes('--fake-long-turn') || (replyResume && existsSync(volumeFile('long-turn')));
    // A turn that ends while the helper still works is not a question: the run keeps running (ADR-0108).
    const endLine = done
      ? `agentdesk: state done declared ${b64('Fake agent finished')}`
      : activityMode === 'background'
        ? 'agentdesk: state waiting background'
        : `agentdesk: state needs_input declared ${b64('Fake agent is waiting')}`;
    // A line typed while a turn is in progress queues one more turn after it (like a prompt typed mid-turn).
    const recordTurnEnd = (n) => {
      if (sessionPath === '') return;
      const first = n === 1 && !resume;
      if (first && bulkMatch) {
        flushSuppressed = false;
        flushTranscript();
        return;
      }
      const tools = [];
      if (first && prompt.includes('--fake-tools')) {
        tools.push(
          { id: 'toolu_bash', name: 'Bash', input: { command: 'dotnet test' } },
          { id: 'toolu_edit', name: 'Edit', input: { file_path: 'src/Edit.cs' } },
          { id: 'toolu_write', name: 'Write', input: { file_path: 'src/Write.cs' } },
          { id: 'toolu_read', name: 'Read', input: { file_path: 'src/Read.cs' } },
          // The CLI prints `pattern: "…"`, 11 chars around the pattern: these are exactly 200 and 201 chars.
          { name: 'Grep', input: { pattern: 'x'.repeat(189) } },
          { name: 'Grep', input: { pattern: 'y'.repeat(190) } },
          { id: 'toolu_failed', name: 'Bash', input: { command: 'ls missing' } },
        );
      }
      const subagent = first && prompt.includes('--fake-subagent');
      if (subagent) tools.push({ id: 'toolu_agent', name: 'Agent', input: { description: 'Find callers' } });
      if (first && apiError) record(replyEntry('API Error: 401 invalid credential', { apiError: true }));
      else {
        record(
          replyEntry(`Fake agent reply ${n}`, {
            thinking: first && prompt.includes('--fake-thinking') ? 'THINKING-MARKER' : undefined,
            tools,
          }),
        );
      }
      if (first && prompt.includes('--fake-tools')) recordResults();
      if (subagent) recordSubagent();
      if (usageOn) recordUsage(first);
      if (first && prompt.includes('--fake-long-replies')) {
        record(replyEntry('a'.repeat(8000)));
        record(replyEntry('b'.repeat(8001)));
      }
      flushTranscript();
    };
    let turnTimer = null;
    let unflushedDone = false;
    let queued = 0;
    const endTurn = () => {
      turnTimer = null;
      // --fake-unflushed: the turn of the typed line stays open until `release-turn`, so no turn-end flush can send the marker.
      // --fake-long-turn: every turn stays open the same way, like an agent still working at its time limit.
      if ((unflushedDone || longTurn) && !existsSync(file('release-turn'))) {
        turnTimer = setTimeout(endTurn, TICK_MS);
        return;
      }
      recordTurnEnd(nextTurnNo());
      endActivity();
      log(endLine);
      if (fail) return finish(3, 'agent_exit');
      if (exitOk) return finish(0, 'agent_exit');
      if (queued > 0) {
        queued -= 1;
        scheduleTurn();
      }
    };
    const scheduleTurn = () => {
      if (turnTimer) {
        queued += 1;
        return;
      }
      log('agentdesk: state working');
      startActivity();
      if (background) {
        log('agentdesk: state waiting background');
        turnTimer = setTimeout(() => {
          log('agentdesk: state working');
          turnTimer = setTimeout(endTurn, turnMs);
        }, turnMs);
      } else turnTimer = setTimeout(endTurn, turnMs);
    };
    if (!setupTest && !resume) scheduleTurn();
    if (!setupTest && replyResume) scheduleTurn();
    // An auto requeue: the runner adds its fixed prompt, so the agent works again with no input.
    if (!setupTest && resume && process.env.RUN_CONTINUE === '1') scheduleTurn();

    let inputOffset = 0;
    let pending = '';
    const decoder = new StringDecoder('utf8'); // a multi-byte character may straddle two reads
    setInterval(() => {
      if (existsSync(file('hardkill'))) hardKill();
      if (existsSync(file('stop')) && !hangOnStop && (!slowEnd || existsSync(file('release-end')))) {
        return finish(0, 'stop_request');
      }
      if (existsSync(file('kill'))) return finish(0);
      if (expired()) return finish(0);
      if (!existsSync(file('input'))) return;
      const size = statSync(file('input')).size;
      if (size <= inputOffset) return;
      const buf = readFileSync(file('input')).subarray(inputOffset, size);
      inputOffset = size;
      pending += decoder.write(buf);
      let i;
      while ((i = pending.indexOf('\r')) >= 0) {
        const line = pending.slice(0, i).replace(/\n/g, '');
        pending = pending.slice(i + 1);
        pane(setupTest ? `${line}\r\n$ ` : `${line}\r\n`);
        // A resumed pod runs no first turn, but a typed line starts one like in a fresh pod.
        if (!setupTest) {
          record(userEntry(line));
          flushTranscript();
          // After the line's flush, so nothing sends the marker before a hard kill (BR-52).
          if (!resume && !unflushedDone && prompt.includes('--fake-unflushed')) {
            unflushedDone = true;
            record(replyEntry('UNFLUSHED-MARKER'));
          }
          scheduleTurn();
        }
      }
    }, TICK_MS);
  }

  const proceed = () => {
    settleSetup();
    if (phase === 'prepare') {
      writeFileSync(file('exit'), '0');
      process.exit(0);
    }
    switchToAgentRoute();
    runPromptCalls();
    if (!twoPhase) return startAgent();
    writeFileSync(file('started'), new Date().toISOString());
    const afterPlugins = (fetched) => {
      if (!pluginsInSetup) logPlugins(log, fetched);
      // As the runner: a setup test prints its result again after plugin code ran.
      if (setupTest && (named.length > 0 || pluginsInSetup) && setupResult !== '') log(setupResult);
      startAgent();
    };
    if (pluginsInSetup || pluginUrl === undefined) afterPlugins();
    else void fetchPlugin().then(afterPlugins);
  };
  const startAgent = () => {
    if (!resume && prompt.includes('--fake-hold-start')) {
      // Held after the setup markers until the test releases it (a pod that is Running but has not started the agent).
      const hold = setInterval(() => {
        if (existsSync(file('hardkill'))) hardKill();
        if (existsSync(file('kill')) || expired()) process.exit(0);
        if (!existsSync(file('release-start'))) return;
        clearInterval(hold);
        startFresh?.();
        runTurns();
      }, TICK_MS);
    } else {
      startFresh?.();
      runTurns();
    }
  };
  if (!resume && setupScript.includes('--fake-setup-hold')) {
    // Held after `setup begin` until the test creates `release-setup` (a setup test whose pod a test can still inspect).
    const holdSetup = setInterval(() => {
      if (existsSync(file('hardkill'))) hardKill();
      if (existsSync(file('kill')) || expired()) process.exit(0);
      if (!existsSync(file('release-setup'))) return;
      clearInterval(holdSetup);
      proceed();
    }, TICK_MS);
  } else {
    proceed();
  }
}
