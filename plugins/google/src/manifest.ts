import { CONTRACT_VERSION, type LoginManifest } from '@agentdesk/plugin-sdk';

export const googleLoginManifest: LoginManifest = {
  id: 'google',
  contractVersion: CONTRACT_VERSION,
  displayName: 'Google',
  logo: 'google',
  fields: [
    { key: 'clientId', label: 'Client ID', type: 'text' },
    { key: 'clientSecret', label: 'Client secret', type: 'secret' },
  ],
  guidance: {
    steps: [
      'In the Google Cloud console open APIs and Services, Credentials and create an OAuth client ID of type Web application.',
      'Add {callbackUrl} as an Authorized redirect URI.',
      'Copy the Client ID and Client secret into the fields here.',
    ],
    docsUrl: 'https://developers.google.com/identity/protocols/oauth2/openid-connect',
  },
};
