import { runAgentContractSuite } from '@agentdesk/plugin-sdk/testkit';
import { claudeAgent } from '../src';

const models = (): Response =>
  new Response(JSON.stringify({ data: [{ id: 'sonnet', display_name: 'Sonnet' }] }), {
    status: 200,
    headers: { 'content-type': 'application/json' },
  });

runAgentContractSuite(claudeAgent, {
  transport: { fetch: (() => Promise.resolve(models())) as typeof fetch },
  credential: { type: 'api_key', value: 'sk-ant-api03-abcdefghij0123456789' },
  baseUrl: 'https://gw.example.com',
});
