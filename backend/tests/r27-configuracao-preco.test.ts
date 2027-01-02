import { randomUUID } from 'node:crypto';

import { describe, expect, it } from 'vitest';

import { createIcmsBaseGuide } from '../api/src/fiscal/readiness/icms-base-guide.js';
import { createPriceTaxGuide } from '../api/src/fiscal/readiness/price-tax-guide.js';
import { createReleaseGates, productionReleaseGates } from '../api/src/fiscal/release-gates/index.js';
import { syntheticProof } from './helpers/r27-prova.js';
import { REFORM_CHARGE_SINCE } from '../api/src/fiscal/tax-rules/index.js';
import { inMemoryPricingApiBackend } from '../api/src/pricing/in-memory-pricing-api.backend.js';
import { PricingApiService } from '../api/src/pricing/pricing-api.service.js';
import { salesSettingsBodySchema } from '../api/src/routes/pricing/pricing.schemas.js';
import { catalogRepository, resolverOf } from './helpers/fiscal-cenarios.js';

import type { PriceTaxGuide } from '../shared/src/price-tax.js';

/* R27-C6: a pergunta "o preço que você cadastra já tem CBS e IBS?". Quem responde os números e diz se dá para mudar é o servidor. Dados SINTETICOS. */
const scope = { tenantId: 'tenant-SINTETICO-c6', companyId: 'empresa-SINTETICO-c6' };
const PERFIS: Record<string, { regime: string; crt: number; ibsCbsRegime: string }> = {
  lucro_presumido: { regime: 'lucro_presumido', crt: 3, ibsCbsRegime: 'regular' }, lucro_real: { regime: 'lucro_real', crt: 3, ibsCbsRegime: 'regular' },
  simples: { regime: 'simples_nacional', crt: 1, ibsCbsRegime: 'simples' }, mei: { regime: 'mei', crt: 4, ibsCbsRegime: 'simples' },
};
// As alíquotas são as do catálogo oficial carregado no teste, não números do teste.
const oficiais = resolverOf(catalogRepository(), '2027-01-31T00:00:00.000Z');
const PROVA = syntheticProof();
const comLinha = (prova: { producao?: unknown }) => createReleaseGates({ formato: 'dz23-liberacao-fiscal/1', observacao: 'SINTETICO', vigoraDesde: '2027-01-01', modelos: ['nfe'], liberacoesOperacaoAnterior: [],
  liberacoes: [{ contribuinte: 'lucro_presumido', modelo: 'nfe', modoPreco: 'sem', finalidades: ['normal'], emissores: ['open_notas_br'], evidencia: 'SINTETICO de teste', liberadoEm: '2027-01-12', ...prova }] }, '2027-01-15', [PROVA.retorno]);
const aberta = comLinha({ producao: PROVA.producao });
const guia = (regime: string, over: { gates?: typeof aberta; semPerfil?: boolean; semRegra?: boolean } = {}) => createPriceTaxGuide({
  headOffice: async () => ({ id: randomUUID(), timeZone: 'America/Sao_Paulo' }), profileAt: async () => { if (over.semPerfil) throw Object.assign(new Error('sem perfil'), { statusCode: 422, code: 'FISCAL_PROFILE_MISSING' }); return PERFIS[regime] as never; },
  resolve: (at, query) => (over.semRegra ? Promise.resolve({ ok: false as const, code: 'TAX_RULE_NOT_FOUND' as never, taxKind: query.taxKind, missing: 'regra' }) : oficiais.resolve(at, query)),
  counts: async () => ({ openQuotes: 3, contracts: 2, priceLists: 0 }), gates: over.gates ?? productionReleaseGates, clock: { now: () => new Date('2026-12-26T15:00:00.000Z') } });

describe('R27-C6: guia do preço com ou sem imposto', () => {
  it('o exemplo é o das vendas V01 e V02: 920,72 + 79,28 = 1.000,00 dentro; 1.086,10 por fora', async () => {
    expect((await guia('lucro_presumido')(scope)).example).toEqual({ priceCents: 100_000, icmsPercent: 18, includedTaxesCents: 7_928, includedNetCents: 92_072, onTopPayableCents: 108_610 });
  });

  it('sem liberação, "não, somar" fica fechado e diz por quê; com ela, abre', async () => {
    const fechado = await guia('lucro_presumido')(scope);
    expect(fechado).toMatchObject({ applies: true, onTop: { available: false, reason: expect.stringMatching(/ainda não/u) }, unchanged: { openQuotes: 3, contracts: 2, priceLists: 0 } });
    expect((await guia('lucro_presumido', { gates: aberta })(scope)).onTop).toEqual({ available: true, reason: null });
    expect((await guia('lucro_real', { gates: aberta })(scope)).onTop.available).toBe(false);
    expect((await guia('lucro_presumido', { gates: comLinha({}) })(scope)).onTop.available, 'linha só de homologação não muda o preço da loja').toBe(false);
  });

  it('Simples na guia única e MEI: nada muda e não há o que escolher', async () => {
    for (const regime of ['simples', 'mei']) expect(await guia(regime, { gates: aberta })(scope), regime).toMatchObject({ applies: false, onTop: { available: false }, example: null });
  });

  it('sem regime cadastrado ou sem alíquota: não inventa número e diz o que falta', async () => {
    expect(await guia('x', { semPerfil: true })(scope)).toMatchObject({ applies: true, onTop: { available: false, reason: expect.stringMatching(/regime tributário/u) } });
    expect((await guia('lucro_presumido', { semRegra: true })(scope)).example).toBeNull();
  });
});

const ateMarco = resolverOf(catalogRepository(), '2027-03-31T00:00:00.000Z');
// O dia é o da empresa: 01h00 de 11/03 em UTC ainda é 10/03 em São Paulo, e 03h30 já é 11/03 lá, mas não em Manaus nem em Rio Branco.
const SAO_PAULO = 'America/Sao_Paulo';
it.each([
  ['2026-12-26T15:00:00Z', SAO_PAULO, REFORM_CHARGE_SINCE], ['2027-01-04T15:00:00Z', SAO_PAULO, REFORM_CHARGE_SINCE], ['2027-02-28T15:00:00Z', SAO_PAULO, REFORM_CHARGE_SINCE],
  ['2027-03-11T01:00:00Z', SAO_PAULO, '2027-03-10'], ['2027-03-11T03:30:00Z', SAO_PAULO, '2027-03-11'], ['2027-03-11T03:30:00Z', 'America/Manaus', '2027-03-10'],
  ['2027-03-11T04:30:00Z', 'America/Rio_Branco', '2027-03-10'], ['2027-03-11T02:30:00Z', 'America/Noronha', '2027-03-11'],
])('em %s, na empresa com fuso %s, as duas guias respondem por %s', async (agora, timeZone, esperado) => {
  const datas = new Set<string>();
  const comum = { headOffice: async () => ({ id: randomUUID(), timeZone }), clock: { now: () => new Date(agora) },
    profileAt: async (_scope: unknown, _id: string, factDate: string) => { datas.add(factDate); return PERFIS['lucro_presumido'] as never; },
    resolve: ((at, query) => { datas.add(query.factDate); return ateMarco.resolve(at, query); }) as typeof ateMarco.resolve };
  const icms = await createIcmsBaseGuide({ ...comum, companyStates: async () => ['SP'] })(scope);
  const preco = await createPriceTaxGuide({ ...comum, counts: async () => ({ openQuotes: 0, contracts: 0, priceLists: 0 }) })(scope);
  expect([...datas]).toEqual([esperado]);
  expect([icms.startsOn, icms.applies, icms.example === null, preco.example?.onTopPayableCents]).toEqual([REFORM_CHARGE_SINCE, true, false, 108_610]);
});

describe('R27-C6: gravar a escolha', () => {
  const servico = (onTop?: PriceTaxGuide['onTop']) => {
    const events: Array<{ after?: unknown }> = [];
    const service = new PricingApiService(inMemoryPricingApiBackend(), onTop ? { priceTaxGuide: async () => ({ applies: true, onTop, example: null, unchanged: { openQuotes: 0, contracts: 0, priceLists: 0 } }) } : {});
    return { service, events, context: { scope, actorId: 'dono-1', audit: async (event: { after?: unknown }) => { events.push(event); } } as never };
  };

  it('a regra aberta a quem vende só fala do modo quando o preço é cadastrado sem CBS e IBS', async () => {
    const { service, context } = servico({ available: true, reason: null });
    expect(await service.getSalesRules(scope)).not.toHaveProperty('priceTaxMode');
    await service.updateSettings(context, { priceTaxMode: 'sem' });
    expect(await service.getSalesRules(scope)).toMatchObject({ priceTaxMode: 'sem' });
  });

  it('a leitura diz as duas escolhas, com o padrão de hoje', async () => {
    expect(await servico().service.getSettings(scope)).toMatchObject({ priceTaxMode: 'inclui', commissionTaxBase: 'combinado' });
  });

  it('"sem imposto" só grava quando está liberado; fechado, sem guia ou fora da regra → 409 e nada muda', async () => {
    for (const { service, context, events } of [servico(), servico({ available: false, reason: 'Ainda não.' })]) {
      await expect(service.updateSettings(context, { priceTaxMode: 'sem', maxDiscountBp: 100 })).rejects.toMatchObject({ statusCode: 409, code: 'SALES_PRICE_MODE_LOCKED' });
      expect(await service.getSettings(scope)).toMatchObject({ priceTaxMode: 'inclui', maxDiscountBp: 10_000 });
      expect(events).toEqual([]);
    }
    const livre = servico({ available: true, reason: null });
    expect(await livre.service.updateSettings(livre.context, { priceTaxMode: 'sem' })).toMatchObject({ priceTaxMode: 'sem' });
    expect(livre.events).toMatchObject([{ after: { priceTaxMode: 'sem' } }]);
    // Voltar ao preço final nunca é travado, e gravar outra coisa com "sem" já escolhido também não.
    const depois = new PricingApiService((livre.service as unknown as { backend: never }).backend);
    expect(await depois.updateSettings(livre.context, { priceTaxMode: 'sem', maxDiscountBp: 500 })).toMatchObject({ priceTaxMode: 'sem', maxDiscountBp: 500 });
    expect(await depois.updateSettings(livre.context, { priceTaxMode: 'inclui' })).toMatchObject({ priceTaxMode: 'inclui' });
  });

  it('a base da comissão grava sem depender da trava; valor desconhecido é recusado no formato', async () => {
    const { service, context } = servico();
    expect(await service.updateSettings(context, { commissionTaxBase: 'sem_cbs_ibs' })).toMatchObject({ commissionTaxBase: 'sem_cbs_ibs' });
    expect(salesSettingsBodySchema.safeParse({ priceTaxMode: 'sem', commissionTaxBase: 'combinado' }).success).toBe(true);
    for (const body of [{ priceTaxMode: 'com' }, { commissionTaxBase: 'liquido' }]) expect(salesSettingsBodySchema.safeParse(body).success).toBe(false);
  });
});
