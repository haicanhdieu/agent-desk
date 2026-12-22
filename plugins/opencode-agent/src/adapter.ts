import type { AgentRuntime, PluginDeps } from '@agentdesk/plugin-sdk';
import { BUILTIN_MODELS } from './manifest';
import { opencodePodAccess } from './pod-access';
import { AgentModelsError, fetchBearerModelList, modelsUrl, statusOf } from './models';

/** The custom provider id; the run selects `agentdesk/<modelId>`. */
const PROVIDER_ID = 'agentdesk';
const KEY_ENV = 'AGENTDESK_LLM_API_KEY';

/** The inline config: one custom provider for the run's frozen model. Built with JSON.stringify only; the key is never in it. */
function inlineConfig(baseUrl: string, model: string): string {
  return JSON.stringify({
    provider: {
      [PROVIDER_ID]: {
        npm: '@ai-sdk/openai-compatible',
        name: 'Agent Desk',
        options: { baseURL: baseUrl },
        env: [KEY_ENV],
        models: model === '' ? {} : Object.fromEntries([[model, { name: model }]]),
      },
    },
  });
}

export function createOpencodeRuntime(deps: PluginDeps): AgentRuntime {
  const runtime: AgentRuntime = {
    // auth_json is imported with `opencode auth import`, not an env var.
    credentialEnv: (type) => (type === 'api_key' ? KEY_ENV : null),
    // An API key reaches the pod through the credential broker, on its own endpoint's host; a credentials file has no pod access until a later step.
    podAccess: ({ credential, baseUrl }) => opencodePodAccess(credential, baseUrl),
    launchEnv: ({ model, baseUrl, credentialType }) => {
      // The agentdesk/ prefix names the inline provider, so it applies only when that config is emitted.
      const inline = credentialType === 'api_key' && !!baseUrl;
      return [
        { name: 'AGENT', value: 'opencode' },
        { name: 'OPENCODE_DISABLE_AUTOUPDATE', value: '1' },
        ...(model !== '' ? [{ name: 'AGENT_MODEL', value: inline ? `${PROVIDER_ID}/${model}` : model }] : []),
        ...(inline && baseUrl ? [{ name: 'OPENCODE_CONFIG_CONTENT', value: inlineConfig(baseUrl, model) }] : []),
      ];
    },
    async listModels({ credential, baseUrl }) {
      if (credential.type !== 'api_key') return [...BUILTIN_MODELS];
      const url = modelsUrl(baseUrl);
      if (url === null) throw new AgentModelsError('unreachable');
      return fetchBearerModelList(deps.fetch, url, credential.value);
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
