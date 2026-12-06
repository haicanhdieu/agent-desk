import {
  PROMPT_PREVIEW_VALUES,
  PROMPT_PLACEHOLDERS,
  slicePage,
  type Page,
  type PageQuery,
  type CreatePromptTemplateRequest,
  type PromptPreviewResponse,
  type PromptTemplateBody,
  type PromptTemplateDto,
} from '@agentdesk/contracts';
import { MOCK_NOW } from '../dto/ids';
import { PROMPT_EDITOR_ID, promptTemplateDto, promptTemplateId } from '../dto/promptTemplates';
import { mockDb } from './db';
import { Problem, conflict, notFound } from './http';

// The mock state of the platform ticket prompt template (System prompt page): one optional custom row, as the API keeps.
// A spec picks a scenario through sessionStorage (`PROMPT_TEMPLATE_SCENARIO_KEY`, written by e2e/mock/mock.ts
// `useMockPromptTemplateScenario`); it is read on the first request after a store reset. The handlers in handlers.ts call
// the functions below.

export const PROMPT_TEMPLATE_SCENARIO_KEY = 'agentdesk.mock.promptTemplate';

export const PROMPT_TEMPLATE_SCENARIOS = [
  'default',
  'customized',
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

/** Seeds the store for `name`. */
export function setPromptTemplateScenario(name: PromptTemplateScenario): void {
  scenario = name;
  loaded = true;
  rows = STARTS_CUSTOMIZED.includes(name) ? [structuredClone(promptTemplateDto)] : [];
}

// A store reset starts over: the next request reads the chosen scenario again.
mockDb.onReset(() => {
  scenario = 'default';
  rows = [];
  loaded = false;
});

function active(): PromptTemplateScenario {
  if (!loaded) {
    loaded = true;
    let raw: string | null = null;
    try {
      raw = sessionStorage.getItem(PROMPT_TEMPLATE_SCENARIO_KEY);
    } catch {
      // Storage blocked or absent: the default stays.
    }
    const name = parsePromptTemplateScenario(raw);
    if (name !== undefined) setPromptTemplateScenario(name);
  }
  return scenario;
}

function stamp(): Pick<PromptTemplateDto, 'updatedAt' | 'updatedBy' | 'updatedByName'> {
  const user = mockDb.currentUser();
  return { updatedAt: MOCK_NOW, updatedBy: PROMPT_EDITOR_ID, ...(user && { updatedByName: user.name }) };
}

export async function listPromptTemplates(q: PageQuery): Promise<Page<PromptTemplateDto>> {
  const name = active();
  if (name === 'listError') throw serverError();
  if (name === 'slowList') await new Promise((resolve) => setTimeout(resolve, PROMPT_TEMPLATE_SLOW_MS));
  return slicePage(rows, q);
}

export function createPromptTemplate(body: CreatePromptTemplateRequest): PromptTemplateDto {
  const name = active();
  if (name === 'saveServerError') throw serverError();
  if (name === 'createConflict' || rows.some((r) => r.purpose === body.purpose)) {
    throw conflict('A template for this purpose already exists', undefined, 'Reload the page to edit it.');
  }
  const row: PromptTemplateDto = {
    id: promptTemplateId(100 + rows.length),
    purpose: body.purpose,
    template: body.template,
    ...stamp(),
  };
  rows = [...rows, row];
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
  const next: PromptTemplateDto = { ...row, template: body.template, ...stamp() };
  rows = rows.map((r) => (r.id === row.id ? next : r));
  return next;
}

export function removePromptTemplate(templateId: string): null {
  const name = active();
  if (name === 'deleteServerError') throw serverError();
  const row = rowOf(templateId);
  rows = rows.filter((r) => r.id !== row.id);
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
export function previewPrompt(body: PromptTemplateBody): PromptPreviewResponse {
  if (active() === 'previewError') throw serverError();
  let text = body.template;
  for (const { token } of PROMPT_PLACEHOLDERS) text = text.replaceAll(token, SAMPLE_BY_TOKEN[token] ?? token);
  return { text };
}
