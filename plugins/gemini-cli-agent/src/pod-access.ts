import type { AgentCredentialType, PodAccess } from '@agentdesk/plugin-sdk';
import { signInPodAccess } from './sign-in';

const API_HOSTS = ['generativelanguage.googleapis.com'];
const VERTEX_HOSTS = [
  'aiplatform.googleapis.com',
  'aiplatform.us.rep.googleapis.com',
  'aiplatform.eu.rep.googleapis.com',
];
const CREDENTIAL_ID = 'agent';

/**
 * What a run pod may reach with a Gemini credential. An API key: the Gemini API host. A Google Cloud API key
 * (`oauth_token`): the Vertex AI hosts. The broker attaches the key and the CLI holds a placeholder in its env var,
 * without a prefix. A sign-in file: see sign-in.ts.
 */
export function geminiPodAccess(credential: { type: AgentCredentialType; value: string }): PodAccess | null {
  if (credential.type === 'auth_json') return signInPodAccess(credential.value);
  const vertex = credential.type === 'oauth_token';
  return {
    credentials: [{ id: CREDENTIAL_ID, value: credential.value }],
    routes: [
      {
        credentialId: CREDENTIAL_ID,
        hosts: vertex ? VERTEX_HOSTS : API_HOSTS,
        methods: [],
        paths: ['/**'],
        attach: { kind: 'header', name: 'x-goog-api-key' },
      },
    ],
    env: [{ name: vertex ? 'GOOGLE_API_KEY' : 'GEMINI_API_KEY', credentialId: CREDENTIAL_ID }],
  };
}
