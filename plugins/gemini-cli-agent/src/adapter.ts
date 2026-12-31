import type { AgentCredentialType, AgentRuntime, PluginDeps } from '@agentdesk/plugin-sdk';
import { BUILTIN_MODELS, fetchGeminiModels, statusOf } from './models';
import { geminiPodAccess } from './pod-access';
import { refreshSignIn, signInExpiresAt } from './sign-in';

// auth_json is delivered as ~/.gemini/oauth_creds.json, not an env var.
const CREDENTIAL_ENV: Record<AgentCredentialType, string | null> = {
  api_key: 'GEMINI_API_KEY',
  oauth_token: 'GOOGLE_API_KEY',
  auth_json: null,
};

// What AGENTDESK_GEMINI_SIGN_IN says: runner/prepare.sh picks the settings of the sign-in choice by it.
const SIGN_IN: Record<AgentCredentialType, string> = {
  api_key: 'api_key',
  oauth_token: 'vertex',
  auth_json: 'file',
};

export function createGeminiCliRuntime(deps: PluginDeps): AgentRuntime {
  const runtime: AgentRuntime = {
    credentialEnv: (type) => CREDENTIAL_ENV[type],
    // Every sign-in choice reaches the pod through the credential broker.
    podAccess: ({ credential }) => geminiPodAccess(credential),
    // Gemini has no address field and no effort setting.
    launchEnv: ({ model, credentialType }) => [
      { name: 'AGENT', value: 'gemini-cli' },
      ...(credentialType ? [{ name: 'AGENTDESK_GEMINI_SIGN_IN', value: SIGN_IN[credentialType] }] : []),
      ...(model !== '' ? [{ name: 'AGENT_MODEL', value: model }] : []),
    ],
    signInExpiresAt: ({ type, value }) => (type === 'auth_json' ? signInExpiresAt(value) : null),
    refreshSignIn: ({ value }) => refreshSignIn(value, deps),
    async listModels({ credential }) {
      // Only an API key can ask the Gemini API what it may use.
      if (credential.type !== 'api_key') return [...BUILTIN_MODELS];
      return fetchGeminiModels(deps.fetch, credential.value);
    },
    async checkConnection({ credential, baseUrl }) {
      if (credential === null || credential.type !== 'api_key') return 'unsupported';
      try {
        await runtime.listModels({ credential, baseUrl });
        return 'ok';
      } catch (e) {
        return statusOf(e);
      }
    },
  };
  return runtime;
}
