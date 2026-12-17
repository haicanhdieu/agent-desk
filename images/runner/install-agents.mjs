// Installs each agent CLI named by a plugin's runner.json (ADR-0105/0107): pinned version, optional sha256 of the
// package tarball. Usage: node install-agents.mjs <pluginsRunnerRoot> <outDir>
// <pluginsRunnerRoot> holds one folder per plugin with a runner.json in it (the build context's plugins/ folder).
// The CLIs are installed globally under <outDir> (bins in <outDir>/bin). Test seam: AGENTDESK_NPM (the npm binary).
// A failure prints one short line (no tool output) and exits 1; nothing is installed after the first failure.
import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { mkdtempSync, readdirSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

const PACKAGE = /^(@[a-z0-9][a-z0-9._-]*\/)?[a-z0-9][a-z0-9._-]*$/;
const VERSION = /^[0-9][0-9A-Za-z.+-]*$/;
const SHA256 = /^[0-9a-f]{64}$/;

function fail(message) {
  console.error(`agentdesk: install-agents: ${message}`);
  process.exit(1);
}

function readInstall(dir, name) {
  let spec;
  try {
    spec = JSON.parse(readFileSync(join(dir, name, 'runner.json'), 'utf8'));
  } catch (err) {
    // A folder without a runner.json installs nothing; an unreadable or invalid one must not be skipped silently.
    if (err && typeof err === 'object' && 'code' in err && err.code === 'ENOENT') return null;
    return fail(`${name}: bad runner.json`);
  }
  const i = spec?.install;
  if (!i || typeof i.package !== 'string' || !PACKAGE.test(i.package)) return fail(`${name}: bad package`);
  if (typeof i.version !== 'string' || !VERSION.test(i.version)) return fail(`${name}: bad version`);
  if (i.sha256 !== undefined && (typeof i.sha256 !== 'string' || !SHA256.test(i.sha256))) {
    return fail(`${name}: bad sha256`);
  }
  return { name, spec: `${i.package}@${i.version}`, sha256: i.sha256 };
}

function installOne(npm, outDir, item) {
  if (!item.sha256) {
    execFileSync(npm, ['install', '--global', '--prefix', outDir, item.spec], { stdio: 'inherit' });
    return;
  }
  const work = mkdtempSync(join(tmpdir(), 'agentdesk-pack-'));
  try {
    const packed = execFileSync(npm, ['pack', item.spec, '--pack-destination', work], { encoding: 'utf8' })
      .trim()
      .split('\n')
      .pop();
    const tarball = join(work, packed);
    const digest = createHash('sha256').update(readFileSync(tarball)).digest('hex');
    if (digest !== item.sha256) return fail(`${item.name}: sha256 mismatch`);
    execFileSync(npm, ['install', '--global', '--prefix', outDir, tarball], { stdio: 'inherit' });
  } finally {
    rmSync(work, { recursive: true, force: true });
  }
}

const [root, outDir] = process.argv.slice(2);
if (!root || !outDir) fail('usage: install-agents.mjs <pluginsRunnerRoot> <outDir>');
const npm = process.env.AGENTDESK_NPM || 'npm';
const items = readdirSync(root, { withFileTypes: true })
  .filter((e) => e.isDirectory())
  .map((e) => readInstall(root, e.name))
  .filter(Boolean)
  .sort((a, b) => a.name.localeCompare(b.name));
for (const item of items) {
  try {
    installOne(npm, outDir, item);
  } catch {
    fail(`${item.name}: install failed`);
  }
}
