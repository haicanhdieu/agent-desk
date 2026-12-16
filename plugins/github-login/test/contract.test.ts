import { runLoginContractChecks } from '@agentdesk/plugin-sdk/testkit';
import { githubLogin } from '../src/index';

const API = 'https://api.github.com';

runLoginContractChecks(githubLogin, {
  sampleConfig: { clientId: 'Iv1.sample' },
  transport: [
    { method: 'GET', url: `${API}/user`, status: 200, body: { login: 'octocat', id: 583231, name: 'The Octocat' } },
    {
      method: 'GET',
      url: `${API}/user/emails`,
      status: 200,
      body: [{ email: 'octocat@example.com', primary: true, verified: true }],
    },
  ],
  sampleProfileTokens: { accessToken: 'gho_sampletoken' },
});
