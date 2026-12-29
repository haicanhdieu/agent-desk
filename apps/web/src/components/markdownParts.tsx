import type { ComponentProps } from 'react';
import { Streamdown, type ExtraProps } from 'streamdown';
import styles from './GuideDialog.module.css';

type Anchor = ComponentProps<'a'>;
type Image = ComponentProps<'img'>;

export function Link({ href, children }: Anchor & ExtraProps) {
  if (!href) return <span>{children}</span>;
  return (
    <a href={href} target="_blank" rel="noopener noreferrer">
      {children}
    </a>
  );
}

// Images are never fetched: show the alt text, or the URL when there is none.
export function ImageAsText({ alt, src }: Image & ExtraProps) {
  const label = alt?.trim() ? alt : typeof src === 'string' ? src : '';
  return <span>{label}</span>;
}

// The dialog title is the h2, so a guide's headings start at h3.
const HEADING_TAGS = { 1: 'h3', 2: 'h3', 3: 'h4', 4: 'h5', 5: 'h6', 6: 'h6' } as const;

function heading(level: keyof typeof HEADING_TAGS) {
  const Tag = HEADING_TAGS[level];
  return function Heading({ children }: ComponentProps<'h1'> & ExtraProps) {
    return <Tag className={styles.heading}>{children}</Tag>;
  };
}

const components = {
  h1: heading(1),
  h2: heading(2),
  h3: heading(3),
  h4: heading(4),
  h5: heading(5),
  h6: heading(6),
  a: Link,
  img: ImageAsText,
};

/** A guide through the sanitising Markdown pipeline (ADR-0101): no raw HTML, no images fetched. */
export default function GuideMarkdown({ value }: { value: string }) {
  return (
    <div className={styles.markdown}>
      <Streamdown
        mode="static"
        parseIncompleteMarkdown={false}
        skipHtml
        controls={false}
        linkSafety={{ enabled: false }}
        components={components}
      >
        {value}
      </Streamdown>
    </div>
  );
}
