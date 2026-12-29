import { eq } from 'drizzle-orm';
import { DEFAULT_PROMPT_TEMPLATES, PROMPT_PURPOSE_BY_TRIGGER, type RuleTriggerType } from '@agentdesk/contracts';
import { platformPromptTemplates, type Db, type Tx } from '@agentdesk/db';

/**
 * The saved prompt of the trigger type, or its built-in default.
 * Platform data (ADR-0111): the table has no org, so it is read through the plain handle, not `withOrg`.
 */
export async function loadPromptTemplate(db: Db | Tx, triggerType: RuleTriggerType): Promise<string> {
  const purpose = PROMPT_PURPOSE_BY_TRIGGER[triggerType];
  const orm = 'orm' in db ? db.orm : db;
  const [row] = await orm
    .select({ template: platformPromptTemplates.template })
    .from(platformPromptTemplates)
    .where(eq(platformPromptTemplates.purpose, purpose))
    .limit(1);
  return row?.template ?? DEFAULT_PROMPT_TEMPLATES[purpose];
}
