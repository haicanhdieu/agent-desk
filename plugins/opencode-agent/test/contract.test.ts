import { runAgentContractSuite } from '@agentdesk/plugin-sdk/testkit';
import { opencodeAgent } from '../src';

runAgentContractSuite(opencodeAgent, {
  transport: [
    {
      method: 'GET',
      url: 'https://llm.example.com/v1/models',
      status: 200,
      body: { data: [{ id: 'org/model-a' }, { id: 'model-b' }] },
    },
  ],
  credential: { type: 'api_key', value: 'sk-secret-key-123' },
  baseUrl: 'https://llm.example.com/v1',
});
