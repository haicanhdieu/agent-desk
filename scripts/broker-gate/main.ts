/**
 * The broker gate's Node side, run by `scripts/smoke-broker.sh` inside the built images:
 *   plan  - prints the host names the specs serve;
 *   serve - builds every case (`cases.tsv`, one row each), writes `ready` and serves the fake hosts;
 *   check - applies the gate rules to what each case left behind; exit 1 on any finding;
 *   mask  - copies stdin to stdout without the specs' credential values.
 * Env: GATE_STATE_DIR, GATE_ONLY (one plugin folder).
 */
import { appendFileSync, existsSync, readdirSync, readFileSync } from 'node:fs';
import { mkdir, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { matchRequest } from '../../packages/core/src/broker/route-match';
import type { Grant } from '../../packages/core/src/broker/grant';
import type { ProviderPackage } from '../../packages/plugin-sdk/src/plugins';
import type { BrokerGateSpec } from '../../packages/plugin-sdk/src/testkit/broker-gate';
import { checkCase, mask, type Recorded } from './check';
import { createGateCa, startHosts } from './hosts';
import { GATE_REPO, buildCase, type CaseMeta } from './pod';

const PLUGINS = fileURLToPath(new URL('../../plugins', import.meta.url));

interface Plugin {
  plugin: string;
  spec: BrokerGateSpec;
}

async function loadSpecs(only: string): Promise<Plugin[]> {
  const folders = readdirSync(PLUGINS)
    .filter((p) => existsSync(join(PLUGINS, p, 'gate', 'spec.ts')))
    .filter((p) => only === '' || p === only)
    .sort();
  if (folders.length === 0) throw new Error(only === '' ? 'no gate spec found' : `no gate spec for ${only}`);
  return Promise.all(
    folders.map(async (plugin) => {
      const module: { default: BrokerGateSpec } = await import(join(PLUGINS, plugin, 'gate', 'spec.ts'));
      return { plugin, spec: module.default };
    }),
  );
}

async function loadProvider(plugin: string): Promise<ProviderPackage> {
  const module: Record<string, unknown> = await import(join(PLUGINS, plugin, 'src', 'index.ts'));
  const found = Object.values(module).find(
    (v): v is ProviderPackage => typeof v === 'object' && v !== null && 'manifest' in v && 'create' in v,
  );
  if (found === undefined) throw new Error(`${plugin} exports no plugin package`);
  return found;
}

/** The spec the fake hosts serve for one plugin: its own, plus the repository a board case clones. */
function served(spec: BrokerGateSpec): BrokerGateSpec {
  return spec.kind === 'board' ? { ...spec, repos: [...spec.repos, GATE_REPO] } : spec;
}

const caseSecrets = (spec: BrokerGateSpec): Record<string, string>[] =>
  'cases' in spec ? spec.cases.flatMap((c) => ('credential' in c ? [c.credential] : [])) : [];

function read(path: string): string {
  return existsSync(path) ? readFileSync(path, 'utf8') : '';
}

function hostNames(plugins: Plugin[]): string[] {
  const names = plugins.flatMap(({ spec }) => {
    const s = served(spec);
    return [...('hosts' in s ? s.hosts : []), ...('repos' in s ? s.repos : [])].map((h) => h.host);
  });
  return [...new Set(names.map((n) => n.replace(/:\d+$/, '')))].sort();
}

async function serve(state: string, plugins: Plugin[]): Promise<void> {
  const rows: string[] = [];
  const byCase = new Map<string, { spec: BrokerGateSpec; secrets: Record<string, string> }>();
  for (const { plugin, spec } of plugins) {
    if (spec.kind !== 'code' && spec.kind !== 'board') continue;
    const provider = await loadProvider(plugin);
    const hosts = served(spec);
    for (const gateCase of spec.cases) {
      const repo = spec.kind === 'code' ? spec.repos.find((r) => r.path === gateCase.run.repoPath) : undefined;
      const built = await buildCase({
        plugin,
        kind: spec.kind,
        gateCase,
        provider,
        stateDir: state,
        ...(repo ? { repo } : {}),
      });
      byCase.set(built.id, { spec: hosts, secrets: gateCase.credential });
      rows.push(`${built.id}\t${built.phase}\t${built.dir}`);
    }
  }
  if (rows.length === 0) throw new Error('no gate case to run');

  const upstream = await createGateCa();
  await mkdir(join(state, 'dev-hosts'), { recursive: true });
  await writeFile(join(state, 'dev-hosts', 'ca.crt'), upstream.ca.certPem);
  await startHosts({
    specs: plugins.map((p) => served(p.spec)),
    upstream,
    current: () => {
      const id = read(join(state, 'current-case')).trim();
      const found = byCase.get(id);
      if (found === undefined) throw new Error(`no current case (${id})`);
      return { case: id, ...found };
    },
    record: (id, r) => appendFileSync(join(state, 'cases', id, 'requests.jsonl'), `${JSON.stringify(r)}\n`),
  });
  await writeFile(join(state, 'cases.tsv'), rows.map((r) => `${r}\n`).join(''));
  await writeFile(join(state, 'ready'), 'ok');
}

function check(state: string): number {
  const rows = read(join(state, 'cases.tsv'))
    .split('\n')
    .filter((r) => r !== '');
  const brokerLog = read(join(state, 'broker.log'));
  let failed = rows.length === 0 ? 1 : 0;
  for (const row of rows) {
    const dir = join(state, row.split('\t')[2] ?? '');
    const meta = JSON.parse(read(join(dir, 'case.json'))) as CaseMeta;
    const grant = JSON.parse(read(join(dir, 'grant.json'))) as Grant;
    const podLog = read(join(dir, 'pod.log'));
    const findings = checkCase(
      {
        plugin: meta.plugin,
        caseName: meta.caseName,
        grant,
        requests: read(join(dir, 'requests.jsonl'))
          .split('\n')
          .filter((line) => line !== '')
          .map((line) => JSON.parse(line) as Recorded),
        expectedRefusals: meta.expectedRefusals,
        commands: meta.commands,
        passedCommands: [...podLog.matchAll(/^setup\| gate: (\S+) ok$/gm)].map((m) => m[1] ?? ''),
        podLogs: [podLog],
        brokerLog,
        podArgs: read(join(dir, 'args')).split('\0'),
      },
      matchRequest,
    );
    if (findings.length === 0) {
      console.log(`gate: ok ${meta.plugin}/${meta.caseName}`);
      continue;
    }
    failed = 1;
    for (const f of findings) console.log(`gate: FAIL ${f.plugin}/${f.caseName} ${f.rule}: ${f.detail}`);
    console.log(mask(podLog, Object.values(grant.values)).split('\n').slice(-60).join('\n'));
  }
  return failed;
}

async function main(): Promise<void> {
  const mode = process.argv[2];
  const state = process.env.GATE_STATE_DIR ?? '/state';
  if (mode === 'check') {
    process.exitCode = check(state);
    return;
  }
  const plugins = await loadSpecs(process.env.GATE_ONLY ?? '');
  if (mode === 'plan') console.log(hostNames(plugins).join('\n'));
  else if (mode === 'serve') await serve(state, plugins);
  else if (mode === 'mask') {
    const secrets = plugins.flatMap((p) => caseSecrets(p.spec)).flatMap((c) => Object.values(c));
    process.stdout.write(mask(readFileSync(0, 'utf8'), secrets));
  } else throw new Error('usage: main.ts plan|serve|check|mask');
}

main().catch((err: unknown) => {
  console.error('gate:', err instanceof Error ? err.message : err);
  process.exit(1);
});
