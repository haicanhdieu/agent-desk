import type { RequestHandler } from 'msw';
import { agentOverrides, applyAgentScenario, type AgentScenario } from './agentScenarios';
import type { AgentModelsScenario } from './agentModels';
import type { PrStatesScenario } from './prStates';
import {
  applyBoardSetupScenario,
  applyProjectConnectionsScenario,
  boardSetupOverrides,
  type ProjectConnectionsScenario,
  seedLegacyReconnect,
  seedUninstalledProvider,
  uninstalledProviderOverrides,
  type BoardSetupScenario,
} from './connections';
import { mockDb } from './db';
import { applyOnboardingScenario, onboardingOverrides, type OnboardingScenario } from './onboardingScenarios';
import { applyLoginScenario, loginOverrides, type LoginScenario } from './loginMethods';
import { applyPlatformScenario, platformOverrides, type PlatformScenario } from './platformScenarios';
import { applyPluginsScenario, pluginsOverrides } from './plugins';
import { applyProfileScenario, type ProfileScenario } from './profile';
import { setProjectConnectionMissing, type ProjectConnectionMissing } from './handlers';
import { problemResponse, routeHandler, type ProblemInit, type RouteKey } from './http';
import { scriptRun, type ScriptStep } from './live';

// Per-test (or per-page) overrides. Handler overrides go through the active MSW server or worker's `use`, so the
// test setup's `resetHandlers()` drops them after each test; store changes are undone by `mockDb.reset()`.

interface MockTarget {
  use(...handlers: RequestHandler[]): void;
}

let target: MockTarget | undefined;

/** node.ts and browser.ts register their server or worker here. */
export function setScenarioTarget(t: MockTarget): void {
  target = t;
}

function override(handler: RequestHandler) {
  if (!target) throw new Error('No MSW server or worker registered (import mocks/msw/node or browser first).');
  target.use(handler);
}

export const scenarios = {
  /** Resets the store and seeds an onboarding scenario (onboardingScenarios.ts), with its handler overrides. */
  onboarding(name: OnboardingScenario): void {
    applyOnboardingScenario(name);
    for (const handler of onboardingOverrides(name)) override(handler);
  },
  /** Resets the store and seeds a platform scenario (platformScenarios.ts), with its handler overrides. */
  platform(name: PlatformScenario): void {
    applyPlatformScenario(name);
    for (const handler of platformOverrides(name)) override(handler);
  },
  /**
   * The Login methods page, the sign-in methods and first-run setup (`none`, `one`, `several`, `error`, `forbidden`,
   * `first-run`; loginMethods.ts), with its handler overrides, until the store resets.
   */
  loginMethods(name: LoginScenario): void {
    applyLoginScenario(name);
    for (const handler of loginOverrides(name)) override(handler);
  },
  /** The Plugins pages and pickers read the mixed story fixture: Codex off at the platform, OpenCode and Jira off in the org. */
  pluginsMixed(): void {
    applyPluginsScenario('mixed');
  },
  /** The Plugins pages and pickers have no plugin at all (plugins.ts), until the store resets. */
  pluginsEmpty(): void {
    applyPluginsScenario('empty');
  },
  /** Every plugin list answers 500 until the handlers reset. */
  pluginsError(): void {
    applyPluginsScenario('error');
    for (const handler of pluginsOverrides('error')) override(handler);
  },
  /** A plugin switch write answers 500 with the request id `req-plugins-patch` until the handlers reset. */
  pluginsPatchFails(): void {
    applyPluginsScenario('patch-fails');
    for (const handler of pluginsOverrides('patch-fails')) override(handler);
  },
  /** A plugin switch write is held back for a moment (the busy row) until the store resets. */
  pluginsPatchSlow(): void {
    applyPluginsScenario('patch-slow');
  },
  /** Puts invoicer-api's agents in a named state (agentScenarios.ts), with its handler overrides. */
  agents(name: AgentScenario): void {
    applyAgentScenario(name);
    for (const handler of agentOverrides(name)) override(handler);
  },
  /** What `agents.models` answers for the agent until the store resets. */
  agentModels(agentId: string, scenario: AgentModelsScenario): void {
    mockDb.state.agentModelScenarios[agentId] = scenario;
  },
  /** How `tickets.prStates` answers until the store resets; undefined is the normal answer. */
  prStates(scenario: PrStatesScenario | undefined): void {
    mockDb.state.prStatesScenario = scenario;
  },
  /**
   * `connections-uninstalled-provider` (TC-6.4): the org has a Trello connection and Trello is no longer installed, so
   * the connection reads Unavailable and Trello is not among the available tools.
   */
  connectionsUninstalledProvider(): void {
    seedUninstalledProvider();
    for (const handler of uninstalledProviderOverrides()) override(handler);
  },
  /** `connections-legacy-reconnect`: the org's GitHub connections have no saved method and need a reconnect. */
  connectionsLegacyReconnect(): void {
    seedLegacyReconnect();
  },
  /**
   * The project setup step's repository and board pickers (`setup-split-connections`, `board-polling-only`,
   * `board-webhook-only`, `board-both-modes`, `no-board-connection`): replaces the org's connections and serves their
   * boards, until the store resets.
   */
  boardSetup(name: BoardSetupScenario): void {
    applyBoardSetupScenario(name);
    for (const handler of boardSetupOverrides(name)) override(handler);
  },
  /**
   * The project's Connections page and its Repository and board sections (`no-plugin`, `plugin-without-repositories`,
   * `repository-only`, `board-only`, `same-connection`, `github-and-jira`, `repository-needs-reconnect`,
   * `board-needs-reconnect`, `webhook-ready`, `webhook-not-ready`): replaces the org's connections with the project's own
   * and points its sides at them, until the store resets.
   */
  projectConnections(name: ProjectConnectionsScenario, projectId?: string): void {
    applyProjectConnectionsScenario(name, projectId);
  },
  /**
   * The Profile and sign-in pages (`profile-empty`, `profile-link-already-yours`, `sign-in-no-oidc`,
   * `sign-in-several-oidc`), until the store resets.
   */
  profile(name: ProfileScenario): void {
    applyProfileScenario(name);
  },
  /** `project-connection-missing`: projects read their board, repository or both connections as removed until the store resets. */
  projectConnectionMissing(which: ProjectConnectionMissing): void {
    setProjectConnectionMissing(which);
  },
  /** The default branch needs review: skill writes and deletes answer with a pending change request until the store resets. */
  skillReviewRequired(required = true): void {
    mockDb.state.skillReviewRequired = required;
  },
  /**
   * Agents of this provider miss the symlinks to the named shared skills (`missing`), or have a path taken by
   * something else (`conflicts`, skill names), until the store resets. The Skills page then offers to create them.
   */
  skillLinkGaps(provider: string, gaps: { missing?: string[]; conflicts?: string[] }): void {
    mockDb.state.skillLinkGaps = {
      ...mockDb.state.skillLinkGaps,
      [provider]: { missing: gaps.missing ?? [], conflicts: gaps.conflicts ?? [] },
    };
  },
  /** No session: get-session returns null, org routes and every API route return 401. */
  signedOut(): void {
    mockDb.signOut();
  },
  /** The route answers 500 problem+json until the handlers reset; `delayMs` holds the answer back (in-flight UI). */
  serverError(routeKey: RouteKey, { delayMs = 0 }: { delayMs?: number } = {}): void {
    override(
      routeHandler(routeKey, async () => {
        if (delayMs > 0) await new Promise((resolve) => setTimeout(resolve, delayMs));
        return problemResponse({ status: 500, title: 'Internal server error', type: 'internal' });
      }),
    );
  },
  /** The route answers the given problem until the handlers reset. */
  problem(routeKey: RouteKey, problem: ProblemInit): void {
    override(routeHandler(routeKey, async () => problemResponse(problem)));
  },
  /**
   * The run changes over time: each step (after `afterMs` from the previous one) appends a lifecycle line and/or
   * moves the status, and open event streams see it. Starts now, or with `onStream` when the run's first event
   * stream opens. A run that becomes final meanwhile stops the script; a store reset drops it.
   */
  runScript(runId: string, steps: ScriptStep[], { start = 'now' }: { start?: 'now' | 'onStream' } = {}): void {
    scriptRun(runId, steps, start);
  },
};
