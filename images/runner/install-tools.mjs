// Installs the CLI tools the connection plugins declare (ADR 0046). Fresh start only, before the agent runs.
// Input: AGENTDESK_RUNNER_TOOLS, JSON [{name, version, tokenEnv, artifacts: [{arch, url, sha256}]}], validated again
// here (the control plane already did). For each tool: pick the artifact for `uname -m`, download it to a temp file,
// check its sha256, extract the binary named <name> into $HOME/.agentdesk/tools/<name>/, record the token variable
// name next to it and link the agentdesk-tool wrapper as <name> in $HOME/.agentdesk/bin (put on PATH by the entrypoint).
// Any failure prints only `agentdesk: tool <name> failed` and exits 86: no URL, no tool output.
// Test seams: AGENTDESK_TOOLS_ARCH (replaces `uname -m`), AGENTDESK_TOOLS_LOCAL_DIR (artifact files are read from this
// folder by file name instead of downloaded), AGENTDESK_TOOL_WRAPPER (the link target).
import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import {
  chmodSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  statSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { basename, join } from 'node:path';

const FAIL_EXIT = 86;
const NAME = /^[a-z][a-z0-9-]{0,31}$/;
const VERSION = /^[0-9A-Za-z.+-]{1,32}$/;
const TOKEN_ENV = /^[A-Z][A-Z0-9_]{0,63}$/;
const SHA256 = /^[0-9a-f]{64}$/;
const HTTPS = /^https:\/\/[^\s]+$/;

function fail(name) {
  console.error(`agentdesk: tool ${name} failed`);
  process.exit(FAIL_EXIT);
}

function parseTools(raw) {
  let list;
  try {
    list = JSON.parse(raw);
  } catch {
    return fail('list');
  }
  if (!Array.isArray(list)) return fail('list');
  for (const t of list) {
    const ok =
      t !== null &&
      typeof t === 'object' &&
      typeof t.name === 'string' &&
      NAME.test(t.name) &&
      typeof t.version === 'string' &&
      VERSION.test(t.version) &&
      typeof t.tokenEnv === 'string' &&
      TOKEN_ENV.test(t.tokenEnv) &&
      Array.isArray(t.artifacts) &&
      t.artifacts.every(
        (a) =>
          a !== null &&
          typeof a === 'object' &&
          (a.arch === 'amd64' || a.arch === 'arm64') &&
          typeof a.url === 'string' &&
          HTTPS.test(a.url) &&
          typeof a.sha256 === 'string' &&
          SHA256.test(a.sha256),
      );
    if (!ok) return fail(typeof t?.name === 'string' && NAME.test(t.name) ? t.name : 'list');
  }
  return list;
}

function currentArch() {
  const machine = process.env.AGENTDESK_TOOLS_ARCH ?? execFileSync('uname', ['-m'], { encoding: 'utf8' }).trim();
  if (machine === 'x86_64' || machine === 'amd64') return 'amd64';
  if (machine === 'aarch64' || machine === 'arm64') return 'arm64';
  return null;
}

async function download(url) {
  const localDir = process.env.AGENTDESK_TOOLS_LOCAL_DIR;
  if (localDir) return readFileSync(join(localDir, basename(new URL(url).pathname)));
  const res = await fetch(url, { redirect: 'follow', signal: AbortSignal.timeout(110_000) });
  if (!res.ok) throw new Error('download');
  return Buffer.from(await res.arrayBuffer());
}

// The first regular file called <name> in the extracted tree (not a link).
function findBinary(dir, name) {
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    const p = join(dir, entry.name);
    if (entry.isDirectory()) {
      const found = findBinary(p, name);
      if (found) return found;
    } else if (entry.isFile() && entry.name === name) {
      return p;
    }
  }
  return null;
}

async function install(tool, home, wrapper) {
  const arch = currentArch();
  const artifact = tool.artifacts.find((a) => a.arch === arch);
  if (!artifact) throw new Error('arch');
  const bytes = await download(artifact.url);
  if (createHash('sha256').update(bytes).digest('hex') !== artifact.sha256) throw new Error('sha256');
  const work = mkdtempSync(join(tmpdir(), 'agentdesk-tool-'));
  try {
    const archive = join(work, 'artifact.tar.gz');
    writeFileSync(archive, bytes);
    const extracted = join(work, 'out');
    mkdirSync(extracted);
    execFileSync('tar', ['-xzf', archive, '-C', extracted, '--no-same-owner'], { stdio: 'ignore' });
    const found = findBinary(extracted, tool.name);
    if (!found || !statSync(found).isFile()) throw new Error('binary');
    const dest = join(home, '.agentdesk', 'tools', tool.name);
    rmSync(dest, { recursive: true, force: true });
    mkdirSync(dest, { recursive: true });
    const target = join(dest, tool.name);
    writeFileSync(target, readFileSync(found));
    chmodSync(target, 0o755);
    writeFileSync(join(dest, 'token-env'), tool.tokenEnv);
    const binDir = join(home, '.agentdesk', 'bin');
    mkdirSync(binDir, { recursive: true });
    const link = join(binDir, tool.name);
    rmSync(link, { force: true });
    symlinkSync(wrapper, link);
  } finally {
    rmSync(work, { recursive: true, force: true });
  }
}

const tools = parseTools(process.env.AGENTDESK_RUNNER_TOOLS || '[]');
const home = process.env.HOME;
if (tools.length > 0 && !home) fail('home');
const wrapper = process.env.AGENTDESK_TOOL_WRAPPER || '/usr/local/lib/agentdesk/bin/agentdesk-tool';
for (const tool of tools) {
  try {
    await install(tool, home, wrapper);
  } catch {
    fail(tool.name);
  }
}
