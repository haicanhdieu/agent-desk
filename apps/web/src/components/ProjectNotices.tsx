import type { ProviderDto } from '@agentdesk/contracts';
import { Banner, Button, Icon } from '@/ds';

/** What a connection that needs a person says, with the provider's name from its plugin. */
export const needsReconnectMessage = (provider: string) =>
  `${provider} no longer accepts this connection. Reconnect it to keep runs starting.`;

/** What a connection whose plugin is no longer installed says. */
export const unavailableMessage = (provider: string) =>
  `${provider} is not installed on this deployment. Its projects keep their history; runs cannot start until an operator adds it back.`;

/** What a person with no linked account at a provider of the project says: runs cannot start from that board yet. */
export const unlinkedMessage = (provider: string, project?: string) =>
  `Link your ${provider} account to start runs from ${project === undefined ? "this project's" : `the ${project}`} board.`;

/** A removed connection: the provider it was with and which side of the project it served. */
export interface MissingConnection {
  provider: ProviderDto;
  kind: 'board' | 'repository';
}

export const missingMessage = (provider: string, kind: MissingConnection['kind']) =>
  `This project's ${kind} connection was removed. Runs cannot start from it until an admin connects ${provider} again.`;

export interface ProjectNoticesProps {
  /** Providers of this project's connections that no longer accept them. */
  needsReconnect: readonly ProviderDto[];
  /** Providers of this project's connections whose plugin is no longer installed. */
  unavailable: readonly ProviderDto[];
  /** Providers of this project the person has no linked account at: they cannot start runs from there until they link one. */
  unlinked: readonly ProviderDto[];
  /** Connections of this project that were removed: runs cannot start from them until an admin connects the provider again. */
  missing?: readonly MissingConnection[];
  /** The project's name, for the message; without it the message says "this project's board". */
  projectName?: string;
  /** Where Link goes; the Profile page by default. */
  profileHref?: string;
  /** The Connections page. Given only to people who may connect (`connection:create`); without it there is no action. */
  connectionsHref?: string;
}

/** The banners above a project's runs: a connection needs reconnecting, or its provider is no longer installed. */
export function ProjectNotices({
  needsReconnect,
  unavailable,
  unlinked,
  missing = [],
  projectName,
  profileHref = '/profile',
  connectionsHref,
}: ProjectNoticesProps) {
  return (
    <>
      {unlinked.map((p) => (
        <Banner
          key={`unlinked-${p.id}`}
          tone="warn"
          icon={<Icon name="warning" size={16} />}
          title={`Link your ${p.displayName} account`}
          live="polite"
          actions={
            <Button size="sm" href={profileHref}>
              Link
            </Button>
          }
        >
          {unlinkedMessage(p.displayName, projectName)}
        </Banner>
      ))}
      {missing.map((m) => (
        <Banner
          key={`missing-${m.kind}-${m.provider.id}`}
          tone="warn"
          icon={<Icon name="warning" size={16} />}
          title={`${m.provider.displayName} is not connected`}
          live="polite"
          actions={
            connectionsHref !== undefined && (
              <Button size="sm" href={connectionsHref}>
                Open Connections
              </Button>
            )
          }
        >
          {missingMessage(m.provider.displayName, m.kind)}
        </Banner>
      ))}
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
