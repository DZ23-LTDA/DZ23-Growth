import { sql } from 'drizzle-orm';

import type { DatabaseTransaction } from '../database/index.js';
import type { MessagingScope } from './consent.repository.js';
import type { MessagingCategory } from './policy.js';

/** F7-A3 (REQ-F7-008): modelos de mensagem da empresa, com a situação que a Meta informou na última sincronização. */
export type RemoteTemplate = {
  metaTemplateId: string;
  name: string;
  language: string;
  category: MessagingCategory;
  bodyText: string;
  /** Nomes ou números das variáveis do corpo, na ordem em que o envio as preenche. */
  variables: string[];
  /** Falso quando o modelo pede algo que o envio não preenche (mídia, variável no título ou no botão). */
  supported: boolean;
  status: string;
};
export type MessagingTemplate = RemoteTemplate & { id: string; syncedAt: Date };
/**
 * FIX-F7-W2B: quando a leitura dos modelos COMEÇOU, em UTC e com microssegundo (`2027-01-04T12:00:00.123456Z`). É texto de propósito: o
 * `Date` do JavaScript corta em milissegundo, e duas leituras do mesmo milissegundo ficavam sem ordem.
 */
export type SnapshotMark = string;

/** Situação nossa: o modelo não veio mais na lista da Meta. */
export const TEMPLATE_REMOVED = 'REMOVIDO';

export interface MessagingTemplatesRepository<Tx> {
  findTemplate(tx: Tx, scope: MessagingScope, name: string, language: string): Promise<MessagingTemplate | null>;
  listTemplates(tx: Tx, scope: MessagingScope): Promise<MessagingTemplate[]>;
  /** Pedir ANTES de ler a Meta. */
  snapshotMark(tx: Tx): Promise<SnapshotMark>;
  /** Grava o retrato que começou em `mark`; retrato mais velho que o gravado não muda nada. Devolve quantos passaram a removidos. */
  replaceTemplates(tx: Tx, scope: MessagingScope, templates: readonly RemoteTemplate[], mark: SnapshotMark): Promise<number>;
}

type Row = { id: string; name: string; language: string; category: MessagingCategory; body_text: string; variables: string[]; supported: boolean; status: string; meta_template_id: string; synced_at: Date | string };
const COLUMNS = sql`t.id, t.name, t.language, t.category, t.body_text, t.variables, t.supported, t.status, t.meta_template_id, t.synced_at`;
const view = (row: Row): MessagingTemplate => ({
  id: row.id, name: row.name, language: row.language, category: row.category, bodyText: row.body_text, variables: row.variables, supported: row.supported, status: row.status,
  metaTemplateId: row.meta_template_id, syncedAt: new Date(row.synced_at),
});
const inScope = (scope: MessagingScope) => sql`t.tenant_id = ${scope.tenantId} AND t.company_id = ${scope.companyId}`;

export class DrizzleMessagingTemplatesRepository implements MessagingTemplatesRepository<DatabaseTransaction> {
  async findTemplate(tx: DatabaseTransaction, scope: MessagingScope, name: string, language: string): Promise<MessagingTemplate | null> {
    const row = (await tx.execute(sql`SELECT ${COLUMNS} FROM public.messaging_templates AS t WHERE ${inScope(scope)} AND t.name = ${name} AND t.language = ${language}`)).rows[0];
    return row ? view(row as Row) : null;
  }

  async listTemplates(tx: DatabaseTransaction, scope: MessagingScope): Promise<MessagingTemplate[]> {
    return ((await tx.execute(sql`SELECT ${COLUMNS} FROM public.messaging_templates AS t WHERE ${inScope(scope)} ORDER BY t.name, t.language`)).rows as Row[]).map(view);
  }

  async snapshotMark(tx: DatabaseTransaction): Promise<SnapshotMark> {
    return String((await tx.execute(sql`SELECT to_char(clock_timestamp() AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.US"Z"') AS mark`)).rows[0]!.mark);
  }

  async replaceTemplates(tx: DatabaseTransaction, scope: MessagingScope, templates: readonly RemoteTemplate[], mark: SnapshotMark): Promise<number> {
    await tx.execute(sql`SELECT pg_advisory_xact_lock(hashtextextended(${`messaging-templates:${scope.tenantId}:${scope.companyId}`}, 0))`);
    const at = sql`${mark}::timestamptz`;
    // Já há retrato mais novo: este, inteiro, não vale. Sem isto, um modelo que a leitura nova já não trouxe entraria como aprovado.
    if ((await tx.execute(sql`SELECT 1 FROM public.messaging_templates AS t WHERE ${inScope(scope)} AND t.synced_at > ${at} LIMIT 1`)).rows.length > 0) return 0;
    const removed = await tx.execute(sql`
      UPDATE public.messaging_templates AS t SET status = ${TEMPLATE_REMOVED}, synced_at = ${at}
       WHERE ${inScope(scope)} AND t.synced_at <= ${at} AND t.status <> ${TEMPLATE_REMOVED}
         AND (t.name || '|' || t.language) NOT IN (SELECT jsonb_array_elements_text(${JSON.stringify(templates.map((row) => `${row.name}|${row.language}`))}::jsonb))
      RETURNING t.id`);
    for (const row of templates) {
      await tx.execute(sql`
        INSERT INTO public.messaging_templates AS t (tenant_id, company_id, name, language, category, body_text, variables, supported, status, meta_template_id, synced_at)
        VALUES (${scope.tenantId}, ${scope.companyId}, ${row.name}, ${row.language}, ${row.category}, ${row.bodyText}, ${JSON.stringify(row.variables)}::jsonb, ${row.supported}, ${row.status}, ${row.metaTemplateId}, ${at})
        ON CONFLICT (tenant_id, company_id, name, language) DO UPDATE SET category = EXCLUDED.category, body_text = EXCLUDED.body_text, variables = EXCLUDED.variables,
          supported = EXCLUDED.supported, status = EXCLUDED.status, meta_template_id = EXCLUDED.meta_template_id, synced_at = EXCLUDED.synced_at
        WHERE t.synced_at <= EXCLUDED.synced_at`);
    }
    return removed.rows.length;
  }
}
