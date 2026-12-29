import { expect, type Locator, Page } from '@playwright/test';
import { AGENT_MODELS_SCENARIO_KEY, type AgentModelsScenario } from '../../src/mocks/msw/agentModels';
import { AGENT_SCENARIO_KEY, type AgentScenario } from '../../src/mocks/msw/agentScenarios';
import { SKILL_LINK_GAPS_KEY, SKILL_REVIEW_KEY } from '../../src/mocks/msw/skillReview';
import { PR_STATES_SCENARIO_KEY, type PrStatesScenario } from '../../src/mocks/msw/prStates';
import { PROFILE_SCENARIO_KEY, type ProfileScenario } from '../../src/mocks/msw/profile';
import { LOGIN_SCENARIO_KEY, type LoginScenario } from '../../src/mocks/msw/loginMethods';
import {
  BOARD_SETUP_SCENARIO_KEY,
  LEGACY_RECONNECT_SCENARIO_KEY,
  PROJECT_CONNECTIONS_SCENARIO_KEY,
  UNINSTALLED_PROVIDER_SCENARIO_KEY,
  type BoardSetupScenario,
  type ProjectConnectionsScenario,
} from '../../src/mocks/msw/connections';
import { PROJECT_CONNECTION_MISSING_SCENARIO_KEY, type ProjectConnectionMissing } from '../../src/mocks/msw/handlers';
import type { PromptPurpose, WaitReason } from '@agentdesk/contracts';
import { ids } from '../../src/mocks/dto/ids';
import { queuedRunFixtures } from '../../src/mocks/dto/runs';
import { HOLD_KEY, type HeldRead, type HoldConfig, type ReadMode } from '../../src/mocks/msw/holdScenarios';
import { MOCK_LISTS_KEY, type MockLists } from '../../src/mocks/msw/e2eLists';
import { ONBOARDING_SCENARIO_KEY, type OnboardingScenario } from '../../src/mocks/msw/onboardingScenarios';
import { PLATFORM_SCENARIO_KEY, type PlatformScenario } from '../../src/mocks/msw/platformScenarios';
import {
  PROMPT_TEMPLATE_ROWS_KEY,
  PROMPT_TEMPLATE_SCENARIO_KEY,
  type PromptTemplateScenario,
} from '../../src/mocks/msw/promptTemplateScenarios';
import { promptTemplateDto, scheduledPromptTemplateDto } from '../../src/mocks/dto/promptTemplates';
import {
  PROJECT_SPACE_KEY,
  type ProjectSpaceRole,
  type ProjectSpaceScenario,
} from '../../src/mocks/msw/projectSpaceScenarios';
import { SHELL_KEY, type ShellScenario } from '../../src/mocks/msw/shellScenarios';
import { TENANT_ADMIN_SCENARIO_KEY, type TenantAdminScenario } from '../../src/mocks/msw/tenantAdminScenarios';

/*
 * Mock-mode controls for the e2e specs. There is no test hook in the app: these use what `vite --mode mock` already
 * does (src/main.tsx starts MSW only in mock mode; src/mocks/msw/browser.ts).
 *
 * - Fresh state per test: the mock store (src/mocks/msw/db.ts) lives in page memory and is seeded on every page load,
 *   and Playwright gives each test a new browser context. So every test starts from the seed: signed in as alice,
 *   active org alice, the fixture projects, rules and runs. Navigate with clicks after the first `page.goto`: a second
 *   `goto` reloads the page and reseeds the store.
 * - Signed-out start: browser.ts restores the auth state from sessionStorage (`agentdesk.mock.auth`) so the social
 *   sign-in redirect keeps it. `startSignedOut` writes "signed out" there before the first page load only, so the
 *   MSW sign-in survives the redirect that follows.
 * - Run script: browser.ts scripts run 63 of invoicer-api (DEFAULT_RUN_SCRIPT in stream-handlers.ts) to go
 *   queued → starting → running → idle once its event stream opens, about 16 s in all.
 */

const AUTH_KEY = 'agentdesk.mock.auth';
const SEEDED_KEY = 'agentdesk.e2e.seeded';

/** The seeded org slug and the project that holds the scripted run. */
export const ORG = 'alice';
export const INVOICER_API = 'a0000000-0000-4000-8000-000000000001';
/** The agent of INVOICER_API (the Desk → Agent screen's agent). */
export const INVOICER_API_AGENT: string = ids.agent.invoicerApi;
export const SCRIPTED_RUN = 63;
/** A paused run with a kept session (fixtures: dto/runs.ts). */
export const PAUSED_RUN = 64;
/** A run nobody resumed in time (fixtures: dto/runs.ts). */
export const EXPIRED_RUN = 66;
/** The runs in the terminal lifecycle states: ending, agent crashed, resume failed, resumed, pod killed (src/mocks/dto/lifecycleRuns.ts, browser mock only). */
export const ENDING_RUN = 67;
export const CRASHED_RUN = 68;
export const RESUME_FAILED_RUN = 69;
export const RESUMED_RUN = 70;
export const KILLED_RUN = 71;
/** The runs after an unexpected pod end with automatic resume (src/mocks/dto/autoResumeRuns.ts, browser mock only). */
export const GAVE_UP_RUN = 99;
export const GAVE_UP_ONCE_RUN = 100;
export const CRASHED_GAVE_UP_RUN = 101;
export const AUTO_WAITING_RUN = 102;
export const AUTO_FAILED_GAVE_UP_RUN = 103;
export const AUTO_RESUMED_RUNNING_RUN = 104;
/**
 * The runs for stop session and the saved Transcript (src/mocks/dto/sessionRuns.ts, browser mock only). The mocked
 * specs install a fixed clock at SESSION_MOCK_NOW so their relative times ("Stopped by you 2 min ago.") hold.
 * Run behaviours there: 72 and 73 answer cancel and finish after 3 s; 75, 76, 90 and 94 answer the transcript after
 * 3 s; 91 fails it with request id req-123, 92 without an id, 93 only the first time.
 */
export const SESSION_MOCK_NOW = '2026-11-19T14:20:00.000Z';
export const STOP_RUNNING_RUN = 72;
export const STOP_IDLE_RUN = 73;
export const STOP_DONE_RUN = 74;
export const STOP_RUNNING_ENDING_RUN = 75;
export const STOP_DONE_ENDING_RUN = 76;
export const STOPPED_RUN = 77;
export const STOPPED_ISSUE_RUN = 78;
export const STOPPED_DAY_RUN = 79;
export const STOPPED_NOW_RUN = 80;
export const STOPPED_LATE_RUN = 81;
export const FINISHED_AFTER_PAUSE_RUN = 82;
export const EXPIRED_STOPPED_RUN = 83;
export const TRANSCRIPT_RICH_RUN = 84;
export const TRANSCRIPT_LONG_RUN = 85;
export const TRANSCRIPT_FAILED_RUN = 86;
export const TRANSCRIPT_TIMED_OUT_RUN = 87;
export const TRANSCRIPT_CANCELLED_RUN = 88;
export const TRANSCRIPT_RESUMING_RUN = 89;
export const TRANSCRIPT_SLOW_RUN = 90;
export const TRANSCRIPT_ERROR_RUN = 91;
export const TRANSCRIPT_ERROR_NO_ID_RUN = 92;
export const TRANSCRIPT_FLAKY_RUN = 93;
export const SCROLLBACK_PAUSED_RUN = 94;
export const SCROLLBACK_ENDED_RUN = 95;
export const NOTHING_ENDED_RUN = 96;
export const NOTHING_PAUSED_RUN = 97;
export const PAUSED_TRANSCRIPT_RUN = 98;
/** One job as each agent's CLI shows it, with outputs and subagents, and a run saved before either was kept. */
export const TRANSCRIPT_CLAUDE_RUN = 130;
export const TRANSCRIPT_CODEX_RUN = 131;
export const TRANSCRIPT_OPENCODE_RUN = 132;
export const TRANSCRIPT_OLD_RUN = 133;
/** Failed at start because its agent had no credential: the end note offers Replace credential (dto/sessionRuns.ts). */
export const NO_CREDENTIAL_RUN = 121;
/** An idle run (Needs you) that has a live terminal. */
export const IDLE_RUN = 62;
/** The runs with recorded token usage and cost, by case: id to run number (src/mocks/dto/usageRuns.ts, browser mock only). */
export { USAGE_RUNS } from '../../src/mocks/dto/usageRuns';

/** The first page load of this test starts signed out (get-session null, API 401). */
export async function startSignedOut(page: Page): Promise<void> {
  await page.addInitScript(
    ([authKey, seededKey]) => {
      if (sessionStorage.getItem(seededKey) !== null) return;
      sessionStorage.setItem(seededKey, '1');
      sessionStorage.setItem(authKey, JSON.stringify({ signedIn: false, activeOrganizationId: null }));
    },
    [AUTH_KEY, SEEDED_KEY] as const,
  );
}

/**
 * Picks the model-list answer per agent id for this test (src/mocks/msw/agentModels.ts). Call before the first
 * `page.goto`: browser.ts reads the key once when the mock worker starts.
 */
export async function setAgentModels(page: Page, byAgent: Record<string, AgentModelsScenario>): Promise<void> {
  await page.addInitScript(
    ([key, value]) => {
      sessionStorage.setItem(key, value);
    },
    [AGENT_MODELS_SCENARIO_KEY, JSON.stringify(byAgent)] as const,
  );
}

/**
 * Puts invoicer-api's agents in a named state for this test (src/mocks/msw/agentScenarios.ts: `manyAgents`,
 * `agentsEmpty`, `listError`, ...). Call before the first `page.goto`: browser.ts reads the key once when the mock
 * worker starts.
 */
export async function seedAgents(page: Page, scenario: AgentScenario): Promise<void> {
  await page.addInitScript(
    ([key, value]) => {
      sessionStorage.setItem(key, value);
    },
    [AGENT_SCENARIO_KEY, scenario] as const,
  );
}

/** What `answerRequest` does with the matching requests of one test. */
export interface RequestAnswer {
  method: 'GET' | 'POST' | 'PATCH' | 'DELETE';
  /** Matched against the request path (a RegExp source). */
  path: string;
  /** Matching requests answered this way (the rest pass through to the mock API). */
  times: number;
  /**
   * `hold`: the request waits until `window.__releaseHeldRequest()` is called, then goes on to the mock API, or is
   * answered with `problem` when one is given.
   */
  hold?: boolean;
  /** Otherwise: the problem the request is answered with, as the API sends it. */
  problem?: {
    status: number;
    title: string;
    detail?: string;
    type?: string;
    runsInProgress?: number;
    /** Field errors, each a JSON Pointer into the request body. */
    errors?: { pointer: string; detail: string }[];
  };
}

/**
 * Holds or fails matching requests of this test at the page's `fetch`, before the mock API sees them (the service
 * worker answers requests Playwright's `page.route` never sees). Call before the first `page.goto`.
 */
export async function answerRequest(page: Page, answer: RequestAnswer): Promise<void> {
  await page.addInitScript((a) => {
    const original = window.fetch.bind(window);
    let used = 0;
    let release: () => void = () => undefined;
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    Object.assign(window, { __releaseHeldRequest: release });
    const pattern = new RegExp(a.path);
    window.fetch = async (input, init) => {
      const req = input instanceof Request ? input : undefined;
      const method = (init?.method ?? req?.method ?? 'GET').toUpperCase();
      const url = new URL(req ? req.url : String(input), window.location.href);
      if (method !== a.method || !pattern.test(url.pathname) || used >= a.times) return original(input, init);
      used += 1;
      if (a.hold) {
        await gate;
        if (!a.problem) return original(input, init);
      }
      const p = a.problem ?? { status: 500, title: 'Internal server error' };
      return new Response(
        JSON.stringify({
          type: p.type ?? 'about:blank',
          title: p.title,
          status: p.status,
          ...(p.detail !== undefined && { detail: p.detail }),
          ...(p.runsInProgress !== undefined && { runsInProgress: p.runsInProgress }),
          ...(p.errors !== undefined && { errors: p.errors }),
        }),
        { status: p.status, headers: { 'content-type': 'application/problem+json' } },
      );
    };
  }, answer);
}

/**
 * How `tickets.prStates` answers for this test: slow, failing, never answering, or without draft and closed refs. Call
 * before the first `page.goto`: browser.ts reads the key once when the mock worker starts.
 */
export async function setPrStates(page: Page, scenario: PrStatesScenario): Promise<void> {
  await page.addInitScript(
    ([key, value]) => {
      sessionStorage.setItem(key, value);
    },
    [PR_STATES_SCENARIO_KEY, scenario] as const,
  );
}

/**
 * Seeds the org's connections, repositories and boards for the project setup step before the first load
 * (src/mocks/msw/connections.ts `applyBoardSetupScenario`).
 */
export async function setSetupScenario(page: Page, scenario: BoardSetupScenario): Promise<void> {
  await page.addInitScript(
    ([key, value]) => {
      sessionStorage.setItem(key, value);
    },
    [BOARD_SETUP_SCENARIO_KEY, scenario] as const,
  );
}

/**
 * Seeds invoicer-api's project connections and its repository and board sides for the project Connections page before
 * the first load (src/mocks/msw/connections.ts `applyProjectConnectionsScenario`, for example
 * `platform-app-needs-reconnect` for TC-12.1). Call before the first `page.goto`.
 */
export async function setProjectConnectionsScenario(page: Page, name: ProjectConnectionsScenario): Promise<void> {
  await page.addInitScript(
    ([key, value]) => {
      sessionStorage.setItem(key, value);
    },
    [PROJECT_CONNECTIONS_SCENARIO_KEY, name] as const,
  );
}

/**
 * Scenario `connections-uninstalled-provider`: the org has a Trello connection whose plugin is gone from the deployment,
 * and the invoicer-api project has its board on it (src/mocks/msw/connections.ts `seedUninstalledProvider`). Call before
 * the first `page.goto`: browser.ts reads the key once when the mock worker starts.
 */
export async function setUninstalledProvider(page: Page): Promise<void> {
  await page.addInitScript(
    ([key]) => {
      sessionStorage.setItem(key, '1');
    },
    [UNINSTALLED_PROVIDER_SCENARIO_KEY] as const,
  );
}

/**
 * Scenario `connections-legacy-reconnect`: the org's GitHub connections have no saved method and need a reconnect
 * (src/mocks/msw/connections.ts `seedLegacyReconnect`). Call before the first `page.goto`.
 */
export async function setLegacyReconnect(page: Page): Promise<void> {
  await page.addInitScript(
    ([key]) => {
      sessionStorage.setItem(key, '1');
    },
    [LEGACY_RECONNECT_SCENARIO_KEY] as const,
  );
}

/**
 * Starts this test in scenario `project-connection-missing` (BR-27): every project reads its board, its repository or
 * both connections as removed. Call before the first `page.goto`: browser.ts reads the key once when the mock worker
 * starts. It lives in sessionStorage, so a reload in the same tab keeps it.
 */
export async function seedProjectConnectionMissing(page: Page, which: ProjectConnectionMissing): Promise<void> {
  await page.addInitScript(
    ([key, value]) => {
      sessionStorage.setItem(key, value);
    },
    [PROJECT_CONNECTION_MISSING_SCENARIO_KEY, which] as const,
  );
}

/**
 * Profile and sign-in scenarios (`profile-empty`, `profile-link-already-yours`, `sign-in-no-oidc`, `sign-in-several-oidc`;
 * src/mocks/msw/profile.ts `applyProfileScenario`). Call before the first `page.goto`: browser.ts reads the key once when
 * the mock worker starts.
 */
export async function seedProfile(page: Page, scenario: ProfileScenario): Promise<void> {
  await page.addInitScript(
    ([key, value]) => {
      sessionStorage.setItem(key, value);
    },
    [PROFILE_SCENARIO_KEY, scenario] as const,
  );
}

/**
 * Picks the login methods scenario (`none`, `one`, `several`, `error`, `forbidden`, `first-run`; src/mocks/msw/loginMethods.ts)
 * before the first page load: the sign-in methods answer, the Login methods page and the first-run setup read it.
 */
export async function seedLoginMethods(page: Page, scenario: LoginScenario): Promise<void> {
  await page.addInitScript(
    ([key, value]) => {
      sessionStorage.setItem(key, value);
    },
    [LOGIN_SCENARIO_KEY, scenario] as const,
  );
}

/**
 * The default branch needs review for this test: skill saves and deletes answer with a pending change request. Call
 * before the first `page.goto`: browser.ts reads the key once when the mock worker starts.
 */
export async function setSkillReviewRequired(page: Page): Promise<void> {
  await page.addInitScript(
    ([key]) => {
      sessionStorage.setItem(key, '1');
    },
    [SKILL_REVIEW_KEY] as const,
  );
}

/**
 * Agents of `provider` miss the symlinks to the shared skills named in `missing` (or have a path taken, `conflicts`) for
 * this test. Call before the first `page.goto`: browser.ts reads the key once when the mock worker starts.
 */
export async function setSkillLinkGaps(
  page: Page,
  provider: string,
  gaps: { missing?: string[]; conflicts?: string[] },
): Promise<void> {
  await page.addInitScript(
    ([key, value]) => {
      sessionStorage.setItem(key, value);
    },
    [SKILL_LINK_GAPS_KEY, JSON.stringify({ provider, ...gaps })] as const,
  );
}

/**
 * The agent of the first project created in a test (the setup wizard's step 1). The mock store hands out ids from a
 * counter that restarts on every seed: the project gets the first and its agent, which has no credential, the second
 * (handlers.ts `projects.create`). Use it as the key for `setAgentModels` before the first `page.goto`.
 */
export const FIRST_CREATED_AGENT: string = ids.created(2);

/** The "Other model…" option of a model dropdown, and the built-in names the fallback list shows, in order. */
export const OTHER = 'Other model…';
export const BUILTIN = ['opus', 'sonnet', 'haiku'];
/** The `<option>` elements of a select; `toHaveText([...])` on it checks the options in order. */
export const options = (select: Locator): Locator => select.locator('option');

/**
 * Opens the project's Run List with every run on one page (100 rows a page). The browser mock holds more than 20 runs,
 * so a run that a test names by number can sit on a later page; asking for the largest page keeps the test from
 * depending on how many fixture runs are newer than it.
 */
export async function openAllRuns(page: Page): Promise<void> {
  await page.goto(`/o/${ORG}/p/${INVOICER_API}/runs`);
  const pagination = page.getByRole('navigation', { name: 'Pagination' });
  await pagination.getByRole('combobox', { name: 'Rows per page' }).selectOption('100');
  // More run links than one default page holds (the phone layout hides the "Showing" line, so count the links).
  await expect.poll(() => page.getByRole('link', { name: /^Run \d+\b/ }).count()).toBeGreaterThan(20);
}

/**
 * Replaces the invoicer-api lists (and alice's projects) with generated rows for this test, and can hold back or fail
 * list requests (src/mocks/msw/e2eLists.ts). Call before the first `page.goto`: browser.ts reads the key once when the
 * mock worker starts. It lives in sessionStorage, so a reload in the same tab keeps it.
 */
export async function seedLists(page: Page, lists: MockLists): Promise<void> {
  await page.addInitScript(
    ([key, value]) => {
      sessionStorage.setItem(key, value);
    },
    [MOCK_LISTS_KEY, JSON.stringify(lists)] as const,
  );
}

/**
 * Starts this test in an onboarding scenario (src/mocks/msw/onboardingScenarios.ts): who is signed in, their orgs and
 * role, and the invitations and checklist they see. Call before the first `page.goto`: browser.ts reads the key once
 * when the mock worker starts. It lives in sessionStorage, so a reload in the same tab keeps it.
 */
export async function seedOnboarding(page: Page, name: OnboardingScenario): Promise<void> {
  await page.addInitScript(
    ([key, value]) => {
      sessionStorage.setItem(key, value);
    },
    [ONBOARDING_SCENARIO_KEY, name] as const,
  );
}

/**
 * Starts this test in a tenant-admin scenario (src/mocks/msw/tenantAdminScenarios.ts): who is signed in, their role in
 * the first org, its members and audit log, and any change, delay or failure the Members and Audit pages meet. Call
 * before the first `page.goto`: browser.ts reads the key once when the mock worker starts. It lives in sessionStorage,
 * so a reload in the same tab keeps it.
 */
export async function seedTenantAdmin(page: Page, scenario: TenantAdminScenario): Promise<void> {
  await page.addInitScript(
    ([key, value]) => {
      sessionStorage.setItem(key, value);
    },
    [TENANT_ADMIN_SCENARIO_KEY, scenario] as const,
  );
}

/**
 * Picks a platform-admin mock scenario (platformScenarios.ts) before the first `page.goto`: browser.ts reads the key once
 * when the mock worker starts. It lives in sessionStorage, so a reload in the same tab keeps it.
 */
export async function seedPlatform(page: Page, scenario: PlatformScenario): Promise<void> {
  await page.addInitScript(
    ([key, value]) => {
      sessionStorage.setItem(key, value);
    },
    [PLATFORM_SCENARIO_KEY, scenario] as const,
  );
}

/**
 * Picks a platform prompt template mock scenario (promptTemplateScenarios.ts) before the first `page.goto`: the mock
 * handlers read the key on the first request. It lives in sessionStorage, so a reload in the same tab keeps it.
 */
export async function useMockPromptTemplateScenario(page: Page, scenario: PromptTemplateScenario): Promise<void> {
  await page.addInitScript(
    ([key, value]) => {
      sessionStorage.setItem(key, value);
    },
    [PROMPT_TEMPLATE_SCENARIO_KEY, scenario] as const,
  );
}

/**
 * Makes the mock's prompt template rows survive a reload, starting with `initial` as the saved texts. Call before the
 * first `page.goto`. The key is set only when absent, so a reload keeps what the test saved since.
 */
export async function keepPromptTemplates(
  page: Page,
  initial: Partial<Record<PromptPurpose, string>> = {},
): Promise<void> {
  const rows = [promptTemplateDto, scheduledPromptTemplateDto].flatMap((row) => {
    const template = initial[row.purpose];
    return template === undefined ? [] : [{ ...row, template }];
  });
  await page.addInitScript(
    ([key, value]) => {
      if (sessionStorage.getItem(key) === null) sessionStorage.setItem(key, value);
    },
    [PROMPT_TEMPLATE_ROWS_KEY, JSON.stringify(rows)] as const,
  );
}

/** A second project the `projectAdmin` role does not administer (the first is INVOICER_API). */
export const OTHER_PROJECT: string = ids.project.invoicerWeb;

/**
 * Starts this test in a project-space scenario (src/mocks/msw/projectSpaceScenarios.ts): who is signed in (`role`:
 * owner, admin, projectAdmin of INVOICER_API, member or viewer), the people with a project role, P's audit log, and any
 * change, delay or failure the Members and Audit log pages meet. Call before the first `page.goto`: browser.ts reads
 * the key once when the mock worker starts. It lives in sessionStorage, so a reload in the same tab keeps it.
 */
export async function seedProjectSpace(
  page: Page,
  opts: { role: ProjectSpaceRole; scenario?: ProjectSpaceScenario },
): Promise<void> {
  await page.addInitScript(
    ([key, value]) => {
      sessionStorage.setItem(key, value);
    },
    [PROJECT_SPACE_KEY, JSON.stringify(opts)] as const,
  );
}

/**
 * Starts this test in a shell scenario (src/mocks/msw/shellScenarios.ts): who is signed in, their orgs and roles, and
 * the projects, runs and invitations the side-menu shell meets. Call before the first `page.goto`: browser.ts reads the
 * key once when the mock worker starts. It lives in sessionStorage, so a reload in the same tab keeps it.
 */
export async function seedShell(page: Page, scenario: ShellScenario): Promise<void> {
  await page.addInitScript(
    ([key, value]) => {
      sessionStorage.setItem(key, value);
    },
    [SHELL_KEY, scenario] as const,
  );
}

/**
 * Holds, fails or hides single reads of the app shell for this test (src/mocks/msw/holdScenarios.ts: `hold`, `fail`,
 * `failOnce`, `pending`, `notFound`, `crash`). Call before the first `page.goto`: browser.ts reads the key once when
 * the mock worker starts. It lives in sessionStorage, so a reload in the same tab keeps it.
 */
export async function holdReads(page: Page, config: HoldConfig): Promise<void> {
  await page.addInitScript(
    ([key, value]) => {
      sessionStorage.setItem(key, value);
    },
    [HOLD_KEY, JSON.stringify(config)] as const,
  );
}

/** Step 1 of the new-project wizard (the name), then the wizard on to the Agent step from the project list. */
export async function nameProjectAndResumeSetup(page: Page, name = 'demo'): Promise<void> {
  // The wizard has no repository step (BR-22): step 1 names the project, which opens on Sources; the
  // wizard goes on from "Resume setup" on the project list.
  await page.getByRole('textbox', { name: 'Project name' }).fill(name);
  await page.getByRole('button', { name: 'Create project' }).click();
  await expect(page).toHaveURL(/\/p\/[0-9a-f-]+\/desk\/connections$/);
  // In-app, never `goto`: a reload reseeds the mock store and drops the project just made.
  const menu = await openSideMenu(page);
  await menu
    .getByRole('link', { name: /all projects/i })
    .first()
    .click();
  await page.getByRole('link', { name: `Resume setup for ${name}` }).click();
  await expect(page.getByRole('heading', { name: 'Add your agent', level: 1 })).toBeVisible();
}

/** Lets a read held with `hold` go on (`ok`, the default) or answer 500 (`fail`), after the page has loaded. */
export async function release(page: Page, read: HeldRead, outcome: 'ok' | 'fail' = 'ok'): Promise<void> {
  await page.evaluate(
    ([r, o]) => {
      window.__mockRelease?.(r, o);
    },
    [read, outcome] as const,
  );
}

/** Changes how a read answers from now on, while the app runs (no mode: the mock API answers). For "access removed" cases. */
export async function setRead(page: Page, read: HeldRead, mode?: ReadMode): Promise<void> {
  await page.evaluate(
    ([r, m]) => {
      window.__mockRead?.(r, m);
    },
    [read, mode] as const,
  );
}

/** A JSON answer the page gives itself, in front of the mock API (the resource allocation figures of #367). */
export interface JsonAnswer {
  method?: 'GET' | 'PUT' | 'PATCH' | 'POST' | 'DELETE';
  /** Matched against the request path (a RegExp source). */
  path: string;
  body: unknown;
  /** Default 200; 400 and above answer as a problem. */
  status?: number;
}

/**
 * Answers the matching requests with the given JSON, every time, for this test. The mock API's resource routes serve
 * fixed figures and the browser mock has no scenario switch for them, so a case that needs other figures (a total of
 * 16 CPU, an unset total, a queued run) states them here. A save still goes to the mock API unless it is answered too.
 * Call before the first `page.goto`.
 */
export async function answerJson(page: Page, answers: JsonAnswer[]): Promise<void> {
  await page.addInitScript((list) => {
    const original = window.fetch.bind(window);
    window.fetch = async (input, init) => {
      const req = input instanceof Request ? input : undefined;
      const method = (init?.method ?? req?.method ?? 'GET').toUpperCase();
      const url = new URL(req ? req.url : String(input), window.location.href);
      const hit = list.find((a) => (a.method ?? 'GET') === method && new RegExp(a.path).test(url.pathname));
      if (!hit) return original(input, init);
      const status = hit.status ?? 200;
      return new Response(JSON.stringify(hit.body), {
        status,
        headers: { 'content-type': status >= 400 ? 'application/problem+json' : 'application/json' },
      });
    };
  }, answers);
}

/** Millicores and MiB of whole cores and GB, as the resource routes send them. */
export const cores = (n: number): number => n * 1000;
export const gb = (n: number): number => n * 1024;

/** The figures of one dimension of the org and project resource routes (cores and GB in, millicores and MiB out). */
export function figureOf(
  unit: (n: number) => number,
  guaranteed: number,
  maximum: number,
  reserved: number | null,
): { guaranteed: number; maximum: number; reserved: number | null; borrowed: number | null; available: number | null } {
  const g = unit(guaranteed);
  const m = unit(maximum);
  const r = reserved === null ? null : unit(reserved);
  return {
    guaranteed: g,
    maximum: m,
    reserved: r,
    borrowed: r === null ? null : Math.max(0, r - g),
    available: r === null ? null : Math.max(0, m - r),
  };
}

/** An org or project resources answer: CPU and memory as `[guaranteed, maximum, running]` in cores and GB. */
export function resourcesOf(
  cpu: [number, number, number | null],
  memory: [number, number, number | null],
  platformUnset = false,
): { cpu: ReturnType<typeof figureOf>; memory: ReturnType<typeof figureOf>; platformUnset: boolean } {
  return { cpu: figureOf(cores, ...cpu), memory: figureOf(gb, ...memory), platformUnset };
}

/** A queued run of invoicer-api (#367): the fixture of its wait reason with its own number, ticket and place in the queue. */
export function queuedRun(number: number, reason: WaitReason, position: number) {
  const base = queuedRunFixtures[reason];
  return {
    ...base,
    id: ids.run(1, number),
    number,
    queuePosition: position,
    // A ticket of its own: runs of one ticket are grouped in the Run List.
    ticket: { ...base.ticket, ref: `q${number}`, number, title: `Queued run ${number}` },
  };
}

/**
 * The Run List and each run's detail of these runs, for `answerJson`: the browser mock has no run in a waiting state.
 * The list answers every filter with all of them.
 */
export function queuedRunsOf(runs: ReturnType<typeof queuedRun>[]): JsonAnswer[] {
  const items = runs.map((run) => ({
    ...run,
    prompt: undefined,
    finalPrompt: undefined,
    usage: null,
    ticketRunCount: 1,
    linkedTickets: [],
  }));
  return [
    { path: '^/api/projects/[^/]+/runs$', body: { items, page: 1, pageSize: 20, total: items.length } },
    ...runs.flatMap((run) => [
      { path: `^/api/projects/[^/]+/runs/${run.number}$`, body: run },
      { path: `^/api/runs/${run.id}$`, body: run },
      { path: `^/api/runs/${run.id}/log$`, body: { items: [] } },
    ]),
  ];
}

/** The side menu by its landmark name: the organization, project and platform menus and the wizard's stepper. */
export const SIDE_MENU_NAME = /^(Organization menu|Project menu|Platform menu|Setup progress)$/;

/**
 * Opens the side menu and returns it: presses "Open menu" below 1024 px, or "Expand menu" when the menu is collapsed,
 * and gives back the visible side `navigation`.
 */
export async function openSideMenu(page: Page): Promise<Locator> {
  const open = page.getByRole('button', { name: 'Open menu' });
  const expand = page.getByRole('button', { name: 'Expand menu' });
  const dialog = page.getByRole('dialog', { name: 'Main menu' });
  // The top bar carries the control below 1024 px; a wide window has a permanently visible menu and no control.
  const bar = page.getByRole('banner');
  await expect(bar).toBeVisible();
  const control = bar.getByRole('button', { name: /^(Open menu|Expand menu)$/ });
  // After a viewport change the shell's media query settles a frame later; wait for the right menu shape.
  const width = page.viewportSize()?.width;
  if (width !== undefined && width < 1024) await expect(control.first()).toBeVisible();
  else await expect(open).toBeHidden();
  if (await control.count()) await expect(control.first()).toBeVisible();
  if (await open.isVisible()) {
    if ((await open.getAttribute('aria-expanded')) === 'true') await expect(dialog).toBeVisible();
    else {
      await open.click();
      // The button stays in the DOM on a phone, so wait for the drawer itself before another caller can toggle it shut.
      await expect(dialog).toBeVisible();
    }
  } else if (await expand.isVisible()) {
    // The run page's own collapsed menu can be re-replaced by the new route's shell mid-click; the caller checks the link.
    await expand.click({ timeout: 2000 }).catch(() => undefined);
  }
  return page.getByRole('navigation', { name: SIDE_MENU_NAME });
}

/** The Agent & settings destinations besides Connections, named as they appear in the project sidebar (no Agents entry). */
export const AGENT_DESTINATIONS = ['Sources', 'Limits', 'Advance'] as const;
export type AgentDestination = (typeof AGENT_DESTINATIONS)[number];
/** The destinations only a project admin gets: Limits also opens read-only for a member or viewer (hierarchical resource allocation BR-5). */
export const ADMIN_AGENT_DESTINATIONS = AGENT_DESTINATIONS.filter((name) => name !== 'Limits');

/** The project sidebar, opened when the window is narrow enough that it lives in the drawer. */
export const projectNav = (page: Page): Locator => page.getByRole('navigation', { name: 'Project menu' });

/** One destination link in the project sidebar. `openSideMenu` reveals the drawer below 1024 px. */
export async function agentLink(page: Page, name: AgentDestination | string): Promise<Locator> {
  const link = projectNav(page).getByRole('link', { name, exact: true });
  // Arriving from a start-collapsed run page, the menu can still be collapsed a frame after the route changes.
  for (let attempt = 0; attempt < 5; attempt += 1) {
    await openSideMenu(page);
    try {
      await expect(link).toBeVisible({ timeout: 2000 });
      return link;
    } catch (error) {
      if (attempt === 4) throw error;
    }
  }
  throw new Error(`unreachable: the ${name} menu item never became visible`);
}

/** The one sidebar item marked as current; for `/desk/advance` without delete rights this is Connections. */
export const currentProjectItem = (page: Page): Locator => projectNav(page).locator('[aria-current="page"]');

/** The one scrolling panel of a destination (the Connections panel names its list region). */
export const agentPanel = (page: Page, name: AgentDestination | string): Locator =>
  page.getByRole('region', { name: name === 'Connections' ? 'Connectors list' : name, exact: true });

/** Asserts that the sidebar marks the destination current and its own panel is showing. */
export async function expectAgentDestination(page: Page, name: AgentDestination | string): Promise<void> {
  await expect(await agentLink(page, name)).toHaveAttribute('aria-current', 'page');
  await expect(agentPanel(page, name)).toBeVisible();
  // Leave the drawer closed so layout assertions see the page, not the menu over it.
  const close = page.getByRole('button', { name: 'Close menu' });
  if (await close.isVisible()) await close.click();
  // Do not hand the next navigation a link from a drawer that is still closing.
  await expect(page.getByRole('dialog', { name: 'Main menu' })).toHaveCount(0);
  const openAgain = page.getByRole('button', { name: 'Open menu' });
  if (await openAgain.isVisible()) await expect(openAgain).toHaveAttribute('aria-expanded', 'false');
}

/** Opens a destination by its Project menu link, as a person does, and checks the screen that follows. */
export async function openAgentDestination(page: Page, name: AgentDestination | string): Promise<void> {
  for (let attempt = 0; attempt < 3; attempt += 1) {
    const link = await agentLink(page, name);
    const href = await link.getAttribute('href');
    if (!href) throw new Error(`the ${name} menu item has no href`);
    const target = new URL(href, page.url());
    try {
      await link.click({ timeout: 5000 });
    } catch (error) {
      // A location update from the previous destination can close the drawer mid-click; retry from a fresh drawer.
      const arrived = new URL(page.url());
      if (arrived.pathname === target.pathname && arrived.search === target.search) break;
      if (attempt === 2) throw error;
      continue;
    }
    await page.waitForURL((url) => url.pathname === target.pathname && url.search === target.search);
    break;
  }
  await expect(page.getByRole('heading', { level: 1, name })).toBeVisible();
  await expectAgentDestination(page, name);
}

/** Opens the "More actions" menu of a platform org header and picks the item (status action or link). */
export async function chooseAction(page: Page, name: string): Promise<void> {
  await page.getByRole('button', { name: 'More actions' }).click();
  await page.getByRole('menuitem', { name }).click();
}

/** The page header of a run page (inside main): "Run N", the status, the ticket and the run actions. The top bar is `getByRole('banner')`. */
export function runHeader(page: Page): Locator {
  return page.getByRole('main').getByRole('heading', { level: 1 }).locator('xpath=ancestor::header[1]');
}
