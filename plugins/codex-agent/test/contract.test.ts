import { runAgentContractSuite } from '@agentdesk/plugin-sdk/testkit';
import { codexAgent } from '../src';

runAgentContractSuite(codexAgent, {
  transport: [
    {
      method: 'GET',
      url: 'https://api.openai.com/v1/models',
      status: 200,
      body: { data: [{ id: 'gpt-6-sol' }, { id: 'o4-mini' }] },
    },
  ],
  credential: { type: 'api_key', value: 'sk-secret-key-123' },
  baseUrl: null,
});
