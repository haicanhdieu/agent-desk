import type { AgentCredentialType, PodAccess } from '@agentdesk/plugin-sdk';
import { modelsUrl } from './models';

const CREDENTIAL_ID = 'agent';

/**
 * The CLI takes the Copilot host from the token's user record. The individual, business and enterprise names are
 * GitHub's documented ones, not seen in a run (test/fixtures/spike.json: hosts).
 */
const COPILOT_HOSTS = [
  'api.githubcopilot.com',
  'api.individual.githubcopilot.com',
  'api.business.githubcopilot.com',
  'api.enterprise.githubcopilot.com',
];

const BEARER = { kind: 'header', name: 'authorization', prefix: 'Bearer ' } as const;

/** A route the broker swaps the credential into, as opposed to one it answers itself. */
type SwapRoute = Extract<PodAccess['routes'][number], { attach: unknown }>;

const route = (methods: SwapRoute['methods'], hosts: string[], paths: string[]): SwapRoute => ({
  credentialId: CREDENTIAL_ID,
  hosts,
  methods,
  paths,
  attach: BEARER,
});

/**
 * The recorded reads of the Copilot host (test/fixtures/spike.json: hosts.paths). A route cannot name "one segment", so
 * a task, whose id the CLI chooses, is covered as what lies under its path.
 */
const COPILOT_READS = [
  '/meta',
  '/models',
  '/agents/tasks/**',
  '/agents/swe/custom-agents/{repoPath}',
  '/agents/swe/internal/memory/v0/enabled',
];

/**
 * The pinned CLI asks for the managed settings with the scheme in lower case (test/fixtures/spike.json: headerForm),
 * which GitHub takes too. The broker swaps an exact prefix, so this one read-only call has a route of its own.
 */
const MANAGED_SETTINGS: SwapRoute = {
  credentialId: CREDENTIAL_ID,
  hosts: ['api.github.com'],
  methods: ['GET'],
  paths: ['/copilot_internal/managed_settings'],
  attach: { ...BEARER, prefix: 'bearer ' },
};

/** The host (and port, when given) of an own provider's address; null for one no call may go to. */
function providerHost(baseUrl: string): string | null {
  try {
    return new URL(modelsUrl(baseUrl)).host;
  } catch {
    return null;
  }
}

/**
 * What a run pod may reach with a Copilot credential. A GitHub token: only the calls the pinned CLI was recorded making,
 * each with its method, so no MCP endpoint, no token exchange, no /repos and no /graphql: it gives no repository access
 * beside the code connection's token. Any other call leaves without the credential. An own provider's key: the address's
 * host and no GitHub host. The broker attaches the credential and the CLI holds a placeholder. Null for a sign-in file,
 * and for an own provider with a missing or invalid address.
 */
export function copilotPodAccess(
  credential: { type: AgentCredentialType; value: string },
  baseUrl: string | null,
): PodAccess | null {
  const credentials = [{ id: CREDENTIAL_ID, value: credential.value }];
  if (credential.type === 'oauth_token') {
    return {
      credentials,
      routes: [
        route(['GET'], COPILOT_HOSTS, COPILOT_READS),
        route(['POST'], COPILOT_HOSTS, ['/chat/completions']),
        route(['GET'], ['api.github.com'], ['/copilot_internal/user', '/copilot_internal/team_customizations']),
        MANAGED_SETTINGS,
      ],
      env: [{ name: 'COPILOT_GITHUB_TOKEN', credentialId: CREDENTIAL_ID, placeholderPrefix: 'github_pat_' }],
    };
  }
  const host = credential.type === 'api_key' && baseUrl !== null ? providerHost(baseUrl) : null;
  if (host === null) return null;
  return {
    credentials,
    routes: [route([], [host], ['/**'])],
    env: [{ name: 'COPILOT_PROVIDER_API_KEY', credentialId: CREDENTIAL_ID, placeholderPrefix: 'sk-' }],
  };
}
