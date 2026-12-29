import {
  PROMPT_PREVIEW_VALUES,
  PROMPT_PLACEHOLDERS,
  PROMPT_PURPOSES,
  PromptTemplateDto,
  slicePage,
  templateProblem,
  type Page,
  type PageQuery,
  type CreatePromptTemplateRequest,
  type PromptPreviewRequest,
  type PromptPreviewResponse,
  type PromptPurpose,
  type PromptTemplateBody,
} from '@agentdesk/contracts';
import { MOCK_NOW } from '../dto/ids';
import {
  PROMPT_EDITOR_ID,
  promptTemplateDto,
  promptTemplateId,
  scheduledPromptTemplateDto,
} from '../dto/promptTemplates';
import { mockDb } from './db';
import { Problem, conflict, invalid, notFound } from './http';

// The mock state of the platform prompt templates (System prompt page): one optional custom row per purpose, as the API
// keeps.
// A spec picks a scenario through sessionStorage (`PROMPT_TEMPLATE_SCENARIO_KEY`, written by e2e/mock/mock.ts
// `useMockPromptTemplateScenario`); it is read on the first request after a store reset. The handlers in handlers.ts call
// the functions below. An e2e spec that reloads the page also sets `PROMPT_TEMPLATE_ROWS_KEY` (e2e/mock/mock.ts
// `keepPromptTemplates`), so the rows survive the store starting over.

export const PROMPT_TEMPLATE_SCENARIO_KEY = 'agentdesk.mock.promptTemplate';

export const PROMPT_TEMPLATE_SCENARIOS = [
  'default',
  'customized',
  'scheduleCustomized',
  'slowList',
  'listError',
  'saveServerError',
  'createConflict',
  'deleteNotFound',
  'deleteServerError',
  'previewError',
] as const;

export type PromptTemplateScenario = (typeof PROMPT_TEMPLATE_SCENARIOS)[number];

export function parsePromptTemplateScenario(raw: string | null): PromptTemplateScenario | undefined {
  return PROMPT_TEMPLATE_SCENARIOS.find((s) => s === raw);
}

export const PROMPT_TEMPLATE_ROWS_KEY = 'agentdesk.mock.promptTemplateRows';

/** How long `slowList` holds the list back. */
export const PROMPT_TEMPLATE_SLOW_MS = 600;

const serverError = () => new Problem({ status: 500, title: 'Internal server error', type: 'internal' });

// Scenarios that start with a stored custom row.
const STARTS_CUSTOMIZED: readonly PromptTemplateScenario[] = [
  'customized',
  'saveServerError',
  'deleteNotFound',
  'deleteServerError',
];

let rows: PromptTemplateDto[] = [];
let scenario: PromptTemplateScenario = 'default';
let loaded = false;
// Set when the rows key was present on the first read: every change is written back to it.
let persist = false;

/** Seeds the store for `name`. */
export function setPromptTemplateScenario(name: PromptTemplateScenario): void {
  scenario = name;
  loaded = true;
  persist = false;
  if (name === 'scheduleCustomized') rows = [structuredClone(scheduledPromptTemplateDto)];
  else rows = STARTS_CUSTOMIZED.includes(name) ? [structuredClone(promptTemplateDto)] : [];
}

function stored(key: string): string | null {
  try {
    return sessionStorage.getItem(key);
  } catch {
    // Storage blocked or absent: the default stays.
    return null;
  }
}

function commit(next: PromptTemplateDto[]): void {
  rows = next;
  if (persist) sessionStorage.setItem(PROMPT_TEMPLATE_ROWS_KEY, JSON.stringify(rows));
}

// A store reset starts over: the next request reads the chosen scenario again.
mockDb.onReset(() => {
  scenario = 'default';
  rows = [];
  loaded = false;
  persist = false;
});

function active(): PromptTemplateScenario {
  if (!loaded) {
    loaded = true;
    const name = parsePromptTemplateScenario(stored(PROMPT_TEMPLATE_SCENARIO_KEY));
    if (name !== undefined) setPromptTemplateScenario(name);
    const kept = stored(PROMPT_TEMPLATE_ROWS_KEY);
    if (kept !== null) {
      rows = PromptTemplateDto.array().parse(JSON.parse(kept));
      persist = true;
    }
  }
  return scenario;
}

function stamp(): Pick<PromptTemplateDto, 'updatedAt' | 'updatedBy' | 'updatedByName'> {
  const user = mockDb.currentUser();
  return { updatedAt: MOCK_NOW, updatedBy: PROMPT_EDITOR_ID, ...(user && { updatedByName: user.name }) };
}

export async function listPromptTemplates(
  q: PageQuery & { purpose?: PromptPurpose },
): Promise<Page<PromptTemplateDto>> {
  const name = active();
  if (name === 'listError') throw serverError();
  if (name === 'slowList') await new Promise((resolve) => setTimeout(resolve, PROMPT_TEMPLATE_SLOW_MS));
  return slicePage(q.purpose === undefined ? rows : rows.filter((r) => r.purpose === q.purpose), q);
}

export function createPromptTemplate(body: CreatePromptTemplateRequest): PromptTemplateDto {
  const name = active();
  if (name === 'saveServerError') throw serverError();
  if (name === 'createConflict' || rows.some((r) => r.purpose === body.purpose)) {
    throw conflict('A template for this purpose already exists', undefined, 'Reload the page to edit it.');
  }
  const row: PromptTemplateDto = {
    // One row per purpose, so the purpose's position keeps the ids apart.
    id: promptTemplateId(100 + PROMPT_PURPOSES.indexOf(body.purpose)),
    purpose: body.purpose,
    template: body.template,
    ...stamp(),
  };
  commit([...rows, row]);
  return row;
}

function rowOf(templateId: string): PromptTemplateDto {
  const row = rows.find((r) => r.id === templateId);
  if (!row) throw notFound('Prompt template');
  return row;
}

export function updatePromptTemplate(templateId: string, body: PromptTemplateBody): PromptTemplateDto {
  if (active() === 'saveServerError') throw serverError();
  const row = rowOf(templateId);
  const problem = templateProblem(row.purpose, body.template);
  if (problem !== undefined) throw invalid('/template', problem);
  const next: PromptTemplateDto = { ...row, template: body.template, ...stamp() };
  commit(rows.map((r) => (r.id === row.id ? next : r)));
  return next;
}

export function removePromptTemplate(templateId: string): null {
  const name = active();
  if (name === 'deleteServerError') throw serverError();
  const row = rowOf(templateId);
  commit(rows.filter((r) => r.id !== row.id));
  // The row is already gone for someone else: it is dropped, then the server answers 404.
  if (name === 'deleteNotFound') throw notFound('Prompt template');
  return null;
}

const SAMPLE_BY_TOKEN: Record<string, string> = {
  '{{ticket_url}}': PROMPT_PREVIEW_VALUES.ticketUrl,
  '{{repository}}': PROMPT_PREVIEW_VALUES.repository,
  '{{user_args}}': PROMPT_PREVIEW_VALUES.userArgs,
};

/** The text with each placeholder replaced by its sample value; the body was already validated by the route schema. */
export function previewPrompt(body: PromptPreviewRequest): PromptPreviewResponse {
  if (active() === 'previewError') throw serverError();
  let text = body.template;
  for (const { token } of PROMPT_PLACEHOLDERS) text = text.replaceAll(token, SAMPLE_BY_TOKEN[token] ?? token);
  return { text };
}
