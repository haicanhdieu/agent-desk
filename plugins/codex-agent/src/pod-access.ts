import type { AgentCredentialType, PodAccess } from '@agentdesk/plugin-sdk';

const OPENAI_HOST = 'api.openai.com';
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
 * What a run pod may reach with the Codex API key: the OpenAI API host, or the custom base URL's host, and no other.
 * The broker attaches the key; the CLI holds a placeholder in its env var. Null for a sign-in file (a later step).
 */
export function codexPodAccess(
  credential: { type: AgentCredentialType; value: string },
  baseUrl: string | null,
): PodAccess | null {
  if (credential.type !== 'api_key') return null;
  const host = baseUrl === null ? OPENAI_HOST : hostOf(baseUrl);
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
    env: [{ name: 'CODEX_API_KEY', credentialId: CREDENTIAL_ID, placeholderPrefix: 'sk-proj-' }],
  };
}
