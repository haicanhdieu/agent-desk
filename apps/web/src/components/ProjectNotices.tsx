import type { ProviderDto } from '@agentdesk/contracts';
import { Banner, Button, Icon } from '@/ds';

/** What a connection that needs a person says, with the provider's name from its plugin. */
export const needsReconnectMessage = (provider: string) =>
  `${provider} no longer accepts this connection. Reconnect it to keep runs starting.`;

/** What a connection whose plugin is no longer installed says. */
export const unavailableMessage = (provider: string) =>
  `${provider} is not installed on this deployment. Its projects keep their history; runs cannot start until an operator adds it back.`;

export interface ProjectNoticesProps {
  /** Providers of this project's connections that no longer accept them. */
  needsReconnect: readonly ProviderDto[];
  /** Providers of this project's connections whose plugin is no longer installed. */
  unavailable: readonly ProviderDto[];
  /** Providers the person has no linked account at; drawn once the Profile page exists. */
  unlinked: readonly [];
  /** The Connections page. Given only to people who may connect (`connection:create`); without it there is no action. */
  connectionsHref?: string;
}

/** The banners above a project's runs: a connection needs reconnecting, or its provider is no longer installed. */
export function ProjectNotices({ needsReconnect, unavailable, connectionsHref }: ProjectNoticesProps) {
  return (
    <>
      {needsReconnect.map((p) => (
        <Banner
          key={`reconnect-${p.id}`}
          tone="warn"
          icon={<Icon name="warning" size={16} />}
          title="Needs reconnect"
          live="polite"
          actions={
            connectionsHref !== undefined && (
              <Button size="sm" href={connectionsHref}>
                Open Connections
              </Button>
            )
          }
        >
          {needsReconnectMessage(p.displayName)}
        </Banner>
      ))}
      {unavailable.map((p) => (
        <Banner
          key={`unavailable-${p.id}`}
          tone="off"
          icon={<Icon name="info" size={16} />}
          title={`${p.displayName} is unavailable`}
          live="polite"
        >
          {unavailableMessage(p.displayName)}
        </Banner>
      ))}
    </>
  );
}
