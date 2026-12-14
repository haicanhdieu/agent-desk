import { CONTRACT_VERSION, defineLoginPackage, type LoginPackage } from '@agentdesk/plugin-sdk';
import { z } from 'zod';

export const googleLogin: LoginPackage = defineLoginPackage({
  manifest: {
    id: 'google',
    contractVersion: CONTRACT_VERSION,
    displayName: 'Google',
    logo: 'google',
    fields: [
      { key: 'clientId', label: 'Client ID', type: 'text' },
      { key: 'clientSecret', label: 'Client secret', type: 'secret' },
    ],
    guidance: {
      steps: ['Set the redirect URL to {callbackUrl}.'],
      docsUrl: 'https://github.com/haicanhdieu/agent-desk',
    },
  },
  config: z.object({ clientId: z.string() }),
  create() {
    throw new Error('google login plugin not implemented');
  },
});
