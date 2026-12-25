import type { AgentCredentialType, PodAccess } from '@agentdesk/plugin-sdk';

const ANTHROPIC_HOST = 'api.anthropic.com';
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
 * What a run pod may reach with the Claude credential: the Anthropic API host, or the custom base URL's host, and no
 * other. The broker attaches the credential; the CLI holds a placeholder in its env var. Null for a credentials file.
 */
export function claudePodAccess(
  credential: { type: AgentCredentialType; value: string },
  baseUrl: string | null,
): PodAccess | null {
  if (credential.type !== 'api_key' && credential.type !== 'oauth_token') return null;
  const host = baseUrl === null ? ANTHROPIC_HOST : hostOf(baseUrl);
  if (host === null) return null;
  const oauth = credential.type === 'oauth_token';
  return {
    credentials: [{ id: CREDENTIAL_ID, value: credential.value }],
    routes: [
      {
        credentialId: CREDENTIAL_ID,
        hosts: [host],
        methods: [],
        paths: ['/**'],
        attach: oauth
          ? { kind: 'header', name: 'authorization', prefix: 'Bearer ' }
          : { kind: 'header', name: 'x-api-key' },
      },
    ],
    env: [
      {
        name: oauth ? 'CLAUDE_CODE_OAUTH_TOKEN' : 'ANTHROPIC_API_KEY',
        credentialId: CREDENTIAL_ID,
        placeholderPrefix: oauth ? 'sk-ant-oat01-' : 'sk-ant-api03-',
      },
    ],
    // With a custom address the CLI would still send its side traffic (settings, usage reports) to api.anthropic.com,
    // with a credential that host does not know.
    ...(baseUrl === null ? {} : { vars: [{ name: 'CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC', value: '1' }] }),
  };
}
