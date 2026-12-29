import { ConflictException, Inject, Injectable, NotFoundException } from '@nestjs/common';
import { count, eq } from 'drizzle-orm';
import { renderPromptTemplate } from '@agentdesk/core';
import { platformPromptTemplates, user, type Db } from '@agentdesk/db';
import {
  PROMPT_PREVIEW_VALUES,
  PromptPurpose,
  pageWindow,
  templateProblem,
  toPage,
  type CreatePromptTemplateRequest,
  type Page,
  type PageQuery,
  type PromptPreviewResponse,
  type PromptTemplateBody,
  type PromptTemplateDto,
} from '@agentdesk/contracts';
import { writePlatformAuditEntry } from '../audit/platform-audit-entry';
import { ValidationProblemException } from '../common/zod-validation';
import { DB } from '../db/db.module';

type Row = {
  id: string;
  purpose: string;
  template: string;
  updatedAt: Date;
  updatedBy: string;
  updatedByName: string | null;
};

function toDto(row: Row): PromptTemplateDto {
  return {
    id: row.id,
    purpose: PromptPurpose.parse(row.purpose),
    template: row.template,
    updatedAt: row.updatedAt.toISOString(),
    updatedBy: row.updatedBy,
    ...(row.updatedByName === null ? {} : { updatedByName: row.updatedByName }),
  };
}

const columns = {
  id: platformPromptTemplates.id,
  purpose: platformPromptTemplates.purpose,
  template: platformPromptTemplates.template,
  updatedAt: platformPromptTemplates.updatedAt,
  updatedBy: platformPromptTemplates.updatedBy,
  updatedByName: user.name,
};

/**
 * Platform prompt templates: platform data with no org scope (ADR-0111). Callers are platform admins only,
 * checked by the access guard before any method runs. Audit payloads hold the action, the
 * purpose and the length, never the text.
 */
@Injectable()
export class PromptTemplatesService {
  constructor(@Inject(DB) private readonly db: Db) {}

  async list(purpose: PromptPurpose | undefined, q: PageQuery): Promise<Page<PromptTemplateDto>> {
    const where = purpose === undefined ? undefined : eq(platformPromptTemplates.purpose, purpose);
    const { limit, offset } = pageWindow(q);
    const rows = await this.db.orm
      .select(columns)
      .from(platformPromptTemplates)
      .leftJoin(user, eq(user.id, platformPromptTemplates.updatedBy))
      .where(where)
      .orderBy(platformPromptTemplates.purpose)
      .limit(limit)
      .offset(offset);
    const [totalRow] = await this.db.orm.select({ n: count() }).from(platformPromptTemplates).where(where);
    return toPage(rows.map(toDto), totalRow?.n ?? 0, q);
  }

  async create(admin: { userId: string }, body: CreatePromptTemplateRequest): Promise<PromptTemplateDto> {
    const id = await this.db.orm.transaction(async (tx) => {
      // The unique(purpose) constraint decides between two concurrent POSTs: the loser inserts nothing.
      const [inserted] = await tx
        .insert(platformPromptTemplates)
        .values({ purpose: body.purpose, template: body.template, updatedBy: admin.userId })
        .onConflictDoNothing({ target: platformPromptTemplates.purpose })
        .returning({ id: platformPromptTemplates.id });
      if (!inserted) throw new ConflictException('A template for this purpose already exists');
      await writePlatformAuditEntry(tx, {
        actorUserId: admin.userId,
        action: 'system_prompt.updated',
        targetType: 'prompt_template',
        targetId: inserted.id,
        payload: { action: 'updated', purpose: body.purpose, length: body.template.length },
      });
      return inserted.id;
    });
    return this.get(id);
  }

  async update(admin: { userId: string }, id: string, body: PromptTemplateBody): Promise<PromptTemplateDto> {
    await this.db.orm.transaction(async (tx) => {
      // The body carries no purpose: the placeholder rules are those of the stored row.
      const [current] = await tx
        .select({ purpose: platformPromptTemplates.purpose })
        .from(platformPromptTemplates)
        .where(eq(platformPromptTemplates.id, id));
      if (!current) throw new NotFoundException('Prompt template not found');
      const purpose = PromptPurpose.parse(current.purpose);
      const problem = templateProblem(purpose, body.template);
      if (problem !== undefined) throw new ValidationProblemException([{ pointer: '/template', detail: problem }]);
      const [updated] = await tx
        .update(platformPromptTemplates)
        .set({ template: body.template, updatedBy: admin.userId, updatedAt: new Date() })
        .where(eq(platformPromptTemplates.id, id))
        .returning({ id: platformPromptTemplates.id });
      if (!updated) throw new NotFoundException('Prompt template not found');
      await writePlatformAuditEntry(tx, {
        actorUserId: admin.userId,
        action: 'system_prompt.updated',
        targetType: 'prompt_template',
        targetId: id,
        payload: { action: 'updated', purpose, length: body.template.length },
      });
    });
    return this.get(id);
  }

  async remove(admin: { userId: string }, id: string): Promise<void> {
    await this.db.orm.transaction(async (tx) => {
      const [removed] = await tx
        .delete(platformPromptTemplates)
        .where(eq(platformPromptTemplates.id, id))
        .returning({ purpose: platformPromptTemplates.purpose, template: platformPromptTemplates.template });
      if (!removed) throw new NotFoundException('Prompt template not found');
      await writePlatformAuditEntry(tx, {
        actorUserId: admin.userId,
        action: 'system_prompt.restored',
        targetType: 'prompt_template',
        targetId: id,
        payload: { action: 'restored', purpose: removed.purpose, length: removed.template.length },
      });
    });
  }

  /** Renders the text with the fixed sample values. Stores nothing, reads no tenant data, starts no run. */
  preview(body: PromptTemplateBody): PromptPreviewResponse {
    return { text: renderPromptTemplate(body.template, PROMPT_PREVIEW_VALUES) };
  }

  private async get(id: string): Promise<PromptTemplateDto> {
    const [row] = await this.db.orm
      .select(columns)
      .from(platformPromptTemplates)
      .leftJoin(user, eq(user.id, platformPromptTemplates.updatedBy))
      .where(eq(platformPromptTemplates.id, id));
    if (!row) throw new NotFoundException('Prompt template not found');
    return toDto(row);
  }
}
