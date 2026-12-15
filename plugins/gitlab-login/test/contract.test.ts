import { runLoginContractChecks } from '@agentdesk/plugin-sdk/testkit';
import { gitlabLogin } from '../src/index';

runLoginContractChecks(gitlabLogin, {
  sampleConfig: { clientId: 'app-id' },
  transport: [
    {
      method: 'GET',
      url: 'https://gitlab.com/api/v4/user',
      status: 200,
      body: {
        id: 4021,
        username: 'ada',
        name: 'Ada Lovelace',
        state: 'active',
        email: 'ada@example.test',
        confirmed_at: '2026-01-05T09:00:00.000Z',
      },
    },
  ],
  sampleProfileTokens: { accessToken: 'gloas-access-token-value' },
});
