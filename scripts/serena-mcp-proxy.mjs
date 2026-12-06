#!/usr/bin/env node
// Always-on front for Serena's MCP server, so Serena can be stopped to free memory and is never lost for the session.
//
//   node serena-mcp-proxy.mjs <serena-bin> <serena args…>      (registered with `claude mcp add`, see runner-serena.sh)
//
// Why: Claude Code never reconnects a stdio MCP server that dies mid-session. If Serena's own process is killed, every
// later agent (Fixer, reviewer…) has no `mcp__serena__*` tools for the rest of the run (dev-build run 220, issue #423).
// This process is the stdio server Claude Code sees and it never exits while the session lives. Serena runs behind it:
//   - SIGUSR1: stop Serena (waits for calls in flight to finish); frees about 1 GB.
//   - SIGUSR2: start Serena now.
//   - any request while Serena is stopped, or after it crashed or was OOM-killed: start it again, then forward the call.
//   - `tools/list` and `ping` are answered from a cache while it is stopped, so the tools never disappear.
// scripts/serena-power.sh sends the signals. State is written to $SERENA_PROXY_DIR/<pid>.state ("up" or "down").
import { spawn } from 'node:child_process';
import { appendFileSync, mkdirSync, rmSync, writeFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { createInterface } from 'node:readline';

const [cmd, ...cmdArgs] = process.argv.slice(2);
if (!cmd) {
  process.stderr.write('usage: serena-mcp-proxy.mjs <serena-bin> <serena args…>\n');
  process.exit(64);
}
const stateDir = process.env.SERENA_PROXY_DIR || join(homedir(), '.serena', 'proxy');
const stateFile = join(stateDir, `${process.pid}.state`);
const log = (m) => {
  process.stderr.write(`serena-mcp-proxy: ${m}\n`);
  if (process.env.SERENA_PROXY_LOG) appendFileSync(process.env.SERENA_PROXY_LOG, `${new Date().toISOString()} ${m}\n`);
};
const toClient = (msg) => process.stdout.write(`${JSON.stringify(msg)}\n`);
const setState = (s) => {
  try {
    mkdirSync(stateDir, { recursive: true });
    writeFileSync(stateFile, `${s}\n`);
  } catch {
    // the state file only helps serena-power.sh; the proxy works without it
  }
};

let child = null; // the running Serena process, or null when it is stopped
let ready = null; // promise: Serena is started and initialized
let initRequest = null; // the client's `initialize` request, replayed on every restart
let toolsListResult = null; // last `tools/list` result, served while Serena is stopped
let stopWanted = false;
let lsDead = false; // Serena's language server exited abnormally
const LS_DEAD = /tsserver reported an abnormal exit|language server .*(crashed|terminated unexpectedly)/i;
const inflight = new Map(); // client request id -> method
let seq = 0;

function start() {
  if (ready) return ready;
  ready = new Promise((resolve, reject) => {
    const proc = spawn(cmd, cmdArgs, { stdio: ['pipe', 'pipe', 'pipe'] });
    lsDead = false;
    createInterface({ input: proc.stderr }).on('line', (line) => {
      process.stderr.write(`${line}\n`);
      // Serena stays up when its TypeScript server is OOM-killed, but every symbol call then returns [] or {} (seen in a
      // pod simulation of `dev-build`). Mark it, and the next tool call starts a fresh Serena first.
      if (LS_DEAD.test(line)) {
        lsDead = true;
        log('language server died; Serena will restart before the next tool call');
      }
    });
    child = proc;
    const initId = `proxy-init-${++seq}`;
    let initDone = !initRequest; // before the client's own initialize there is nothing to replay
    proc.on('error', (e) => {
      log(`cannot start Serena: ${e.message}`);
      reject(e);
    });
    proc.on('exit', (code, signal) => {
      if (child === proc) child = null;
      ready = null;
      setState('down');
      for (const [id] of inflight) {
        toClient({
          jsonrpc: '2.0',
          id,
          error: { code: -32000, message: `Serena stopped (${signal || code}); retry the call` },
        });
      }
      inflight.clear();
      if (!initDone) reject(new Error('Serena exited during startup'));
    });
    createInterface({ input: proc.stdout }).on('line', (line) => {
      let msg;
      try {
        msg = JSON.parse(line);
      } catch {
        return;
      }
      if (msg.id === initId) {
        initDone = true;
        proc.stdin.write(`${JSON.stringify({ jsonrpc: '2.0', method: 'notifications/initialized' })}\n`);
        setState('up');
        resolve();
        return;
      }
      if (msg.id === 'proxy-tools') {
        if (msg.result) toolsListResult = msg.result;
        return;
      }
      if (msg.id !== undefined && msg.method === undefined) {
        const method = inflight.get(msg.id);
        inflight.delete(msg.id);
        if (method === 'tools/list' && msg.result) toolsListResult = msg.result;
      }
      toClient(msg);
    });
    if (initRequest) {
      proc.stdin.write(`${JSON.stringify({ ...initRequest, id: initId })}\n`);
    } else {
      setState('up');
      resolve(); // the client's own initialize goes through next
    }
  });
  ready.catch(() => {});
  return ready;
}

function stop() {
  if (!child) return;
  if (inflight.size > 0) {
    log(`stop deferred, in flight: ${JSON.stringify([...inflight])}`);
    stopWanted = true; // finish what is running first, see the response handler below
    return;
  }
  stopWanted = false;
  child.kill('SIGTERM');
}

// Stop Serena once no call is running, so the next start brings a working language server.
async function recycle() {
  for (let i = 0; i < 300 && inflight.size > 0; i++) await new Promise((r) => setTimeout(r, 200));
  const proc = child;
  if (!proc) return;
  log('restarting Serena (dead language server)');
  await new Promise((resolve) => {
    proc.once('exit', resolve);
    proc.kill('SIGTERM');
  });
}

async function fromClient(msg) {
  if (process.env.SERENA_PROXY_LOG) log(`client ${msg.method ?? 'response'} ${msg.id ?? ''}`);
  const isRequest = msg.id !== undefined && msg.method !== undefined;
  if (msg.method === 'initialize') {
    initRequest = msg;
  }
  if (!child) {
    // Serena is stopped. Answer what needs no Serena; start it for the rest.
    if (isRequest && msg.method === 'ping') return toClient({ jsonrpc: '2.0', id: msg.id, result: {} });
    if (isRequest && msg.method === 'tools/list' && toolsListResult) {
      return toClient({ jsonrpc: '2.0', id: msg.id, result: toolsListResult });
    }
    if (!isRequest && msg.method !== 'initialize' && msg.method !== 'notifications/initialized') return; // nothing to cancel
  }
  if (lsDead && child && msg.method === 'tools/call') await recycle();
  try {
    await start();
  } catch (e) {
    if (isRequest)
      toClient({
        jsonrpc: '2.0',
        id: msg.id,
        error: { code: -32000, message: `Serena would not start: ${e.message}` },
      });
    return;
  }
  if (!child) return;
  // `subscriptions/listen` is a stream Claude Code opens at startup and never closes (seen in a real pod session); it
  // is not a call to wait for, or `down` would wait forever.
  if (isRequest && msg.method !== 'subscriptions/listen') inflight.set(msg.id, msg.method);
  child.stdin.write(`${JSON.stringify(msg)}\n`);
  if (msg.method === 'notifications/initialized' && !toolsListResult) {
    // Fetch the tool list once ourselves, so it can be served while Serena is stopped even if the client never asked.
    child.stdin.write(`${JSON.stringify({ jsonrpc: '2.0', id: 'proxy-tools', method: 'tools/list' })}\n`);
  }
}

// Stop after the last call in flight finishes.
setInterval(() => {
  if (stopWanted && inflight.size === 0) stop();
}, 200).unref();

process.on('SIGUSR1', () => {
  log('stop requested');
  stop();
});
process.on('SIGUSR2', () => {
  log('start requested');
  start().catch(() => {});
});
const bye = () => {
  stopWanted = false;
  try {
    rmSync(stateFile, { force: true });
  } catch {
    // ignore
  }
  if (child) child.kill('SIGTERM');
  process.exit(0);
};
process.on('SIGTERM', bye);
process.on('SIGINT', bye);

// Claude Code's stdio transport: one JSON message per line.
let chain = Promise.resolve();
createInterface({ input: process.stdin })
  .on('line', (line) => {
    let msg;
    try {
      msg = JSON.parse(line);
    } catch {
      return;
    }
    // Keep the client's order, so `initialize` is stored before anything that follows it.
    chain = chain.then(() => fromClient(msg)).catch((e) => log(`dropped a message: ${e.message}`));
  })
  .on('close', bye);

start().catch(() => {}); // Serena starts with the session, as it did before the proxy
