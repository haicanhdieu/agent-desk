// Installs the CLI tools the connection plugins declare (ADR 0107). Fresh start only, before the agent runs.
// `--fetch <dir>` (a locked pod's `fetch-tools` container, before the room closes): downloads each tool's artifact for
// this machine into <dir>/<file name of the URL> and checks its sha256. It installs nothing and needs no HOME; the
// install later reads the files through AGENTDESK_TOOLS_LOCAL_DIR.
// Input: AGENTDESK_RUNNER_TOOLS, JSON [{name, version, tokenEnv, artifacts: [{arch, url, sha256}]}], validated again
// here (the control plane already did). For each tool: pick the artifact for `uname -m`, download it to a temp file,
// check its sha256, extract the binary named <name> into $HOME/.agentdesk/tools/<name>/ and link it as <name> in
// $HOME/.agentdesk/bin (put on PATH by the entrypoint). Any failure prints only `agentdesk: tool <name> failed` and
// exits 86: no URL, no tool output.
// `--relink` (every resume): only replaces the links of the tools already on the volume, because an older image linked
// a wrapper that is gone. It reads no list, downloads nothing, deletes no tool and never fails.
// Test seams: AGENTDESK_TOOLS_ARCH (replaces `uname -m`), AGENTDESK_TOOLS_LOCAL_DIR (artifact files are read from this
// folder by file name instead of downloaded).
import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import {
  chmodSync,
  lstatSync,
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

// Relative, so the link holds wherever the volume is mounted.
function linkTool(home, name) {
  const binDir = join(home, '.agentdesk', 'bin');
  mkdirSync(binDir, { recursive: true });
  const link = join(binDir, name);
  rmSync(link, { force: true });
  symlinkSync(join('..', 'tools', name, name), link);
}

function relink(home) {
  const toolsDir = join(home, '.agentdesk', 'tools');
  let entries;
  try {
    entries = readdirSync(toolsDir, { withFileTypes: true });
  } catch {
    return;
  }
  for (const entry of entries) {
    if (!entry.isDirectory() || !NAME.test(entry.name)) continue;
    try {
      const binary = lstatSync(join(toolsDir, entry.name, entry.name));
      if (binary.isFile() && (binary.mode & 0o111) !== 0) linkTool(home, entry.name);
    } catch {
      // This tool stays as it was; the others are still relinked.
    }
  }
}

// The tool's file for this machine, downloaded and checked.
async function verifiedArtifact(tool) {
  const arch = currentArch();
  const artifact = tool.artifacts.find((a) => a.arch === arch);
  if (!artifact) throw new Error('arch');
  const bytes = await download(artifact.url);
  if (createHash('sha256').update(bytes).digest('hex') !== artifact.sha256) throw new Error('sha256');
  return { url: artifact.url, bytes };
}

async function fetchArtifact(tool, dir) {
  const { url, bytes } = await verifiedArtifact(tool);
  writeFileSync(join(dir, basename(new URL(url).pathname)), bytes);
}

async function install(tool, home) {
  const { bytes } = await verifiedArtifact(tool);
  const work = mkdtempSync(join(tmpdir(), 'agentdesk-install-'));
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
    linkTool(home, tool.name);
  } finally {
    rmSync(work, { recursive: true, force: true });
  }
}

const home = process.env.HOME;
if (process.argv.includes('--relink')) {
  if (home) relink(home);
} else {
  const tools = parseTools(process.env.AGENTDESK_RUNNER_TOOLS || '[]');
  const flag = process.argv.indexOf('--fetch');
  const fetchDir = flag === -1 ? null : process.argv[flag + 1];
  if (fetchDir === null) {
    if (tools.length > 0 && !home) fail('home');
  } else {
    try {
      mkdirSync(fetchDir, { recursive: true });
    } catch {
      fail('list');
    }
  }
  for (const tool of tools) {
    try {
      await (fetchDir === null ? install(tool, home) : fetchArtifact(tool, fetchDir));
    } catch {
      fail(tool.name);
    }
  }
}
