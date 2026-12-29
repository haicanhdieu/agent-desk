const trimmed = (publicOrigin: string): string => publicOrigin.replace(/\/+$/, '');

/** A plugin's setup guide with this deployment's public address; other placeholders stay. */
export function fillGuide(text: string, publicOrigin: string): string {
  const origin = trimmed(publicOrigin);
  return text.replaceAll('<PUBLIC_ORIGIN>', () => origin);
}

/** The callback route a provider sends the browser back to after a connect. */
export function connectCallbackUrl(publicOrigin: string, providerId: string): string {
  return `${trimmed(publicOrigin)}/api/connections/${encodeURIComponent(providerId)}/callback`;
}
