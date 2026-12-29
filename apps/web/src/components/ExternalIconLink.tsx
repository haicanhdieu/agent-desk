import { Icon } from '@/ds';

export interface ExternalIconLinkProps {
  url: string;
  /** The accessible name; the link has no visible text. */
  label: string;
  /** Hover text; missing shows none. */
  tooltip?: string;
  size?: number;
  className?: string;
}

/** An icon-only link to a page on another tool, opened in a new tab. */
export function ExternalIconLink({ url, label, tooltip, size = 14, className }: ExternalIconLinkProps) {
  return (
    <a href={url} target="_blank" rel="noopener noreferrer" className={className} aria-label={label} title={tooltip}>
      <Icon name="external" size={size} />
    </a>
  );
}
