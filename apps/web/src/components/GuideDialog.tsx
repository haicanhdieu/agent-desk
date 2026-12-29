import { Component, Suspense, lazy, useState, type ComponentType, type ReactNode } from 'react';
import { Banner, Button, Dialog, Skeleton } from '@/ds';
import styles from './GuideDialog.module.css';

export type GuideMarkdownModule = { default: ComponentType<{ value: string }> };

export interface GuideDialogProps {
  /** The plugin's display name. */
  name: string;
  /** The choice the guide is for, when the plugin has two or more. */
  choice?: string;
  /** The guide's Markdown, placeholders already filled. */
  guide: string;
  onClose(): void;
  /** Loads the renderer; stories and tests pass a pending or failing loader. */
  load?: () => Promise<GuideMarkdownModule>;
}

const defaultLoad = (): Promise<GuideMarkdownModule> => import('./markdownParts');

interface BoundaryProps {
  children: ReactNode;
  onRetry: () => void;
}

class GuideBoundary extends Component<BoundaryProps, { failed: boolean }> {
  state = { failed: false };

  static getDerivedStateFromError() {
    return { failed: true };
  }

  render() {
    if (!this.state.failed) return this.props.children;
    return (
      <Banner
        tone="err"
        title="Could not load the guide"
        live="assertive"
        actions={
          <Button
            size="sm"
            onClick={() => {
              this.setState({ failed: false });
              this.props.onRetry();
            }}
          >
            Try again
          </Button>
        }
      />
    );
  }
}

/** A plugin's setup guide over the form that needs it. Render it only while open, beside the form's own dialog. */
export function GuideDialog({ name, choice, guide, onClose, load = defaultLoad }: GuideDialogProps) {
  // A rejected lazy() stays rejected, so each retry builds a fresh one.
  const [Markdown, setMarkdown] = useState(() => lazy(load));
  return (
    <Dialog
      open
      title={choice === undefined ? `${name} setup guide` : `${name} setup guide: ${choice}`}
      width={720}
      onClose={onClose}
      footer={<Button onClick={onClose}>Close</Button>}
    >
      {/* First in the dialog's tab order, so focus does not jump to a link in the middle of the guide. */}
      <div className={styles.body} tabIndex={0} role="region" aria-label="Guide">
        <GuideBoundary onRetry={() => setMarkdown(() => lazy(load))}>
          <Suspense
            fallback={
              <div role="status">
                <span className="sr-only">Loading the guide</span>
                <Skeleton variant="text" lines={8} />
              </div>
            }
          >
            <Markdown value={guide} />
          </Suspense>
        </GuideBoundary>
      </div>
    </Dialog>
  );
}
