// Fails when a provider plugin or the plugin SDK reaches outside its allowed dependencies (ADR for the plugin SDK):
// a plugin may depend on and import only `@agentdesk/plugin-sdk`; the SDK on no `@agentdesk/*` package; and no relative
// import may leave its package. Run by the root `lint` script.
import { execFileSync } from 'node:child_process';
import { readFileSync } from 'node:fs';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { z } from 'zod';

const SDK = '@agentdesk/plugin-sdk';
const BROKER_ROOT = 'packages/core/src/broker/';
const SOURCE_RE = /\.(?:[cm]?[jt]sx?)$/;
const SPECIFIER_RE = /(?:\bfrom\s*|\bimport\s*\(\s*|\bimport\s*|\brequire\s*\(\s*)(['"])([^'"\n]+)\1/g;
const DEP_FIELDS = ['dependencies', 'devDependencies', 'peerDependencies', 'optionalDependencies'] as const;
const PackageJson = z.object({
  name: z.string().optional(),
  dependencies: z.record(z.string(), z.string()).optional(),
  devDependencies: z.record(z.string(), z.string()).optional(),
  peerDependencies: z.record(z.string(), z.string()).optional(),
  optionalDependencies: z.record(z.string(), z.string()).optional(),
});
const PLUGIN_FOLDER_RE = /^[a-z0-9]+(?:-[a-z0-9]+)*-(?:agent|scm|tracker|login)$/;

interface Scope {
  root: string;
  kind: 'plugin' | 'sdk' | 'broker';
}

function scopeOf(file: string): Scope | null {
  const plugin = /^(plugins\/[^/]+)\//.exec(file);
  if (plugin?.[1] !== undefined) return { root: plugin[1], kind: 'plugin' };
  if (file.startsWith('packages/plugin-sdk/')) return { root: 'packages/plugin-sdk', kind: 'sdk' };
  if (file.startsWith(BROKER_ROOT)) return { root: BROKER_ROOT.slice(0, -1), kind: 'broker' };
  return null;
}

function workspacePackage(specifier: string): string | null {
  if (!specifier.startsWith('@agentdesk/')) return null;
  return specifier.split('/').slice(0, 2).join('/');
}

function allowed(kind: Scope['kind'], name: string): boolean {
  if (kind === 'broker') return name === SDK || !name.startsWith('@agentdesk/plugin-');
  return kind === 'plugin' && name === SDK;
}

function reason(kind: Scope['kind'], verb: 'depend on' | 'import'): string {
  if (kind === 'broker') return `the broker may import only ${SDK} among plugin packages`;
  if (kind === 'sdk') return `the SDK may not ${verb} any @agentdesk package`;
  return `a plugin may ${verb === 'import' ? 'import' : 'depend'} only ${verb === 'import' ? '' : 'on '}${SDK}`;
}

function manifestViolations(file: string, text: string, kind: Scope['kind'], root: string): string[] {
  let parsed: z.infer<typeof PackageJson>;
  try {
    parsed = PackageJson.parse(JSON.parse(text));
  } catch {
    return [`${file}: is not valid JSON`];
  }
  const out: string[] = [];
  if (kind === 'plugin') {
    const folder = root.slice('plugins/'.length);
    if (!PLUGIN_FOLDER_RE.test(folder)) out.push(`${file}: folder must match <name>-(agent|scm|tracker|login)`);
    else if (parsed.name !== `@agentdesk/plugin-${folder}`) {
      out.push(`${file}: package name must be @agentdesk/plugin-${folder}`);
    }
  }
  for (const field of DEP_FIELDS) {
    for (const name of Object.keys(parsed[field] ?? {})) {
      if (name.startsWith('@agentdesk/') && !allowed(kind, name)) {
        out.push(`${file}: depends on ${name} (${reason(kind, 'depend on')})`);
      }
    }
  }
  return out;
}

function sourceViolations(file: string, text: string, scope: Scope): string[] {
  const out: string[] = [];
  for (const match of text.matchAll(SPECIFIER_RE)) {
    const specifier = match[2];
    if (specifier === undefined) continue;
    const name = workspacePackage(specifier);
    if (name !== null) {
      if (!allowed(scope.kind, name)) out.push(`${file}: imports ${name} (${reason(scope.kind, 'import')})`);
    } else if (specifier.startsWith('.') && scope.kind !== 'broker') {
      const resolved = path.posix.normalize(path.posix.join(path.posix.dirname(file), specifier));
      if (resolved !== scope.root && !resolved.startsWith(`${scope.root}/`)) {
        out.push(`${file}: imports ${specifier} (a relative import may not leave its package)`);
      }
    }
  }
  return out;
}

/** `files` maps a repo-relative path to its text. Returns one line per violation, sorted by file. */
export function findBoundaryViolations(files: Record<string, string>): string[] {
  const out: string[] = [];
  for (const file of Object.keys(files).sort()) {
    const scope = scopeOf(file);
    const text = files[file];
    if (scope === null || text === undefined) continue;
    if (file === `${scope.root}/package.json`) out.push(...manifestViolations(file, text, scope.kind, scope.root));
    else if (SOURCE_RE.test(file)) out.push(...sourceViolations(file, text, scope));
  }
  return out;
}

function main(): void {
  const tracked = execFileSync(
    'git',
    ['ls-files', '-z', '--cached', '--others', '--exclude-standard', 'plugins', 'packages/plugin-sdk', BROKER_ROOT],
    { encoding: 'utf8' },
  )
    .split('\0')
    .filter((f) => f !== '');
  const files: Record<string, string> = {};
  for (const f of tracked) files[f] = readFileSync(f, 'utf8');
  const violations = findBoundaryViolations(files);
  for (const v of violations) console.error(`plugin-boundaries: ${v}`);
  process.exit(violations.length > 0 ? 1 : 0);
}

if (process.argv[1] !== undefined && import.meta.url === pathToFileURL(process.argv[1]).href) main();
