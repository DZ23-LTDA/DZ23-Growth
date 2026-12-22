import { sql, type SQL } from 'drizzle-orm';

import { assertSafeCents } from '../../../../shared/src/money.js';

import type { BusinessDate } from '../../../../shared/src/report-period.js';
import type { DatabaseTransaction } from '../../database/connection/client.js';

/*
 * F6-C3 (REQ-F6-007, REQ-F6-034): leitor do relatório de contratos recorrentes. SÓ LÊ, no `tx` recebido (a transação
 * READ ONLY REPEATABLE READ do motor, com o escopo da empresa já ligado): nenhuma escrita, nenhuma segunda conexão
 * (`f6-relatorios-so-leem.test.ts`, `f5-sem-segunda-conexao.test.ts`). Não usa nem altera `recurring-contracts/*`.
 *
 * Fontes (colunas da migração 20261202000800): `sales_contracts` (billing_frequency, status, start_date, activated_at,
 * suspended_at, ended_on, owner_id, deleted_at, desconto), `sales_contract_items` (quantity numeric(14,4), unit_price e
 * discount_amount numeric(14,2)), `sales_contract_adjustments` (reajustes APLICADOS: competence, before_amount),
 * `sales_contract_billings` (cobranças geradas por competência `AAAA-MM`, amount numeric(14,2)) e, na conferência,
 * `fin_documents` (títulos a receber de origem contrato, `origin_ref` = id da venda da cobrança).
 *
 * Regras de escopo, sempre em AND (nunca ampliam):
 * - inquilino e empresa da sessão em toda tabela (além do RLS);
 * - contrato não excluído (`deleted_at IS NULL`) e fora do rascunho;
 * - "só os seus" de contratos: `owner_id` = quem vê (mesma regra das telas de contratos);
 * - contratos não têm unidade de negócio (limitação escrita no relatório);
 * - todo valor vai como parâmetro do drizzle (`$n`); só identificadores fixos entram no texto.
 * Dinheiro `numeric(14,2)` chega como texto de centavos (`(x * 100)::bigint::text`, exato) e vira inteiro seguro.
 */

export const BILLING_FREQUENCIES = Object.freeze(['mensal', 'bimestral', 'trimestral', 'semestral', 'anual'] as const);
export type BillingFrequency = (typeof BILLING_FREQUENCIES)[number];

export interface ContractsReaderQuery {
  tenantId: string;
  companyId: string;
  /** Primeiro e último dia do período (data de negócio no fuso da empresa). */
  from: BusinessDate;
  to: BusinessDate;
  /** Fim exclusivo do último dia: meia-noite do dia seguinte ao `to`, no fuso da empresa. */
  end: Date;
  /** Competências (`AAAA-MM`) do primeiro e do último mês que o período toca. */
  fromMonth: string;
  toMonth: string;
  /** Filtro de clientes (vazio = todos). */
  partyIds: string[];
  /** Filtro de periodicidades (vazio = todas). */
  frequencies: string[];
  /** "Só os seus" de contratos: o dono do contrato; `null` = todos. */
  ownerId: string | null;
}

export interface ContractItemFact { itemId: string; quantity: string; unitPriceCents: number; discountCents: number }

export interface ContractFact {
  id: string;
  number: number;
  partyId: string;
  partyName: string;
  frequency: BillingFrequency;
  status: 'ativo' | 'suspenso' | 'encerrado';
  startDate: BusinessDate;
  /** Instante da ativação (ISO 8601); `null` em contrato antigo migrado sem o carimbo. */
  activatedAt: string | null;
  /** Instante da última suspensão (ISO 8601) ou `null`. */
  suspendedAt: string | null;
  endedOn: BusinessDate | null;
  /** `valor`: centavos; `percentual`: pontos-base. */
  discount: { type: 'valor' | 'percentual'; value: number };
  ownerId: string;
  items: ContractItemFact[];
  /** Reajustes APLICADOS, em ordem crescente de competência, com o valor de antes. */
  adjustments: Array<{ competence: string; beforeCents: number }>;
}

export interface ContractBilledFact { contractId: string; cents: number }

export interface ContractsReader {
  /**
   * Contratos que podem pesar no período: fora do rascunho, não excluídos, com início até o último dia e sem encerramento
   * antes do primeiro dia, ou com cobrança gerada numa competência do período (a regra de "ativo na data" é do
   * relatório). Com itens e reajustes aplicados.
   */
  contracts(tx: DatabaseTransaction, query: ContractsReaderQuery): Promise<ContractFact[]>;
  /** Σ das cobranças GERADAS por contrato, nas competências do período. */
  billed(tx: DatabaseTransaction, query: ContractsReaderQuery): Promise<ContractBilledFact[]>;
  /** Conferência: Σ dos títulos a receber de origem contrato, não cancelados, ligados às cobranças das competências do período. */
  ledgerBilled(tx: DatabaseTransaction, query: ContractsReaderQuery): Promise<number>;
}

type Row = Record<string, unknown>;

async function rowsOf(tx: DatabaseTransaction, query: SQL): Promise<Row[]> {
  const result = await tx.execute(query);
  return result.rows as Row[];
}

function centsOf(value: unknown): number {
  const text = typeof value === 'number' ? String(value) : String(value ?? '');
  if (!/^-?\d+$/u.test(text)) throw new Error('REPORT_CONTRACTS_DB_CENTS_INVALID');
  return assertSafeCents(Number(text));
}

function integerOf(value: unknown): number {
  const text = String(value ?? '');
  if (!/^\d+$/u.test(text)) throw new Error('REPORT_CONTRACTS_DB_INTEGER_INVALID');
  const number = Number(text);
  if (!Number.isSafeInteger(number)) throw new Error('REPORT_CONTRACTS_DB_INTEGER_INVALID');
  return number;
}

function isoOrNull(value: unknown): string | null {
  if (value === null || value === undefined) return null;
  const date = value instanceof Date ? value : new Date(String(value));
  if (Number.isNaN(date.getTime())) throw new Error('REPORT_CONTRACTS_DB_INSTANT_INVALID');
  return date.toISOString();
}

function dateOrNull(value: unknown): BusinessDate | null {
  if (value === null || value === undefined) return null;
  const text = String(value);
  if (!/^\d{4}-\d{2}-\d{2}$/u.test(text)) throw new Error('REPORT_CONTRACTS_DB_DATE_INVALID');
  return text;
}

function textArray(values: readonly string[]): SQL {
  return sql`ARRAY[${sql.join(values.length > 0 ? values.map((value) => sql`${value}`) : [sql`NULL`], sql`, `)}]::text[]`;
}

/** Filtro opcional por lista (vazia = sem filtro: é escolha de quem vê, não escopo de acesso). */
function inList(column: SQL, values: readonly string[]): SQL {
  return values.length === 0 ? sql`` : sql` AND ${column}::text = ANY(${textArray(values)})`;
}

/** Escopo do contrato `c`: empresa, fora do rascunho, não excluído, "só os seus" e os filtros de cliente e periodicidade. */
function contractScope(query: ContractsReaderQuery): SQL {
  return sql`c.tenant_id = ${query.tenantId} AND c.company_id = ${query.companyId} AND c.deleted_at IS NULL AND c.status <> 'rascunho'
    ${inList(sql`c.party_id`, query.partyIds)}${inList(sql`c.billing_frequency`, query.frequencies)}
    ${query.ownerId === null ? sql`` : sql` AND c.owner_id = ${query.ownerId}`}`;
}

/**
 * Contrato que pode pesar no período: começou até o último dia e não encerrou antes do primeiro, OU tem cobrança gerada
 * numa competência do período (assim todo faturado do período tem o seu contrato numa linha do relatório).
 */
function contractInPeriod(query: ContractsReaderQuery): SQL {
  return sql`((c.start_date <= ${query.to}::date AND (c.ended_on IS NULL OR c.ended_on >= ${query.from}::date))
    OR EXISTS (SELECT 1 FROM public.sales_contract_billings AS pb
                WHERE pb.tenant_id = c.tenant_id AND pb.company_id = c.company_id AND pb.contract_id = c.id AND pb.status = 'gerada'
                  AND pb.competence >= ${query.fromMonth} AND pb.competence <= ${query.toMonth}))`;
}

const isFrequency = (value: string): value is BillingFrequency => (BILLING_FREQUENCIES as readonly string[]).includes(value);

export const postgresContractsReader: ContractsReader = {
  async contracts(tx, query) {
    const rows = await rowsOf(tx, sql`
      SELECT c.id::text AS id, c.number::text AS number, c.party_id::text AS party_id, COALESCE(pa.name, '') AS party_name,
             c.billing_frequency, c.status, c.start_date::text AS start_date, c.activated_at, c.suspended_at, c.ended_on::text AS ended_on,
             c.discount_type, COALESCE((c.discount_amount * 100)::bigint, 0)::text AS discount_cents, COALESCE(c.discount_bp, 0)::text AS discount_bp,
             c.owner_id
        FROM public.sales_contracts AS c
        LEFT JOIN public.parties AS pa ON pa.tenant_id = c.tenant_id AND pa.company_id = c.company_id AND pa.id = c.party_id
       WHERE ${contractScope(query)}
         AND ${contractInPeriod(query)}
       ORDER BY c.number, c.id`);
    if (rows.length === 0) return [];

    const items = await rowsOf(tx, sql`
      SELECT i.contract_id::text AS contract_id, i.item_id::text AS item_id, i.quantity::text AS quantity,
             (i.unit_price * 100)::bigint::text AS unit_price_cents, (i.discount_amount * 100)::bigint::text AS discount_cents
        FROM public.sales_contract_items AS i
        JOIN public.sales_contracts AS c ON c.tenant_id = i.tenant_id AND c.company_id = i.company_id AND c.id = i.contract_id
       WHERE i.tenant_id = ${query.tenantId} AND i.company_id = ${query.companyId}
         AND ${contractScope(query)}
         AND ${contractInPeriod(query)}
       ORDER BY i.contract_id, i.line_number, i.id`);
    const adjustments = await rowsOf(tx, sql`
      SELECT a.contract_id::text AS contract_id, a.competence, (a.before_amount * 100)::bigint::text AS before_cents
        FROM public.sales_contract_adjustments AS a
        JOIN public.sales_contracts AS c ON c.tenant_id = a.tenant_id AND c.company_id = a.company_id AND c.id = a.contract_id
       WHERE a.tenant_id = ${query.tenantId} AND a.company_id = ${query.companyId} AND a.status = 'aplicado'
         AND ${contractScope(query)}
         AND ${contractInPeriod(query)}
       ORDER BY a.contract_id, a.competence, a.id`);

    const itemsOf = new Map<string, ContractItemFact[]>();
    for (const row of items) {
      const list = itemsOf.get(String(row.contract_id)) ?? [];
      list.push({ itemId: String(row.item_id), quantity: String(row.quantity), unitPriceCents: centsOf(row.unit_price_cents), discountCents: centsOf(row.discount_cents) });
      itemsOf.set(String(row.contract_id), list);
    }
    const adjustmentsOf = new Map<string, ContractFact['adjustments']>();
    for (const row of adjustments) {
      const list = adjustmentsOf.get(String(row.contract_id)) ?? [];
      const competence = String(row.competence);
      if (!/^\d{4}-(0[1-9]|1[0-2])$/u.test(competence)) throw new Error('REPORT_CONTRACTS_DB_COMPETENCE_INVALID');
      list.push({ competence, beforeCents: centsOf(row.before_cents) });
      adjustmentsOf.set(String(row.contract_id), list);
    }

    return rows.map((row) => {
      const frequency = String(row.billing_frequency);
      const status = String(row.status);
      if (!isFrequency(frequency)) throw new Error('REPORT_CONTRACTS_DB_FREQUENCY_INVALID');
      if (status !== 'ativo' && status !== 'suspenso' && status !== 'encerrado') throw new Error('REPORT_CONTRACTS_DB_STATUS_INVALID');
      const percent = String(row.discount_type) === 'percentual';
      const id = String(row.id);
      return {
        id,
        number: integerOf(row.number),
        partyId: String(row.party_id),
        partyName: String(row.party_name ?? ''),
        frequency,
        status,
        startDate: dateOrNull(row.start_date) ?? '',
        activatedAt: isoOrNull(row.activated_at),
        suspendedAt: isoOrNull(row.suspended_at),
        endedOn: dateOrNull(row.ended_on),
        discount: { type: percent ? 'percentual' : 'valor', value: percent ? integerOf(row.discount_bp) : centsOf(row.discount_cents) },
        ownerId: String(row.owner_id),
        items: itemsOf.get(id) ?? [],
        adjustments: adjustmentsOf.get(id) ?? [],
      } satisfies ContractFact;
    });
  },

  async billed(tx, query) {
    const rows = await rowsOf(tx, sql`
      SELECT b.contract_id::text AS contract_id, COALESCE(pg_catalog.sum((b.amount * 100)::bigint), 0)::text AS cents
        FROM public.sales_contract_billings AS b
        JOIN public.sales_contracts AS c ON c.tenant_id = b.tenant_id AND c.company_id = b.company_id AND c.id = b.contract_id
       WHERE b.tenant_id = ${query.tenantId} AND b.company_id = ${query.companyId} AND b.status = 'gerada'
         AND b.competence >= ${query.fromMonth} AND b.competence <= ${query.toMonth}
         AND ${contractScope(query)}
       GROUP BY 1
       ORDER BY 1`);
    return rows.map((row) => ({ contractId: String(row.contract_id), cents: centsOf(row.cents) }));
  },

  async ledgerBilled(tx, query) {
    // Fonte do VALOR independente das cobranças: o título a receber que a venda da cobrança gerou no financeiro
    // (origin = 'contrato', origin_ref = id da venda). A competência vem da cobrança ligada (o título nasce na data em
    // que a cobrança foi gerada, que pode ser antes do mês dela). Título de cobrança cancelada que continue ativo também
    // entra (a diferença aparece).
    const rows = await rowsOf(tx, sql`
      SELECT COALESCE(pg_catalog.sum(d.total_cents), 0)::text AS cents
        FROM public.fin_documents AS d
        JOIN public.sales_contract_billings AS b
          ON b.tenant_id = d.tenant_id AND b.company_id = d.company_id AND d.origin_ref = b.sales_document_id::text
        JOIN public.sales_contracts AS c ON c.tenant_id = b.tenant_id AND c.company_id = b.company_id AND c.id = b.contract_id
       WHERE d.tenant_id = ${query.tenantId} AND d.company_id = ${query.companyId}
         AND d.origin = 'contrato' AND d.direction = 'receber' AND d.status <> 'cancelado'
         AND b.competence >= ${query.fromMonth} AND b.competence <= ${query.toMonth}
         AND ${contractScope(query)}`);
    return centsOf(rows[0]?.cents ?? '0');
  },
};
