/**
 * R27 (REV-B6, achado 5): do início da cobrança de CBS e IBS em diante, a venda a uma empresa que o cadastro não diz se é particular ou órgão público para e pergunta,
 * e a cobrança do contrato dela não sai. Aqui, a lista de quem resolver ANTES: empresas com contrato, orçamento, pedido ou ordem de serviço em
 * aberto. Quem já se sabe que é órgão público também aparece: a venda para ele fica recusada até o DZ23 calcular a redução (PEND-260).
 *
 * Só leitura e nada guardado: responder no cadastro tira o cliente daqui. A regra de quem precisa responder é a da venda (`needsBuyerType`).
 */
import { sql } from 'drizzle-orm';

import { businessDateOf } from '../../../../shared/src/business-date.js';
import { needsBuyerType } from '../../../../shared/src/public-buyer.js';
import { SALES_EDITABLE_STATUSES } from '../../../../shared/src/sales.js';
import { DEFAULT_BUSINESS_TIME_ZONE, readCompanyTimeZone } from '../../companies/business-time-zone.js';
import { PIX_AUTOMATICO_MANDATE_LEAD_DAYS } from '../../recurring-contracts/contracts.types.js';
import { BUYER_WAIT_CODE, waitedDueDate } from '../../recurring-contracts/waiting-charge.js';
import { buyerRefusalFor } from '../issuance/issue-buyer.js';
import { gateTaxpayerOf } from '../release-gates/index.js';
import { yearEndWindow } from './year-end-pending.js';

import type { BuyerType } from '../../../../shared/src/public-buyer.js';
import type { DatabaseService } from '../../database/index.js';
import type { FiscalScope } from '../issuance/fiscal-document.types.js';
import type { FiscalProfileVersion } from '../profile/fiscal-profile.types.js';
import type { ReleaseGates } from '../release-gates/index.js';

export const BUYERS_LIMIT = { default: 50, max: 200 } as const;
export const BUYER_SITUATIONS = ['sem_resposta', 'orgao_publico'] as const;
export type BuyerSituation = (typeof BUYER_SITUATIONS)[number];

/** Empresa com algo em aberto e sem a resposta "particular". */
export interface OpenBuyer {
  partyId: string;
  name: string;
  buyerType: BuyerType | null;
  hasCnpj: boolean;
  contracts: number;
  /** Orçamentos e pedidos. */
  quotes: number;
  serviceOrders: number;
  /** Contratos com cobrança parada à espera da resposta. */
  waiting?: WaitingCharge[];
}

/** A cobrança mais antiga do contrato que espera a resposta. */
export interface WaitingCharge {
  contractId: string;
  contractNumber: number;
  competence: string;
  /** O vencimento original. */
  dueDate: string;
  /** Prazo do contrato, em dias. */
  termDays: number;
  chosen: string | null;
}

/** R-R27-B6-06: com que vencimento a cobrança sai se a pessoa responder hoje. */
export type WaitingChargeView = Pick<WaitingCharge, 'contractId' | 'contractNumber' | 'competence'> & { originalDueDate: string; dueDate: string };
export type BuyerToIdentify = Pick<OpenBuyer, 'partyId' | 'name' | 'contracts' | 'quotes' | 'serviceOrders'> & { situation: BuyerSituation; waitingCharges: WaitingChargeView[] };

export interface BuyersToIdentifySource {
  timeZone(scope: FiscalScope): Promise<string>;
  /** A empresa cobra CBS e IBS nesse dia? Sem configuração fiscal, na guia única ou no MEI: não, e ninguém é perguntado. */
  asksBuyers(scope: FiscalScope, on: string): Promise<boolean>;
  /** Quem tem contrato vem antes: a cobrança dele roda sem ninguém na tela. */
  open(scope: FiscalScope): Promise<OpenBuyer[]>;
}

export interface BuyersToIdentifyView {
  startsOn: string;
  /** Hoje no fuso da empresa. */
  today: string;
  started: boolean;
  notify: boolean;
  /** A pessoa só vê os próprios registros: a lista é da empresa inteira e não vai para ela. */
  restricted: boolean;
  unanswered: number;
  publicBodies: number;
  total: number;
  limit: number;
  offset: number;
  items: BuyerToIdentify[];
}

interface Dependencies { source: BuyersToIdentifySource; gates: Pick<ReleaseGates, 'startsOn'>; clock: { now(): Date } }

/** Os que ainda têm de responder, na data em que a regra vale para eles. */
export async function unansweredBuyers(source: BuyersToIdentifySource, scope: FiscalScope, on: string): Promise<{ unanswered: OpenBuyer[]; publicBodies: OpenBuyer[] }> {
  if (!(await source.asksBuyers(scope, on))) return { unanswered: [], publicBodies: [] };
  const open = await source.open(scope);
  return { unanswered: open.filter((buyer) => needsBuyerType({ kind: 'pj', ...buyer })), publicBodies: open.filter((buyer) => buyer.buyerType !== null) };
}

export async function readBuyersToIdentify(deps: Dependencies, scope: FiscalScope, page: { limit: number; offset: number; restricted?: boolean }): Promise<BuyersToIdentifyView> {
  const today = businessDateOf(deps.clock.now(), await deps.source.timeZone(scope));
  const { startsOn, showFrom } = yearEndWindow(deps.gates.startsOn);
  const restricted = page.restricted === true;
  const { unanswered, publicBodies } = restricted ? { unanswered: [], publicBodies: [] } : await unansweredBuyers(deps.source, scope, today < startsOn ? startsOn : today);
  const all = [...unanswered.map((buyer) => ({ buyer, situation: 'sem_resposta' as const })), ...publicBodies.map((buyer) => ({ buyer, situation: 'orgao_publico' as const }))];
  return {
    startsOn, today, started: today >= startsOn, notify: today >= showFrom && all.length > 0, restricted,
    unanswered: unanswered.length, publicBodies: publicBodies.length, total: all.length, limit: page.limit, offset: page.offset,
    items: all.slice(page.offset, page.offset + page.limit).map(({ buyer: { partyId, name, contracts, quotes, serviceOrders, waiting }, situation }) => ({
      partyId, name, situation, contracts, quotes, serviceOrders,
      waitingCharges: situation === 'orgao_publico' ? [] : (waiting ?? []).map(({ contractId, contractNumber, competence, dueDate, termDays, chosen }) => ({
        contractId, contractNumber, competence, originalDueDate: dueDate, dueDate: waitedDueDate({ today, dueDate, termDays, chosen: chosen ?? undefined }),
      })),
    })),
  };
}

/** De onde sai o contribuinte: a matriz e o perfil fiscal dela no dia, como na venda. */
export interface BuyersTaxpayerReader {
  headOffice(scope: FiscalScope): Promise<{ id: string } | null>;
  profileAt(scope: FiscalScope, establishmentId: string, on: string, asOf: Date): Promise<Pick<FiscalProfileVersion, 'regime' | 'crt' | 'ibsCbsRegime'>>;
}

const ANY_PUBLIC_BUYER = { kind: 'pj', name: '', buyerType: 'municipio' } as const;
const quoteStatuses = [...SALES_EDITABLE_STATUSES.orcamento, ...SALES_EDITABLE_STATUSES.pedido];
type Row = { party_id: string; name: string; buyer_type: BuyerType | null; has_cnpj: boolean; contracts: number; quotes: number; service_orders: number; waiting: WaitingCharge[] };

export function postgresBuyersToIdentify(database: DatabaseService, taxpayer: BuyersTaxpayerReader, clock: { now(): Date }): BuyersToIdentifySource {
  return {
    timeZone: (scope) => database.withTenantScope(scope, (tx) => readCompanyTimeZone(tx, scope)),
    async asksBuyers(scope, on) {
      const head = await taxpayer.headOffice(scope);
      if (!head) return false;
      try {
        // A mesma pergunta da venda: se um órgão público seria recusado, esta empresa precisa saber quem compra.
        return buyerRefusalFor(ANY_PUBLIC_BUYER, gateTaxpayerOf(await taxpayer.profileAt(scope, head.id.toLowerCase(), on, clock.now()))) !== null;
      } catch (error) {
        if ((error as { code?: unknown } | null)?.code === 'FISCAL_PROFILE_MISSING') return false;
        throw error;
      }
    },
    async open(scope) {
      const mine = sql`tenant_id = ${scope.tenantId} AND company_id = ${scope.companyId}`;
      const { rows } = await database.withTenantScope(scope, (tx) => tx.execute(sql`
        WITH work AS (
          SELECT party_id, 'contrato' AS kind FROM public.sales_contracts WHERE ${mine} AND status IN ('ativo', 'suspenso')
          UNION ALL
          SELECT party_id, 'orcamento' FROM public.sales_documents WHERE ${mine} AND kind IN ('orcamento', 'pedido') AND status = ANY (${`{${quoteStatuses.join(',')}}`}::text[]) AND deleted_at IS NULL AND NOT is_demo
          UNION ALL
          SELECT customer_party_id, 'ordem_servico' FROM public.service_orders WHERE ${mine} AND status NOT IN ('faturada', 'cancelada')
        ), counted AS (
          SELECT party_id, (pg_catalog.count(*) FILTER (WHERE kind = 'contrato'))::int AS contracts, (pg_catalog.count(*) FILTER (WHERE kind = 'orcamento'))::int AS quotes,
                 (pg_catalog.count(*) FILTER (WHERE kind = 'ordem_servico'))::int AS service_orders
            FROM work GROUP BY party_id
        ), waiting AS (
          SELECT c.party_id, pg_catalog.jsonb_agg(pg_catalog.jsonb_build_object('contractId', c.id, 'contractNumber', c.number, 'competence', t.data->>'competence', 'dueDate', c.next_billing_date,
                 'termDays', CASE WHEN EXISTS (SELECT 1 FROM public.fin_pix_mandates AS m WHERE m.tenant_id = c.tenant_id AND m.company_id = c.company_id AND m.contract_id = c.id AND m.status = 'ativa')
                                  THEN GREATEST(c.generate_days_before, ${PIX_AUTOMATICO_MANDATE_LEAD_DAYS}::int) ELSE c.generate_days_before END,
                 'chosen', t.data->>'billingDueDate') ORDER BY c.number, c.id) AS charges
            FROM public.workspace_records AS t
            JOIN public.sales_contracts AS c ON c.tenant_id = t.tenant_id AND c.company_id = t.company_id AND c.id::text = t.data->>'contractId' AND pg_catalog.to_char(c.next_billing_date, 'YYYY-MM') = t.data->>'competence'
           WHERE t.tenant_id = ${scope.tenantId} AND t.company_id = ${scope.companyId} AND t.resource = 'tasks' AND t.data->>'type' = 'contrato_aviso' AND t.data->>'code' = ${BUYER_WAIT_CODE}
             AND t.data->>'advice' IS NOT NULL AND c.status = 'ativo'
           GROUP BY c.party_id
        )
        SELECT p.id::text AS party_id, p.name, p.buyer_type, (p.document_kind = 'cnpj' AND p.document_value IS NOT NULL) IS TRUE AS has_cnpj, c.contracts, c.quotes, c.service_orders, COALESCE(w.charges, '[]'::jsonb) AS waiting
          FROM counted AS c JOIN public.parties AS p ON p.tenant_id = ${scope.tenantId} AND p.company_id = ${scope.companyId} AND p.id = c.party_id
          LEFT JOIN waiting AS w ON w.party_id = c.party_id
         WHERE p.kind = 'pj' AND p.buyer_type IS DISTINCT FROM 'particular' AND p.deleted_at IS NULL AND p.anonymized_at IS NULL
         ORDER BY c.contracts > 0 DESC, p.name, p.id`));
      return (rows as Row[]).map((row) => ({ partyId: row.party_id, name: row.name, buyerType: row.buyer_type, hasCnpj: row.has_cnpj, contracts: row.contracts, quotes: row.quotes, serviceOrders: row.service_orders, waiting: row.waiting }));
    },
  };
}

/** App de teste e testes de rota: as linhas de cada empresa, já na ordem. */
export function inMemoryBuyersToIdentify(companies: ReadonlyArray<{ scope: FiscalScope; rows: readonly OpenBuyer[] }>, options: { timeZone?: string; taxed?: boolean } = {}): BuyersToIdentifySource {
  return {
    timeZone: async () => options.timeZone ?? DEFAULT_BUSINESS_TIME_ZONE,
    asksBuyers: async () => options.taxed ?? true,
    open: async (scope) => companies.filter((entry) => entry.scope.tenantId === scope.tenantId && entry.scope.companyId === scope.companyId).flatMap((entry) => [...entry.rows]),
  };
}
