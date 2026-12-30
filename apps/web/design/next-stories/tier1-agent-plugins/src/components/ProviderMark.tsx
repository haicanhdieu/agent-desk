import type { ProviderDto } from '@agentdesk/contracts';
import { drawableLogo, providerLogos } from '../ds/providerLogos';
import styles from './ProviderMark.module.css';

type ConnectionProvider = Pick<ProviderDto, 'id' | 'displayName' | 'logo'>;

export type ProviderMarkProps = {
  size: 'sm' | 'md' | 'lg';
  /** `text` for a provider you can pick, `muted` for a Coming soon one. */
  tint?: 'text' | 'muted';
} & (
  | {
      /** The provider's logo key (`logo` in the contracts capability table). */
      kind: string;
      /** The provider's name; its first letter is the fallback when there is no mark. */
      label: string;
      provider?: undefined;
    }
  | {
      /** A connection provider (tickets, code): the logo path data it sends, or its initials without one. */
      provider: ConnectionProvider;
      kind?: undefined;
      label?: undefined;
    }
);

/**
 * The provider's mark in a small tile. It is decorative: the name always sits next to it as text, so the tile adds no
 * accessible name. A kind with no mark shows the uppercase first letter of the label in the same tile.
 */
export function ProviderMark({ size, tint = 'text', ...source }: ProviderMarkProps) {
  const classes = `${styles.tile} ${styles[size]} ${styles[tint]}`;
  const logo =
    source.provider !== undefined
      ? drawableLogo(source.provider.logo)
      : Object.hasOwn(providerLogos, source.kind)
        ? providerLogos[source.kind]
        : undefined;
  if (!logo) {
    const text = source.provider !== undefined ? initials(source.provider.displayName) : firstLetter(source.label);
    return (
      <span className={classes} aria-hidden="true">
        {text}
      </span>
    );
  }
  return (
    <span className={classes}>
      <svg aria-hidden="true" focusable="false" viewBox={logo.viewBox} fill="currentColor" className={styles.logo}>
        {logo.paths.map((d) => (
          <path key={d} d={d} fillRule="evenodd" />
        ))}
      </svg>
    </span>
  );
}

const firstLetter = (label: string) => label.trim().charAt(0).toUpperCase();

/** "GitHub" is GH, "Fake Board" is FB, a one-word name gives its first two letters ("Jira" is JI). */
function initials(name: string): string {
  const parts = name.match(/[A-Z][a-z0-9]*|[a-z0-9]+/g) ?? [];
  const text = parts.length >= 2 ? `${parts[0]?.charAt(0)}${parts[1]?.charAt(0)}` : name.trim().slice(0, 2);
  return text === '' ? '?' : text.toUpperCase();
}
