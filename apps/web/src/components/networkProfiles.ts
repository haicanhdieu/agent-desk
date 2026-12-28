/** The phase of a run a network profile applies to. Replaced by the contracts `NetworkProfile` enum once it exists. */
export type NetworkProfile = 'setup' | 'agent';

/** In the order the dropdown and Blocked sites show them. */
export const NETWORK_PROFILES: readonly NetworkProfile[] = ['setup', 'agent'];

/** The one place a profile is named for people. */
export const NETWORK_PROFILE_LABELS: Record<NetworkProfile, string> = { setup: 'Setup', agent: 'Agent run' };
