import { sql } from 'drizzle-orm';

import { icmsBaseExample } from '../price-composition/icms-base-example.js';
import { gateTaxpayerOf, productionReleaseGates } from '../release-gates/index.js';

import type { IcmsBaseContext } from '../../../../shared/src/icms-base-choice.js';
import type { DatabaseService } from '../../database/index.js';
import type { FiscalScope } from '../issuance/fiscal-document.types.js';
import type { ReleaseGates } from '../release-gates/index.js';
import type { FiscalPreviewContext } from '../tax-engine/preview.service.js';
import type { TaxClock, TaxRuleResolver } from '../tax-rules/tax-rule.types.js';

/** PEND-257: o que a tela mostra antes de a empresa escolher se a CBS e o IBS entram na base do ICMS de um estado. */
export interface IcmsBaseGuideDependencies {
  headOffice(scope: FiscalScope): Promise<{ id: string } | null>;
  profileAt: FiscalPreviewContext['profileAt'];
  resolve: TaxRuleResolver['resolve'];
  /** Estados dos estabelecimentos ativos. */
  companyStates(scope: FiscalScope): Promise<string[]>;
  clock: TaxClock;
  gates?: ReleaseGates;
}

const NOT_NEEDED: readonly unknown[] = ['simples_guia_unica', 'mei', 'imune_isenta'];

export const createIcmsBaseGuide = (deps: IcmsBaseGuideDependencies) => async (scope: FiscalScope): Promise<IcmsBaseContext> => {
  const gates = deps.gates ?? productionReleaseGates;
  const now = deps.clock.now();
  const today = now.toISOString().slice(0, 10);
  // Antes da virada, a resposta é a de quando ela começa: é para essa data que a pessoa está escolhendo.
  const factDate = today < gates.startsOn ? gates.startsOn : today;
  const [head, companyStates] = await Promise.all([deps.headOffice(scope), deps.companyStates(scope)]);
  if (!head) return { startsOn: gates.startsOn, applies: true, companyStates, example: null };
  let applies = true;
  try {
    applies = !NOT_NEEDED.includes(gateTaxpayerOf(await deps.profileAt(scope, head.id.toLowerCase(), factDate, now)));
  } catch (error) {
    if ((error as { code?: unknown }).code !== 'FISCAL_PROFILE_MISSING') throw error;
  }
  const [cbs, uf, mun] = await Promise.all((['cbs', 'ibs_uf', 'ibs_mun'] as const).map(async (taxKind) => {
    const found = await deps.resolve({ ...scope, establishmentId: head.id }, { taxKind, factDate, knownAt: now, match: {} });
    return found.ok ? found.rule.ratePpm : null;
  }));
  return { startsOn: gates.startsOn, applies, companyStates, example: cbs == null || uf == null || mun == null ? null : icmsBaseExample({ cbs, ibs_uf: uf, ibs_mun: mun }) };
};

export const postgresCompanyStates = (database: Pick<DatabaseService, 'withTenantScope'>): IcmsBaseGuideDependencies['companyStates'] => (scope) => database.withTenantScope(scope, async (tx) => {
  const { rows } = await tx.execute<{ uf: string }>(sql`SELECT DISTINCT uf FROM public.company_establishments
    WHERE tenant_id = ${scope.tenantId} AND company_id = ${scope.companyId} AND active AND uf IS NOT NULL ORDER BY uf`);
  return rows.map((row) => row.uf);
});
