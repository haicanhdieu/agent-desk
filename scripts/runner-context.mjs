// Assembles the runner image build context: images/runner plus each plugins/*-agent/runner folder, laid out as
// <outDir>/... (the image files), <outDir>/plugins/<id>-agent/... (that plugin's runner dir) and <outDir>/gateway.mjs
// (the run pod's gateway, packages/core/src/gateway bundled into one file with Vite; needs `pnpm install`).
// Returns a stable sha256 over the copied paths and bytes, so CI and scripts can tag the image by content.
// CLI: node scripts/runner-context.mjs <outDir>   (prints the hash)
import { createHash } from 'node:crypto';
import { cpSync, existsSync, mkdirSync, readdirSync, readFileSync, rmSync, statSync } from 'node:fs';
import { createRequire } from 'node:module';
import { basename, dirname, join, relative, resolve } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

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

// The image has no node_modules for the gateway, so every import but Node's own goes into the file. Vite is the web
// app's, not a dependency of its own.
async function bundleFrom(repoRoot, outFile) {
  const entry = join(repoRoot, 'packages', 'core', 'src', 'gateway', 'main.ts');
  // A repo with no gateway (a test's throwaway one). For the real one the Dockerfile's COPY fails without the file.
  if (!existsSync(entry)) return;
  const vite = createRequire(join(repoRoot, 'apps', 'web', 'package.json')).resolve('vite');
  const { build } = await import(pathToFileURL(vite).href);
  await build({
    configFile: false,
    envDir: false,
    publicDir: false,
    logLevel: 'warn',
    root: repoRoot,
    ssr: { noExternal: true },
    build: {
      ssr: entry,
      target: 'node22',
      minify: false,
      outDir: dirname(outFile),
      emptyOutDir: false,
      rolldownOptions: {
        // No comments: they would name paths inside node_modules, and JSDoc ones quote import() calls.
        experimental: { attachDebugInfo: 'none' },
        output: { format: 'es', entryFileNames: basename(outFile), codeSplitting: false, comments: false },
      },
    },
  });
}

export async function assembleRunnerContext({ repoRoot, outDir, bundleGateway }) {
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
  const gateway = join(outDir, 'gateway.mjs');
  await (bundleGateway ? bundleGateway(gateway) : bundleFrom(repoRoot, gateway));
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
