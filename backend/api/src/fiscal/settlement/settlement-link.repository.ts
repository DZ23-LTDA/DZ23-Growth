import { sql } from 'drizzle-orm';

import { financialEffectEnvironments, generatesFinancialEffect } from '../issuance/financial-effects.js';
import { SETTLEMENT_LINK_CONSUMER, SETTLEMENT_LINK_EVENT_TYPES } from './settlement-link.service.js';

import type { SQL } from 'drizzle-orm';
import type { AccountingEventReader, AccountingScope } from '../../accounting-events/index.js';
import type { DatabaseService, DatabaseTransaction } from '../../database/index.js';
import type { FiscalEnvironment } from '../providers/fiscal-provider.port.js';
import type { FISCAL_FINANCE_CONTRACT_VERSION, SettlementConsumerBackend, SettlementLink, SettlementLinkServiceDeps, SettlementReason, SettlementState,
  SplitPaymentStatus } from './settlement-link.service.js';

/**
 * F4-H4: dados do vínculo nota × liquidação.
 *   public.fiscal_settlement_links  (migração 20261210001370) — uma linha por (nota, título); RLS forçada por empresa; o app
 *                                    grava e regrava a linha (projeção recalculada; só a F4 escreve).
 *   public.fiscal_documents + fiscal_document_origins — a nota e a venda que a originou (leitura).
 *   public.accounting_event_cursors — cursor `fiscal-liquidacao` (ADR-0003 §2.3; só anda para a frente).
 * O fiscal NÃO lê nem escreve `fin_*` aqui: o título vem pela porta da F3.
 */

export interface SettlementFiscalDocument {
  id: string;
  status: string;
  totalCents: number;
  factDate: string;
  environment: FiscalEnvironment;
  purpose: string;
  calculationId: string;
  /** Venda (direta ou do ciclo do contrato) da nota; `null` = nota sem venda (manual, devolução…). */
  salesDocumentId: string | null;
  posSaleId: string | null;
}

export interface SettlementFiscalReader<Tx> {
  document(tx: Tx, scope: AccountingScope, id: string): Promise<SettlementFiscalDocument | null>;
  /** Notas autorizadas/canceladas (finalidade normal, fora da homologação) da mesma venda, mais antiga primeiro. */
  documentsOfSale(tx: Tx, scope: AccountingScope, input: { salesDocumentId: string | null; posSaleId: string | null }):
    Promise<Array<{ id: string; status: string; totalCents: number }>>;
}

export interface SettlementLinkRepository<Tx> {
  upsert(tx: Tx, scope: AccountingScope, link: SettlementLink): Promise<void>;
  listByFiscalDocument(tx: Tx, scope: AccountingScope, fiscalDocumentId: string): Promise<SettlementLink[]>;
  listByFinanceDocument(tx: Tx, scope: AccountingScope, financeDocumentId: string): Promise<SettlementLink[]>;
}

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/iu;
const isUuid = (value: unknown): value is string => typeof value === 'string' && UUID.test(value);
const SETTLEMENT_ACTOR = 'sistema:conferencia-liquidacao';

/** O resolvedor de títulos da nota original que a devolução da F3 usa (a F4 sabe a venda; a F3 sabe o título). */
export function fiscalTitleResolver<Tx>(fiscal: SettlementFiscalReader<Tx>, finance: SettlementLinkServiceDeps<Tx>['finance']) {
  return {
    async titlesOf(tx: Tx, scope: AccountingScope, fiscalDocumentId: string): Promise<string[]> {
      const document = await fiscal.document(tx, scope, fiscalDocumentId);
      if (!document || (!document.salesDocumentId && !document.posSaleId)) return [];
      return finance.titlesForSale(tx, scope, { salesDocumentId: document.salesDocumentId, posSaleId: document.posSaleId });
    },
  };
}

/* ------------------------------------------------------------------------------------------------
 * Postgres
 * ---------------------------------------------------------------------------------------------- */

type LinkDb = {
  fiscal_document_id: string; fin_document_id: string | null; gross_cents: string | number; withheld_iss_cents: string | number; withheld_irrf_cents: string | number;
  withheld_pis_retido_cents: string | number; withheld_cofins_retido_cents: string | number; withheld_csll_cents: string | number; withheld_inss_cents: string | number;
  expected_net_cents: string | number; settled_cents: string | number; discount_cents: string | number; difference_cents: string | number; state: SettlementState;
  reason: SettlementReason | null; withholding_pending: boolean; last_settlement_id: string | null; settled_on: string | null; split_status: SplitPaymentStatus;
  contract_version: string;
};

const LINK_SELECT = sql`SELECT l.fiscal_document_id::text AS fiscal_document_id, l.fin_document_id::text AS fin_document_id, l.gross_cents, l.withheld_iss_cents,
  l.withheld_irrf_cents, l.withheld_pis_retido_cents, l.withheld_cofins_retido_cents, l.withheld_csll_cents, l.withheld_inss_cents, l.expected_net_cents, l.settled_cents,
  l.discount_cents, l.difference_cents, l.state, l.reason, l.withholding_pending, l.last_settlement_id::text AS last_settlement_id, l.settled_on::text AS settled_on,
  l.split_status, l.contract_version FROM public.fiscal_settlement_links AS l`;

function linkOf(row: LinkDb): SettlementLink {
  const cents = (value: string | number) => Number(value);
  return {
    fiscalDocumentId: row.fiscal_document_id, financeDocumentId: row.fin_document_id, grossCents: cents(row.gross_cents),
    withheld: { iss: cents(row.withheld_iss_cents), irrf: cents(row.withheld_irrf_cents), pis_retido: cents(row.withheld_pis_retido_cents),
      cofins_retido: cents(row.withheld_cofins_retido_cents), csll: cents(row.withheld_csll_cents), inss: cents(row.withheld_inss_cents) },
    expectedNetCents: cents(row.expected_net_cents), settledCents: cents(row.settled_cents), discountCents: cents(row.discount_cents),
    differenceCents: cents(row.difference_cents), state: row.state, reason: row.reason, withholdingPending: row.withholding_pending,
    lastSettlementId: row.last_settlement_id, settledOn: row.settled_on, splitStatus: row.split_status, segregatedIbsCents: null, segregatedCbsCents: null,
    splitReference: null, contractVersion: row.contract_version as typeof FISCAL_FINANCE_CONTRACT_VERSION,
  };
}

export class PostgresSettlementLinkRepository implements SettlementLinkRepository<DatabaseTransaction> {
  async upsert(tx: DatabaseTransaction, scope: AccountingScope, link: SettlementLink): Promise<void> {
    const w = link.withheld;
    await tx.execute(sql`INSERT INTO public.fiscal_settlement_links (tenant_id, company_id, fiscal_document_id, fin_document_id, gross_cents, withheld_iss_cents,
        withheld_irrf_cents, withheld_pis_retido_cents, withheld_cofins_retido_cents, withheld_csll_cents, withheld_inss_cents, expected_net_cents, settled_cents,
        discount_cents, difference_cents, state, reason, withholding_pending, last_settlement_id, settled_on, split_status, contract_version, created_by, updated_by)
      VALUES (${scope.tenantId}::uuid, ${scope.companyId}::uuid, ${link.fiscalDocumentId}::uuid, ${link.financeDocumentId}::uuid, ${link.grossCents}, ${w.iss}, ${w.irrf},
        ${w.pis_retido}, ${w.cofins_retido}, ${w.csll}, ${w.inss}, ${link.expectedNetCents}, ${link.settledCents}, ${link.discountCents}, ${link.differenceCents},
        ${link.state}, ${link.reason}, ${link.withholdingPending}, ${link.lastSettlementId}::uuid, ${link.settledOn}::date, ${link.splitStatus}, ${link.contractVersion},
        ${SETTLEMENT_ACTOR}, ${SETTLEMENT_ACTOR})
      ON CONFLICT ON CONSTRAINT fiscal_settlement_links_pair_key DO UPDATE SET
        gross_cents = EXCLUDED.gross_cents, withheld_iss_cents = EXCLUDED.withheld_iss_cents, withheld_irrf_cents = EXCLUDED.withheld_irrf_cents,
        withheld_pis_retido_cents = EXCLUDED.withheld_pis_retido_cents, withheld_cofins_retido_cents = EXCLUDED.withheld_cofins_retido_cents,
        withheld_csll_cents = EXCLUDED.withheld_csll_cents, withheld_inss_cents = EXCLUDED.withheld_inss_cents, expected_net_cents = EXCLUDED.expected_net_cents,
        settled_cents = EXCLUDED.settled_cents, discount_cents = EXCLUDED.discount_cents, difference_cents = EXCLUDED.difference_cents, state = EXCLUDED.state,
        reason = EXCLUDED.reason, withholding_pending = EXCLUDED.withholding_pending, last_settlement_id = EXCLUDED.last_settlement_id, settled_on = EXCLUDED.settled_on,
        split_status = EXCLUDED.split_status, contract_version = EXCLUDED.contract_version, updated_at = pg_catalog.now(), updated_by = EXCLUDED.updated_by`);
  }

  async listByFiscalDocument(tx: DatabaseTransaction, scope: AccountingScope, fiscalDocumentId: string): Promise<SettlementLink[]> {
    if (!isUuid(fiscalDocumentId)) return [];
    const result = await tx.execute(sql`${LINK_SELECT}
      WHERE l.tenant_id = ${scope.tenantId}::uuid AND l.company_id = ${scope.companyId}::uuid AND l.fiscal_document_id = ${fiscalDocumentId.toLowerCase()}::uuid
      ORDER BY l.created_at, l.id`);
    return (result.rows as LinkDb[]).map(linkOf);
  }

  async listByFinanceDocument(tx: DatabaseTransaction, scope: AccountingScope, financeDocumentId: string): Promise<SettlementLink[]> {
    if (!isUuid(financeDocumentId)) return [];
    const result = await tx.execute(sql`${LINK_SELECT}
      WHERE l.tenant_id = ${scope.tenantId}::uuid AND l.company_id = ${scope.companyId}::uuid AND l.fin_document_id = ${financeDocumentId.toLowerCase()}::uuid
      ORDER BY l.created_at, l.id`);
    return (result.rows as LinkDb[]).map(linkOf);
  }
}

type FiscalDb = { id: string; canonical_status: string; document_cents: string | number | null; fact_date: string | null; environment: FiscalEnvironment | null;
  purpose: string | null; calculation_id: string | null; sales_document_id: string | null; pos_sale_id: string | null };

export class PostgresSettlementFiscalReader implements SettlementFiscalReader<DatabaseTransaction> {
  async document(tx: DatabaseTransaction, scope: AccountingScope, id: string): Promise<SettlementFiscalDocument | null> {
    if (!isUuid(id)) return null;
    // F4-J2: a nota da venda/PDV autorizada no próprio pedido passa por aqui ANTES de o vínculo nota ↔ origem ser gravado (ele
    // vem depois, de quem pediu a emissão); a própria nota guarda a origem (`origin_kind`/`origin_id`). O ciclo do contrato
    // (id composto) continua só pelo vínculo.
    const result = await tx.execute(sql`SELECT d.id::text AS id, d.canonical_status, d.document_cents, d.fact_date::text AS fact_date, d.environment, d.purpose,
        d.calculation_id::text AS calculation_id,
        COALESCE(o.sales_document_id::text, CASE WHEN d.origin_kind = 'venda' THEN lower(d.origin_id) END) AS sales_document_id,
        COALESCE(o.pos_sale_id::text, CASE WHEN d.origin_kind = 'pdv' THEN lower(d.origin_id) END) AS pos_sale_id
      FROM public.fiscal_documents AS d
      LEFT JOIN public.fiscal_document_origins AS o ON o.tenant_id = d.tenant_id AND o.company_id = d.company_id AND o.fiscal_document_id = d.id
      WHERE d.tenant_id = ${scope.tenantId}::uuid AND d.company_id = ${scope.companyId}::uuid AND d.id = ${id.toLowerCase()}::uuid AND d.model_version = 2`);
    const row = result.rows[0] as FiscalDb | undefined;
    if (!row || row.environment === null || row.fact_date === null || row.calculation_id === null || row.document_cents === null || row.purpose === null) return null;
    return { id: row.id, status: row.canonical_status, totalCents: Number(row.document_cents), factDate: row.fact_date, environment: row.environment, purpose: row.purpose,
      calculationId: row.calculation_id, salesDocumentId: row.sales_document_id, posSaleId: row.pos_sale_id };
  }

  async documentsOfSale(tx: DatabaseTransaction, scope: AccountingScope, input: { salesDocumentId: string | null; posSaleId: string | null }) {
    const sale = isUuid(input.salesDocumentId) ? input.salesDocumentId.toLowerCase() : null;
    const pos = isUuid(input.posSaleId) ? input.posSaleId.toLowerCase() : null;
    if (!sale && !pos) return [];
    // Ruling R-F4-18: o ambiente filtrado no banco é o mesmo conjunto de `financialEffectEnvironments()` (homologação nunca;
    // FIX-O9: em produção, simulação também não).
    const environments = sql.join(financialEffectEnvironments().map((environment) => sql`${environment}`), sql`, `);
    // F4-J2: como em `document()`, a nota da venda/PDV vale também pela origem gravada nela (o vínculo pode ainda não existir).
    // FIX-O13 (item 1): ramos separados, cada um por índice (antes: COALESCE … OR … sobre o LEFT JOIN, que varria as notas da
    // empresa). O resultado é o mesmo: com vínculo, vale o vínculo (`sales_document_id` é sempre preenchido; `pos_sale_id`, só
    // quando há); sem ele, a origem gravada na nota, em minúsculas (COLLATE public.dz23_sem_caixa, comparação sem caixa, migração
    // 20261210001460: sob RLS o índice só serve condição leakproof, e lower() não é). Tenant e empresa em todos os ramos.
    const tenant = sql`${scope.tenantId}::uuid`;
    const companyId = sql`${scope.companyId}::uuid`;
    const branches: SQL[] = [];
    if (sale) {
      branches.push(sql`SELECT o.fiscal_document_id FROM public.fiscal_document_origins AS o
          WHERE o.tenant_id = ${tenant} AND o.company_id = ${companyId} AND o.sales_document_id = ${sale}::uuid`);
      branches.push(sql`SELECT n.id FROM public.fiscal_documents AS n
          WHERE n.tenant_id = ${tenant} AND n.company_id = ${companyId} AND n.model_version = 2 AND n.origin_kind = 'venda' AND n.origin_id = ${sale} COLLATE public.dz23_sem_caixa
            AND NOT EXISTS (SELECT 1 FROM public.fiscal_document_origins AS v WHERE v.tenant_id = n.tenant_id AND v.company_id = n.company_id AND v.fiscal_document_id = n.id)`);
    }
    if (pos) {
      branches.push(sql`SELECT o.fiscal_document_id FROM public.fiscal_document_origins AS o
          WHERE o.tenant_id = ${tenant} AND o.company_id = ${companyId} AND o.pos_sale_id = ${pos}::uuid`);
      branches.push(sql`SELECT n.id FROM public.fiscal_documents AS n
          WHERE n.tenant_id = ${tenant} AND n.company_id = ${companyId} AND n.model_version = 2 AND n.origin_kind = 'pdv' AND n.origin_id = ${pos} COLLATE public.dz23_sem_caixa
            AND NOT EXISTS (SELECT 1 FROM public.fiscal_document_origins AS v WHERE v.tenant_id = n.tenant_id AND v.company_id = n.company_id AND v.fiscal_document_id = n.id
              AND v.pos_sale_id IS NOT NULL)`);
    }
    const result = await tx.execute(sql`SELECT d.id::text AS id, d.canonical_status AS status, d.document_cents
      FROM public.fiscal_documents AS d
      WHERE d.tenant_id = ${tenant} AND d.company_id = ${companyId}
        AND d.id IN (${sql.join(branches, sql` UNION `)})
        AND d.model_version = 2 AND d.purpose = 'normal' AND d.environment IN (${environments}) AND d.canonical_status IN ('autorizada', 'cancelamento_pendente', 'cancelada')
      ORDER BY d.created_at, d.id`);
    return (result.rows as Array<{ id: string; status: string; document_cents: string | number | null }>)
      .map((row) => ({ id: row.id, status: row.status, totalCents: Number(row.document_cents ?? 0) }));
  }
}

const textArray = (values: readonly string[]) => `{${values.join(',')}}`;

/** Cursor `fiscal-liquidacao` e a leitura incremental do log (RLS da empresa da transação). */
export function postgresSettlementConsumerBackend(database: DatabaseService): SettlementConsumerBackend<DatabaseTransaction> {
  return {
    transaction: (scope, work) => database.withTenantScope(scope, work),
    async readCursor(tx, scope) {
      await tx.execute(sql`INSERT INTO public.accounting_event_cursors (tenant_id, company_id, consumer)
        VALUES (${scope.tenantId}, ${scope.companyId}, ${SETTLEMENT_LINK_CONSUMER}) ON CONFLICT (tenant_id, company_id, consumer) DO NOTHING`);
      const result = await tx.execute(sql`SELECT last_seq::text AS last_seq FROM public.accounting_event_cursors
        WHERE tenant_id = ${scope.tenantId} AND company_id = ${scope.companyId} AND consumer = ${SETTLEMENT_LINK_CONSUMER} FOR UPDATE`);
      return (result.rows[0] as { last_seq?: string } | undefined)?.last_seq ?? '0';
    },
    async advanceCursor(tx, scope, from, to) {
      if (BigInt(to) <= BigInt(from)) return true;
      const result = await tx.execute(sql`UPDATE public.accounting_event_cursors SET last_seq = ${to}::bigint, updated_at = pg_catalog.now()
        WHERE tenant_id = ${scope.tenantId} AND company_id = ${scope.companyId} AND consumer = ${SETTLEMENT_LINK_CONSUMER} AND last_seq = ${from}::bigint RETURNING last_seq`);
      return result.rows.length > 0;
    },
    async listEvents(tx, scope, filter) {
      const result = await tx.execute(sql`SELECT e.seq::text AS seq, e.payload -> 'refs' ->> 'documentId' AS document_id
        FROM public.accounting_events AS e
        WHERE e.tenant_id = ${scope.tenantId} AND e.company_id = ${scope.companyId} AND e.seq > ${filter.afterSeq}::bigint
          AND e.event_type = ANY (${textArray(SETTLEMENT_LINK_EVENT_TYPES)}::text[])
        ORDER BY e.seq LIMIT ${filter.limit}`);
      return (result.rows as Array<{ seq: string; document_id: string | null }>)
        .map((row) => ({ seq: String(row.seq), financeDocumentIds: isUuid(row.document_id) ? [row.document_id.toLowerCase()] : [] }));
    },
  };
}

/* ------------------------------------------------------------------------------------------------
 * Memória (testes e app de teste)
 * ---------------------------------------------------------------------------------------------- */

export class InMemorySettlementLinkStore {
  private readonly documents = new Map<string, SettlementFiscalDocument>();
  private readonly rows = new Map<string, SettlementLink>();
  private readonly cursors = new Map<string, string>();

  private key(scope: AccountingScope, ...parts: Array<string | null>): string {
    return [scope.tenantId, scope.companyId, ...parts.map((part) => part?.toLowerCase() ?? '')].join('\u0000');
  }

  addDocument(scope: AccountingScope, document: SettlementFiscalDocument): void {
    this.documents.set(this.key(scope, document.id), { ...document, id: document.id.toLowerCase() });
  }

  setStatus(scope: AccountingScope, id: string, status: string): void {
    const current = this.documents.get(this.key(scope, id));
    if (current) this.documents.set(this.key(scope, id), { ...current, status });
  }

  readonly fiscal: SettlementFiscalReader<unknown> = {
    document: async (_tx, scope, id) => {
      const found = this.documents.get(this.key(scope, id));
      return found ? { ...found } : null;
    },
    documentsOfSale: async (_tx, scope, input) => [...this.documents.entries()]
      .filter(([key, row]) => key.startsWith(this.key(scope)) && row.purpose === 'normal' && generatesFinancialEffect(row.environment)
        && ['autorizada', 'cancelamento_pendente', 'cancelada'].includes(row.status)
        && ((input.salesDocumentId !== null && row.salesDocumentId === input.salesDocumentId) || (input.posSaleId !== null && row.posSaleId === input.posSaleId)))
      .map(([, row]) => ({ id: row.id, status: row.status, totalCents: row.totalCents })),
  };

  readonly links: SettlementLinkRepository<unknown> = {
    upsert: async (_tx, scope, link) => {
      this.rows.set(this.key(scope, link.fiscalDocumentId, link.financeDocumentId), structuredClone(link));
    },
    listByFiscalDocument: async (_tx, scope, fiscalDocumentId) => [...this.rows.entries()]
      .filter(([key, row]) => key.startsWith(this.key(scope)) && row.fiscalDocumentId === fiscalDocumentId.toLowerCase()).map(([, row]) => structuredClone(row)),
    listByFinanceDocument: async (_tx, scope, financeDocumentId) => [...this.rows.entries()]
      .filter(([key, row]) => key.startsWith(this.key(scope)) && row.financeDocumentId === financeDocumentId.toLowerCase()).map(([, row]) => structuredClone(row)),
  };

  /** O consumidor sobre o log contábil em memória (o mesmo `list` do Postgres). */
  consumerBackend(events: AccountingEventReader<unknown>): SettlementConsumerBackend<unknown> {
    return {
      transaction: async (_scope, work) => work(undefined),
      readCursor: async (_tx, scope) => this.cursors.get(this.key(scope)) ?? '0',
      advanceCursor: async (_tx, scope, from, to) => {
        if ((this.cursors.get(this.key(scope)) ?? '0') !== from) return false;
        this.cursors.set(this.key(scope), to);
        return true;
      },
      listEvents: async (tx, scope, filter) => (await events.list(tx, scope, { afterSeq: filter.afterSeq, limit: filter.limit, types: SETTLEMENT_LINK_EVENT_TYPES })).items
        .map((event) => ({ seq: event.seq, financeDocumentIds: isUuid(event.refs.documentId) ? [event.refs.documentId.toLowerCase()] : [] })),
    };
  }
}

