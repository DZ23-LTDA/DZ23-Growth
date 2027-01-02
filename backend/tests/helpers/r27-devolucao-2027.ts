import {
  FiscalComplementaryService,
  FiscalReturnService,
  emittedReturnOriginals,
  returnFinanceEffects,
  withFiscalReturns,
} from '../../api/src/fiscal/events/returns/index.js';
import { FiscalIssuanceService, createTaxFiscalDocumentComposer } from '../../api/src/fiscal/issuance/index.js';
import { withOriginDrafts } from '../../api/src/fiscal/origins/index.js';
import { FiscalPreviewService } from '../../api/src/fiscal/tax-engine/preview.service.js';
import { MATRIZ, catalogEntry, catalogRepository, officialCodeLookup, profileFor, recordScenarioRules, resolverOf } from './fiscal-cenarios.js';
import { fakeQuota } from './fiscal-issuance-fakes.js';
import { fiscalReturnHarness } from './fiscal-return-harness.js';

import type { HeldReturnEffectsPort } from '../../api/src/fiscal/events/returns/index.js';
import type { FiscalScope } from '../../api/src/fiscal/issuance/index.js';
import type { FiscalEnvironment } from '../../api/src/fiscal/providers/index.js';

/* ------------------------------------------------------------------------------------------------
 * Catálogo de 2027 em memória: o que a B1 vai carregar. Carregar não pode abrir nada.
 * ---------------------------------------------------------------------------------------------- */

export function rules2027(scope: FiscalScope, options: { cbs?: boolean } = {}) {
  const repository = catalogRepository();
  const at = new Date('2026-12-15T00:00:00.000Z');
  recordScenarioRules(repository, [
    { id: 'empresa.icms.interna.sp.SINTETICO', sintetico: true, taxKind: 'icms', match: { ufOrigin: 'SP', ufDestination: 'SP' }, ratePpm: 180000 },
    // R27-B1: o catálogo já traz o fim do PIS e da COFINS; em São Paulo a base do ICMS depende da regra do contador.
    { id: 'empresa.icms.base-com-cbs-ibs.SINTETICO', sintetico: true, taxKind: 'icms', ratePpm: null, match: { operationId: 'base-do-icms:cbs-ibs', ufOrigin: 'SP' }, etiquetas: ['efeito:cbs-ibs-fora-da-base-do-icms'],
      motivo: 'Escolha SINTETICO: orientação do contador para o estado' },
  ], scope);
  const official = (id: string, ratePpm: number | null, status: 'oficial' | 'pendente_fonte' = 'oficial') => {
    const { id: _id, documentFile: _file, ...entry } = catalogEntry(id);
    repository.record(id, {
      ...entry, ratePpm,
      source: { act: 'Resolução do Senado Federal nº 61, de 10 de dezembro de 2026 (SINTETICO de teste)', url: 'https://legis.senado.leg.br/norma/61', article: 'art. 1º',
        publishedOn: '2026-12-11', capturedOn: '2026-12-15', documentSha256: 'a'.repeat(64), status, validatedBy: null },
    }, at);
  };
  // Desde a B1 o catálogo já traz a CBS: "sem ela" é a mesma regra de volta a pendente de fonte.
  if (options.cbs === false) {
    official('nacional.cbs.referencia-2027', null, 'pendente_fonte');
    return repository;
  }
  official('nacional.cbs.referencia-2027', 104_000);
  for (const tax of ['cbs', 'ibs-uf', 'ibs-mun']) official(`nacional.${tax}.desde-2027.simples-nacional`, null);
  return repository;
}

/**
 * Empresa do Simples com uma venda de 2026 faturada, pedindo devolução e complementar em 2027. `environment('producao')`: a empresa passa a
 * emitir em produção (a devolução fica travada); `at(dia)`: muda o relógio. `effects`: o financeiro da devolução; padrão, o que só anota.
 */
export async function returns2027(scope: FiscalScope, options: { originalFactDate?: string; now?: string; effects?: HeldReturnEffectsPort<unknown>;
  /** Padrão: 5 mesas de R$ 1.000,00. */
  sale?: { quantity: string; unitPriceCents: number } } = {}) {
  let now = options.now ?? '2027-01-15T12:00:00.000Z';
  const h = await fiscalReturnHarness(scope);
  const effects = options.effects ?? h.finance;
  h.context.state.profiles.set(MATRIZ, profileFor(MATRIZ, { regime: 'simples_nacional', crt: '1', pisCofinsRegime: 'simples', ibsCbsRegime: 'simples' }));
  for (const [id, rule] of h.context.state.operations) {
    if (rule.documentType === 'nfe') h.context.state.operations.set(id, { ...rule, icms: { ...rule.icms, cst: null, csosn: '102' }, pisCofins: { cst: '49' } });
  }
  const invoiced = await h.invoicedSale(options.sale ? [{ itemId: h.mesa.id, ...options.sale }] : undefined);
  const clock = { now: () => new Date(now) };
  const rules = rules2027(scope);
  // Lido a cada consulta: `at` muda o dia do relógio e o das regras juntos.
  const resolver: ReturnType<typeof resolverOf> = { resolve: (...args) => resolverOf(rules, now).resolve(...args) };
  const preview = new FiscalPreviewService({ context: h.context, resolver, codes: () => officialCodeLookup(), clock });
  const routing = withFiscalReturns({ origins: h.origins, composer: withOriginDrafts(createTaxFiscalDocumentComposer(preview), h.drafts) }, h.returnsBackend, h.drafts);
  const issuance = new FiscalIssuanceService({ backend: h.fiscal, origins: routing.origins, composer: routing.composer, calculations: h.calculationSink, providers: h.providers,
    quota: fakeQuota(), clock, returnEffects: returnFinanceEffects(effects, h.returnsBackend.requests) });
  const originals = emittedReturnOriginals({ documents: h.fiscal, origins: h.origins, drafts: h.drafts, calculations: h.calculationSink });
  const dated = options.originalFactDate === undefined ? originals : {
    ...originals, load: async (...args: Parameters<typeof originals.load>) => {
      const loaded = await originals.load(...args);
      return { ...loaded, original: { ...loaded.original, factDate: options.originalFactDate! } };
    },
  };
  const deps = { backend: h.returnsBackend, documents: h.fiscal, originals: dated, drafts: h.drafts, preview, issuance, providers: h.providers, clock, effects };
  const forIssue = h.providers.forIssue.bind(h.providers);
  let environment: FiscalEnvironment | null = null;
  h.providers.forIssue = async (...args: Parameters<typeof forIssue>) => ({ ...await forIssue(...args), ...(environment ? { environment } : {}) });
  return { h, invoiced, effects, environment: (value: FiscalEnvironment | null) => { environment = value; }, at: (day: string) => { now = `${day}T12:00:00.000Z`; }, returns: new FiscalReturnService(deps),
    withoutEffects: () => { const { effects: _effects, ...rest } = deps; return new FiscalReturnService(rest); }, complementary: new FiscalComplementaryService(deps) };
}
