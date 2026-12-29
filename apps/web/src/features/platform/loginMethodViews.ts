import type { ConnectFieldDto } from '@agentdesk/contracts';

// The view shapes of the Login methods page: what the presentational components and stories draw. The mappers from
// the API answers are in `./loginMethods`.

/** A login plugin as the admin and first-run setup pickers list it. */
export interface LoginPluginView {
  id: string;
  displayName: string;
  /** The logo key of `providerLogos`; a key with no mark shows the first letter. */
  logo: string;
  fields: ConnectFieldDto[];
  guidance: { steps: string[]; docsUrl: string; docsLabel: string };
  /** The redirect URL to register at the provider, with `{slug}` where the method's slug goes. */
  callbackUrl: string;
  /** The setup guide in Markdown; the form fills `<slug>`. */
  guide?: string;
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

/** The callback URL a method with this slug registers: the plugin's template with `{slug}` filled in. */
export const callbackUrlOf = (template: string, slug: string): string => template.replaceAll('{slug}', slug);
