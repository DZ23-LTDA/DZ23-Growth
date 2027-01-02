import { sql } from 'drizzle-orm';

import { businessDateOf } from '../../../../shared/src/business-date.js';
import { PPM } from '../../../../shared/src/fiscal-math.js';
import { divideRoundHalfEven } from '../../../../shared/src/rounding.js';
import { solveInclusive, solveOnTop } from '../price-composition/index.js';
import { gateTaxpayerOf, productionReleaseGates } from '../release-gates/index.js';
import { REFORM_CHARGE_SINCE, reformCharges } from '../tax-rules/index.js';

import type { PriceTaxGuide } from '../../../../shared/src/price-tax.js';
import type { DatabaseService } from '../../database/index.js';
import type { FiscalScope } from '../issuance/fiscal-document.types.js';
import type { LineTaxes, TaxPiece } from '../price-composition/index.js';
import type { GateTaxpayer, ReleaseGates } from '../release-gates/index.js';
import type { FiscalPreviewContext } from '../tax-engine/preview.service.js';
import type { TaxClock, TaxRuleResolver } from '../tax-rules/tax-rule.types.js';

/**
 * R27-C6: o que a pessoa vê antes de dizer se o preço cadastrado já tem CBS e IBS. O exemplo usa a mesma conta da venda, com as alíquotas do
 * catálogo e um ICMS de exemplo; "somar na cobrança" só fica disponível com liberação para o regime da empresa.
 */
export interface PriceTaxGuideDependencies {
  /** A matriz e o fuso dela: é ele que diz que dia é hoje para a empresa. */
  headOffice(scope: FiscalScope): Promise<{ id: string; timeZone: string } | null>;
  profileAt: FiscalPreviewContext['profileAt'];
  resolve: TaxRuleResolver['resolve'];
  /** O que já existe e não muda quando a escolha muda. */
  counts(scope: FiscalScope): Promise<PriceTaxGuide['unchanged']>;
  clock: TaxClock;
  gates?: ReleaseGates;
}

const PRICE_CENTS = 100_000;
const ICMS_PERCENT = 18;
/** Sem CBS e IBS por fora do preço: a pergunta não muda nada para eles. */
const NOTHING_CHANGES: readonly GateTaxpayer[] = ['simples_guia_unica', 'mei', 'imune_isenta'];
const NO_PROFILE = 'Cadastre o regime tributário da empresa em Configurações fiscais para o DZ23 saber se ela cobra CBS e IBS.';
const NOT_RELEASED = 'A cobrança de CBS e IBS por fora do preço ainda não está liberada no DZ23 para o regime da sua empresa. Até lá, vale o preço final.';
const NOTHING = 'Para a sua empresa nada muda: o cliente paga o preço cadastrado.';

const percentOf = (cents: number, ppm: number) => Number(divideRoundHalfEven(BigInt(cents) * BigInt(ppm), BigInt(PPM)));

function exampleOf(rates: { cbs: number; ibs_uf: number; ibs_mun: number }): PriceTaxGuide['example'] {
  const evaluate = (netCents: number): LineTaxes => {
    const baseCents = netCents - percentOf(netCents, ICMS_PERCENT * 10_000);
    const piece = (ratePpm: number): TaxPiece => ({ baseCents, ratePpm, amountCents: percentOf(baseCents, ratePpm) });
    return { cbs: piece(rates.cbs), ibs_uf: piece(rates.ibs_uf), ibs_mun: piece(rates.ibs_mun) };
  };
  const included = solveInclusive(PRICE_CENTS, evaluate, 'tributo');
  return { priceCents: PRICE_CENTS, icmsPercent: ICMS_PERCENT, includedNetCents: included.netCents, includedTaxesCents: included.payableCents - included.netCents,
    onTopPayableCents: solveOnTop(PRICE_CENTS, evaluate).payableCents };
}

export const createPriceTaxGuide = (deps: PriceTaxGuideDependencies) => async (scope: FiscalScope): Promise<PriceTaxGuide> => {
  const gates = deps.gates ?? productionReleaseGates;
  const now = deps.clock.now();
  const [head, unchanged] = await Promise.all([deps.headOffice(scope), deps.counts(scope)]);
  const closed = (reason: string, applies = true): PriceTaxGuide => ({ applies, onTop: { available: false, reason }, example: null, unchanged });
  if (!head) return closed(NO_PROFILE);
  const today = businessDateOf(now, head.timeZone);
  // Antes da cobrança, a resposta é a de quando ela começa: é para essa data que a pessoa está escolhendo.
  const factDate = reformCharges(today) ? today : REFORM_CHARGE_SINCE;
  let taxpayer: GateTaxpayer | null;
  try {
    taxpayer = gateTaxpayerOf(await deps.profileAt(scope, head.id.toLowerCase(), factDate, now));
  } catch (error) {
    if ((error as { code?: unknown }).code !== 'FISCAL_PROFILE_MISSING') throw error;
    return closed(NO_PROFILE);
  }
  if (taxpayer && NOTHING_CHANGES.includes(taxpayer)) return closed(NOTHING, false);
  const rates = await Promise.all((['cbs', 'ibs_uf', 'ibs_mun'] as const).map(async (taxKind) => {
    const found = await deps.resolve({ ...scope, establishmentId: head.id }, { taxKind, factDate, knownAt: now, match: {} });
    return found.ok ? found.rule.ratePpm : null;
  }));
  const [cbs, uf, mun] = rates;
  const available = gates.releases.some((release) => release.priceMode === 'sem' && release.taxpayer === taxpayer && release.production !== null);
  return { applies: true, onTop: available ? { available, reason: null } : { available, reason: NOT_RELEASED }, unchanged,
    example: cbs == null || uf == null || mun == null ? null : exampleOf({ cbs, ibs_uf: uf, ibs_mun: mun }) };
};

/** R27-C6: o que não muda quando a empresa troca a escolha: orçamento e pedido em aberto e contrato em vigor guardam a deles. */
export const postgresPriceTaxCounts = (database: Pick<DatabaseService, 'withTenantScope'>): PriceTaxGuideDependencies['counts'] => (scope) => database.withTenantScope(scope, async (tx) => {
  const { rows: [row] } = await tx.execute<PriceTaxGuide['unchanged'] & Record<string, unknown>>(sql`SELECT
    (SELECT count(*)::int FROM public.sales_documents WHERE tenant_id = ${scope.tenantId} AND company_id = ${scope.companyId} AND deleted_at IS NULL AND NOT is_demo AND kind IN ('orcamento', 'pedido') AND status IN ('rascunho', 'enviado', 'aprovado', 'aberto')) AS "openQuotes",
    (SELECT count(*)::int FROM public.sales_contracts WHERE tenant_id = ${scope.tenantId} AND company_id = ${scope.companyId} AND deleted_at IS NULL AND status IN ('rascunho', 'ativo', 'suspenso')) AS contracts,
    (SELECT count(*)::int FROM public.price_lists WHERE tenant_id = ${scope.tenantId} AND company_id = ${scope.companyId} AND deleted_at IS NULL AND price_tax_mode IS NOT NULL) AS "priceLists"`);
  return row!;
});
