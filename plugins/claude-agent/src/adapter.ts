import type { AgentRuntime, PluginDeps } from '@agentdesk/plugin-sdk';
import { AgentModelsError, listClaudeModels } from './models';

const ANTHROPIC_API = 'https://api.anthropic.com';

export function createClaudeRuntime(deps: PluginDeps): AgentRuntime {
  const runtime: AgentRuntime = {
    credentialEnv: (type) => (type === 'oauth_token' ? 'CLAUDE_CODE_OAUTH_TOKEN' : 'ANTHROPIC_API_KEY'),
    // Both env types go through the pod's credential proxy (ADR 0107): the CLI calls ANTHROPIC_BASE_URL with a placeholder.
    credentialProxy: (type) =>
      type === 'oauth_token'
        ? { upstream: ANTHROPIC_API, auth: 'bearer', placeholder: 'sk-ant-oat01-agentdesk-credential-proxy' }
        : type === 'api_key'
          ? { upstream: ANTHROPIC_API, auth: 'x-api-key', placeholder: 'sk-ant-api03-agentdesk-credential-proxy' }
          : null,
    launchEnv: ({ model, baseUrl, effort }) => [
      { name: 'AGENT', value: 'claude' },
      ...(model !== ''
        ? [
            { name: 'AGENT_MODEL', value: model },
            { name: 'ANTHROPIC_MODEL', value: model },
          ]
        : []),
      ...(effort ? [{ name: 'AGENT_EFFORT', value: effort }] : []),
      ...(baseUrl ? [{ name: 'ANTHROPIC_BASE_URL', value: baseUrl }] : []),
    ],
    listModels: (input) => listClaudeModels(deps.fetch, input),
    async checkConnection({ credential, baseUrl }) {
      if (credential === null) return 'unsupported';
      try {
        await runtime.listModels({ credential, baseUrl });
        return 'ok';
      } catch (e) {
        // Only the status word leaves; an unexpected error (for example a bad address) reads as unreachable.
        return e instanceof AgentModelsError ? e.kind : 'unreachable';
      }
    },
  };
  return runtime;
}
