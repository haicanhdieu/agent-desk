import { NetworkProfile } from '@agentdesk/contracts';

export type { NetworkProfile } from '@agentdesk/contracts';

export interface NetworkProfileTexts {
  name: string;
  description: string;
  /** When a saved change applies. */
  applies: string;
  /** Heading of the always-reachable list. */
  reach: string;
  ticket: string;
  /** Shown under the list, for a profile that setup tests use. */
  tests?: string;
}

/** The one place a profile's texts live. */
export const NETWORK_PROFILE_TEXTS = {
  setup: {
    name: 'Setup',
    description:
      'Runs the setup script and setup tests. Installs packages, tools and plugins. With Setup only secrets or OpenCode, a run installs plugins under Agent run.',
    applies:
      'Runs and setup tests that start after you save use the new setting for their setup phase (clone, plugins and setup script). A resumed run does not run the setup phase again: it uses only the Agent run setting.',
    reach: 'At every level, the setup phase can reach:',
    ticket: "The run's ticket on the ticket source (a setup test has none)",
    tests: "Setup tests use this profile too, but do not get the Gateway secrets or the agent's credential.",
  },
  agent: {
    name: 'Agent run',
    description: 'Runs the agent and its tools.',
    applies:
      'Runs that start after you save use the new setting. So do runs that come back from a pause, a stop or the queue. A running run keeps its old one: stop its session to cut it off, and resume it to pick up the change. A resumed run does not run setup again, so only this profile applies to it.',
    reach: 'At every level, the agent can reach:',
    ticket: "The run's ticket on the ticket source",
  },
} satisfies Record<NetworkProfile, NetworkProfileTexts>;

/** In the order the dropdown and Blocked sites show them. */
export const NETWORK_PROFILES: readonly NetworkProfile[] = NetworkProfile.options;
