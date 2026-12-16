/**
 * Boot check for `PROVIDER_PLUGINS`: connector (provider) ids and agent ids share one namespace. An id the list names
 * that no installed package offers stops boot, and so does an id offered by more than one package.
 */
export function assertKnownPluginIds(
  list: readonly string[],
  providerIds: readonly string[],
  agentIds: readonly string[],
): void {
  const seen = new Set<string>();
  const duplicated = new Set<string>();
  for (const id of [...providerIds, ...agentIds]) {
    if (seen.has(id)) duplicated.add(id);
    seen.add(id);
  }
  if (duplicated.size > 0) {
    throw new Error(`plugin ids must be unique, but more than one plugin: ${[...duplicated].join(', ')}`);
  }
  const unknown = list.filter((id) => !seen.has(id));
  if (unknown.length > 0) throw new Error(`PROVIDER_PLUGINS names unknown plugin ids: ${unknown.join(', ')}`);
}
