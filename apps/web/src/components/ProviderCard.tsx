import type { ProviderDto } from '@agentdesk/contracts';
import { Button } from '@/ds';
import { CapabilityChips } from './CapabilityChips';
import { ProviderMark } from './ProviderMark';
import styles from './ProviderCard.module.css';

export interface ProviderCardProps {
  provider: ProviderDto;
  /** Whether the viewer may connect a tool; without it the card only describes the provider. */
  canConnect: boolean;
  /** This provider's connect is in flight (a redirect to the provider is starting). */
  connecting: boolean;
  onConnect: (provider: ProviderDto) => void;
}

/** One tool of the Available tools: its mark, name, what it is used for and a Connect button. Text only. */
export function ProviderCard({ provider, canConnect, connecting, onConnect }: ProviderCardProps) {
  return (
    <li className={styles.card}>
      <div className={styles.head}>
        <ProviderMark provider={provider} size="md" />
        <b className={styles.name}>{provider.displayName}</b>
      </div>
      <CapabilityChips capabilities={provider.capabilities} providerName={provider.displayName} />
      {canConnect && (
        <Button
          className={styles.connect}
          disabled={connecting}
          aria-busy={connecting || undefined}
          onClick={() => onConnect(provider)}
        >
          {connecting ? 'Connecting…' : 'Connect'}
        </Button>
      )}
    </li>
  );
}
