import type { AgentCredentialType, PodAccess } from '@agentdesk/plugin-sdk';
import { credentialsFilePodAccess } from './credentials-file';

const CREDENTIAL_ID = 'agent';

/** The host (and port, when given) of an address, lowercase; null when it is not an http(s) address. */
function hostOf(baseUrl: string): string | null {
  try {
    const u = new URL(baseUrl);
    return u.protocol === 'https:' || u.protocol === 'http:' ? u.host : null;
  } catch {
    return null;
  }
}

/**
 * What a run pod may reach with an OpenCode credential. An API key: the custom address's host, and no other (the key
 * always comes with its own endpoint); the broker attaches it and the CLI holds a placeholder in its env var. A
 * credentials file: see credentials-file.ts. Null for a missing or invalid address.
 */
export function opencodePodAccess(
  credential: { type: AgentCredentialType; value: string },
  baseUrl: string | null,
): PodAccess | null {
  if (credential.type === 'auth_json') return credentialsFilePodAccess(credential.value);
  if (credential.type !== 'api_key' || baseUrl === null) return null;
  const host = hostOf(baseUrl);
  if (host === null) return null;
  return {
    credentials: [{ id: CREDENTIAL_ID, value: credential.value }],
    routes: [
      {
        credentialId: CREDENTIAL_ID,
        hosts: [host],
        methods: [],
        paths: ['/**'],
        attach: { kind: 'header', name: 'authorization', prefix: 'Bearer ' },
      },
    ],
    env: [{ name: 'AGENTDESK_LLM_API_KEY', credentialId: CREDENTIAL_ID, placeholderPrefix: 'sk-' }],
  };
}
