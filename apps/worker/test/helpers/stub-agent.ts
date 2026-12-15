import { BUILTIN_AGENT_PACKAGES, type AgentRegistry } from '@agentdesk/core';

type AgentPackage = NonNullable<ReturnType<AgentRegistry['get']>>;

const claude = BUILTIN_AGENT_PACKAGES.find((p) => p.manifest.id === 'claude');
if (!claude) throw new Error('the claude agent package is not built in');
const { pricing: _builtinPricing, ...unpricedManifest } = claude.manifest;

function packageWith(pricing: { provider: string } | undefined): AgentPackage {
  return { ...claude, manifest: pricing ? { ...unpricedManifest, pricing } : unpricedManifest };
}

const registryOf = (pkg: AgentPackage): Pick<AgentRegistry, 'get'> => ({ get: () => pkg });

/** Every agent lookup answers an agent priced under catalog provider `vendor-a`. */
export const pricedAgent = registryOf(packageWith({ provider: 'vendor-a' }));

/** Every agent lookup answers an agent whose manifest declares no pricing. */
export const unpricedAgent = registryOf(packageWith(undefined));
