import { BUILTIN_AGENT_PACKAGES, type AgentRegistry } from '@agentdesk/core';

type AgentPackage = NonNullable<ReturnType<AgentRegistry['get']>>;

const found = BUILTIN_AGENT_PACKAGES.find((p) => p.manifest.id === 'claude');
if (!found) throw new Error('the claude agent package is not built in');
const claude: AgentPackage = found;
const { pricing: _builtinPricing, ...unpricedManifest } = claude.manifest;

function packageWith(pricing: { provider: string } | undefined): AgentPackage {
  return {
    manifest: pricing ? { ...unpricedManifest, pricing } : unpricedManifest,
    create: (deps) => claude.create(deps),
  };
}

const registryOf = (pkg: AgentPackage): Pick<AgentRegistry, 'get'> => ({ get: () => pkg });

/** Every agent lookup answers an agent priced under catalog provider `vendor-a`. */
export const pricedAgent = registryOf(packageWith({ provider: 'vendor-a' }));

/** Every agent lookup answers an agent whose manifest declares no pricing. */
export const unpricedAgent = registryOf(packageWith(undefined));
