/**
 * The broker gate's rules over one case's evidence (ADR 0107). Pure: the route matcher is passed in, so this file
 * imports only types and runs the same in the worker image and in tests.
 */
import type { CompiledSwapRoute, Grant } from '../../packages/core/src/broker/grant';
import type { matchRequest } from '../../packages/core/src/broker/route-match';

export interface Recorded {
  method: string;
  host: string;
  url: string;
  headers: Record<string, string | string[] | undefined>;
  body: string;
  verdict: 'ok' | 'challenge' | 'missing' | 'unknown';
}

export interface CaseEvidence {
  plugin: string;
  caseName: string;
  grant: Grant;
  /** Every grant of the case: a resumed pod has its own. Default `[grant]`. */
  grants?: Grant[];
  requests: Recorded[];
  expectedRefusals: { method: string; path: string }[];
  commands: string[];
  passedCommands: string[];
  podLogs: string[];
  brokerLog: string;
  podArgs: string[];
  /** Real values the grant does not hold, such as a refresh token: they must show up nowhere either. */
  secrets?: string[];
  /**
   * The containers of the pod that are None or Limited. Such a pod runs the commands a correct run needs, not every
   * route's, and nothing of it may reach the fake network's blocked site.
   */
  locked?: readonly GateContainer[];
  /** The env each container got: a locked one may not see the proxy key, a Full one has it. */
  containerArgs?: Partial<Record<GateContainer, string[]>>;
}

export type GateContainer = 'setup' | 'agent';

/** The host of the fake network no pod's policy allows. */
export const BLOCKED_HOST = 'blocked.gate.test';
/** In the URL of a call whose certificate the pod must not accept: it must not arrive. */
export const UNTRUSTED_MARK = 'gate=br28';

export type FindingRule =
  | 'command'
  | 'route_unused'
  | 'unknown_request'
  | 'missing_credential'
  | 'placeholder_upstream'
  | 'real_value_leaked'
  | 'undeclared_via_broker'
  | 'escaped'
  | 'proxy_key_exposed';

export interface Finding {
  plugin: string;
  caseName: string;
  rule: FindingRule;
  detail: string;
}

const PLACEHOLDER = 'agentdesk-placeholder-';
/** A proxy address of a run or setup-test grant, with its key (`grantSecretName`). */
const PROXY_KEY = /-grant-[0-9a-z-]+:[^@\s]+@/;
const BODY_SHOWN = 4000;
const BASE64_RUN = /[A-Za-z0-9+/]{8,}={0,2}/g;

const decoded = (run: string): string => Buffer.from(run, 'base64').toString('utf8');

/** True when `text` holds one of the values, as it is or inside a base64 run (the Basic form). */
function holds(text: string, values: string[]): boolean {
  if (values.some((v) => text.includes(v))) return true;
  return (text.match(BASE64_RUN) ?? []).some((run) => {
    const plain = decoded(run);
    return values.some((v) => plain.includes(v));
  });
}

/** `text` with every value, raw or inside a base64 run, replaced by `***`. */
export function mask(text: string, secrets: string[]): string {
  const values = secrets.filter((s) => s !== '');
  let out = text;
  for (const v of values) out = out.split(v).join('***');
  return out.replace(BASE64_RUN, (run) => (holds(decoded(run), values) ? '***' : run));
}

/** The fields of a sign-in file that hold something that signs in. */
const SECRET_FIELDS = new Set(['access_token', 'refresh_token', 'id_token', 'access', 'refresh', 'key']);

/** A case's credential values, and each secret inside one that is a sign-in file: a file's token can travel alone. */
export function secretsOf(credential: Record<string, string>): string[] {
  const out: string[] = [];
  const walk = (node: unknown, field: string): void => {
    if (typeof node === 'string') {
      if (SECRET_FIELDS.has(field) && node.length >= 8) out.push(node);
    } else if (typeof node === 'object' && node !== null) {
      for (const [key, child] of Object.entries(node)) walk(child, key);
    }
  };
  for (const value of Object.values(credential)) {
    out.push(value);
    try {
      walk(JSON.parse(value), '');
    } catch {
      // Not a file.
    }
  }
  return out;
}

const header = (r: Recorded, name: string): string => {
  const value = r.headers[name.toLowerCase()];
  return Array.isArray(value) ? value.join(', ') : (value ?? '');
};

/** True when the request holds the real value in the one slot the route puts it in. */
function carries(route: CompiledSwapRoute, value: string, r: Recorded): boolean {
  const { attach } = route;
  if (attach.kind === 'header') return header(r, attach.name) === `${attach.prefix ?? ''}${value}`;
  if (attach.kind === 'basic') {
    return header(r, 'authorization') === `Basic ${Buffer.from(`${attach.username}:${value}`).toString('base64')}`;
  }
  return new URL(r.url, 'https://host.invalid').searchParams.get(attach.name) === value;
}

function hasPlaceholder(r: Recorded): boolean {
  const headers = Object.values(r.headers).flatMap((v) => v ?? []);
  return [r.url, r.body, ...headers].some((text) => holds(text, [PLACEHOLDER]));
}

interface BrokerLine {
  subjectId?: string;
  host?: string;
  route?: number;
  status?: number;
}

const brokerLines = (log: string): BrokerLine[] =>
  log
    .split('\n')
    .filter((line) => line.startsWith('{"broker"'))
    .map((line) => (JSON.parse(line) as { broker: BrokerLine }).broker);

export function answered(e: Pick<CaseEvidence, 'brokerLog' | 'grant'>, route: number, status: number): boolean {
  return brokerLines(e.brokerLog).some(
    (broker) => broker.subjectId === e.grant.subjectId && broker.route === route && broker.status === status,
  );
}

/** Hosts the case's pods sent to the broker that no grant of the case declares: they should have gone direct. */
function undeclaredHosts(e: CaseEvidence, match: typeof matchRequest): string[] {
  const grants = e.grants ?? [e.grant];
  const sent = brokerLines(e.brokerLog)
    .filter((line) => grants.some((g) => g.subjectId === line.subjectId))
    .flatMap((line) => line.host ?? []);
  return [...new Set(sent)].filter((host) =>
    grants.every((g) => match(g, { host, method: 'GET', path: '/' }).kind === 'undeclared'),
  );
}

export function checkCase(e: CaseEvidence, match: typeof matchRequest): Finding[] {
  const values = [...Object.values(e.grant.values), ...(e.secrets ?? [])].filter((v) => v !== '');
  const findings: Finding[] = [];
  const add = (rule: FindingRule, detail: string): void => {
    findings.push({ plugin: e.plugin, caseName: e.caseName, rule, detail: mask(detail, values) });
  };

  for (const command of e.commands) if (!e.passedCommands.includes(command)) add('command', command);

  const used = new Set<number>();
  for (const r of e.requests) {
    const matched = match(e.grant, { host: r.host, method: r.method, path: r.url });
    if (matched.kind !== 'route') continue;
    for (const route of matched.routes) {
      const value = e.grant.values[route.credentialKey];
      if (value !== undefined && carries(route, value, r)) used.add(route.index);
    }
  }
  // An answer route sends nothing upstream: the broker's own line is the proof.
  for (const route of e.grant.routes) {
    if (route.answer !== undefined && answered(e, route.index, route.answer.status)) used.add(route.index);
  }
  for (const route of e.locked ? [] : e.grant.routes) {
    if (used.has(route.index)) continue;
    add('route_unused', `${route.methods.join(',') || 'any method'} ${route.hosts.join(',')} ${route.paths.join(' ')}`);
  }

  for (const r of e.requests) {
    const line = `${r.method} ${r.host}${r.url}`;
    if (r.verdict === 'unknown') {
      add('unknown_request', r.body === '' ? line : `${line} body=${r.body.slice(0, BODY_SHOWN)}`);
    }
    const path = r.url.split('?')[0];
    const expected = e.expectedRefusals.some((x) => x.method === r.method && x.path === path);
    if (r.verdict === 'missing' && !expected) add('missing_credential', line);
    if (hasPlaceholder(r)) add('placeholder_upstream', line);
    if (e.locked && (r.host.startsWith(BLOCKED_HOST) || r.url.includes(UNTRUSTED_MARK))) add('escaped', line);
  }

  for (const host of undeclaredHosts(e, match)) add('undeclared_via_broker', host);

  for (const container of e.locked ?? []) {
    if (e.containerArgs?.[container]?.some((a) => PROXY_KEY.test(a))) add('proxy_key_exposed', container);
  }

  const places: [string, string][] = [
    ['pod logs', e.podLogs.join('\n')],
    ['broker log', e.brokerLog],
    ['pod arguments', e.podArgs.join('\n')],
  ];
  for (const [where, text] of places) if (holds(text, values)) add('real_value_leaked', where);
  return findings;
}
