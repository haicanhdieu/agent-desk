/**
 * The broker gate's Node side, run by `scripts/smoke-broker.sh` inside the built images:
 *   plan  - prints the host names the specs serve;
 *   serve - builds every case (`cases.tsv`, one row each), writes `ready` and serves the fake hosts and the sink;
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
import type { AgentPackage } from '../../packages/plugin-sdk/src/agent';
import type { ProviderPackage } from '../../packages/plugin-sdk/src/plugins';
import type { BrokerGateSpec } from '../../packages/plugin-sdk/src/testkit/broker-gate';
import { answered, checkCase, mask, secretsOf, type Recorded } from './check';
import { GATE_SITES, createGateCa, startHosts, startSink } from './hosts';
import {
  GATE_REPO,
  buildAgentCase,
  buildCase,
  buildEmptyAgentCase,
  buildLockedCase,
  type BuiltCase,
  type CaseMeta,
} from './pod';

/** Setup and Agent run levels of the pods behind a gateway: equal pairs, and mixed ones in both orders. */
const LOCKED_PAIRS = [
  { setup: 'none', agent: 'none' },
  { setup: 'limited', agent: 'limited' },
  { setup: 'full', agent: 'limited' },
  { setup: 'none', agent: 'limited' },
  { setup: 'limited', agent: 'full' },
] as const;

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

/** The plugin's one package: a provider or an agent. */
async function loadPackage(plugin: string): Promise<ProviderPackage | AgentPackage> {
  const module: Record<string, unknown> = await import(join(PLUGINS, plugin, 'src', 'index.ts'));
  const found = Object.values(module).find(
    (v): v is ProviderPackage | AgentPackage => typeof v === 'object' && v !== null && 'manifest' in v && 'create' in v,
  );
  if (found === undefined) throw new Error(`${plugin} exports no plugin package`);
  return found;
}

/** A login plugin puts no variable, route or file in a pod: it has no runner folder and declares no pod access. */
async function assertStaysOutOfPods(plugin: string): Promise<void> {
  const module: Record<string, unknown> = await import(join(PLUGINS, plugin, 'src', 'index.ts'));
  const reaches = Object.values(module).some((v) => {
    if (typeof v !== 'object' || v === null || !('manifest' in v)) return false;
    return ['code', 'board', 'podAccess', 'launchEnv'].some((key) => key in v);
  });
  if (reaches || existsSync(join(PLUGINS, plugin, 'runner'))) {
    throw new Error(`${plugin}: a login plugin must put nothing in a pod`);
  }
}

/** The spec the fake hosts serve for one plugin: its own, plus the repository a board or agent pod clones. */
function served(spec: BrokerGateSpec): BrokerGateSpec {
  if (spec.kind !== 'board' && spec.kind !== 'agent') return spec;
  // A spec that lists that repository itself gives it files; its version is the one served.
  const own = spec.repos.some((r) => r.host === GATE_REPO.host && r.path === GATE_REPO.path);
  return own ? spec : { ...spec, repos: [...spec.repos, GATE_REPO] };
}

const caseSecrets = (spec: BrokerGateSpec): Record<string, string>[] =>
  'cases' in spec
    ? spec.cases.flatMap((c: object) => ('credential' in c ? [c.credential as Record<string, string>] : []))
    : [];

function read(path: string): string {
  return existsSync(path) ? readFileSync(path, 'utf8') : '';
}

function hostNames(plugins: Plugin[]): string[] {
  const names = plugins.flatMap(({ spec }) => {
    const s = served(spec);
    return [...('hosts' in s ? s.hosts : []), ...('repos' in s ? s.repos : [])].map((h) => h.host);
  });
  return [...new Set([...names, ...GATE_SITES].map((n) => n.replace(/:\d+$/, '')))].sort();
}

async function serve(state: string, plugins: Plugin[]): Promise<void> {
  const rows: string[] = [];
  const byCase = new Map<string, { spec: BrokerGateSpec; secrets: Record<string, string> }>();
  for (const { plugin, spec } of plugins) {
    if (spec.kind === 'dev') continue;
    if (spec.kind === 'login') {
      await assertStaysOutOfPods(plugin);
      continue;
    }
    const pkg = await loadPackage(plugin);
    const hosts = served(spec);
    const add = (secrets: Record<string, string>, built: BuiltCase[]): void => {
      for (const b of built) {
        byCase.set(b.id, { spec: hosts, secrets });
        rows.push(`${b.id}\t${b.phase}\t${b.dir}`);
      }
    };
    if (spec.kind === 'agent') {
      for (const gateCase of spec.cases) {
        if (!('credential' in gateCase)) {
          add({}, [await buildEmptyAgentCase({ plugin, gateCase, pkg: pkg as AgentPackage, stateDir: state })]);
          continue;
        }
        const input = { plugin, gateCase, pkg: pkg as AgentPackage, stateDir: state };
        add(gateCase.credential, await buildAgentCase(input));
        // The agent CLI behind the gateway too: one case per plugin is enough.
        const first = spec.cases.find((c) => 'credential' in c);
        if (gateCase === first) {
          const repos = 'repos' in hosts ? hosts.repos.map((r) => r.host) : [];
          add(gateCase.credential, await buildAgentCase({ ...input, locked: { repos } }));
        }
      }
      continue;
    }
    for (const gateCase of spec.cases) {
      const provider = pkg as ProviderPackage;
      const built = await buildCase({ plugin, kind: spec.kind, gateCase, provider, stateDir: state });
      add(gateCase.credential, [built, ...(built.shells ?? [])]);
      // The pairs run for one case per plugin.
      if (spec.kind !== 'code' || gateCase !== spec.cases[0]) continue;
      for (const levels of LOCKED_PAIRS) {
        const locked = await buildLockedCase({ plugin, kind: spec.kind, gateCase, provider, stateDir: state, levels });
        add(gateCase.credential, [locked]);
      }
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
  await startSink({
    record: (line) => appendFileSync(join(state, 'sink.log'), `${line}\n`),
    ports: [80, 8080],
    udpPorts: [53, 5353],
  });
  await writeFile(join(state, 'cases.tsv'), rows.map((r) => `${r}\n`).join(''));
  await writeFile(join(state, 'ready'), 'ok');
}

function check(state: string, specSecrets: Map<string, string[]>): number {
  const rows = read(join(state, 'cases.tsv'))
    .split('\n')
    .filter((r) => r !== '');
  const brokerLog = read(join(state, 'broker.log'));
  let failed = rows.length === 0 ? 1 : 0;
  // Only the script's own call from outside (the control) may have reached the sink.
  for (const line of read(join(state, 'sink.log')).split('\n')) {
    if (line === '' || line === 'tcp GET /gate-control') continue;
    failed = 1;
    console.log(`gate: FAIL the sink was reached: ${mask(line, [...specSecrets.values()].flat())}`);
  }
  const cases = new Map<string, { phase: string; dir: string }[]>();
  for (const row of rows) {
    const [id = '', phase = '', dir = ''] = row.split('\t');
    cases.set(id, [...(cases.get(id) ?? []), { phase, dir: join(state, dir) }]);
  }
  for (const [id, pods] of cases) {
    const dir = join(state, 'cases', id);
    const meta = JSON.parse(read(join(dir, 'case.json'))) as CaseMeta;
    const grant = JSON.parse(read(join(dir, 'grant.json'))) as Grant;
    const grants = JSON.parse(read(join(dir, 'grants.json'))) as Grant[];
    const secrets = specSecrets.get(`${meta.plugin}/${meta.caseName}`) ?? [];
    const podLogs = pods.map((p) => read(join(p.dir, 'pod.log')));
    const podLog = podLogs.join('\n');
    const requests = read(join(dir, 'requests.jsonl'))
      .split('\n')
      .filter((line) => line !== '')
      .map((line) => JSON.parse(line) as Recorded);
    /** Whether an agent case's command left its proof. */
    const proven = ([, e]: [string, NonNullable<CaseMeta['evidence']>[string]]): boolean =>
      e.where === 'answered'
        ? grant.routes.some((r) => r.answer !== undefined && answered({ grant, brokerLog }, r.index, r.answer.status))
        : e.where === 'requests'
          ? requests.some((r) => r.body.includes(e.text))
          : (podLogs[pods.findIndex((p) => p.phase === e.where || p.phase === `locked-${e.where}`)] ?? '').includes(
              e.text,
            );
    const argsOf = (name: string): string[] => pods.flatMap((p) => read(join(p.dir, name)).split('\0'));
    /** Which pair of a code case this is, or that the agent case ran behind the gateway. */
    const label = meta.locked ? ` (${id.split('--').at(-1)})` : '';
    const findings = checkCase(
      {
        plugin: meta.plugin,
        caseName: meta.caseName,
        grant,
        grants,
        requests,
        expectedRefusals: meta.expectedRefusals,
        commands: meta.commands,
        passedCommands: meta.evidence
          ? Object.entries(meta.evidence)
              .filter(proven)
              .map(([name]) => name)
          : [...podLog.matchAll(/^setup\| gate: (\S+) ok$/gm)].map((m) => m[1] ?? ''),
        podLogs,
        brokerLog,
        // A locked pod has a list for each of its containers but the gateway's, which holds the proxy key.
        podArgs: ['args', 'setup-args', 'fetch-args'].flatMap(argsOf),
        containerArgs: { setup: argsOf('setup-args'), agent: argsOf('args') },
        secrets,
        ...(meta.locked ? { locked: meta.locked } : {}),
      },
      matchRequest,
    );
    if (findings.length === 0) {
      console.log(`gate: ok ${meta.plugin}/${meta.caseName}${label}`);
      continue;
    }
    failed = 1;
    for (const f of findings) console.log(`gate: FAIL ${f.plugin}/${f.caseName}${label} ${f.rule}: ${f.detail}`);
    console.log(
      mask(podLog, [...Object.values(grant.values), ...secrets])
        .split('\n')
        .slice(-60)
        .join('\n'),
    );
  }
  return failed;
}

async function main(): Promise<void> {
  const mode = process.argv[2];
  const state = process.env.GATE_STATE_DIR ?? '/state';
  const plugins = await loadSpecs(process.env.GATE_ONLY ?? '');
  if (mode === 'check') {
    const byCase = plugins.flatMap(({ plugin, spec }) =>
      'cases' in spec
        ? spec.cases.flatMap((c) =>
            'credential' in c ? [[`${plugin}/${c.name}`, secretsOf(c.credential)] as const] : [],
          )
        : [],
    );
    process.exitCode = check(state, new Map(byCase));
    return;
  }
  if (mode === 'plan') console.log(hostNames(plugins).join('\n'));
  else if (mode === 'serve') await serve(state, plugins);
  else if (mode === 'mask') {
    const secrets = plugins.flatMap((p) => caseSecrets(p.spec)).flatMap(secretsOf);
    process.stdout.write(mask(readFileSync(0, 'utf8'), secrets));
  } else throw new Error('usage: main.ts plan|serve|check|mask');
}

main().catch((err: unknown) => {
  console.error('gate:', err instanceof Error ? err.message : err);
  process.exit(1);
});
