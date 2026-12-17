// Assembles the runner image build context: images/runner plus each plugins/*-agent/runner folder, laid out as
// <outDir>/... (the image files) and <outDir>/plugins/<id>-agent/... (that plugin's runner dir).
// Returns a stable sha256 over the copied paths and bytes, so CI and scripts can tag the image by content.
// CLI: node scripts/runner-context.mjs <outDir>   (prints the hash)
import { createHash } from 'node:crypto';
import { cpSync, existsSync, mkdirSync, readdirSync, readFileSync, rmSync, statSync } from 'node:fs';
import { dirname, join, relative, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const SKIP = new Set(['node_modules', 'test', 'coverage', '.DS_Store']);
const AGENT_DIR = /^[a-z][a-z0-9-]*-agent$/;

const keep = (src) => !SKIP.has(src.split('/').pop());
// The fake pod runs a plugin's `fake` folder from the repo (FAKE_AGENT_RUNNER_DIR); the image never needs it.
const keepPlugin = (src) => keep(src) && src.split('/').pop() !== 'fake';

function files(dir, base = dir) {
  const out = [];
  for (const e of readdirSync(dir, { withFileTypes: true }).sort((a, b) => (a.name < b.name ? -1 : 1))) {
    const p = join(dir, e.name);
    if (e.isDirectory()) out.push(...files(p, base));
    else if (e.isFile()) out.push(relative(base, p));
  }
  return out;
}

export async function assembleRunnerContext({ repoRoot, outDir }) {
  rmSync(outDir, { recursive: true, force: true });
  mkdirSync(outDir, { recursive: true });
  cpSync(join(repoRoot, 'images', 'runner'), outDir, { recursive: true, filter: keep });
  const pluginsDir = join(repoRoot, 'plugins');
  if (existsSync(pluginsDir)) {
    for (const e of readdirSync(pluginsDir, { withFileTypes: true })) {
      const runner = join(pluginsDir, e.name, 'runner');
      if (!e.isDirectory() || !AGENT_DIR.test(e.name) || !existsSync(runner) || !statSync(runner).isDirectory()) {
        continue;
      }
      cpSync(runner, join(outDir, 'plugins', e.name), { recursive: true, filter: keepPlugin });
    }
  }
  const hash = createHash('sha256');
  for (const rel of files(outDir)) {
    hash.update(`${rel}\0`);
    hash.update(readFileSync(join(outDir, rel)));
    hash.update('\0');
  }
  return { hash: hash.digest('hex') };
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const outDir = process.argv[2];
  if (!outDir) {
    console.error('usage: node scripts/runner-context.mjs <outDir>');
    process.exit(1);
  }
  const repoRoot = resolve(dirname(fileURLToPath(import.meta.url)), '..');
  const { hash } = await assembleRunnerContext({ repoRoot, outDir: resolve(outDir) });
  console.log(hash);
}
