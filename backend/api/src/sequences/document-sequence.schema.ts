import { bigint, pgTable, primaryKey, text, timestamp } from 'drizzle-orm/pg-core';

/**
 * F2-A3: numeração de documentos sem buraco (migração 20261202000200_f2_sequencias_documentos.sql).
 * Uma linha por empresa e tipo; `next_value` é o próximo número a emitir. O app só lê, insere e
 * atualiza `next_value`/`updated_at` (RLS por empresa); não apaga a linha, e o gatilho recusa
 * número voltando e chave mudando.
 */
export const DOCUMENT_SEQUENCE_KINDS = ['orcamento', 'pedido', 'venda', 'contrato'] as const;
export type DocumentSequenceKind = (typeof DOCUMENT_SEQUENCE_KINDS)[number];

export const documentSequences = pgTable('document_sequences', {
  tenantId: text('tenant_id').notNull(),
  companyId: text('company_id').notNull(),
  kind: text('kind').$type<DocumentSequenceKind>().notNull(),
  nextValue: bigint('next_value', { mode: 'number' }).notNull().default(1),
  createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
  updatedAt: timestamp('updated_at', { withTimezone: true }).notNull().defaultNow(),
}, (table) => [
  primaryKey({ name: 'document_sequences_pkey', columns: [table.tenantId, table.companyId, table.kind] }),
]);

export type DocumentSequenceRow = typeof documentSequences.$inferSelect;
