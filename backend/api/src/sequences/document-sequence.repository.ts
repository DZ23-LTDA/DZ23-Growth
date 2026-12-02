import { sql } from 'drizzle-orm';

import type { DatabaseTransaction } from '../database/index.js';
import type { DocumentSequenceKind } from './document-sequence.schema.js';

export type DocumentSequenceScope = { tenantId: string; companyId: string };

/**
 * Contrato de armazenamento da numeração. `Tx` é a transação do documento: o número só vale
 * quando ela confirma; se ela desfaz, o número volta (sem buraco).
 */
export interface DocumentSequenceRepository<Tx> {
  /** Emite o próximo número (cria a linha no primeiro uso) e trava a linha até o fim de `tx`. */
  claimNext(tx: Tx, scope: DocumentSequenceScope, kind: DocumentSequenceKind): Promise<number>;
  /** Próximo número a emitir, com a linha travada até o fim de `tx`; `null` se o tipo nunca foi usado. */
  lockNext(tx: Tx, scope: DocumentSequenceScope, kind: DocumentSequenceKind): Promise<number | null>;
  /**
   * F2-FIX6 (item 9): próximo número a emitir SEM travar a linha (leitura de tela, ex.: GET das
   * configurações de venda); `null` se o tipo nunca foi usado. Não serve para decidir gravação.
   */
  peekNext(tx: Tx, scope: DocumentSequenceScope, kind: DocumentSequenceKind): Promise<number | null>;
  /** Grava o próximo número a emitir (o serviço já conferiu que não volta). */
  storeNext(tx: Tx, scope: DocumentSequenceScope, kind: DocumentSequenceKind, nextValue: number): Promise<void>;
}

/**
 * Postgres: roda na transação de quem chama (já em withTenantScope; o RLS por empresa decide).
 * `claimNext` é um único INSERT ... ON CONFLICT DO UPDATE: transações concorrentes da mesma
 * empresa e tipo esperam a trava da linha, e quem desfaz devolve o número para a próxima.
 */
export class DrizzleDocumentSequenceRepository implements DocumentSequenceRepository<DatabaseTransaction> {
  async claimNext(tx: DatabaseTransaction, scope: DocumentSequenceScope, kind: DocumentSequenceKind): Promise<number> {
    const result = await tx.execute(sql`
      INSERT INTO public.document_sequences AS seq (tenant_id, company_id, kind, next_value)
      VALUES (${scope.tenantId}, ${scope.companyId}, ${kind}, 2)
      ON CONFLICT (tenant_id, company_id, kind)
      DO UPDATE SET next_value = seq.next_value + 1, updated_at = pg_catalog.now()
      RETURNING (seq.next_value - 1)::text AS issued
    `);
    return toSafeNumber((result.rows[0] as { issued?: string } | undefined)?.issued);
  }

  async lockNext(tx: DatabaseTransaction, scope: DocumentSequenceScope, kind: DocumentSequenceKind): Promise<number | null> {
    const result = await tx.execute(sql`
      SELECT next_value::text AS next_value FROM public.document_sequences
       WHERE tenant_id = ${scope.tenantId} AND company_id = ${scope.companyId} AND kind = ${kind}
       FOR UPDATE
    `);
    const row = result.rows[0] as { next_value?: string } | undefined;
    return row ? toSafeNumber(row.next_value) : null;
  }

  async peekNext(tx: DatabaseTransaction, scope: DocumentSequenceScope, kind: DocumentSequenceKind): Promise<number | null> {
    const result = await tx.execute(sql`
      SELECT next_value::text AS next_value FROM public.document_sequences
       WHERE tenant_id = ${scope.tenantId} AND company_id = ${scope.companyId} AND kind = ${kind}
    `);
    const row = result.rows[0] as { next_value?: string } | undefined;
    return row ? toSafeNumber(row.next_value) : null;
  }

  async storeNext(tx: DatabaseTransaction, scope: DocumentSequenceScope, kind: DocumentSequenceKind, nextValue: number): Promise<void> {
    await tx.execute(sql`
      INSERT INTO public.document_sequences AS seq (tenant_id, company_id, kind, next_value)
      VALUES (${scope.tenantId}, ${scope.companyId}, ${kind}, ${nextValue})
      ON CONFLICT (tenant_id, company_id, kind)
      DO UPDATE SET next_value = EXCLUDED.next_value, updated_at = pg_catalog.now()
    `);
  }
}

function toSafeNumber(value: string | undefined): number {
  const parsed = value === undefined ? Number.NaN : Number(value);
  if (!Number.isSafeInteger(parsed) || parsed < 1) throw new Error('SEQUENCE_VALUE_OUT_OF_RANGE');
  return parsed;
}
