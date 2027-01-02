/**
 * R27-A3: composição de preço gravada (`fiscal_price_compositions` e `fiscal_price_composition_lines`, migração 20261228000100).
 *
 * - Grava na transação de quem chama (já em `withTenantScope`, dz23_app com RLS). Não abre conexão nem calcula imposto.
 * - Só inserção. `record` cria a versão 1 da origem; `correct` cria a próxima, ligada à que corrige. A vigente é a última.
 * - O banco é a última defesa: confere a conta por linha, no total e contra o total da venda, na confirmação da transação.
 * - Fato sem tributo por fora (2026, guia única, MEI) não grava nada: `find` devolve `null`, e isso não é erro.
 */
import { sql } from 'drizzle-orm';

import { sumCents } from '../../../../shared/src/money.js';
import { ICMS_BASE_DECISION_CRITERION, ICMS_BASE_TAGS } from '../tax-rules/tax-rule.types.js';
import { canonicalJson, taxInputSha256 } from '../tax-engine/calculation.repository.js';

import type { IcmsBaseAnswer } from '../../../../shared/src/icms-base-choice.js';
import type { PriceTaxMode, SaleTaxSplit } from '../../../../shared/src/price-tax.js';
import type { DatabaseTransaction } from '../../database/index.js';
import type { FiscalPreviewScope, PreviewDocumentModel } from '../tax-engine/preview.service.js';
import type { ComposedLine } from './composition.types.js';

/** Origem da composição. A venda gerada pelo contrato ou pela OS vai em `salesDocumentId`: a composição é da origem, uma só. */
export type CompositionOrigin =
  | { kind: 'venda'; id: string }
  /** `id` = `contrato:cobrança`, o mesmo id de origem da nota (`contractCycleOriginId`). */
  | { kind: 'contrato_ciclo'; id: string; salesDocumentId: string }
  | { kind: 'ordem_servico'; id: string; salesDocumentId: string }
  | { kind: 'pdv'; id: string };
export type CompositionOriginRef = { kind: CompositionOrigin['kind']; id: string };

/** Linha composta com o item da venda e o modelo da nota em que ela sai (a venda mista tem os dois). */
export interface RecordedLine extends ComposedLine {
  itemId: string;
  documentModel: PreviewDocumentModel;
}

export interface CompositionRecord {
  mode: PriceTaxMode;
  /** Data do fato (AAAA-MM-DD, no fuso do estabelecimento). */
  factDate: string;
  /** Instante de conhecimento das regras. */
  knownAt: Date;
  establishmentId: string;
  compositionHash: string;
  engineVersion: string;
  rules: ReadonlyArray<{ id: string; version: number }>;
  /** O que entrou na conta (sem dado pessoal); o SHA-256 é calculado aqui. */
  input: unknown;
  lines: readonly RecordedLine[];
  createdBy: string;
}

export interface RecordedComposition {
  split: SaleTaxSplit;
  version: number;
  /** `true`: a mesma conta já estava gravada; nada novo foi inserido. */
  replay: boolean;
}

export interface CompositionTotals {
  compositions: number;
  netCents: number;
  cbsCents: number;
  ibsCents: number;
  otherOnTopCents: number;
  payableCents: number;
}

export interface PriceCompositionRepository<Tx = DatabaseTransaction> {
  record(tx: Tx, scope: FiscalPreviewScope, origin: CompositionOrigin, composition: CompositionRecord): Promise<RecordedComposition>;
  correct(tx: Tx, scope: FiscalPreviewScope, origin: CompositionOrigin, composition: CompositionRecord,
    correction: { supersedesId: string; reason: string }): Promise<RecordedComposition>;
  /** Composição vigente da origem. */
  find(tx: Tx, scope: FiscalPreviewScope, origin: CompositionOriginRef): Promise<SaleTaxSplit | null>;
  /** Composição vigente de uma venda, seja a origem a própria venda, o ciclo do contrato ou a OS. */
  findForSale(tx: Tx, scope: FiscalPreviewScope, salesDocumentId: string): Promise<SaleTaxSplit | null>;
  /** Soma das composições vigentes pela data do fato. Venda cancelada continua gravada: quem relata exclui pela situação da venda. */
  totalsByPeriod(tx: Tx, scope: FiscalPreviewScope, period: { from: string; to: string }): Promise<CompositionTotals>;
}

const ERRORS = {
  PRICE_COMPOSITION_ORIGIN_INVALID: [400, 'A origem da conta do preço é inválida. Abra a venda de novo e tente outra vez.'],
  PRICE_COMPOSITION_ALREADY_RECORDED: [409, 'Esta operação já tem a conta do preço gravada, com outros valores. Abra a prévia de novo e confira.'],
  PRICE_COMPOSITION_SUPERSEDED: [409, 'A conta do preço que você quer corrigir já foi trocada por outra ou não existe. Abra de novo e confira a versão atual.'],
} as const satisfies Record<string, readonly [number, string]>;
export type CompositionRecordErrorCode = keyof typeof ERRORS;

export class CompositionRecordError extends Error {
  readonly expose = true;
  readonly statusCode: (typeof ERRORS)[CompositionRecordErrorCode][0];

  constructor(readonly code: CompositionRecordErrorCode) {
    super(ERRORS[code][1]);
    this.name = 'CompositionRecordError';
    this.statusCode = ERRORS[code][0];
  }
}

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/u;

interface OriginColumns {
  kind: CompositionOrigin['kind'];
  id: string;
  sale: string | null;
  contract: string | null;
  billing: string | null;
  order: string | null;
  pos: string | null;
}

function originColumns(origin: CompositionOrigin): OriginColumns {
  const id = origin.id.toLowerCase();
  const none = { kind: origin.kind, id, sale: null, contract: null, billing: null, order: null, pos: null };
  const sale = 'salesDocumentId' in origin ? origin.salesDocumentId.toLowerCase() : id;
  const [contract = '', billing = '', ...rest] = id.split(':');
  const valid = origin.kind === 'contrato_ciclo' ? UUID.test(contract) && UUID.test(billing) && rest.length === 0 : UUID.test(id);
  if (!valid || (origin.kind !== 'pdv' && !UUID.test(sale))) throw new CompositionRecordError('PRICE_COMPOSITION_ORIGIN_INVALID');
  switch (origin.kind) {
    case 'venda': return { ...none, sale };
    case 'contrato_ciclo': return { ...none, sale, contract, billing };
    case 'ordem_servico': return { ...none, sale, order: id };
    case 'pdv': return { ...none, pos: id };
  }
}

/** Uma linha no formato das colunas do banco. */
function lineColumns(line: RecordedLine) {
  const other = (kind: 'ipi' | 'icms_st') => sumCents((line.otherOnTop ?? []).filter((piece) => piece.taxKind === kind).map((piece) => piece.amountCents));
  return {
    line_index: line.lineIndex, item_id: line.itemId, document_model: line.documentModel, agreed_cents: line.agreedCents,
    product_cents: line.net.productCents, discount_cents: line.net.discountCents, freight_cents: line.net.freightCents,
    insurance_cents: line.net.insuranceCents, other_cents: line.net.otherCents, net_cents: line.net.totalCents,
    cbs_cents: line.taxes.cbsCents, ibs_uf_cents: line.taxes.ibsUfCents, ibs_mun_cents: line.taxes.ibsMunCents,
    ipi_cents: other('ipi'), icms_st_cents: other('icms_st'), payable_cents: line.payableCents, unadjusted_cents: line.unadjustedCents,
    adjusted: [...line.adjusted],
  };
}
type LineColumns = ReturnType<typeof lineColumns>;

type HeaderRow = {
  id: string; version: number; mode: PriceTaxMode; composition_hash: string; known_at: string; icms_base: Record<string, IcmsBaseAnswer>; net_cents: string; cbs_cents: string; ibs_cents: string; other_on_top_cents: string; payable_cents: string;
};
type LineRow = { line_index: number; item_id: string; net_cents: string; cbs_cents: string; ibs_cents: string; other_on_top_cents: string; payable_cents: string };

/** `bigint` do banco → centavos (`sumCents` recusa o que passa do inteiro seguro). */
const cents = (value: string): number => sumCents([Number(value)]);

function amounts(row: LineRow | HeaderRow) {
  const other = cents(row.other_on_top_cents);
  return { netCents: cents(row.net_cents), cbsCents: cents(row.cbs_cents), ibsCents: cents(row.ibs_cents), payableCents: cents(row.payable_cents), ...(other > 0 ? { otherOnTopCents: other } : {}) };
}

export class PostgresPriceCompositionRepository implements PriceCompositionRepository<DatabaseTransaction> {
  async record(tx: DatabaseTransaction, scope: FiscalPreviewScope, origin: CompositionOrigin, composition: CompositionRecord): Promise<RecordedComposition> {
    const columns = originColumns(origin);
    const inserted = await this.insert(tx, scope, columns, composition, { version: 1, supersedesId: null, reason: null });
    const current = await this.current(tx, scope, columns);
    // Nada inserido: outra gravação chegou antes. A mesma conta (duplo clique) vale; outra conta é conflito.
    if (!current || (!inserted && current.split.compositionHash !== composition.compositionHash)) throw new CompositionRecordError('PRICE_COMPOSITION_ALREADY_RECORDED');
    return { ...current, replay: !inserted };
  }

  async correct(tx: DatabaseTransaction, scope: FiscalPreviewScope, origin: CompositionOrigin, composition: CompositionRecord,
    correction: { supersedesId: string; reason: string }): Promise<RecordedComposition> {
    const columns = originColumns(origin);
    const before = await this.current(tx, scope, columns);
    if (!before || before.split.compositionId !== correction.supersedesId) throw new CompositionRecordError('PRICE_COMPOSITION_SUPERSEDED');
    const inserted = await this.insert(tx, scope, columns, composition, { version: before.version + 1, ...correction });
    const current = inserted ? await this.current(tx, scope, columns) : null;
    if (!current) throw new CompositionRecordError('PRICE_COMPOSITION_SUPERSEDED');
    return { ...current, replay: false };
  }

  async find(tx: DatabaseTransaction, scope: FiscalPreviewScope, origin: CompositionOriginRef): Promise<SaleTaxSplit | null> {
    return (await this.current(tx, scope, { kind: origin.kind, id: origin.id.toLowerCase() }))?.split ?? null;
  }

  async findForSale(tx: DatabaseTransaction, scope: FiscalPreviewScope, salesDocumentId: string): Promise<SaleTaxSplit | null> {
    const found = await tx.execute(sql`SELECT origin_kind AS kind, origin_id AS id FROM public.fiscal_price_compositions
      WHERE tenant_id = ${scope.tenantId} AND company_id = ${scope.companyId} AND sales_document_id = ${salesDocumentId}::uuid ORDER BY version DESC LIMIT 1`);
    const origin = found.rows[0] as CompositionOriginRef | undefined;
    return origin ? this.find(tx, scope, origin) : null;
  }

  async totalsByPeriod(tx: DatabaseTransaction, scope: FiscalPreviewScope, period: { from: string; to: string }): Promise<CompositionTotals> {
    const result = await tx.execute(sql`SELECT pg_catalog.count(*)::int AS compositions, COALESCE(pg_catalog.sum(c.net_cents), 0)::text AS net_cents,
        COALESCE(pg_catalog.sum(c.cbs_cents), 0)::text AS cbs_cents, COALESCE(pg_catalog.sum(c.ibs_cents), 0)::text AS ibs_cents,
        COALESCE(pg_catalog.sum(c.other_on_top_cents), 0)::text AS other_on_top_cents, COALESCE(pg_catalog.sum(c.payable_cents), 0)::text AS payable_cents
      FROM public.fiscal_price_compositions AS c
      WHERE c.tenant_id = ${scope.tenantId} AND c.company_id = ${scope.companyId} AND c.fact_date BETWEEN ${period.from}::date AND ${period.to}::date
        AND NOT EXISTS (SELECT 1 FROM public.fiscal_price_compositions AS n WHERE n.tenant_id = c.tenant_id AND n.company_id = c.company_id AND n.supersedes_id = c.id)`);
    const row = result.rows[0] as Omit<HeaderRow, 'id' | 'version' | 'known_at' | 'icms_base'> & { compositions: number };
    return { compositions: row.compositions, netCents: cents(row.net_cents), cbsCents: cents(row.cbs_cents), ibsCents: cents(row.ibs_cents),
      otherOnTopCents: cents(row.other_on_top_cents), payableCents: cents(row.payable_cents) };
  }

  /**
   * Insere cabeçalho e linhas. `false`: a versão desta origem já existe (espera a outra transação terminar antes de responder).
   * O ON CONFLICT não cita um índice só: a correção tem dois únicos (versão da origem e versão substituída) e, citando um, o outro sobe
   * como erro cru quando duas correções passam juntas pela conferência.
   */
  private async insert(tx: DatabaseTransaction, scope: FiscalPreviewScope, origin: OriginColumns, composition: CompositionRecord,
    link: { version: number; supersedesId: string | null; reason: string | null }): Promise<boolean> {
    const lines = composition.lines.map(lineColumns);
    const total = (name: Exclude<keyof LineColumns, 'item_id' | 'document_model' | 'adjusted'>) => sumCents(lines.map((line) => line[name]));
    const header = await tx.execute(sql`INSERT INTO public.fiscal_price_compositions (tenant_id, company_id, establishment_id, origin_kind, origin_id, sales_document_id, contract_id,
        contract_billing_id, contract_competence, service_order_id, pos_sale_id, version, supersedes_id, correction_reason, mode, fact_date, known_at, engine_version, rules, input,
        input_sha256, composition_hash, line_count, agreed_cents, net_cents, cbs_cents, ibs_uf_cents, ibs_mun_cents, ipi_cents, icms_st_cents, payable_cents, unadjusted_cents, created_by)
      VALUES (${scope.tenantId}, ${scope.companyId}, ${composition.establishmentId}::uuid, ${origin.kind}, ${origin.id}, ${origin.sale}::uuid, ${origin.contract}::uuid,
        ${origin.billing}::uuid, (SELECT b.competence FROM public.sales_contract_billings AS b WHERE b.tenant_id = ${scope.tenantId} AND b.company_id = ${scope.companyId} AND b.id = ${origin.billing}::uuid),
        ${origin.order}::uuid, ${origin.pos}::uuid, ${link.version}, ${link.supersedesId}::uuid, ${link.reason}, ${composition.mode}, ${composition.factDate}::date,
        ${composition.knownAt.toISOString()}::timestamptz, ${composition.engineVersion}, ${canonicalJson(composition.rules.map(({ id, version }) => ({ id, version })))}::jsonb,
        ${canonicalJson(composition.input)}::jsonb, ${taxInputSha256(composition.input)}, ${composition.compositionHash}, ${lines.length}, ${total('agreed_cents')}, ${total('net_cents')},
        ${total('cbs_cents')}, ${total('ibs_uf_cents')}, ${total('ibs_mun_cents')}, ${total('ipi_cents')}, ${total('icms_st_cents')}, ${total('payable_cents')}, ${total('unadjusted_cents')},
        ${composition.createdBy})
      ON CONFLICT DO NOTHING
      RETURNING id::text AS id`);
    const id = (header.rows[0] as { id: string } | undefined)?.id;
    if (!id) return false;
    await tx.execute(sql`INSERT INTO public.fiscal_price_composition_lines (tenant_id, company_id, composition_id, line_index, item_id, document_model, agreed_cents, product_cents, discount_cents,
        freight_cents, insurance_cents, other_cents, net_cents, cbs_cents, ibs_uf_cents, ibs_mun_cents, ipi_cents, icms_st_cents, payable_cents, unadjusted_cents, adjusted)
      SELECT ${scope.tenantId}, ${scope.companyId}, ${id}::uuid, l.line_index, l.item_id, l.document_model, l.agreed_cents, l.product_cents, l.discount_cents, l.freight_cents, l.insurance_cents,
        l.other_cents, l.net_cents, l.cbs_cents, l.ibs_uf_cents, l.ibs_mun_cents, l.ipi_cents, l.icms_st_cents, l.payable_cents, l.unadjusted_cents, l.adjusted
      FROM pg_catalog.jsonb_to_recordset(${JSON.stringify(lines)}::jsonb) AS l(line_index integer, item_id text, document_model text, agreed_cents bigint, product_cents bigint,
        discount_cents bigint, freight_cents bigint, insurance_cents bigint, other_cents bigint, net_cents bigint, cbs_cents bigint, ibs_uf_cents bigint, ibs_mun_cents bigint,
        ipi_cents bigint, icms_st_cents bigint, payable_cents bigint, unadjusted_cents bigint, adjusted text[])`);
    return true;
  }

  private async current(tx: DatabaseTransaction, scope: FiscalPreviewScope, origin: CompositionOriginRef): Promise<{ split: SaleTaxSplit; version: number } | null> {
    // P257: a base do ICMS confirmada é a das regras que a conta guardou (id e versão), que nunca são apagadas.
    const included = ICMS_BASE_TAGS.included;
    const found = await tx.execute(sql`SELECT p.id::text AS id, p.version, p.mode, p.composition_hash, p.net_cents::text AS net_cents, p.cbs_cents::text AS cbs_cents, p.ibs_cents::text AS ibs_cents,
        p.other_on_top_cents::text AS other_on_top_cents, p.payable_cents::text AS payable_cents, pg_catalog.to_char(p.known_at AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"') AS known_at,
        COALESCE((SELECT pg_catalog.jsonb_object_agg(b.uf, b.answer) FROM (
          SELECT c.match ->> 'ufOrigin' AS uf, CASE WHEN ${included} = ANY (c.scenarios) THEN 'dentro' ELSE 'fora' END AS answer
            FROM pg_catalog.jsonb_to_recordset(p.rules) AS u(id text, version integer) JOIN public.fiscal_company_tax_rules AS c ON c.rule_id::text = u.id AND c.version = u.version
            WHERE c.tenant_id = p.tenant_id AND c.company_id = p.company_id AND c.tax_kind = 'icms' AND c.match ->> 'operationId' = ${ICMS_BASE_DECISION_CRITERION}
          UNION ALL
          SELECT r.scope_uf, CASE WHEN ${included} = ANY (r.scenarios) THEN 'dentro' ELSE 'fora' END
            FROM pg_catalog.jsonb_to_recordset(p.rules) AS u(id text, version integer) JOIN public.fiscal_tax_rules AS r ON r.rule_id = u.id AND r.version = u.version
            WHERE r.tax_kind = 'icms' AND r.match ->> 'operationId' = ${ICMS_BASE_DECISION_CRITERION}) AS b WHERE b.uf IS NOT NULL), '{}'::jsonb) AS icms_base
      FROM public.fiscal_price_compositions AS p
      WHERE p.tenant_id = ${scope.tenantId} AND p.company_id = ${scope.companyId} AND p.origin_kind = ${origin.kind} AND p.origin_id = ${origin.id}
      ORDER BY p.version DESC LIMIT 1`);
    const header = found.rows[0] as HeaderRow | undefined;
    if (!header) return null;
    const lines = await tx.execute(sql`SELECT line_index, item_id, net_cents::text AS net_cents, cbs_cents::text AS cbs_cents, ibs_cents::text AS ibs_cents,
        other_on_top_cents::text AS other_on_top_cents, payable_cents::text AS payable_cents
      FROM public.fiscal_price_composition_lines
      WHERE tenant_id = ${scope.tenantId} AND company_id = ${scope.companyId} AND composition_id = ${header.id}::uuid
      ORDER BY line_index`);
    return {
      version: header.version,
      split: { compositionId: header.id, compositionHash: header.composition_hash, mode: header.mode, ...amounts(header), confirmed: { knownAt: header.known_at, icmsBase: header.icms_base },
        lines: (lines.rows as LineRow[]).map((row) => ({ itemId: row.item_id, lineIndex: row.line_index, ...amounts(row) })) },
    };
  }
}
