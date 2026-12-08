import type { MemberPickerState } from '@/mocks/types';
import { MemberPicker, type PickerOption } from './MemberPicker';

/** A user of a provider (a GitHub account, a Jira user), as the connection's directory lists them. */
export interface ProviderUserOption {
  /** The stable id. It is the key of the mapping; the login is only a label. */
  providerUserId: string;
  login: string;
  displayName: string;
  /** Set for an account that cannot be mapped (bot, app, deleted user): the option is shown disabled with this text. */
  unmappableReason?: string;
}

export interface ProviderUserPickerProps {
  id?: string;
  /** The provider's display name, as the copy says it ("GitHub"). */
  provider: string;
  query: string;
  onQueryChange: (q: string) => void;
  options: ProviderUserOption[];
  state: MemberPickerState;
  picked: ProviderUserOption | null;
  onPick: (o: ProviderUserOption) => void;
  invalid?: boolean;
  describedBy?: string;
  readOnly?: boolean;
  /** The list never opens (the directory failed). */
  closed?: boolean;
}

const toOption = (o: ProviderUserOption): PickerOption => ({
  userId: o.providerUserId,
  name: o.displayName,
  handle: `@${o.login}`,
  detail: `id ${o.providerUserId}`,
  ...(o.unmappableReason ? { disabledReason: o.unmappableReason } : {}),
});

const noop = () => undefined;

/**
 * A combobox over a connection's provider users: `MemberPicker` with the provider's words and options that carry an id
 * and, for accounts that cannot be mapped, the reason. The directory is server-searched and never paged (50 at most).
 */
export function ProviderUserPicker({ provider, options, picked, onPick, ...rest }: ProviderUserPickerProps) {
  const mapped = options.map(toOption);
  return (
    <MemberPicker
      {...rest}
      options={mapped}
      total={mapped.length}
      hasMore={false}
      picked={picked ? toOption(picked) : null}
      onPick={(o) => {
        const found = options.find((x) => x.providerUserId === o.userId);
        if (found) onPick(found);
      }}
      onLoadMore={noop}
      orgName=""
      copy={{
        placeholder: `Search ${provider} users`,
        listLabel: `${provider} users`,
        loading: `Loading ${provider} users…`,
        loadError: `${provider} could not be reached.`,
        noMatch: (q) => `No ${provider} users match “${q}”. You can enter a login or id instead.`,
        empty: `${provider} lists no users. You can enter a login or id instead.`,
        total: (n) => `${n} ${provider} users`,
        picked: (o) => o.handle ?? o.name,
      }}
    />
  );
}
