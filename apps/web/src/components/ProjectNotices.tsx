import type { ReactNode } from 'react';
import type { ProviderDto } from '@agentdesk/contracts';
import { Banner, Button, Icon } from '@/ds';
import { projectNoticeCopy } from '@/mocks/connection';

/** What a connection that needs a person says, with the provider's name from its plugin. */
export const needsReconnectMessage = (provider: string) =>
  `${provider} no longer accepts this connection. Reconnect it to keep runs starting.`;

/** What a connection whose plugin is no longer installed says. */
export const unavailableMessage = (provider: string) =>
  `${provider} is not installed on this deployment. Its projects keep their history; runs cannot start until an operator adds it back.`;

/** A removed connection: the provider it was with and which side of the project it served. */
export interface MissingConnection {
  provider: ProviderDto;
  kind: 'board' | 'repository';
}

export const missingMessage = (provider: string, kind: MissingConnection['kind']) =>
  `This project's ${kind} connection was removed. Runs cannot start from it until an admin connects ${provider} again.`;

/** A side of the project that needs attention: no repository, no board, or the repository's Git access stopped working. */
export type ProjectNoticeKind = 'no_repository' | 'no_board' | 'git_access';

export interface ProjectNoticesProps {
  /**
   * What "Repository and board" says is wrong. `href` is that page, for people who may open it; without it the banner
   * says who to ask.
   */
  status?: { text: string; href?: string | undefined };
  /** Providers of this project's connections that no longer accept them. */
  needsReconnect: readonly ProviderDto[];
  /** Providers of this project's connections whose plugin is no longer installed. */
  unavailable: readonly ProviderDto[];
  /** Connections of this project that were removed: runs cannot start from them until an admin connects the provider again. */
  missing?: readonly MissingConnection[];
  /** Sides of the project that are not set or no longer work. */
  notices?: readonly ProjectNoticeKind[];
  /**
   * The project's Connections page. Given only to people who may connect (`connection:create` on this project).
   * Without it a notice has no action and says "Ask an admin of this project to fix it."
   */
  connectionsHref?: string;
}

/** The banners above a project's runs: a side is not set, a connection needs reconnecting, or its provider is gone. */
export function ProjectNotices({
  status,
  needsReconnect,
  unavailable,
  missing = [],
  notices = [],
  connectionsHref,
}: ProjectNoticesProps) {
  const action: ReactNode = connectionsHref !== undefined && (
    <Button size="sm" href={connectionsHref}>
      Open Connections
    </Button>
  );
  const ask = connectionsHref === undefined && <span> {projectNoticeCopy.askAdmin}</span>;
  return (
    <>
      {status && (
        <Banner
          tone="warn"
          icon={<Icon name="warning" size={16} />}
          title={status.text}
          live="polite"
          actions={
            status.href !== undefined && (
              <Button size="sm" href={status.href}>
                {projectNoticeCopy.openRepositoryAndBoard}
              </Button>
            )
          }
        >
          {projectNoticeCopy.commandsMissed}
          {status.href === undefined && <span> {projectNoticeCopy.askAdmin}</span>}
        </Banner>
      )}
      {notices.map((kind) => (
        <Banner
          key={`notice-${kind}`}
          tone="warn"
          icon={<Icon name="warning" size={16} />}
          title={projectNoticeCopy[kind].title}
          live="polite"
          actions={action}
        >
          {projectNoticeCopy[kind].body}
          {ask}
        </Banner>
      ))}
      {missing.map((m) => (
        <Banner
          key={`missing-${m.kind}-${m.provider.id}`}
          tone="warn"
          icon={<Icon name="warning" size={16} />}
          title={`${m.provider.displayName} is not connected`}
          live="polite"
          actions={action}
        >
          {missingMessage(m.provider.displayName, m.kind)}
          {ask}
        </Banner>
      ))}
      {needsReconnect.map((p) => (
        <Banner
          key={`reconnect-${p.id}`}
          tone="warn"
          icon={<Icon name="warning" size={16} />}
          title="Needs reconnect"
          live="polite"
          actions={action}
        >
          {needsReconnectMessage(p.displayName)}
          {ask}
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
