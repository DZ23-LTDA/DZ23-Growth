/**
 * F4-H1: vínculo documento fiscal ↔ operação de origem ↔ parcelas da F3 (`public.fiscal_document_origins`, migração
 * 20261210000850). Para a H2 (emissão automática ao receber: achar a nota pela venda) e a H4 (retenções e baixa: nota ×
 * título). Uma linha por documento (cada tentativa), só-inserção; repetir não duplica (`ON CONFLICT DO NOTHING`).
 *
 * Também serve à trava da venda: a venda com nota viva ligada (direto pela origem `venda` ou por esta tabela, no caso do
 * ciclo do contrato e do PDV) não é cancelada nem muda a natureza de operação (`sales/sales-fiscal-view.ts`).
 */

import { sql } from 'drizzle-orm';

import type { DatabaseTransaction } from '../../database/index.js';
import type { FiscalScope } from '../issuance/fiscal-document.types.js';
import type { OriginFiscalPayload, OriginInstallment } from './origin.types.js';

export interface FiscalOriginLink {
  fiscalDocumentId: string;
  originKind: 'venda' | 'contrato_ciclo' | 'pdv';
  originId: string;
  salesDocumentId: string;
  contractId: string | null;
  contractBillingId: string | null;
  posSaleId: string | null;
  installments: OriginInstallment[];
  totalCents: number;
  createdBy: string;
}

export interface FiscalOriginLinkRepository<Tx = unknown> {
  ensure(tx: Tx, scope: FiscalScope, link: FiscalOriginLink): Promise<void>;
  findByDocument(tx: Tx, scope: FiscalScope, fiscalDocumentId: string): Promise<FiscalOriginLink | null>;
  listBySale(tx: Tx, scope: FiscalScope, salesDocumentId: string): Promise<FiscalOriginLink[]>;
}

export function linkFromPayload(fiscalDocumentId: string, origin: { kind: FiscalOriginLink['originKind']; id: string }, payload: OriginFiscalPayload,
  createdBy: string): FiscalOriginLink {
  return {
    fiscalDocumentId, originKind: origin.kind, originId: origin.id, salesDocumentId: payload.salesDocumentId, contractId: payload.contractId,
    contractBillingId: payload.contractBillingId, posSaleId: payload.posSaleId, installments: payload.installments.map((entry) => ({ ...entry })),
    totalCents: payload.totalCents, createdBy,
  };
}

type Executor = { execute(query: ReturnType<typeof sql>): Promise<unknown> };
type Row = {
  fiscal_document_id: string; origin_kind: FiscalOriginLink['originKind']; origin_id: string; sales_document_id: string; contract_id: string | null;
  contract_billing_id: string | null; pos_sale_id: string | null; installments: OriginInstallment[]; total_cents: string | number; created_by: string;
};

function rowsOf(result: unknown): Row[] {
  if (Array.isArray(result)) return result as Row[];
  return ((result as { rows?: Row[] }).rows ?? []);
}

function toLink(row: Row): FiscalOriginLink {
  return {
    fiscalDocumentId: row.fiscal_document_id, originKind: row.origin_kind, originId: row.origin_id, salesDocumentId: row.sales_document_id,
    contractId: row.contract_id, contractBillingId: row.contract_billing_id, posSaleId: row.pos_sale_id,
    installments: Array.isArray(row.installments) ? row.installments : [], totalCents: Number(row.total_cents), createdBy: row.created_by,
  };
}

const SELECT = sql`SELECT o.fiscal_document_id::text AS fiscal_document_id, o.origin_kind, o.origin_id, o.sales_document_id::text AS sales_document_id,
  o.contract_id::text AS contract_id, o.contract_billing_id::text AS contract_billing_id, o.pos_sale_id::text AS pos_sale_id, o.installments,
  o.total_cents, o.created_by FROM public.fiscal_document_origins AS o`;

export class PostgresFiscalOriginLinkRepository implements FiscalOriginLinkRepository<DatabaseTransaction> {
  async ensure(tx: DatabaseTransaction, scope: FiscalScope, link: FiscalOriginLink): Promise<void> {
    await (tx as unknown as Executor).execute(sql`INSERT INTO public.fiscal_document_origins
      (tenant_id, company_id, fiscal_document_id, origin_kind, origin_id, sales_document_id, contract_id, contract_billing_id, pos_sale_id,
       installments, total_cents, created_by)
      VALUES (${scope.tenantId}::uuid, ${scope.companyId}::uuid, ${link.fiscalDocumentId}::uuid, ${link.originKind}, ${link.originId},
       ${link.salesDocumentId}::uuid, ${link.contractId}::uuid, ${link.contractBillingId}::uuid, ${link.posSaleId}::uuid,
       ${JSON.stringify(link.installments)}::jsonb, ${link.totalCents}, ${link.createdBy})
      ON CONFLICT (tenant_id, company_id, fiscal_document_id) DO NOTHING`);
  }

  async findByDocument(tx: DatabaseTransaction, scope: FiscalScope, fiscalDocumentId: string): Promise<FiscalOriginLink | null> {
    const result = await (tx as unknown as Executor).execute(sql`${SELECT}
      WHERE o.tenant_id = ${scope.tenantId}::uuid AND o.company_id = ${scope.companyId}::uuid AND o.fiscal_document_id = ${fiscalDocumentId}::uuid`);
    const row = rowsOf(result)[0];
    return row ? toLink(row) : null;
  }

  async listBySale(tx: DatabaseTransaction, scope: FiscalScope, salesDocumentId: string): Promise<FiscalOriginLink[]> {
    const result = await (tx as unknown as Executor).execute(sql`${SELECT}
      WHERE o.tenant_id = ${scope.tenantId}::uuid AND o.company_id = ${scope.companyId}::uuid AND o.sales_document_id = ${salesDocumentId}::uuid
      ORDER BY o.created_at, o.fiscal_document_id`);
    return rowsOf(result).map(toLink);
  }
}

/** Em memória (testes e app de teste). */
export class InMemoryFiscalOriginLinkRepository implements FiscalOriginLinkRepository<unknown> {
  readonly rows: Array<FiscalOriginLink & FiscalScope> = [];

  async ensure(_tx: unknown, scope: FiscalScope, link: FiscalOriginLink): Promise<void> {
    if (this.rows.some((row) => row.tenantId === scope.tenantId && row.companyId === scope.companyId && row.fiscalDocumentId === link.fiscalDocumentId)) return;
    this.rows.push(structuredClone({ ...link, ...scope }));
  }

  async findByDocument(_tx: unknown, scope: FiscalScope, fiscalDocumentId: string): Promise<FiscalOriginLink | null> {
    const row = this.rows.find((entry) => entry.tenantId === scope.tenantId && entry.companyId === scope.companyId && entry.fiscalDocumentId === fiscalDocumentId);
    if (!row) return null;
    const { tenantId: _tenant, companyId: _company, ...link } = row;
    return structuredClone(link);
  }

  async listBySale(_tx: unknown, scope: FiscalScope, salesDocumentId: string): Promise<FiscalOriginLink[]> {
    return this.rows.filter((entry) => entry.tenantId === scope.tenantId && entry.companyId === scope.companyId && entry.salesDocumentId === salesDocumentId)
      .map(({ tenantId: _tenant, companyId: _company, ...link }) => structuredClone(link));
  }
}
