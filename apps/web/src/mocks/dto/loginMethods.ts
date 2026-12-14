import { LoginMethodDto, LoginPluginDto, type ConnectFieldDto } from '@agentdesk/contracts';

// The login plugin manifests and login method rows. `loginPluginDtos` and `loginMethodDtos` are the contract data
// (`LoginPluginDto`, `LoginMethodDto`) the mock API answers with; `loginPlugins`, `loginMethods` and the `SignInOffer`s
// are the view shapes the presentational components and stories draw.

const ORIGIN = 'https://desk.example.com';

/** The redirect URL a person registers at the provider. */
export const callbackUrlFor = (slug: string): string => `${ORIGIN}/auth/callback/${slug}`;

/** A login plugin as the admin and first-run setup pickers list it. */
export interface LoginPluginView {
  id: string;
  displayName: string;
  /** The logo key of `providerLogos`; a key with no mark shows the first letter. */
  logo: string;
  fields: ConnectFieldDto[];
  guidance: { steps: string[]; docsUrl: string; docsLabel: string };
}

/** One login method row of the platform admin list. */
export interface LoginMethodView {
  id: string;
  pluginId: string;
  slug: string;
  name: string;
  enabled: boolean;
  /** Non-secret values by field key. */
  config: Record<string, string>;
  /** Keys of the secret fields that have a stored value. Values are never sent. */
  secretsSet: string[];
  callbackUrl: string;
  updatedAt: { label: string; title: string };
  updatedBy: string | null;
}

/** One button of the sign-in page. */
export interface SignInOffer {
  id: string;
  name: string;
  pluginId: string;
  logo: string;
}

/** The public methods answer: what the sign-in page draws. */
export interface SignInOffers {
  setupRequired: boolean;
  methods: SignInOffer[];
}

const clientId: ConnectFieldDto = {
  key: 'clientId',
  label: 'Client ID',
  type: 'text',
  example: 'Iv1.8a61f9b3a7aba766',
};
const clientSecret: ConnectFieldDto = { key: 'clientSecret', label: 'Client secret', type: 'secret' };

export const loginPlugins: LoginPluginView[] = [
  {
    id: 'github',
    displayName: 'GitHub',
    logo: 'github',
    fields: [clientId, clientSecret],
    guidance: {
      steps: [
        'Open Developer settings, OAuth Apps, New OAuth App at GitHub.',
        'Set the Authorization callback URL to the Callback URL below.',
        'Create the app, generate a client secret, and copy both values here.',
      ],
      docsUrl: 'https://docs.github.com/en/apps/oauth-apps/building-oauth-apps/creating-an-oauth-app',
      docsLabel: 'Creating an OAuth app',
    },
  },
  {
    id: 'gitlab',
    displayName: 'GitLab',
    logo: 'gitlab',
    fields: [
      {
        key: 'baseUrl',
        label: 'GitLab URL',
        type: 'url',
        optional: true,
        example: 'https://gitlab.example.com',
        help: 'Leave empty for gitlab.com.',
      },
      { ...clientId, label: 'Application ID', example: '9f2c7d1e4b' },
      { ...clientSecret, label: 'Secret' },
    ],
    guidance: {
      steps: [
        'Open Preferences, Applications, Add new application at GitLab.',
        'Set the Redirect URI to the Callback URL below and tick read_user and openid.',
        'Save the application and copy the Application ID and Secret here.',
      ],
      docsUrl: 'https://docs.gitlab.com/ee/integration/oauth_provider.html',
      docsLabel: 'GitLab as an OAuth provider',
    },
  },
  {
    id: 'google',
    displayName: 'Google',
    logo: 'google',
    fields: [clientId, clientSecret],
    guidance: {
      steps: [
        'Open APIs and services, Credentials, Create credentials, OAuth client ID in Google Cloud.',
        'Choose Web application and add the Callback URL below as an authorized redirect URI.',
        'Copy the client ID and client secret here.',
      ],
      docsUrl: 'https://developers.google.com/identity/protocols/oauth2/web-server',
      docsLabel: 'Setting up OAuth 2.0',
    },
  },
  {
    id: 'keycloak',
    displayName: 'Keycloak',
    logo: 'keycloak',
    fields: [
      { key: 'baseUrl', label: 'Keycloak URL', type: 'url', example: 'https://sso.example.com' },
      { key: 'realm', label: 'Realm', type: 'text', example: 'acme' },
      clientId,
      clientSecret,
    ],
    guidance: {
      steps: [
        'In your realm, open Clients, Create client, and choose OpenID Connect.',
        'Turn Client authentication on and add the Callback URL below as a valid redirect URI.',
        'Copy the client ID and the secret from the Credentials tab here.',
      ],
      docsUrl: 'https://www.keycloak.org/docs/latest/server_admin/#_oidc_clients',
      docsLabel: 'Keycloak OIDC clients',
    },
  },
  {
    id: 'oidc',
    displayName: 'OpenID Connect',
    logo: 'oidc',
    fields: [
      { key: 'issuer', label: 'Issuer URL', type: 'url', example: 'https://login.example.com' },
      clientId,
      clientSecret,
    ],
    guidance: {
      steps: [
        'Register Agent Desk as a confidential web client at your identity provider.',
        'Add the Callback URL below as a redirect URI and allow the openid, email and profile scopes.',
        'Copy the issuer URL, client ID and client secret here.',
      ],
      docsUrl: 'https://openid.net/specs/openid-connect-core-1_0.html',
      docsLabel: 'OpenID Connect core',
    },
  },
];

const updated = (label: string) => ({ label, title: `${label} (UTC)` });

export const loginMethods: LoginMethodView[] = [
  {
    id: 'lm-github',
    pluginId: 'github',
    slug: 'github',
    name: 'GitHub',
    enabled: true,
    config: { clientId: 'Iv1.8a61f9b3a7aba766' },
    secretsSet: ['clientSecret'],
    callbackUrl: callbackUrlFor('github'),
    updatedAt: updated('Dec 2, 2026'),
    updatedBy: 'alice@example.com',
  },
  {
    id: 'lm-acme',
    pluginId: 'oidc',
    slug: 'oidc-acme',
    name: 'Acme SSO',
    enabled: true,
    config: { issuer: 'https://login.acme.example', clientId: 'agent-desk' },
    secretsSet: ['clientSecret'],
    callbackUrl: callbackUrlFor('oidc-acme'),
    updatedAt: updated('Dec 9, 2026'),
    updatedBy: 'alice@example.com',
  },
  {
    id: 'lm-google',
    pluginId: 'google',
    slug: 'google',
    name: 'Google Workspace',
    enabled: false,
    config: { clientId: '1234-abc.apps.googleusercontent.com' },
    secretsSet: ['clientSecret'],
    callbackUrl: callbackUrlFor('google'),
    updatedAt: updated('Dec 11, 2026'),
    updatedBy: 'grace@example.com',
  },
];

const offer = (m: LoginMethodView): SignInOffer => ({
  id: m.slug,
  name: m.name,
  pluginId: m.pluginId,
  logo: m.pluginId,
});

/** Several enabled methods (the disabled one is left out). */
export const signInOffersSeveral: SignInOffers = {
  setupRequired: false,
  methods: loginMethods.filter((m) => m.enabled).map(offer),
};
/** One enabled method. */
export const signInOffersOne: SignInOffers = { setupRequired: false, methods: [offer(loginMethods[0])] };
/** Rows exist but none is enabled: no buttons and no setup entry. */
export const signInOffersNone: SignInOffers = { setupRequired: false, methods: [] };
/** No method row exists: the first-run setup entry shows. */
export const signInOffersSetup: SignInOffers = { setupRequired: true, methods: [] };

const methodId = (n: number): string => `d1000000-0000-4000-8000-${String(n).padStart(12, '0')}`;

/** The five login plugin manifests as the API lists them: the view manifests above, in the contract shape. */
export const loginPluginDtos: LoginPluginDto[] = loginPlugins.map((p) =>
  LoginPluginDto.parse({
    id: p.id,
    displayName: p.displayName,
    logo: p.logo,
    fields: p.fields,
    guidance: {
      steps: p.guidance.steps,
      docsUrl: p.guidance.docsUrl,
      links: [{ label: p.guidance.docsLabel, url: p.guidance.docsUrl }],
    },
    callbackUrl: callbackUrlFor('{slug}'),
  }),
);

const updatedAtOf = ['2026-12-02T09:00:00.000Z', '2026-12-09T09:00:00.000Z', '2026-12-11T09:00:00.000Z'];

/** The login method rows as the API lists them: the view rows above, in the contract shape. */
export const loginMethodDtos: LoginMethodDto[] = loginMethods.map((row, i) =>
  LoginMethodDto.parse({
    id: methodId(i + 1),
    pluginId: row.pluginId,
    slug: row.slug,
    name: row.name,
    enabled: row.enabled,
    config: row.config,
    secretsSet: row.secretsSet,
    callbackUrl: row.callbackUrl,
    updatedAt: updatedAtOf[i] ?? '2026-12-11T09:00:00.000Z',
    updatedBy: row.updatedBy,
  }),
);
