import type { ConnectionDto, ProviderDto } from '@agentdesk/contracts';
import { z } from 'zod';
import { PLUGIN_KINDS, type PluginKind } from '@/components/ProjectPluginList';

export { PLUGIN_KINDS };
export type ProjectPluginKind = PluginKind;

const isKind = (v: unknown): v is ProjectPluginKind => PLUGIN_KINDS.some((k) => k === v);

/** `?kind=`: one value or a list; invalid values are dropped, repeats collapse, never throws. */
export const kindSearchSchema = z.unknown().transform((raw): ProjectPluginKind[] => {
  const values: unknown[] = Array.isArray(raw) ? raw : [raw];
  const out: ProjectPluginKind[] = [];
  for (const v of values) if (isKind(v) && !out.includes(v)) out.push(v);
  return out;
});

/** The kinds a viewer may read: agents need `agent:read`, repository and board need `connection:read`. */
export function readableKinds(can: { agentRead: boolean; connectionRead: boolean }): ProjectPluginKind[] {
  return PLUGIN_KINDS.filter((k) => (k === 'agent' ? can.agentRead : can.connectionRead));
}

/** The requested kinds the viewer can read; none left means every readable kind. */
export function resolveKinds(requested: ProjectPluginKind[], readable: ProjectPluginKind[]): ProjectPluginKind[] {
  const kept = readable.filter((k) => requested.includes(k));
  return kept.length > 0 ? kept : readable;
}

/** Turn a kind on or off. A kind the viewer cannot read is ignored; the last kind that is on stays on. */
export function toggleKind(
  on: ProjectPluginKind[],
  kind: ProjectPluginKind,
  readable: ProjectPluginKind[],
): ProjectPluginKind[] {
  if (!readable.includes(kind)) return on;
  if (!on.includes(kind)) return readable.filter((k) => k === kind || on.includes(k));
  const next = on.filter((k) => k !== kind);
  return next.length > 0 ? next : on;
}

/** The ids of the provider's connect methods that runs can't use on this deployment (`ConnectMethodDto.runsRefused`). */
export function refusedMethodIds(provider: ProviderDto | null | undefined): string[] {
  return provider === null || provider === undefined
    ? []
    : provider.connect.filter((m) => m.runsRefused).map((m) => m.id);
}

/** The ids of the connections saved with a method runs can't use (`ConnectionDto.method.runsRefused`). */
export function runsRefusedConnectionIds(connections: readonly Pick<ConnectionDto, 'id' | 'method'>[]): Set<string> {
  return new Set(connections.filter((c) => c.method?.runsRefused === true).map((c) => c.id));
}
