import { describe, expect, it } from 'vitest';

import {
  FiscalIssuanceError,
  FiscalIssuanceService,
  createTaxFiscalDocumentComposer,
  inMemoryFiscalIssuanceBackend,
} from '../api/src/fiscal/issuance/index.js';
import { buildTaxCalculationSnapshot, InMemoryTaxCalculationRepository } from '../api/src/fiscal/tax-engine/index.js';
import {
  FiscalPreviewError,
  FiscalPreviewService,
  pendingWarnings,
  unsupportedCombinationGaps,
} from '../api/src/fiscal/tax-engine/preview.service.js';
import { FakeFiscalProvider, authorizedOutcome, fakeQuota, fakeResolver } from './helpers/fiscal-issuance-fakes.js';
import {
  catalogRepository,
  COMPANY,
  fakePreviewContext,
  FILIAL,
  MATRIZ,
  officialCodeLookup,
  OPERATION_ID,
  operationFor,
  recordScenarioRules,
  resolverOf,
  TENANT,
} from './helpers/fiscal-cenarios.js';

import type { FiscalActorContext } from '../api/src/fiscal/issuance/index.js';
import type { FiscalCalculationDraft, FiscalPreviewRequest } from '../api/src/fiscal/tax-engine/preview.service.js';
import type { InMemoryTaxRuleRepository } from '../api/src/fiscal/tax-rules/index.js';
import type { ScenarioRule } from './helpers/fiscal-cenarios.js';

/*
 * F4-C5: serviço da prévia de impostos e o compositor do documento (a porta que a D4 deixou). Sem banco, sem rede:
 * catálogo nacional + reforma reais, tabelas oficiais de códigos, contexto (estabelecimento, perfil, regra de operação)
 * em memória, regra interna de ICMS SINTETICO. A conta é a do cenário 3 (`fixtures/fiscal-cenarios/03-*`).
 */
const SCOPE = { tenantId: TENANT, companyId: COMPANY };
const ICMS_SP: ScenarioRule = { id: 'empresa.icms.interna.sp.SINTETICO', sintetico: true, taxKind: 'icms', match: { ufOrigin: 'SP', ufDestination: 'SP' }, ratePpm: 180000 };

const draft = (overrides: Partial<FiscalCalculationDraft> = {}): FiscalCalculationDraft => ({
  operationRuleId: OPERATION_ID,
  recipient: { kind: 'pj', uf: 'SP', cityIbge: '3550308', icmsTaxpayer: '1', finalConsumer: false },
  header: { freightCents: 0, insuranceCents: 0, otherCents: 0, discountCents: 0 },
  items: [{ itemId: 'mesa', description: 'Mesa de madeira SINTETICO', ncm: '94036000', cest: null, origin: 0, nbs: null, lc116: null, cclasstrib: null,
    indOp: null, quantity: '1', unitCents: 100000, discountCents: 0, selectiveTaxTrigger: false }],
  ...overrides,
});

const request = (overrides: Partial<FiscalPreviewRequest> = {}): FiscalPreviewRequest => ({
  establishmentId: MATRIZ, model: 'nfe', purpose: 'normal', factDate: '2026-12-10', draft: draft(), ...overrides,
});

function setup(options: { rules?: boolean; clock?: string } = {}) {
  const repository: InMemoryTaxRuleRepository = catalogRepository();
  if (options.rules !== false) recordScenarioRules(repository, [ICMS_SP]);
  let now = new Date(options.clock ?? '2026-12-20T12:00:00.000Z');
  const clock = { now: () => new Date(now.getTime()) };
  const context = fakePreviewContext();
  const service = new FiscalPreviewService({ context, resolver: resolverOf(repository, '2026-12-31T23:00:00.000Z'), codes: () => officialCodeLookup(), clock });
  return { repository, context, service, clock, advance: (iso: string) => { now = new Date(iso); } };
}

async function failure(promise: Promise<unknown>): Promise<Error & { code?: string; statusCode?: number; details?: Record<string, unknown> }> {
  try {
    await promise;
  } catch (error) {
    return error as Error;
  }
  throw new Error('era para falhar');
}

describe('F4-C5: prévia de impostos', () => {
  it('calcula a venda e diz, por item, qual regra decidiu e a fonte dela', async () => {
    const { service } = setup();
    const preview = await service.preview(SCOPE, request());
    expect(preview.previewHash).toMatch(/^[0-9a-f]{64}$/u);
    expect(preview.result.totals.icms.amountCents).toBe(18000);
    const lines = preview.items[0]!.taxes;
    const pis = lines.find((line) => line.taxKind === 'pis')!;
    expect(pis).toMatchObject({ amountCents: 650, rule: 'nacional.pis.cumulativo.lucro-presumido@v1',
      source: { kind: 'catalogo', status: 'oficial', url: 'https://www.planalto.gov.br/ccivil_03/leis/l9715.htm' } });
    expect(pis.source.label).toContain('Lei nº 9.715');
    expect(pis.source.documentSha256).toMatch(/^[0-9a-f]{64}$/u);
    const icms = lines.find((line) => line.taxKind === 'icms')!;
    expect(icms.source).toMatchObject({ kind: 'empresa', status: 'configurada_empresa', validatedBy: 'contador-SINTETICO' });
    const cbs = lines.find((line) => line.taxKind === 'cbs')!;
    expect(cbs).toMatchObject({ informative: true, source: { kind: 'catalogo', status: 'oficial' } });
    expect(cbs.source.label).toContain('Lei Complementar nº 214');
    expect(preview.rules.every((rule) => rule.source.kind !== 'desconhecida')).toBe(true);
    expect(preview.warnings.join(' ')).toContain('PEND-65');
  });

  it('regra de operação e TIPI também aparecem como fonte', async () => {
    const { service, context } = setup();
    context.state.operations.set(OPERATION_ID, operationFor({ name: 'Venda de produção própria SINTETICO', cfopInternal: '5101', ipi: { cst: '50', useTipi: true },
      icms: { cst: '00', ratePpm: 180000 }, ibsCbs: { cstIbsCbs: '000', cclasstrib: '000001' } }));
    const preview = await service.preview(SCOPE, request());
    const lines = preview.items[0]!.taxes;
    expect(lines.find((line) => line.taxKind === 'ipi')!.source).toMatchObject({ kind: 'tabela_oficial' });
    expect(lines.find((line) => line.taxKind === 'ipi')!.source.label).toContain('TIPI');
    expect(lines.find((line) => line.taxKind === 'icms')!.source).toMatchObject({ kind: 'regra_operacao', validatedBy: 'contador-SINTETICO' });
  });

  it('mesmo previewHash para a mesma entrada, mesmo com outro knownAt; muda se a regra for corrigida', async () => {
    const env = setup();
    const first = await env.service.preview(SCOPE, request());
    env.advance('2026-12-21T09:00:00.000Z');
    const second = await env.service.preview(SCOPE, request());
    expect(second.knownAt).not.toBe(first.knownAt);
    expect(second.previewHash).toBe(first.previewHash);
    expect((await env.service.preview(SCOPE, request({ draft: draft({ items: [{ ...draft().items[0]!, unitCents: 100001 }] }) }))).previewHash)
      .not.toBe(first.previewHash);
    // Correção da regra (versão 2, gravada depois): a prévia nova tem outro hash; com o knownAt antigo, o mesmo.
    env.repository.record('empresa.icms.interna.sp.SINTETICO', { ...ICMS_SP, scope: { kind: 'empresa', companyId: COMPANY }, cst: null, csosn: null, cstIbsCbs: null,
      mvaPpm: null, baseReductionPpm: 0, validFrom: '2026-01-01', validTo: null, ratePpm: 190000,
      source: { act: 'Configuração SINTETICO da empresa de teste (não é lei)', url: '', article: null, publishedOn: null, capturedOn: '2026-12-01',
        documentSha256: '', status: 'configurada_empresa', validatedBy: 'contador-SINTETICO' }, scenarios: [] },
    new Date('2026-12-21T10:00:00.000Z'), { tenantId: TENANT, companyId: COMPANY });
    env.advance('2026-12-21T11:00:00.000Z');
    const corrected = await env.service.preview(SCOPE, request());
    expect(corrected.result.totals.icms.amountCents).toBe(19000);
    expect(corrected.previewHash).not.toBe(first.previewHash);
    const replay = await env.service.preview(SCOPE, request(), { knownAt: new Date(first.knownAt) });
    expect(replay.previewHash).toBe(first.previewHash);
  });

  it('recusa com a lista do que falta, por item (422 TAX_CALCULATION_GAPS)', async () => {
    const { service } = setup({ rules: false });
    const error = await failure(service.preview(SCOPE, request()));
    expect(error).toBeInstanceOf(FiscalPreviewError);
    expect(error).toMatchObject({ code: 'TAX_CALCULATION_GAPS', statusCode: 422 });
    const details = error.details as { gaps: Array<{ code: string; itemId: string; taxKind: string; message: string }>; items: Array<{ itemId: string; missing: string[] }> };
    // Só há a regra NACIONAL (interestadual): ela não vale para a operação interna e o motor diz o que cadastrar.
    expect(details.gaps).toEqual([expect.objectContaining({ code: 'TAX_RULE_NOT_APPLICABLE', itemId: 'mesa', taxKind: 'icms' })]);
    expect(details.gaps[0]!.message).toContain('Cadastre a alíquota interna de ICMS de SP');
    expect(details.items).toEqual([{ itemId: 'mesa', missing: [details.gaps[0]!.message] }]);
  });

  it('estabelecimento de outra empresa, incompleto ou modelo sem motor: recusa clara', async () => {
    const env = setup();
    expect(await failure(env.service.preview({ ...SCOPE, companyId: 'company-SINTETICO-B' }, request()))).toMatchObject({ code: 'FISCAL_ESTABLISHMENT_NOT_FOUND', statusCode: 404 });
    env.context.state.establishments.set(FILIAL, { id: FILIAL, uf: null, cityIbge: null, active: true, companyId: COMPANY });
    const incomplete = await failure(env.service.preview(SCOPE, request({ establishmentId: FILIAL })));
    expect(incomplete).toMatchObject({ code: 'TAX_CALCULATION_GAPS' });
    expect(JSON.stringify(incomplete.details)).toContain('UF e o município');
    expect(await failure(env.service.preview(SCOPE, request({ model: 'cte' as unknown as FiscalPreviewRequest['model'] })))).toMatchObject({ code: 'FISCAL_PREVIEW_MODEL_WITHOUT_ENGINE', statusCode: 409 });
    expect(await failure(env.service.preview(SCOPE, request({ draft: { ...draft(), items: [] } })))).toMatchObject({ code: 'TAX_CALCULATION_INPUT_INVALID', statusCode: 400 });
  });

  it('PEND-67: IS com valor junto de ICMS cobrado recusa; PEND-65 e regra sem validação viram aviso', () => {
    const base = { cst: null, baseCents: 1000, ratePpm: 1, ruleId: 'regra-SINTETICO', ruleVersion: 1, withheld: false };
    const gaps = unsupportedCombinationGaps({ items: [{ itemId: 'x', cfop: '5102', grossCents: 1000, allocated: { freightCents: 0, insuranceCents: 0, otherCents: 0, discountCents: 0 },
      warnings: [], taxes: [{ ...base, taxKind: 'icms', amountCents: 180, informative: false }, { ...base, taxKind: 'is', amountCents: 10, informative: false }] }] });
    expect(gaps).toEqual([expect.objectContaining({ code: 'TAX_CALCULATION_UNSUPPORTED', taxKind: 'is', itemId: 'x' })]);
    expect(gaps[0]!.message).toContain('PEND-67');
    expect(unsupportedCombinationGaps({ items: [{ itemId: 'x', cfop: '5102', grossCents: 1000, allocated: { freightCents: 0, insuranceCents: 0, otherCents: 0, discountCents: 0 },
      warnings: [], taxes: [{ ...base, taxKind: 'icms', amountCents: 180, informative: false }, { ...base, taxKind: 'is', amountCents: 0, informative: false }] }] })).toEqual([]);
    const warnings = pendingWarnings({ items: [] }, [{ source: { kind: 'empresa', status: 'configurada_empresa', act: 'Regra X SINTETICO', article: null, url: null,
      documentSha256: null, validatedBy: null, label: 'Regra X SINTETICO' } }]);
    expect(warnings.join(' ')).toContain('PEND-31');
  });
});

describe('F4-C5: compositor do documento (porta da D4)', () => {
  const origin = (fiscal: unknown) => ({
    kind: 'manual' as const, id: '22222222-2222-4222-8222-222222222222', ownerUserId: 'financeiro-1', factDate: '2026-12-10', recipientPartyId: null,
    referencedDocumentId: null, payload: { items: [], notes: null, ...(fiscal === undefined ? {} : { fiscal }) },
  });

  it('compõe com o mesmo previewHash da prévia, snapshot válido e corpo do provedor em centavos e ppm', async () => {
    const { service } = setup({ clock: '2026-12-20T14:00:00.000Z' });
    const composer = createTaxFiscalDocumentComposer(service);
    const preview = await service.preview(SCOPE, request());
    const composition = await composer.compose(null, { scope: SCOPE, actorId: 'financeiro-1', origin: origin(draft()), type: 'nfe', purpose: 'normal',
      establishmentId: MATRIZ, knownAt: new Date('2026-12-20T13:00:00.000Z') });
    expect(composition.previewHash).toBe(preview.previewHash);
    expect(composition.totals).toEqual({ documentCents: 100000, withheldCents: 0, expectedNetCents: 100000 });
    expect(composition.cityIbge).toBe('3550308');
    const snapshot = buildTaxCalculationSnapshot(composition.calculation);
    expect(snapshot.totalCents).toBe(18000 + 650 + 3000 + 705 + 78);
    expect(snapshot.factDate).toBe('2026-12-10');
    const document = composition.document as { formato: string; itens: Array<{ impostos: Array<{ tipo: string; valorCents: number; aliquotaPpm: number }> }> };
    expect(document.formato).toBe('dz23-documento-fiscal/1');
    expect(document.itens[0]!.impostos.find((tax) => tax.tipo === 'icms')).toMatchObject({ valorCents: 18000, aliquotaPpm: 180000 });
    expect(JSON.stringify(document)).not.toMatch(/\d+\.\d+/u);
  });

  it('sem os dados fiscais na origem: 422 com o que falta; modelo sem motor: 409 FISCAL_ENGINE_NOT_READY', async () => {
    const composer = createTaxFiscalDocumentComposer(setup({ clock: '2026-12-20T14:00:00.000Z' }).service);
    const base = { scope: SCOPE, actorId: 'financeiro-1', purpose: 'normal' as const, establishmentId: MATRIZ, knownAt: new Date('2026-12-20T13:00:00.000Z') };
    expect(await failure(composer.compose(null, { ...base, origin: origin(undefined), type: 'nfe' })))
      .toMatchObject({ code: 'FISCAL_CALCULATION_DRAFT_MISSING', statusCode: 422 });
    const cte = await failure(composer.compose(null, { ...base, origin: origin(draft()), type: 'cte' }));
    expect(cte).toBeInstanceOf(FiscalIssuanceError);
    expect(cte).toMatchObject({ code: 'FISCAL_ENGINE_NOT_READY', statusCode: 409 });
  });

  it('emissão manual com o compositor real: prévia → emitir → nota com os totais do cálculo; venda mudada → 409 FISCAL_PREVIEW_STALE', async () => {
    const { service } = setup({ clock: '2026-12-20T14:00:00.000Z' });
    const provider = new FakeFiscalProvider();
    provider.issueScript = (_reference, type) => authorizedOutcome(type);
    const issuance = new FiscalIssuanceService({
      backend: inMemoryFiscalIssuanceBackend(), composer: createTaxFiscalDocumentComposer(service), calculations: new InMemoryTaxCalculationRepository(),
      providers: fakeResolver(provider, 'simulacao'), quota: fakeQuota(), clock: { now: () => new Date('2026-12-20T13:00:00.000Z') },
    });
    const actor: FiscalActorContext = { ...SCOPE, actorId: 'financeiro-1', actorKind: 'pessoa', ownOnly: false, audit: async () => {} };
    const preview = await service.preview(SCOPE, request());
    const manual = { factDate: '2026-12-10', recipientPartyId: null, items: [{ itemId: 'mesa', description: 'Mesa SINTETICO', quantity: '1', unitPriceCents: 100000, productId: null }],
      fiscal: draft() };
    const issued = await issuance.issue(actor, { origin: { kind: 'manual', id: '33333333-3333-4333-8333-333333333333', manual }, type: 'nfe',
      establishmentId: MATRIZ, previewHash: preview.previewHash, idempotencyKey: 'chave-c5-compositor-1-sintetico' });
    expect(issued.document.totals).toEqual({ documentCents: 100000, withheldCents: 0, expectedNetCents: 100000 });
    expect(issued.document.previewHash).toBe(preview.previewHash);

    const changed = { ...manual, fiscal: draft({ items: [{ ...draft().items[0]!, unitCents: 99000 }] }) };
    const stale = await failure(issuance.issue(actor, { origin: { kind: 'manual', id: '44444444-4444-4444-8444-444444444444', manual: changed }, type: 'nfe',
      establishmentId: MATRIZ, previewHash: preview.previewHash, idempotencyKey: 'chave-c5-compositor-2-sintetico' }));
    expect(stale).toMatchObject({ code: 'FISCAL_PREVIEW_STALE' });
  });

  it.each([
    ['regime', { regime: 'lucro_real', pisCofinsRegime: 'nao_cumulativo' }],
    ['só a opção de CBS e IBS', { ibsCbsRegime: 'simples_hibrido' }],
  ] as const)('FIX-R27-W1: %s trocado entre a prévia e a emissão → 409 FISCAL_PREVIEW_STALE, sem gravar nem falar com o emissor', async (_what, change) => {
    const { service, context } = setup({ clock: '2026-12-20T14:00:00.000Z' });
    const provider = new FakeFiscalProvider();
    const issuance = new FiscalIssuanceService({
      backend: inMemoryFiscalIssuanceBackend(), composer: createTaxFiscalDocumentComposer(service), calculations: new InMemoryTaxCalculationRepository(),
      providers: fakeResolver(provider, 'simulacao'), quota: fakeQuota(), clock: { now: () => new Date('2026-12-20T13:00:00.000Z') },
    });
    const preview = await service.preview(SCOPE, request());
    context.state.profiles.set(MATRIZ, { ...context.state.profiles.get(MATRIZ)!, ...change });
    const error = await failure(issuance.issue({ ...SCOPE, actorId: 'financeiro-1', actorKind: 'pessoa', ownOnly: false, audit: async () => {} }, {
      origin: { kind: 'manual', id: '55555555-5555-4555-8555-555555555555', manual: { factDate: '2026-12-10', recipientPartyId: null,
        items: [{ itemId: 'mesa', description: 'Mesa SINTETICO', quantity: '1', unitPriceCents: 100000, productId: null }], fiscal: draft() } },
      type: 'nfe', establishmentId: MATRIZ, previewHash: preview.previewHash, idempotencyKey: 'chave-r27-regime-trocado-sintetico' }));
    expect(error).toMatchObject({ code: 'FISCAL_PREVIEW_STALE' });
    expect(provider.issued).toEqual([]);
  });
});
