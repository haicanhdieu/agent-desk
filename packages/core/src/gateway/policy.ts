import { parseNetworkRule, type BlockedSite, type NetworkRule } from '@agentdesk/contracts';
import { z } from 'zod';
import { matchesPath, patternOfTemplate } from './path-match';

export interface AlwaysReachable {
  host: string;
  port: number;
  /** Filled grant templates; `/**` at the end is everything below, a bare `/**` every path. */
  paths: readonly string[];
  via: 'broker' | 'direct';
}

export interface NetworkPolicy {
  version: 1;
  rules: readonly string[];
  always: readonly AlwaysReachable[];
}

export const NetworkPolicySchema: z.ZodType<NetworkPolicy> = z.strictObject({
  version: z.literal(1),
  rules: z.array(z.string()),
  always: z.array(
    z.strictObject({
      host: z.string().min(1),
      port: z.number().int().min(0).max(65535),
      paths: z.array(z.string()),
      via: z.enum(['broker', 'direct']),
    }),
  ),
});

export type Verdict = { allowed: true; via: 'broker' | 'direct' } | { allowed: false; kind: BlockedSite['kind'] };

export interface CompiledPolicy {
  decide(request: { host: string; port: number; target: string }): Verdict;
  /** Does any entry name this host and port, for at least one path? */
  names(host: string, port: number): boolean;
}

const RULE_PORTS: readonly number[] = [80, 443];

function compileRule(line: string): NetworkRule {
  const parsed = parseNetworkRule(line);
  if (!parsed.ok) throw new Error(`network policy: a rule does not parse (${parsed.problem})`);
  return parsed.rule;
}

const ruleNames = (rule: NetworkRule, host: string) =>
  rule.subdomains ? host.length > rule.host.length + 1 && host.endsWith(`.${rule.host}`) : host === rule.host;

/** Throws on a rule that does not parse. */
export function compilePolicy(policy: NetworkPolicy): CompiledPolicy {
  const rules = policy.rules.map(compileRule);
  const always = policy.always.map((entry) => ({
    host: entry.host.toLowerCase(),
    port: entry.port,
    via: entry.via,
    paths: entry.paths.map(patternOfTemplate),
  }));
  const entriesFor = (host: string, port: number) => always.filter((e) => e.host === host && e.port === port);
  const rulesFor = (host: string, port: number) =>
    RULE_PORTS.includes(port) ? rules.filter((rule) => ruleNames(rule, host)) : [];

  return {
    names: (host, port) => {
      const lower = host.toLowerCase();
      return entriesFor(lower, port).length > 0 || rulesFor(lower, port).length > 0;
    },
    decide: ({ host, port, target }) => {
      const lower = host.toLowerCase();
      const entries = entriesFor(lower, port);
      const named = rulesFor(lower, port);
      const allowed =
        entries.some((e) => e.paths.some((p) => p === null || matchesPath(p, target))) ||
        named.some((rule) => rule.path === null || matchesPath(rule.path, target));
      // A host of the grant always goes through the broker, whatever allowed it.
      if (allowed) return { allowed: true, via: entries.some((e) => e.via === 'broker') ? 'broker' : 'direct' };
      return { allowed: false, kind: entries.length > 0 || named.length > 0 ? 'path' : 'site' };
    },
  };
}
