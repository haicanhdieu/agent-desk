import { z } from 'zod';
import type { AgentDto, AvailablePluginsDto, ProjectConnectionItemDto } from '@agentdesk/contracts';
import { PLUGIN_KINDS, connectionKinds, type PluginKind } from '@/components/ProjectPluginList';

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

export type PluginRow =
  | { source: 'agent'; id: string; kinds: ['agent']; agent: AgentDto }
  | { source: 'connection'; id: string; kinds: ProjectPluginKind[]; connection: ProjectConnectionItemDto };

const rank = (row: PluginRow): number => Math.min(...row.kinds.map((k) => PLUGIN_KINDS.indexOf(k)));

/** One row per agent and per connection, sorted agent, repository, board; input order holds within a group. */
export function toPluginRows(input: { agents: AgentDto[]; connections: ProjectConnectionItemDto[] }): PluginRow[] {
  const rows: PluginRow[] = [
    ...input.agents.map((agent): PluginRow => ({ source: 'agent', id: agent.id, kinds: ['agent'], agent })),
    ...input.connections.map((connection): PluginRow => ({
      source: 'connection',
      id: connection.id,
      kinds: connectionKinds(connection),
      connection,
    })),
  ];
  return rows
    .map((row, i) => ({ row, i }))
    .sort((a, b) => rank(a.row) - rank(b.row) || a.i - b.i)
    .map((x) => x.row);
}

/** A row shows when any of its kinds is on. */
export function matchesKinds(row: PluginRow, on: ProjectPluginKind[]): boolean {
  // A connection whose plugin is gone declares no kinds: it still shows, as Unavailable, whenever Repository or Board is on.
  if (row.source === 'connection' && row.kinds.length === 0) return on.includes('repo') || on.includes('board');
  return row.kinds.some((k) => on.includes(k));
}

export type PickerChoice = { kind: 'agent' | 'connector'; id: string; displayName: string };

/** The plugins the viewer may add: agents with `agent:update`, repository and board connectors with `connection:create`. Login plugins never appear. */
export function buildPickerChoices(
  plugins: AvailablePluginsDto,
  can: { agentUpdate: boolean; connectionCreate: boolean },
): PickerChoice[] {
  const agents = can.agentUpdate
    ? plugins.agents.map((p): PickerChoice => ({ kind: 'agent', id: p.id, displayName: p.displayName }))
    : [];
  const connectors = can.connectionCreate
    ? plugins.connectors
        .filter((p) => p.capabilities.code || p.capabilities.board)
        .map((p): PickerChoice => ({ kind: 'connector', id: p.id, displayName: p.displayName }))
    : [];
  return [...agents, ...connectors];
}
