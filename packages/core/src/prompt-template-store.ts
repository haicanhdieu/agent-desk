import { eq } from 'drizzle-orm';
import { platformPromptTemplates, type Db, type Tx } from '@agentdesk/db';

/**
 * The saved `ticket-execution` template text, or null when none is saved (the built-in default applies).
 * Platform data (ADR-0048): the table has no org, so it is read through the plain handle, not `withOrg`.
 */
export async function loadTicketPromptTemplate(db: Db | Tx): Promise<string | null> {
  const orm = 'orm' in db ? db.orm : db;
  const [row] = await orm
    .select({ template: platformPromptTemplates.template })
    .from(platformPromptTemplates)
    .where(eq(platformPromptTemplates.purpose, 'ticket-execution'))
    .limit(1);
  return row?.template ?? null;
}
