import { createHash, randomUUID } from 'node:crypto';
import { readFileSync, readdirSync } from 'node:fs';
import { dirname, join, relative } from 'node:path';
import { fileURLToPath } from 'node:url';

import { afterEach, describe, expect, it, vi } from 'vitest';

import { fiscalFactDate } from '../shared/src/fiscal-dates.js';
import { PRESET_PROFILES } from '../api/src/access-control/presets.js';
import { createDceFiscalDocumentComposer, createDceOriginReader } from '../api/src/fiscal/dce/index.js';
import {
  FiscalCancellationService,
  FiscalCorrectionLetterService,
  inMemoryCorrectionLetterBackend,
} from '../api/src/fiscal/events/index.js';
import { FiscalComplementaryService, FiscalReturnService, emittedReturnOriginals } from '../api/src/fiscal/events/returns/index.js';
import { createNfgasComposer } from '../api/src/fiscal/gas/index.js';
import {
  FiscalIssuanceService,
  createTaxFiscalDocumentComposer,
  inMemoryFiscalIssuanceBackend,
  isLiveFiscalStatus,
} from '../api/src/fiscal/issuance/index.js';
import { createMdfeDocumentComposer, createMdfeOriginReader } from '../api/src/fiscal/manifest/index.js';
import { FiscalAutoIssueConsumer } from '../api/src/fiscal/origins/auto-issue.consumer.js';
import { createAutoIssueIssuer } from '../api/src/fiscal/origins/auto-issue.issuer.js';
import { inMemoryAutoIssueBackend } from '../api/src/fiscal/origins/auto-issue.repository.js';
import { StandingApprovalService } from '../api/src/fiscal/origins/standing-approval.service.js';
import { OriginFiscalService, contractCycleOriginId, withOriginDrafts } from '../api/src/fiscal/origins/index.js';
import { ProviderError } from '../api/src/fiscal/providers/index.js';
import { DOCUMENT_KINDS } from '../api/src/fiscal/providers/fiscal-provider.port.js';
import { createReleaseGates } from '../api/src/fiscal/release-gates/index.js';
import { FiscalPreviewService } from '../api/src/fiscal/tax-engine/preview.service.js';
import { createNfcomComposer } from '../api/src/fiscal/telecom/index.js';
import { TransportServiceService, createCteDocumentComposer, createCteOriginReader } from '../api/src/fiscal/transport/index.js';
import { ACCESS_TEST_COMPANY, ACCESS_TEST_MEMBERS, ACCESS_TEST_TENANT, accessTestMemberData, sendAs } from './helpers/access-members.js';
import { buildTestApp } from './helpers/app.js';
import { cancelRegistered } from './helpers/fiscal-cancellation-fakes.js';
import { DCE_ESTABLISHMENT_ID } from './helpers/dce-fixtures.js';
import { DCE_SCOPE, dceHarness, declarationInput } from './helpers/dce-harness.js';
import { MATRIZ, catalogEntry, catalogRepository, operationFor, officialCodeLookup, profileFor, recordScenarioRules, resolverOf } from './helpers/fiscal-cenarios.js';
import { cceFakeProvider } from './helpers/fiscal-correction-letter-fakes.js';
import {
  FakeFiscalProvider,
  SINTETICO_EST,
  authorizedOutcome,
  calculations,
  fakeComposer,
  fakeQuota,
  fakeResolver,
  outcome,
  rejectedOutcome,
  syntheticRequestVault,
} from './helpers/fiscal-issuance-fakes.js';
import { fiscalReturnHarness } from './helpers/fiscal-return-harness.js';
import { EST_A as EST_MDFE, TENANT as TENANT_MDFE, COMPANY_A as COMPANY_MDFE, cargaPropriaInput, manifestCtx, mdfeHarness, seedFleet } from './helpers/manifest-fixtures.js';
import { NFCE_RULE, NFE_RULE, NFSE_RULE, NOW, salesFiscalHarness } from './helpers/sales-fiscal-harness.js';
import { COMPANY_A as COMPANY_CTE, EST_A as EST_CTE, TENANT as TENANT_CTE, actor as transportActor, cargaInput, osInput, simplificadoInput, syntheticTransportTax,
  transportBackend } from './helpers/transport-fixtures.js';
import { BARCODE, gasHarness, telecomHarness, utilityCodes } from './helpers/utility-fixtures.js';

import type { EffectiveAccess } from '../api/src/access-control/access.types.js';
import type {
  FiscalActorContext,
  FiscalAuditEventInput,
  FiscalDocumentComposer,
  FiscalDocumentType,
  FiscalOriginReader,
  FiscalOriginSnapshot,
  FiscalScope,
} from '../api/src/fiscal/issuance/index.js';
import type { FiscalProfileVersion } from '../api/src/fiscal/profile/fiscal-profile.types.js';
import type { ReleaseGates } from '../api/src/fiscal/release-gates/index.js';
import type { FiscalPreviewDependencies } from '../api/src/fiscal/tax-engine/preview.service.js';
import type { AutoIssueEvent } from '../api/src/fiscal/origins/auto-issue.types.js';
import type { AccessTestMember } from './helpers/access-members.js';
import type { SalesFiscalHarness } from './helpers/sales-fiscal-harness.js';

// O arquivo entregue abre a homologação de 2027 (a tabela inteira está em r27-trava-ambiente.test.ts). Aqui se prova que todo caminho de emissão
// pergunta à trava: sem linha para operação de 2027, nada passa. As linhas da devolução e da complementar de 2026 são as entregues.
vi.mock('../data/liberacao-fiscal/reforma-2027.json', async (original) => (await import('./helpers/r27-nota-tardia.js')).comNotaTardia(await original(), []));

/*
 * R27-A1 (R-27-01, R-27-05; REQ-R27-004 e 005): a trava de liberação nos caminhos que EMITEM documento fiscal. Cada caminho roda o
 * serviço real, com a CBS de 2027 já carregada no catálogo quando o modelo calcula imposto: sem a trava, a nota sairia. Provedor falso
 * em memória; nenhuma rede, nenhuma emissão real. Dados SINTETICOS.
 */
const BLOCKED = 'FISCAL_RELEASE_BLOCKED';
const BACKEND = join(dirname(fileURLToPath(import.meta.url)), '..');
const SRC = join(BACKEND, 'api', 'src');
const SCOPE: FiscalScope = { tenantId: 'tenant-SINTETICO-r27a1', companyId: 'company-SINTETICO-r27a1' };
const FACT_2027 = '2027-01-04';
/** Fato com CBS e IBS já cobrados. */
const FACT_CHARGED = '2027-03-04';
const JANUARY = '2027-01-15T12:00:00.000Z';

type Failure = Error & { code?: string; statusCode?: number; expose?: boolean; details?: Record<string, unknown> };
async function failure(promise: Promise<unknown>): Promise<Failure> {
  try {
    await promise;
  } catch (error) {
    return error as Failure;
  }
  throw new Error('a nota saiu: era para a trava recusar');
}

let seq = 0;
const key = () => `chave-r27a1-SINTETICO-${String(++seq).padStart(4, '0')}`;

/* ------------------------------------------------------------------------------------------------
 * Catálogo de 2027 em memória: o que a B1 vai carregar. Carregar não pode abrir nada.
 * ---------------------------------------------------------------------------------------------- */

function rules2027(scope: FiscalScope, options: { cbs?: boolean } = {}) {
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

/** As peças reais da venda, do contrato e do PDV com o catálogo de 2027 e o relógio pedido. */
async function sales2027(options: { profile?: Partial<FiscalProfileVersion>; now?: string; provider?: FakeFiscalProvider; gates?: ReleaseGates; cbs?: boolean } = {}) {
  const h = await salesFiscalHarness(SCOPE);
  const now = options.now ?? NOW;
  const clock = { now: () => new Date(now) };
  if (options.profile) h.context.state.profiles.set(MATRIZ, profileFor(MATRIZ, options.profile));
  const simples = options.profile?.crt === '1';
  const taxes = simples ? { icms: { cst: null, csosn: '102' }, pisCofins: { cst: '49' } } : { pisCofins: { cst: '08' } };
  const reform = { cstIbsCbs: '000', cclasstrib: '000001' };
  h.context.state.operations.set(NFE_RULE, operationFor({ name: 'Venda de mercadoria SINTETICO', ibsCbs: reform, ...taxes }));
  h.context.state.operations.set(NFCE_RULE, operationFor({ id: NFCE_RULE, name: 'Venda ao consumidor SINTETICO', documentType: 'nfce', ibsCbs: reform, ...taxes }));
  h.context.state.operations.set(NFSE_RULE, operationFor({ id: NFSE_RULE, name: 'Prestação de serviço SINTETICO', documentType: 'nfse', cfopInternal: null, cfopInterstate: null,
    cfopExport: null, icms: { cst: null }, pisCofins: { cst: '08' }, iss: { lc116: '0107', ratePpm: 20000, retained: false }, ibsCbs: reform }));
  const engine: FiscalPreviewDependencies = {
    context: h.context, resolver: resolverOf(rules2027(SCOPE, options.cbs === undefined ? {} : { cbs: options.cbs }), now), codes: () => officialCodeLookup(), clock,
  };
  const preview = new FiscalPreviewService(engine);
  const provider = options.provider ?? h.provider;
  provider.issueScript = (_reference, type) => (type === 'nfse' ? authorizedOutcome(type, 1, { verificationCode: 'VERIF-SINTETICO' })
    : type === 'nfse_nacional' ? authorizedOutcome(type, 1, { accessKey: '1'.repeat(50), processedAt: '2027-01-04T12:00:00.000Z' }) : authorizedOutcome(type));
  const providers = fakeResolver(provider);
  const quota = fakeQuota();
  const issuance = new FiscalIssuanceService({
    backend: h.fiscal, origins: h.origins, composer: withOriginDrafts(createTaxFiscalDocumentComposer(preview), h.drafts), calculations: h.calculationSink, providers, quota, clock,
    requestVault: syntheticRequestVault(), ...(options.gates ? { releaseGates: options.gates } : {}),
  });
  const service = new OriginFiscalService({ backend: h.fiscal, origins: h.origins, drafts: h.drafts, preview, issuance, links: h.links, clock });
  const documents = async () => (await h.fiscal.transaction(SCOPE, (tx) => h.fiscal.repository.list(tx, SCOPE, { limit: 100 }))).rows;
  const saleOn = (issueDate: string, itemId: string, extra: { ruleId?: string } = {}) => h.store.transaction(SCOPE, (tx) =>
    h.sales.createConfirmedSaleInTransaction(tx, h.salesContext(), {
      idempotencyKey: key(), origin: 'manual', partyId: h.cliente.id, issueDate, items: [{ itemId, quantity: '1', unitPriceCents: 100_000 }],
      ...(extra.ruleId ? { fiscalOperationRuleId: extra.ruleId } : {}),
    }));
  /** Prévia (tem de calcular) e emissão, como a tela faz. */
  const emit = async (origin: { kind: 'venda' | 'contrato_ciclo' | 'pdv'; id: string }, type: FiscalDocumentType) => {
    const seen = await service.preview(h.actor(), origin, { type });
    return service.issue(h.actor(), origin, { type, previewHash: seen.previewHash, idempotencyKey: key() });
  };
  return { ...h, preview, provider, providers, quota, issuance, service, documents, saleOn, emit, clock };
}
type Sales2027 = Awaited<ReturnType<typeof sales2027>>;

async function expectNothingLeft(env: Pick<Sales2027, 'provider' | 'quota' | 'documents' | 'audits'>) {
  expect(env.provider.issued, 'nenhuma chamada ao emissor').toEqual([]);
  expect(await env.documents(), 'nenhuma nota reservada').toEqual([]);
  expect(env.quota.consumed, 'nenhuma cota gasta').toBe(0);
  expect(env.audits.filter((event) => event.action.startsWith('fiscal.issue'))).toEqual([]);
}

function expectBlocked(error: Failure) {
  expect({ code: error.code, status: error.statusCode, expose: error.expose, text: error.message }).toMatchObject({ code: BLOCKED, status: 409, expose: true });
}

/** FIX-R27-W1 (R-27-25): recusa da operação de 2026 emitida em 2027, com o motivo deste caso (e não o da nota de 2027). */
function expectBlockedLate(error: Failure) {
  expectBlocked(error);
  expect(error.details?.gateId).toMatch(/:emitida_depois_da_virada$/u);
  expect(error.message).toContain('a nota sairia em');
  expect(error.message).toMatch(/Fale com o seu contador|decidir com o contador/u);
}

const actorOf = (scope: FiscalScope, audits: FiscalAuditEventInput[] = []): FiscalActorContext => ({
  tenantId: scope.tenantId, companyId: scope.companyId, actorId: 'dono-1', actorKind: 'pessoa', ownOnly: false, audit: async (event) => { audits.push(event); },
});

/* ------------------------------------------------------------------------------------------------
 * Todos os modelos, um por um
 * ---------------------------------------------------------------------------------------------- */

/** Origem fixa por data do fato e compositor que calcula para qualquer modelo (o modelo não importa para a trava). */
function anyModel(options: { factDate: string; now?: string; timeZone?: string; profile?: Partial<FiscalProfileVersion>; gates?: ReleaseGates; provider?: FakeFiscalProvider; origin?: Partial<FiscalOriginSnapshot> }) {
  let now = new Date(options.now ?? '2027-01-04T15:00:00.000Z');
  let factDate = options.factDate;
  const backend = inMemoryFiscalIssuanceBackend();
  const provider = options.provider ?? new FakeFiscalProvider();
  provider.issueScript = (_reference, type) => (type === 'nfse' ? authorizedOutcome(type, 1, { verificationCode: 'VERIF-SINTETICO' })
    : type === 'nfse_nacional' ? authorizedOutcome(type, 1, { accessKey: '1'.repeat(50), processedAt: '2027-01-04T12:00:00.000Z' }) : authorizedOutcome(type));
  const composer = fakeComposer();
  const preflights: string[] = [];
  const withProfile: FiscalDocumentComposer = {
    async preflight(_scope, input) {
      preflights.push(input.type);
      return {};
    },
    async compose(tx, input) {
      const composed = await composer.compose(tx, input);
      const profile = profileFor(SINTETICO_EST, options.profile ?? {});
      return { ...composed, calculation: { ...composed.calculation, input: { ...(composed.calculation.input as object), emitter: { profile } } } };
    },
  };
  const origins: FiscalOriginReader = {
    async read(_tx, _scope, origin, actor) {
      return { kind: origin.kind, id: origin.id, ownerUserId: actor.actorId, factDate, recipientPartyId: null, referencedDocumentId: null, payload: {}, ...options.origin };
    },
  };
  const providers = fakeResolver(provider);
  const quota = fakeQuota();
  const service = new FiscalIssuanceService({
    backend, origins, composer: withProfile, calculations: calculations(), providers, quota, clock: { now: () => new Date(now) }, requestVault: syntheticRequestVault(),
    ...(options.gates ? { releaseGates: options.gates } : {}), ...(options.timeZone ? { timeZones: { of: async () => options.timeZone! } } : {}),
  });
  const audits: FiscalAuditEventInput[] = [];
  const actor = actorOf(SCOPE, audits);
  const issue = (type: FiscalDocumentType, input: { id?: string; idempotencyKey?: string; kind?: FiscalOriginSnapshot['kind'] } = {}) => service.issue(actor, {
    origin: { kind: input.kind ?? 'manual', id: input.id ?? randomUUID() }, type, establishmentId: SINTETICO_EST, previewHash: composer.previewHash(),
    idempotencyKey: input.idempotencyKey ?? key(),
  });
  const documents = async () => (await backend.transaction(SCOPE, (tx) => backend.repository.list(tx, SCOPE, { limit: 200 }))).rows;
  return { service, backend, provider, providers, quota, composer, preflights, audits, actor, issue, documents,
    at: (iso: string) => { now = new Date(iso); }, fact: (date: string) => { factDate = date; } };
}

describe('R27-A1: todo modelo com motor passa pela trava', () => {
  it.each([...DOCUMENT_KINDS])('%s: fato de 04/01/2027 não reserva, não gasta cota e não chama o emissor', async (type) => {
    const env = anyModel({ factDate: FACT_2027 });
    expectBlocked(await failure(env.issue(type)));
    await expectNothingLeft(env);
    // "Antes de chamar o emissor" inclui a pergunta das capacidades e a escolha do emissor.
    expect(env.preflights).toEqual([]);
    expect(env.providers.issueCalls).toBe(0);
  });

  it.each([...DOCUMENT_KINDS])('%s: fato de 31/12/2026 emitido em 31/12/2026 sai como hoje', async (type) => {
    const env = anyModel({ factDate: '2026-12-31', now: '2026-12-31T23:00:00.000Z' });
    expect((await env.issue(type)).document).toMatchObject({ type, status: 'autorizada', factDate: '2026-12-31', previewHash: env.composer.previewHash() });
    expect(env.provider.issued).toHaveLength(1);
  });

  it.each([...DOCUMENT_KINDS])('%s: fato de 31/12/2026 emitido em janeiro não reserva, não gasta cota e não chama o emissor (R-27-25)', async (type) => {
    const env = anyModel({ factDate: '2026-12-31' });
    expectBlockedLate(await failure(env.issue(type)));
    await expectNothingLeft(env);
    expect(env.preflights).toEqual([]);
    expect(env.providers.issueCalls).toBe(0);
  });

  it('a rota reserva da Focus também recusa, em todo modelo', async () => {
    for (const type of DOCUMENT_KINDS) {
      const provider = Object.assign(new FakeFiscalProvider(), { id: 'focus_nfe' as const }) as unknown as FakeFiscalProvider;
      const env = anyModel({ factDate: FACT_2027, provider });
      expectBlocked(await failure(env.issue(type)));
      await expectNothingLeft(env);
    }
  });
});

/* ------------------------------------------------------------------------------------------------
 * Todos os caminhos
 * ---------------------------------------------------------------------------------------------- */

describe('R27-A1: venda, contrato, PDV e OS, com a CBS de 10,4 % carregada', () => {
  it('controle: com a CBS carregada o motor calcula a NF-e de 2027; sem ela, recusa', async () => {
    const env = await sales2027();
    const sale = await env.saleOn(FACT_CHARGED, env.mesa.id, { ruleId: NFE_RULE });
    const seen = await env.service.preview(env.actor(), { kind: 'venda', id: sale.id }, { type: 'nfe' });
    expect(seen.preview.items[0]!.taxes.find((line) => line.taxKind === 'cbs')).toMatchObject({ ratePpm: 104_000, amountCents: 8_528 });
    const before = await sales2027({ cbs: false });
    const same = await before.saleOn(FACT_CHARGED, before.mesa.id, { ruleId: NFE_RULE });
    // JUNCAO-R27-W1: o motor recusa por falta de regra, mas a prévia responde pela trava: cadastrar a regra não faria a nota sair.
    const refused = await failure(before.service.preview(before.actor(), { kind: 'venda', id: same.id }, { type: 'nfe' }));
    expectBlocked(refused);
    expect((refused as Error).message).toContain('01/01/2027');
  });

  it('venda: NF-e, NFS-e e NFS-e Nacional', async () => {
    const env = await sales2027();
    const goods = await env.saleOn(FACT_2027, env.mesa.id, { ruleId: NFE_RULE });
    const work = await env.saleOn(FACT_2027, env.suporte.id, { ruleId: NFSE_RULE });
    expectBlocked(await failure(env.emit({ kind: 'venda', id: goods.id }, 'nfe')));
    expectBlocked(await failure(env.emit({ kind: 'venda', id: work.id }, 'nfse')));
    expectBlocked(await failure(env.emit({ kind: 'venda', id: work.id }, 'nfse_nacional')));
    await expectNothingLeft(env);
  });

  it('PDV: NFC-e e NF-e', async () => {
    const env = await sales2027();
    const { posMirrorSaleId } = await import('../api/src/pos/pos-sales.bridge.js');
    for (const type of ['nfce', 'nfe'] as const) {
      const posSaleId = randomUUID();
      await env.posSale(posSaleId, [{ itemId: env.mesa.id, quantity: '1', unitPriceCents: 100_000 }], env.cliente.id);
      const mirror = (await env.salesRepository.get(SCOPE, posMirrorSaleId(SCOPE, posSaleId)))!;
      vi.spyOn(env.salesRepository, 'get').mockImplementation(async () => ({ ...mirror, issueDate: FACT_2027 }));
      expectBlocked(await failure(env.emit({ kind: 'pdv', id: posSaleId }, type)));
      vi.restoreAllMocks();
    }
    await expectNothingLeft(env);
  });

  it('contrato recorrente: a competência 01/2027, mesmo cobrada em dezembro', async () => {
    const env = await sales2027();
    const { contract, billing } = await env.contractCycle('2027-01');
    expectBlocked(await failure(env.emit({ kind: 'contrato_ciclo', id: contractCycleOriginId(contract.id, billing.id) }, 'nfse')));
    await expectNothingLeft(env);
  });

  it('contrato recorrente: a competência 12/2026 sai em dezembro; emitida em janeiro, trava (R-27-25)', async () => {
    const december = await sales2027({ now: '2026-12-28T12:00:00.000Z' });
    december.context.state.operations.get(NFSE_RULE)!.pisCofins.cst = '01';
    const onTime = await december.contractCycle('2026-12');
    expect((await december.emit({ kind: 'contrato_ciclo', id: contractCycleOriginId(onTime.contract.id, onTime.billing.id) }, 'nfse')).document)
      .toMatchObject({ status: 'autorizada', factDate: '2026-12-01' });
    const env = await sales2027({ now: JANUARY });
    env.context.state.operations.get(NFSE_RULE)!.pisCofins.cst = '01';
    const { contract, billing } = await env.contractCycle('2026-12');
    expectBlockedLate(await failure(env.emit({ kind: 'contrato_ciclo', id: contractCycleOriginId(contract.id, billing.id) }, 'nfse')));
    await expectNothingLeft(env);
  });

  it('venda de 2026 em janeiro: a prévia calcula, avisa antes do botão e a emissão recusa (R-27-25)', async () => {
    const env = await sales2027({ now: JANUARY });
    env.context.state.operations.get(NFE_RULE)!.pisCofins.cst = '01';
    const sale = await env.saleOn('2026-12-31', env.mesa.id, { ruleId: NFE_RULE });
    const seen = await env.service.preview(env.actor(), { kind: 'venda', id: sale.id }, { type: 'nfe' });
    expect(seen.preview.warnings[0]).toContain('a data da operação é 31/12/2026, a nota sairia em 15/01/2027');
    expect(seen.preview.warnings[0]).toContain('Fale com o seu contador');
    expect(seen.blocked).toBe(true);
    expectBlockedLate(await failure(env.service.issue(env.actor(), { kind: 'venda', id: sale.id }, { type: 'nfe', previewHash: seen.previewHash, idempotencyKey: key() })));
    await expectNothingLeft(env);
    // A mesma venda em dezembro: nenhum aviso da trava.
    const december = await sales2027({ now: '2026-12-31T20:00:00.000Z' });
    december.context.state.operations.get(NFE_RULE)!.pisCofins.cst = '01';
    const same = await december.saleOn('2026-12-31', december.mesa.id, { ruleId: NFE_RULE });
    const clean = await december.service.preview(december.actor(), { kind: 'venda', id: same.id }, { type: 'nfe' });
    expect(clean.preview.warnings.filter((line) => line.includes('não vai sair pelo DZ23'))).toEqual([]);
    expect(clean).not.toHaveProperty('blocked');
  });

  it('erro passageiro na prévia de 2027 não vira "travado": sobe como ele é, para a pessoa tentar de novo', async () => {
    const env = await sales2027();
    const sale = await env.saleOn(FACT_2027, env.mesa.id, { ruleId: NFE_RULE });
    const down = Object.assign(new Error('conexão com o banco caiu SINTETICO'), { code: '08006' });
    vi.spyOn(env.preview, 'preview').mockRejectedValueOnce(down);
    expect(await failure(env.service.preview(env.actor(), { kind: 'venda', id: sale.id }, { type: 'nfe' }))).toBe(down);
    vi.restoreAllMocks();
  });

  it('ordem de serviço: a venda do faturamento', async () => {
    const env = await sales2027();
    // Como o faturamento da OS grava (`salesServiceBillingPort`): venda preparada fora e confirmada dentro, com a OS de origem.
    const prepared = await env.sales.prepareConfirmedSale(env.salesContext(), { idempotencyKey: key(), origin: 'ordem_servico', serviceOrderId: randomUUID(), partyId: env.cliente.id,
      issueDate: FACT_2027, items: [{ itemId: env.suporte.id, quantity: '1', unitPriceCents: 100_000 }], fiscalOperationRuleId: NFSE_RULE });
    const sale = await env.store.transaction(SCOPE, (tx) => env.sales.confirmPreparedSaleInTransaction(tx, env.salesContext(), prepared));
    expectBlocked(await failure(env.emit({ kind: 'venda', id: sale.id }, 'nfse')));
    await expectNothingLeft(env);
  });
});

describe('R27-A1: transporte, manifesto, declaração de conteúdo, NFCom e NFGas', () => {
  function direct(scope: FiscalScope, origins: FiscalOriginReader, composer: FiscalDocumentComposer) {
    const backend = inMemoryFiscalIssuanceBackend();
    const provider = new FakeFiscalProvider();
    const quota = fakeQuota();
    const audits: FiscalAuditEventInput[] = [];
    const issuance = new FiscalIssuanceService({ backend, origins, composer, calculations: calculations(), providers: fakeResolver(provider), quota, clock: { now: () => new Date(NOW) } });
    return {
      provider, quota, audits, documents: async () => (await backend.transaction(scope, (tx) => backend.repository.list(tx, scope, { limit: 50 }))).rows,
      /** Compõe antes (prova que o modelo está pronto para sair) e pede a emissão com o mesmo hash. */
      emit: async (origin: { kind: FiscalOriginSnapshot['kind']; id: string }, type: FiscalDocumentType, establishmentId: string) => {
        const snapshot = await origins.read(undefined, scope, origin, { actorId: 'dono-1' });
        const composed = await composer.compose(undefined, { scope, actorId: 'dono-1', origin: snapshot, type, purpose: 'normal', establishmentId, knownAt: new Date(NOW) });
        return issuance.issue(actorOf(scope, audits), { origin, type, establishmentId, previewHash: composed.previewHash, idempotencyKey: key() });
      },
    };
  }

  it('CT-e, CT-e OS e CT-e Simplificado', async () => {
    const scope = { tenantId: TENANT_CTE, companyId: COMPANY_CTE };
    const backend = transportBackend();
    const services = new TransportServiceService({ backend, clock: { now: () => new Date(NOW) } });
    const env = direct(scope, createCteOriginReader(backend.repository), createCteDocumentComposer({ taxes: syntheticTransportTax(), emitter: {
      providerFor: async () => 'open_notas_br', openNotasRntrcConfigured: async () => true,
    } }));
    for (const [type, input] of [['cte', cargaInput], ['cteos', osInput], ['cte_simplificado', simplificadoInput]] as const) {
      const { service } = await services.create(transportActor(), { ...input({ factDate: FACT_2027 }), idempotencyKey: key() });
      expectBlocked(await failure(env.emit({ kind: 'prestacao_transporte', id: service.id }, type, EST_CTE)));
    }
    await expectNothingLeft(env);
  });

  it('MDF-e, que não tem imposto e hoje sairia', async () => {
    const scope = { tenantId: TENANT_MDFE, companyId: COMPANY_MDFE };
    const harness = mdfeHarness();
    const fleet = await seedFleet(harness.manifests);
    const { manifest } = await harness.service.create(manifestCtx(), {
      ...cargaPropriaInput({ tractor: fleet.tractor.id, driver: fleet.driver1.id }, { factDate: FACT_2027 }), idempotencyKey: key(),
    });
    const env = direct(scope, createMdfeOriginReader(harness.manifests), createMdfeDocumentComposer());
    expectBlocked(await failure(env.emit({ kind: 'manifesto', id: manifest.id }, 'mdfe', EST_MDFE)));
    await expectNothingLeft(env);
  });

  it('DC-e, que não tem imposto e hoje sairia', async () => {
    const dce = dceHarness();
    const declaration = await dce.service.create(dce.actor(), declarationInput({ factDate: FACT_2027 }));
    const env = direct(DCE_SCOPE, createDceOriginReader({ backend: dce.backend }),
      createDceFiscalDocumentComposer({ capabilities: dce.capabilities, environment: { environmentFor: async () => 'simulacao' } }));
    expectBlocked(await failure(env.emit({ kind: 'declaracao_conteudo', id: declaration.id }, 'dce', DCE_ESTABLISHMENT_ID)));
    await expectNothingLeft(env);
  });

  const utilityEngine2027 = (h: SalesFiscalHarness): FiscalPreviewDependencies => ({
    context: h.context, resolver: resolverOf(rules2027(SCOPE)), codes: () => utilityCodes(), clock: { now: () => new Date(NOW) },
  });

  it('NFCom para órgão público estadual (tpAssinante 5) com CBS a cobrar: recusa, porque a redução da compra pública não é calculada; os outros assinantes calculam', async () => {
    const h = await telecomHarness(SCOPE);
    const composer = createNfcomComposer({ drafts: h.drafts, engine: utilityEngine2027(h) });
    const compor = async (subscriberType: '3' | '5') => {
      const cycle = await h.cycle('2027-01', [{ itemId: h.internet.id, quantity: '1', unitPriceCents: 9990 }]);
      h.repository.seedSubscriber(SCOPE, { contractId: cycle.contract.id, subscriberCode: 'ASS-005', subscriberType, serviceType: '4', serviceAddressCityIbge: '3550308', mainTerminal: null, mainTerminalUf: null });
      h.setup(cycle);
      const origin = { ...await h.read(cycle.origin), factDate: '2027-03-10' };
      return composer.compose(undefined, { scope: SCOPE, actorId: 'user-dono', origin, type: 'nfcom', purpose: 'normal', establishmentId: MATRIZ, knownAt: new Date(NOW) });
    };
    expect((await compor('3')).totals.documentCents).toBe(9990);
    expect(await failure(compor('5'))).toMatchObject({ code: 'TAX_CALCULATION_GAPS', details: { gaps: [expect.objectContaining({ code: 'TAX_CALCULATION_UNSUPPORTED', taxKind: 'cbs', message: expect.stringContaining('órgão público') })] } });
  });

  it('NFCom, com a CBS carregada', async () => {
    const h = await telecomHarness(SCOPE);
    const cycle = await h.cycle('2027-01', [{ itemId: h.internet.id, quantity: '1', unitPriceCents: 9_990 }]);
    h.setup(cycle);
    const env = direct(SCOPE, h.reader, createNfcomComposer({ drafts: h.drafts, engine: utilityEngine2027(h) }));
    expectBlocked(await failure(env.emit(cycle.origin, 'nfcom', MATRIZ)));
    await expectNothingLeft(env);
  });

  it('NFGas, com a CBS carregada', async () => {
    const h = await gasHarness(SCOPE);
    const cycle = await h.cycle('2027-01', '50.5000');
    h.repository.seedBillingCode(SCOPE, cycle.sale.id, BARCODE);
    const unit = h.repository.seedUnit(SCOPE, { contractId: cycle.contract.id, productId: h.gas.id, unitCode: 'INST-0001', installationType: '1', consumptionClass: '03',
      classDescription: null, serviceAddressCityIbge: '3550308', cClass: '0100101', meter: { equipmentType: '1', meterType: '3', serial: 'MED-SINT-1' } });
    h.repository.seedReading(SCOPE, { unitId: unit.id, previousReadOn: '2026-12-01', previousDec: '1200.0000', readOn: '2027-01-02', currentDec: '1250.5000',
      correctionFactorDec: null, nextReadOn: '2027-02-01' });
    const env = direct(SCOPE, h.reader, createNfgasComposer({ drafts: h.drafts, engine: utilityEngine2027(h) }));
    expectBlocked(await failure(env.emit(cycle.origin, 'nfgas', MATRIZ)));
    await expectNothingLeft(env);
  });
});

/* ------------------------------------------------------------------------------------------------
 * Nova tentativa (substituição), reenvio, contingência e reconsulta na virada do ano
 * ---------------------------------------------------------------------------------------------- */

describe('R27-A1: emissão em andamento na virada', () => {
  const recheckAudit = async () => undefined;

  it('nota de 2026 rejeitada: a nova tentativa de janeiro trava e a nota fica como estava (R-27-25)', async () => {
    const env = anyModel({ factDate: '2026-12-31', now: '2026-12-31T23:00:00.000Z' });
    env.provider.issueScript = () => rejectedOutcome();
    const { document } = await env.issue('nfe');
    const [before] = await env.documents();
    env.at('2027-01-02T12:00:00.000Z');
    env.provider.issueScript = (_reference, type) => authorizedOutcome(type, 2);
    expectBlockedLate(await failure(env.service.retryAfterRejection(env.actor, document.id, { previewHash: env.composer.previewHash(), idempotencyKey: key() })));
    expect(env.provider.issued).toHaveLength(1);
    expect(await env.documents()).toEqual([before]);
  });

  it('nota de 2026 rejeitada: a tentativa ainda em 2026 sai e substitui a anterior', async () => {
    const env = anyModel({ factDate: '2026-12-31', now: '2026-12-31T23:00:00.000Z' });
    env.provider.issueScript = () => rejectedOutcome();
    const { document } = await env.issue('nfe');
    env.at('2027-01-01T02:30:00.000Z');
    env.provider.issueScript = (_reference, type) => authorizedOutcome(type, 2);
    const again = await env.service.retryAfterRejection(env.actor, document.id, { previewHash: env.composer.previewHash(), idempotencyKey: key() });
    expect(again.document).toMatchObject({ status: 'autorizada', attempt: 2, replacesReference: document.reference, factDate: '2026-12-31' });
    expect((await env.documents()).filter((row) => isLiveFiscalStatus(row.status))).toHaveLength(1);
  });

  it('nota de 2026 sem resposta: a reconsulta de janeiro conclui, sem reenviar', async () => {
    const env = anyModel({ factDate: '2026-12-31', now: '2027-01-01T02:58:00.000Z' });
    env.provider.issueScript = () => new ProviderError('FISCAL_PROVIDER_CONNECTION_LOST');
    const { document } = await env.issue('nfe');
    expect(document.status).toBe('situacao_incerta');
    env.provider.consultScript = (_reference, type) => authorizedOutcome(type);
    env.at('2027-01-01T03:10:00.000Z');
    await env.service.recheckDue(SCOPE, { audit: recheckAudit });
    expect((await env.documents())[0]).toMatchObject({ id: document.id, status: 'autorizada' });
    expect(env.provider.issued).toHaveLength(1);
  });

  it('nota de 2026 que o emissor não recebeu: em 2026 o reenvio usa a MESMA referência; em janeiro trava (R-27-25)', async () => {
    const env = anyModel({ factDate: '2026-12-31', now: '2027-01-01T02:30:00.000Z' });
    env.provider.issueScript = () => new ProviderError('FISCAL_PROVIDER_CONNECTION_LOST');
    const { document } = await env.issue('nfe');
    env.provider.consultScript = () => outcome('erro_envio', { providerStatus: 'nao_localizada', httpStatus: 404 });
    env.at('2027-01-01T02:45:00.000Z');
    await env.service.recheckDue(SCOPE, { audit: recheckAudit });
    expect((await env.documents())[0]!.status).toBe('erro_envio');
    env.provider.issueScript = (_reference, type) => authorizedOutcome(type);
    env.at('2027-01-01T03:10:00.000Z');
    const [before] = await env.documents();
    expectBlockedLate(await failure(env.service.retryAfterRejection(env.actor, document.id, { previewHash: env.composer.previewHash(), idempotencyKey: key() })));
    expect(env.provider.issued).toHaveLength(1);
    expect(await env.documents()).toEqual([before]);
    env.at('2027-01-01T02:50:00.000Z');
    const again = await env.service.retryAfterRejection(env.actor, document.id, { previewHash: env.composer.previewHash(), idempotencyKey: key() });
    expect(again.document).toMatchObject({ id: document.id, reference: document.reference, attempt: 1, status: 'autorizada' });
    expect(await env.documents()).toHaveLength(1);
  });

  it('nota de 2026 em contingência: a regularização de janeiro conclui, sem reenviar', async () => {
    const env = anyModel({ factDate: '2026-12-31', now: '2027-01-01T02:58:00.000Z' });
    env.provider.issueScript = () => outcome('em_contingencia', { raw: { contingencia: { modalidade: 'svc', dhCont: '2026-12-31T23:58:00-03:00', xJust: 'SEFAZ fora SINTETICO' } } });
    const { document } = await env.issue('nfe');
    expect(document.status).toBe('em_contingencia');
    env.provider.consultScript = (_reference, type) => authorizedOutcome(type);
    env.at('2027-01-01T03:10:00.000Z');
    await env.service.recheckDue(SCOPE, { audit: recheckAudit });
    expect((await env.documents())[0]).toMatchObject({ status: 'autorizada' });
    expect(env.provider.issued).toHaveLength(1);
  });

  it('nota com fato de 2027 enviada antes desta trava: a reconsulta conclui; se não saiu, nem nova tentativa nem reenvio passam', async () => {
    for (const provider of ['incerta', 'rejeitada', 'nao_localizada'] as const) {
      const env = anyModel({ factDate: '2026-12-31', now: '2027-01-01T02:58:00.000Z' });
      env.provider.issueScript = () => (provider === 'rejeitada' ? rejectedOutcome() : new ProviderError('FISCAL_PROVIDER_CONNECTION_LOST'));
      const { document } = await env.issue('nfe');
      // A nota gravada passa a ter o fato de 2027 (o que uma versão anterior do DZ23 teria enviado).
      env.fact(FACT_2027);
      env.provider.consultScript = (_reference, type) => (provider === 'incerta' ? authorizedOutcome(type) : outcome('erro_envio', { providerStatus: 'nao_localizada', httpStatus: 404 }));
      env.at('2027-01-01T03:10:00.000Z');
      await env.service.recheckDue(SCOPE, { audit: recheckAudit });
      const [current] = await env.documents();
      if (provider === 'incerta') {
        expect(current!.status).toBe('autorizada');
        continue;
      }
      expectBlocked(await failure(env.service.retryAfterRejection(env.actor, document.id, { previewHash: env.composer.previewHash(), idempotencyKey: key() })));
      expect(env.provider.issued, provider).toHaveLength(1);
      expect((await env.documents())[0], 'a nota fica como estava, livre para outro caminho').toMatchObject({ status: current!.status, rowVersion: current!.rowVersion });
    }
  });

  it('repetir a mesma chave devolve a mesma nota, sem passar pela trava e sem reenviar', async () => {
    const env = anyModel({ factDate: '2026-12-31', now: '2026-12-31T23:00:00.000Z' });
    const id = randomUUID();
    const idempotencyKey = key();
    const first = await env.issue('nfe', { id, idempotencyKey });
    env.fact(FACT_2027);
    env.at(JANUARY);
    expect(await env.issue('nfe', { id, idempotencyKey })).toMatchObject({ replayed: true, document: { id: first.document.id } });
    expect(env.provider.issued).toHaveLength(1);
  });

  it('a nota viva da operação responde primeiro: a pessoa recebe o id dela, não a trava', async () => {
    const env = anyModel({ factDate: '2026-12-31', now: '2026-12-31T23:00:00.000Z' });
    const id = randomUUID();
    const { document } = await env.issue('nfe', { id });
    env.at(JANUARY);
    expect(await failure(env.issue('nfe', { id }))).toMatchObject({ code: 'FISCAL_DOCUMENT_ALREADY_ISSUED', details: { documentId: document.id } });
    env.fact(FACT_2027);
    expect(await failure(env.issue('nfe', { id }))).toMatchObject({ code: 'FISCAL_DOCUMENT_ALREADY_ISSUED', details: { documentId: document.id } });
  });
});

/* ------------------------------------------------------------------------------------------------
 * Notas de 2026 mexidas em 2027: cancelar, corrigir, devolver e complementar
 * ---------------------------------------------------------------------------------------------- */

describe('R27-A1: nota de 2026 em janeiro de 2027', () => {
  it('cancelamento e carta de correção seguem', async () => {
    const now = { value: new Date('2027-01-01T01:30:00.000Z') };
    const clock = { now: () => new Date(now.value) };
    const documents = inMemoryFiscalIssuanceBackend();
    const provider = cceFakeProvider();
    provider.cancelScript = (_reference, type) => cancelRegistered(type, 1, { registeredAt: '2027-01-01T11:00:00.000Z' });
    const providers = fakeResolver(provider);
    const composer = fakeComposer();
    const origins: FiscalOriginReader = { async read(_tx, _scope, origin, actor) {
      return { kind: origin.kind, id: origin.id, ownerUserId: actor.actorId, factDate: '2026-12-31', recipientPartyId: null, referencedDocumentId: null, payload: {} };
    } };
    const issuance = new FiscalIssuanceService({ backend: documents, origins, composer, calculations: calculations(), providers, quota: fakeQuota(), clock });
    provider.issueScript = (_reference, type) => authorizedOutcome(type, 1, { authorizedAt: '2027-01-01T01:30:00.000Z' });
    const { document } = await issuance.issue(actorOf(SCOPE), { origin: { kind: 'manual', id: randomUUID() }, type: 'nfe', establishmentId: SINTETICO_EST,
      previewHash: composer.previewHash(), idempotencyKey: key() });
    now.value = new Date('2027-01-01T11:00:00.000Z');
    const letters = new FiscalCorrectionLetterService({ backend: inMemoryCorrectionLetterBackend(documents), providers, clock });
    const text = 'Corrigir o endereço de entrega: Rua SINTETICA, 100, bairro Centro';
    const letter = await letters.preview(actorOf(SCOPE), document.id, { text });
    expect((await letters.correct(actorOf(SCOPE), document.id, { text, previewHash: letter.previewHash, idempotencyKey: key() })).letter).toMatchObject({ state: 'registrada' });
    const cancellation = new FiscalCancellationService({ backend: documents, providers, clock });
    const seen = await cancellation.preview(actorOf(SCOPE), document.id);
    const cancelled = await cancellation.cancel(actorOf(SCOPE), document.id, { justification: 'Pedido SINTETICO cancelado a pedido do cliente', previewHash: seen.previewHash, idempotencyKey: key() });
    expect(JSON.stringify(cancelled)).toContain('"cancelada"');
  });

  /** Venda de 2026 de uma empresa do Simples, já faturada, com o relógio em janeiro para os eventos seguintes. */
  async function returns2027(options: { originalFactDate?: string; now?: string } = {}) {
    const now = options.now ?? JANUARY;
    const h = await fiscalReturnHarness(SCOPE);
    h.context.state.profiles.set(MATRIZ, profileFor(MATRIZ, { regime: 'simples_nacional', crt: '1', pisCofinsRegime: 'simples', ibsCbsRegime: 'simples' }));
    for (const [id, rule] of h.context.state.operations) {
      if (rule.documentType === 'nfe') h.context.state.operations.set(id, { ...rule, icms: { ...rule.icms, cst: null, csosn: '102' }, pisCofins: { cst: '49' } });
    }
    const invoiced = await h.invoicedSale();
    const clock = { now: () => new Date(now) };
    const preview = new FiscalPreviewService({ context: h.context, resolver: resolverOf(rules2027(SCOPE), now), codes: () => officialCodeLookup(), clock });
    const { withFiscalReturns } = await import('../api/src/fiscal/events/returns/index.js');
    const routing = withFiscalReturns({ origins: h.origins, composer: withOriginDrafts(createTaxFiscalDocumentComposer(preview), h.drafts) }, h.returnsBackend, h.drafts);
    const issuance = new FiscalIssuanceService({ backend: h.fiscal, origins: routing.origins, composer: routing.composer, calculations: h.calculationSink, providers: h.providers,
      quota: fakeQuota(), clock });
    const originals = emittedReturnOriginals({ documents: h.fiscal, origins: h.origins, drafts: h.drafts, calculations: h.calculationSink });
    const dated = options.originalFactDate === undefined ? originals : {
      ...originals, load: async (...args: Parameters<typeof originals.load>) => {
        const loaded = await originals.load(...args);
        return { ...loaded, original: { ...loaded.original, factDate: options.originalFactDate! } };
      },
    };
    const deps = { backend: h.returnsBackend, documents: h.fiscal, originals: dated, drafts: h.drafts, preview, issuance, providers: h.providers, clock };
    return { h, invoiced, returns: new FiscalReturnService(deps), complementary: new FiscalComplementaryService(deps) };
  }

  it('devolução e complementar de nota de 2026 de empresa do Simples pedidas em janeiro saem, sem aviso de trava (R-27-35)', async () => {
    const { h, invoiced, returns, complementary } = await returns2027();
    h.provider.issueScript = (_reference, type) => authorizedOutcome(type, 2);
    const ref = { source: 'emitida' as const, documentId: invoiced.document.id };
    const lines = [{ itemId: invoiced.items[0]!, quantity: '2' }];
    const seen = await returns.preview(h.actor(), ref, { lines });
    const returned = await returns.issue(h.actor(), ref, { lines, previewHash: seen.previewHash, idempotencyKey: key() });
    expect(returned.document).toMatchObject({ status: 'autorizada', purpose: 'devolucao', factDate: '2027-01-15' });
    h.provider.issueScript = (_reference, type) => authorizedOutcome(type, 3);
    const complement = { kind: 'valor' as const, itemId: invoiced.items[0]!, amountCents: 5_000, reason: 'Faltou parte do preço SINTETICO' };
    const extra = await complementary.preview(h.actor(), invoiced.document.id, complement);
    expect((await complementary.issue(h.actor(), invoiced.document.id, { ...complement, previewHash: extra.previewHash, idempotencyKey: key() })).document)
      .toMatchObject({ status: 'autorizada', purpose: 'complementar', factDate: '2027-01-15' });
    expect([seen.blocked, extra.blocked]).toEqual([undefined, undefined]);
    expect([...seen.preview.warnings, ...extra.preview.warnings].filter((text) => text.includes('não vai sair pelo DZ23'))).toEqual([]);
  });

  it('devolução e complementar de nota de 2026 pedidas depois da validade da liberação: a prévia avisa, a emissão trava e nenhum pedido fica gravado (R-27-25)', async () => {
    const { h, invoiced, returns, complementary } = await returns2027({ now: '2027-03-01T12:00:00.000Z' });
    const sent = h.provider.issued.length;
    const ref = { source: 'emitida' as const, documentId: invoiced.document.id };
    const lines = [{ itemId: invoiced.items[0]!, quantity: '2' }];
    const seen = await returns.preview(h.actor(), ref, { lines });
    expect(seen.preview.warnings[0]).toContain('a data da nota original é');
    expect(seen.preview.warnings[0]).toContain('a nota sairia em 01/03/2027');
    expectBlockedLate(await failure(returns.issue(h.actor(), ref, { lines, previewHash: seen.previewHash, idempotencyKey: key() })));
    const complement = { kind: 'valor' as const, itemId: invoiced.items[0]!, amountCents: 5_000, reason: 'Faltou parte do preço SINTETICO' };
    const extra = await complementary.preview(h.actor(), invoiced.document.id, complement);
    expect(extra.preview.warnings[0]).toContain('a nota sairia em 01/03/2027');
    expect([seen.blocked, extra.blocked]).toEqual([true, true]);
    expectBlockedLate(await failure(complementary.issue(h.actor(), invoiced.document.id, { ...complement, previewHash: extra.previewHash, idempotencyKey: key() })));
    expect(h.provider.issued).toHaveLength(sent);
    expect((await returns.related(h.actor(), invoiced.document.id)).items).toEqual([]);
  });

  it('em produção, a devolução de nota de 2026 não sai e vira uma pendência com os itens e o valor; pedir de novo no mesmo dia não repete', async () => {
    const { h, invoiced, returns, complementary } = await returns2027();
    const forIssue = h.providers.forIssue.bind(h.providers);
    h.providers.forIssue = async (...args: Parameters<typeof forIssue>) => ({ ...await forIssue(...args), environment: 'producao' as const });
    const sent = h.provider.issued.length;
    const ref = { source: 'emitida' as const, documentId: invoiced.document.id };
    const lines = [{ itemId: invoiced.items[0]!, quantity: '2' }];
    const seen = await returns.preview(h.actor(), ref, { lines });
    expect(seen.blocked).toBe(true);
    expect(h.returnsBackend.memory.held(), 'ver a prévia não guarda nada').toEqual([]);
    const ask = () => failure(returns.issue(h.actor(), ref, { lines, previewHash: seen.previewHash, idempotencyKey: key() }));
    const refused = await ask() as Error & { details: Record<string, unknown> };
    expectBlockedLate(refused);
    expect(refused.message).toMatch(/Tarefas.*estoque.*dinheiro/su);
    await ask();
    const [task, ...others] = h.returnsBackend.memory.held();
    expect(others).toEqual([]);
    expect(refused.details.taskId).toBe(task!.id);
    expect(task!.data).toMatchObject({ type: 'devolucao_aguarda_liberacao', status: 'open', priority: 'alta', documentId: invoiced.document.id, kind: 'devolucao',
      lines: [{ itemId: invoiced.items[0]!, quantity: '2' }], amountCents: seen.preview.result.totals.documentCents });
    expect(task!.data.title).toMatch(/^Contador: devolução da nota/u);
    expect(task!.data.description).toMatch(/Estoque.*Financeiro/su);
    const complement = { kind: 'valor' as const, itemId: invoiced.items[0]!, amountCents: 5_000, reason: 'Faltou parte do preço SINTETICO' };
    const extra = await complementary.preview(h.actor(), invoiced.document.id, complement);
    expectBlockedLate(await failure(complementary.issue(h.actor(), invoiced.document.id, { ...complement, previewHash: extra.previewHash, idempotencyKey: key() })));
    expect(h.returnsBackend.memory.held().map((item) => item.data.kind)).toEqual(['devolucao', 'complementar']);
    expect(h.provider.issued).toHaveLength(sent);
    expect((await returns.related(h.actor(), invoiced.document.id)).items).toEqual([]);
  });

  it('devolução e complementar de nota de 2026 pedidas em 31/12/2026 saem, com a data do dia e as regras da original', async () => {
    const { h, invoiced, returns, complementary } = await returns2027({ now: '2026-12-31T20:00:00.000Z' });
    h.provider.issueScript = (_reference, type) => authorizedOutcome(type, 2);
    const ref = { source: 'emitida' as const, documentId: invoiced.document.id };
    const lines = [{ itemId: invoiced.items[0]!, quantity: '2' }];
    const seen = await returns.preview(h.actor(), ref, { lines });
    const returned = await returns.issue(h.actor(), ref, { lines, previewHash: seen.previewHash, idempotencyKey: key() });
    expect(returned.document).toMatchObject({ status: 'autorizada', purpose: 'devolucao', factDate: '2026-12-31', previewHash: seen.previewHash });
    h.provider.issueScript = (_reference, type) => authorizedOutcome(type, 3);
    const complement = { kind: 'valor' as const, itemId: invoiced.items[0]!, amountCents: 5_000, reason: 'Faltou parte do preço SINTETICO' };
    const extra = await complementary.preview(h.actor(), invoiced.document.id, complement);
    expect((await complementary.issue(h.actor(), invoiced.document.id, { ...complement, previewHash: extra.previewHash, idempotencyKey: key() })).document)
      .toMatchObject({ status: 'autorizada', purpose: 'complementar', factDate: '2026-12-31' });
  });

  it('devolução e complementar de nota de 2027 ficam travadas', async () => {
    const { h, invoiced, returns, complementary } = await returns2027({ originalFactDate: FACT_2027 });
    const sent = h.provider.issued.length;
    const ref = { source: 'emitida' as const, documentId: invoiced.document.id };
    const lines = [{ itemId: invoiced.items[0]!, quantity: '2' }];
    const seen = await returns.preview(h.actor(), ref, { lines });
    expectBlocked(await failure(returns.issue(h.actor(), ref, { lines, previewHash: seen.previewHash, idempotencyKey: key() })));
    const complement = { kind: 'valor' as const, itemId: invoiced.items[0]!, amountCents: 5_000, reason: 'Faltou parte do preço SINTETICO' };
    const extra = await complementary.preview(h.actor(), invoiced.document.id, complement);
    expectBlocked(await failure(complementary.issue(h.actor(), invoiced.document.id, { ...complement, previewHash: extra.previewHash, idempotencyKey: key() })));
    expect(h.provider.issued).toHaveLength(sent);
    expect((await returns.related(h.actor(), invoiced.document.id)).items, 'pedido recusado não fica gravado').toEqual([]);
  });

  it('nota manual não ganha passagem por dizer que a original é de 2026', async () => {
    const env = anyModel({ factDate: FACT_2027, origin: { payload: { fiscal: { originalFactDate: '2026-12-10' } } } });
    expectBlocked(await failure(env.issue('nfe')));
    await expectNothingLeft(env);
  });
});

/* ------------------------------------------------------------------------------------------------
 * Data do fato e data da emissão (R-27-25), as duas no fuso do estabelecimento
 * ---------------------------------------------------------------------------------------------- */

describe('R27-A1: quem decide são a data do fato e a da emissão', () => {
  it.each([
    ['23h30 de 31/12 em Rio Branco', '2027-01-01T04:30:00.000Z', 'America/Rio_Branco', '2026-12-31', true],
    ['o mesmo instante em São Paulo (01h30 de 01/01)', '2027-01-01T04:30:00.000Z', 'America/Sao_Paulo', '2027-01-01', false],
    ['23h59min59 de 31/12 em São Paulo', '2027-01-01T02:59:59.000Z', 'America/Sao_Paulo', '2026-12-31', true],
    ['00h00 de 01/01 em São Paulo', '2027-01-01T03:00:00.000Z', 'America/Sao_Paulo', '2027-01-01', false],
    ['23h59min59 de 31/12 em Rio Branco', '2027-01-01T04:59:59.000Z', 'America/Rio_Branco', '2026-12-31', true],
    ['00h00 de 01/01 em Rio Branco', '2027-01-01T05:00:00.000Z', 'America/Rio_Branco', '2027-01-01', false],
  ] as const)('%s', async (_label, instant, timeZone, expected, passes) => {
    const factDate = fiscalFactDate({ kind: 'nfe', issuedAt: new Date(instant), timeZone });
    expect(factDate).toBe(expected);
    const env = anyModel({ factDate, now: instant, timeZone });
    if (passes) expect((await env.issue('nfe')).document.status).toBe('autorizada');
    else expectBlocked(await failure(env.issue('nfe')));
  });

  it('basta uma das duas datas: fato de 2027 em dezembro trava; fato de 2026 em março também (R-27-25)', async () => {
    const early = anyModel({ factDate: '2027-01-01', now: '2026-12-22T12:00:00.000Z' });
    expectBlocked(await failure(early.issue('nfe')));
    const late = anyModel({ factDate: '2026-12-31', now: '2027-03-10T12:00:00.000Z' });
    expectBlockedLate(await failure(late.issue('nfe')));
    await expectNothingLeft(late);
  });

  it.each([
    ['America/Noronha', '2027-01-01T01:59:59.000Z', '2027-01-01T02:00:00.000Z'],
    ['America/Sao_Paulo', '2027-01-01T02:59:59.000Z', '2027-01-01T03:00:00.000Z'],
    ['America/Manaus', '2027-01-01T03:59:59.000Z', '2027-01-01T04:00:00.000Z'],
    ['America/Rio_Branco', '2027-01-01T04:59:59.000Z', '2027-01-01T05:00:00.000Z'],
  ])('fato de 2026 em %s: sai até o último segundo de 31/12 dali e trava no primeiro de janeiro', async (timeZone, last, first) => {
    expect((await anyModel({ factDate: '2026-12-31', now: last, timeZone }).issue('nfe')).document.status).toBe('autorizada');
    const env = anyModel({ factDate: '2026-12-31', now: first, timeZone });
    expectBlockedLate(await failure(env.issue('nfe')));
    await expectNothingLeft(env);
  });

  it('o relógio que vira durante o cálculo trava: quem decide é a hora que vai na nota', async () => {
    const env = anyModel({ factDate: '2026-12-31', now: '2027-01-01T02:59:59.900Z' });
    vi.spyOn(env.service['deps'].composer, 'preflight').mockImplementation(async () => { env.at('2027-01-01T03:00:00.100Z'); return {}; });
    expectBlockedLate(await failure(env.issue('nfe')));
    await expectNothingLeft(env);
    vi.restoreAllMocks();
  });

  it('só uma linha do arquivo que aceite este caso abre; nenhuma outra liberação serve', async () => {
    const file = JSON.parse(readFileSync(join(BACKEND, 'data', 'liberacao-fiscal', 'reforma-2027.json'), 'utf8')) as Record<string, unknown>;
    const common = { contribuinte: 'lucro_presumido', modelo: 'nfe', emissores: ['open_notas_br'], evidencia: 'SINTETICO de teste', liberadoEm: '2026-12-30' };
    const gates = (...operations: string[]) => createReleaseGates({ ...file, liberacoes: [{ ...common, modoPreco: 'inclui', finalidades: ['normal'] }],
      liberacoesOperacaoAnterior: operations.map((operacao) => ({ ...common, operacao, validaAte: '2027-02-28' })) });
    const profile = { regime: 'lucro_presumido', crt: '3', ibsCbsRegime: 'regular' } as const;
    expectBlockedLate(await failure(anyModel({ factDate: '2026-12-31', gates: gates('devolucao', 'complementar'), profile }).issue('nfe')));
    const tardia = (recordedAt?: string) => anyModel({ factDate: '2026-12-31', gates: gates('nota_tardia'), profile, ...(recordedAt ? { origin: { recordedAt } } : {}) }).issue('nfe');
    expect((await tardia('2026-12-31T20:00:00.000Z')).document.status).toBe('autorizada');
    // Emissão avulsa e venda digitada depois: a data do fato sozinha não abre.
    for (const recordedAt of [undefined, '2027-01-04T12:00:00.000Z']) expectBlocked(await failure(tardia(recordedAt)));
  });
});

/* ------------------------------------------------------------------------------------------------
 * Rotina em segundo plano, API e mensagem
 * ---------------------------------------------------------------------------------------------- */

describe('R27-A1: emissão automática', () => {
  it('venda recebida em janeiro, de 2027 ou de 2026, vira pendência com o motivo, a fila anda e nada sai (R-27-25)', async () => {
    const env = await sales2027({ now: JANUARY });
    let now = new Date(JANUARY);
    const auto = inMemoryAutoIssueBackend(() => now);
    const approvals = new StandingApprovalService({ backend: auto, establishments: async (_scope, id) => (id === MATRIZ
      ? { id: MATRIZ, name: 'Matriz SINTETICO', cnpj: '12345678000195', active: true, headOffice: true } : null) });
    const port = createAutoIssueIssuer({
      backend: env.fiscal, origins: env.origins, originFiscal: env.service, issuance: env.issuance, links: env.links, headOffice: env.drafts.headOffice,
      sales: { saleContract: async () => null, contractBillings: async () => [] },
    });
    const consumer = new FiscalAutoIssueConsumer({ backend: auto, approvals, port, clock: { now: () => now } });
    const scope = { trigger: 'ao_receber' as const, models: ['nfe' as const] };
    const seen = await approvals.preview(SCOPE, MATRIZ, scope);
    await approvals.enable({ scope: SCOPE, actorId: 'user-dono', audit: async () => undefined }, MATRIZ, { ...scope, previewHash: seen.previewHash, confirm: true, idempotencyKey: key() });
    const settle = (saleId: string): AutoIssueEvent => {
      const financeDocumentId = randomUUID();
      auto.memory.financeDocuments.push({ id: financeDocumentId, origin: 'venda', originRef: saleId, ...SCOPE });
      return auto.memory.pushEvent(SCOPE, { id: randomUUID(), type: 'finance.settlement.created', financeDocumentId, recordedAt: '2027-01-15T12:30:00.000Z' });
    };
    const blockedSale = await env.saleOn(FACT_2027, env.mesa.id, { ruleId: NFE_RULE });
    const blockedEvent = settle(blockedSale.id);
    now = new Date('2027-01-15T13:00:00.000Z');
    const run = () => consumer.run(SCOPE, { audit: async () => undefined, issueAudit: async () => undefined });
    expect(await run()).toMatchObject({ processed: 1, issued: 0, pendings: 1, blocked: false, failed: 0, cursor: blockedEvent.seq });
    const [pending] = await auto.repository.listPendings(undefined, SCOPE, { limit: 10 });
    expect(pending).toMatchObject({ reasonCode: BLOCKED, originId: blockedSale.id, status: 'aberta' });
    expect(pending!.message).toMatch(/^Nota não emitida automaticamente: .*outro sistema/u);
    await expectNothingLeft(env);

    env.context.state.operations.get(NFE_RULE)!.pisCofins.cst = '01';
    const lateSale = await env.saleOn('2026-12-31', env.mesa.id, { ruleId: NFE_RULE });
    settle(lateSale.id);
    expect(await run()).toMatchObject({ processed: 1, issued: 0, pendings: 1, failed: 0 });
    const late = (await auto.repository.listPendings(undefined, SCOPE, { limit: 10 })).find((item) => item.originId === lateSale.id);
    expect(late).toMatchObject({ reasonCode: BLOCKED, status: 'aberta' });
    expect(late!.message).toMatch(/^Nota não emitida automaticamente: .*a nota sairia em 15\/01\/2027.*contador/u);
    await expectNothingLeft(env);
  });
});

describe('R27-A1: resposta da API', () => {
  const closers: Array<() => Promise<void>> = [];
  afterEach(async () => {
    vi.restoreAllMocks();
    while (closers.length > 0) await closers.pop()!();
  });

  it('POST /api/fiscal/v2/documents: o dono recebe 409 com o motivo e o que fazer; nem ele passa', async () => {
    let now = new Date(JANUARY);
    const provider = new FakeFiscalProvider();
    const composer = fakeComposer();
    const deps = { backend: inMemoryFiscalIssuanceBackend(), composer, calculations: calculations(), providers: fakeResolver(provider), quota: fakeQuota(),
      clock: { now: () => now }, audit: { record: async () => undefined } };
    const context = await buildTestApp({}, { ...accessTestMemberData(), fiscalDocuments: deps } as Parameters<typeof buildTestApp>[1]);
    closers.push(() => context.close());
    await context.app.ready();
    vi.spyOn(context.app.access, 'forRequest').mockImplementation(async (request): Promise<EffectiveAccess> => {
      const profile = PRESET_PROFILES[ACCESS_TEST_MEMBERS[request.actor!.id as AccessTestMember].preset];
      return { profileId: 'preset', profileName: profile.name, isOwner: true, grants: profile.grants.map((grant) => ({ ...grant, actions: [...grant.actions] })),
        scopes: { bankAccountIds: 'all', costCenterIds: 'all' } } as EffectiveAccess;
    });
    const body = (factDate: string) => ({
      idempotencyKey: key(), previewHash: composer.previewHash(), type: 'nfe', establishmentId: SINTETICO_EST, manualOperationId: randomUUID(),
      manual: { factDate, recipientPartyId: null, items: [{ itemId: '1', description: 'Serviço SINTETICO', quantity: '1.0000', unitPriceCents: 10_000, productId: null }] },
    });
    const refused = await sendAs(context.app, 'admin-1', { method: 'POST', url: '/api/fiscal/v2/documents', payload: body(FACT_2027) });
    expect(refused.statusCode, refused.body).toBe(409);
    const { error } = JSON.parse(refused.body) as { error: { code: string; message: string; details?: Record<string, unknown> } };
    expect(error.code).toBe(BLOCKED);
    expect(error.message).toContain('NF-e');
    expect(error.message).toContain('04/01/2027');
    expect(error.message).toContain('Nada foi enviado');
    expect(error.message).toContain('outro sistema');
    expect(error.details).toMatchObject({ factDate: FACT_2027, model: 'nfe', nextStep: expect.stringContaining('outro sistema') });
    expect(provider.issued).toEqual([]);
    // R-27-25: a operação de 2026 emitida em janeiro também recebe 409, com as duas datas; em dezembro ela sai.
    const late = await sendAs(context.app, 'admin-1', { method: 'POST', url: '/api/fiscal/v2/documents', payload: body('2026-12-31') });
    expect(late.statusCode, late.body).toBe(409);
    expect((JSON.parse(late.body) as { error: unknown }).error).toMatchObject({ code: BLOCKED, message: expect.stringMatching(/31\/12\/2026.*sairia em 15\/01\/2027.*contador/u),
      details: { factDate: '2026-12-31', issuedOn: '2027-01-15', model: 'nfe', nextStep: expect.stringContaining('outro sistema') } });
    expect(provider.issued).toEqual([]);
    now = new Date('2026-12-31T20:00:00.000Z');
    const accepted = await sendAs(context.app, 'admin-1', { method: 'POST', url: '/api/fiscal/v2/documents', payload: body('2026-12-31') });
    expect(accepted.statusCode, accepted.body).toBe(201);
    expect({ ...ACCESS_TEST_MEMBERS['admin-1'], tenant: ACCESS_TEST_TENANT, company: ACCESS_TEST_COMPANY }).toBeDefined();
  });
});

/* ------------------------------------------------------------------------------------------------
 * Só o arquivo de liberação abre
 * ---------------------------------------------------------------------------------------------- */

describe('R27-A1: só o arquivo de liberação abre', () => {
  const SIMPLES = { regime: 'simples_nacional', crt: '1', pisCofinsRegime: 'simples', ibsCbsRegime: 'simples' } as const;

  /** Arquivo de teste em memória: o de verdade mais uma linha. O arquivo versionado não é tocado. */
  function gatesWith(line: Record<string, unknown>): ReleaseGates {
    const file = JSON.parse(readFileSync(join(BACKEND, 'data', 'liberacao-fiscal', 'reforma-2027.json'), 'utf8')) as { liberacoes: unknown[] };
    return createReleaseGates({ ...file, liberacoes: [line] });
  }
  const LINE = { contribuinte: 'simples_guia_unica', modelo: 'nfe', modoPreco: null, finalidades: ['normal'], emissores: ['open_notas_br'], evidencia: 'SINTETICO de teste', liberadoEm: '2026-12-30' };

  it('Simples na guia única com a regra de 2027 carregada: travado pelo arquivo de verdade, emitido com a linha aberta', async () => {
    const closed = await sales2027({ profile: SIMPLES });
    const sale = await closed.saleOn(FACT_2027, closed.mesa.id, { ruleId: NFE_RULE });
    expectBlocked(await failure(closed.emit({ kind: 'venda', id: sale.id }, 'nfe')));
    await expectNothingLeft(closed);

    const open = await sales2027({ profile: SIMPLES, gates: gatesWith(LINE) });
    const same = await open.saleOn(FACT_2027, open.mesa.id, { ruleId: NFE_RULE });
    expect((await open.emit({ kind: 'venda', id: same.id }, 'nfe')).document).toMatchObject({ status: 'autorizada', factDate: FACT_2027 });
  });

  it('a linha aberta não vale para outro contribuinte, outro modelo, outro emissor nem outra finalidade', async () => {
    const gates = gatesWith(LINE);
    const real = anyModel({ factDate: FACT_2027, gates, profile: { regime: 'lucro_real', pisCofinsRegime: 'nao_cumulativo' } });
    expectBlocked(await failure(real.issue('nfe')));
    await expectNothingLeft(real);
    const hybrid = anyModel({ factDate: FACT_2027, gates, profile: { ...SIMPLES, ibsCbsRegime: 'simples_hibrido' } });
    expectBlocked(await failure(hybrid.issue('nfe')));
    expectBlocked(await failure(anyModel({ factDate: FACT_2027, gates, profile: SIMPLES }).issue('nfce')));
    const focus = Object.assign(new FakeFiscalProvider(), { id: 'focus_nfe' as const }) as unknown as FakeFiscalProvider;
    const reserve = anyModel({ factDate: FACT_2027, gates, profile: SIMPLES, provider: focus });
    expectBlocked(await failure(reserve.issue('nfe')));
    await expectNothingLeft(reserve);
    expectBlocked(await failure(anyModel({ factDate: FACT_2027, gates, profile: SIMPLES, origin: { payload: { fiscal: { originalFactDate: FACT_2027 } } } }).issue('nfe', { kind: 'devolucao' })));
    expect((await anyModel({ factDate: FACT_2027, gates, profile: SIMPLES }).issue('nfe')).document.status).toBe('autorizada');
  });

  it('reenvio com a mesma referência: a linha tem de valer para o emissor que recebeu a nota', async () => {
    const gates = gatesWith(LINE);
    for (const id of ['open_notas_br', 'focus_nfe'] as const) {
      const provider = Object.assign(new FakeFiscalProvider(), { id }) as unknown as FakeFiscalProvider;
      const env = anyModel({ factDate: '2026-12-31', now: '2027-01-01T02:58:00.000Z', gates, profile: SIMPLES, provider });
      env.provider.issueScript = () => new ProviderError('FISCAL_PROVIDER_CONNECTION_LOST');
      const { document } = await env.issue('nfe');
      env.provider.consultScript = () => outcome('erro_envio', { providerStatus: 'nao_localizada', httpStatus: 404 });
      env.at('2027-01-01T03:10:00.000Z');
      await env.service.recheckDue(SCOPE, { audit: async () => undefined });
      env.fact(FACT_2027);
      env.provider.issueScript = (_reference, type) => authorizedOutcome(type);
      const again = env.service.retryAfterRejection(env.actor, document.id, { previewHash: env.composer.previewHash(), idempotencyKey: key() });
      if (id === 'focus_nfe') expectBlocked(await failure(again));
      else expect((await again).document).toMatchObject({ id: document.id, attempt: 1, status: 'autorizada' });
      expect(env.provider.issued).toHaveLength(id === 'focus_nfe' ? 1 : 2);
    }
  });

  it('contrato cobrado antes da virada fica travado mesmo com a linha aberta', async () => {
    const gates = gatesWith(LINE);
    const cycle = (dueDate: string) => anyModel({ factDate: '2027-01-01', gates, profile: SIMPLES, origin: { payload: { origin: { installments: [{ number: 1, dueDate, amountCents: 100 }] } } } });
    expectBlocked(await failure(cycle('2026-12-28').issue('nfe', { kind: 'contrato_ciclo' })));
    expect((await cycle('2027-01-10').issue('nfe', { kind: 'contrato_ciclo' })).document.status).toBe('autorizada');
  });
});

/* ------------------------------------------------------------------------------------------------
 * 2026 igual ao commit de partida
 * ---------------------------------------------------------------------------------------------- */

describe('R27-A1: 2026 igual', () => {
  it('nota manual de 31/12/2026: hash da prévia e corpo enviado fixados (PIS e COFINS sem o ICMS destacado na base)', async () => {
    const env = await sales2027({ cbs: false });
    env.context.state.operations.set(NFE_RULE, operationFor({ name: 'Venda de mercadoria SINTETICO', ibsCbs: { cstIbsCbs: '000', cclasstrib: '000001' } }));
    const fiscal = {
      operationRuleId: NFE_RULE, recipient: { kind: 'pj' as const, uf: 'SP', cityIbge: '3550308', icmsTaxpayer: '1' as const, finalConsumer: false },
      header: { freightCents: 0, insuranceCents: 0, otherCents: 0, discountCents: 0 },
      items: [{ itemId: '1', description: 'Mesa SINTETICO', ncm: '94036000', cest: null, origin: 0, nbs: null, lc116: null, cclasstrib: null, indOp: null, quantity: '1', unitCents: 100_000,
        discountCents: 0, selectiveTaxTrigger: false }],
    };
    const seen = await env.preview.preview(SCOPE, { establishmentId: MATRIZ, model: 'nfe', purpose: 'normal', factDate: '2026-12-31', draft: fiscal });
    const { document } = await env.issuance.issue(env.actor(), {
      origin: { kind: 'manual', id: '77777777-7777-4777-8777-777777777771', manual: { factDate: '2026-12-31', recipientPartyId: null, referencedDocumentId: null, notes: null, fiscal,
        items: [{ itemId: '1', description: 'Mesa SINTETICO', quantity: '1', unitPriceCents: 100_000, productId: null }] } },
      type: 'nfe', establishmentId: MATRIZ, previewHash: seen.previewHash, idempotencyKey: 'chave-r27a1-SINTETICO-2026-igual',
    });
    const body = createHash('sha256').update(JSON.stringify(env.provider.issued[0]!.document)).digest('hex');
    expect({ previewHash: document.previewHash, reference: document.reference, totals: document.totals, body }).toEqual({
      previewHash: 'ab61d3c77e4e9de73183350a7a541e81502a09df9f03b4ae7ec35df0b4d80383', reference: 'a50f7c5211c98172ad452b57cfd5c0fe',
      totals: { documentCents: 100_000, withheldCents: 0, expectedNetCents: 100_000 }, body: '97a77c2a4b8c6354aec02b09324408a6ded46eb356a9bb95cb81ffa736e7e551',
    });
  });
});

/* ------------------------------------------------------------------------------------------------
 * Vigia: caminho novo sem trava reprova
 * ---------------------------------------------------------------------------------------------- */

const sourcesOf = (directory: string): string[] => readdirSync(directory, { withFileTypes: true }).flatMap((entry) => {
  const path = join(directory, entry.name);
  if (entry.isDirectory()) return sourcesOf(path);
  return entry.name.endsWith('.ts') ? [path] : [];
});
const withoutComments = (text: string) => text.replace(/\/\*[\s\S]*?\*\//gu, '').replace(/^\s*\/\/.*$/gmu, '');

/** Onde aparece um trecho no código do servidor, com quantas vezes (fora de comentário). */
export function occurrences(pattern: RegExp, files: ReadonlyArray<{ path: string; text: string }>): Record<string, number> {
  const out: Record<string, number> = {};
  for (const { path, text } of files) {
    const count = [...withoutComments(text).matchAll(pattern)].length;
    if (count > 0) out[path] = count;
  }
  return out;
}

describe('R27-A1: vigia dos caminhos de emissão', () => {
  const files = sourcesOf(SRC).map((path) => ({ path: relative(BACKEND, path).replaceAll('\\', '/'), text: readFileSync(path, 'utf8') }));
  const SERVICE = 'api/src/fiscal/issuance/issuance.service.ts';
  const hint = 'Caminho de emissão novo: passe por FiscalIssuanceService.issue (que tem a trava) e acrescente o caminho e o teste dele aqui.';

  it('todo `.issue(` do servidor está nesta lista; só o serviço de emissão fala com o emissor', () => {
    // Uma linha por arquivo: o que é e que teste acima passa por ele. Os adaptadores têm o método `issue`, mas não o chamam.
    expect(occurrences(/\.issue\s*[!?]?\.?\(/gu, files), hint).toEqual({
      'api/src/auth/account-flows/password-reset-outbox.worker.ts': 1, // token de senha: não é nota
      [SERVICE]: 1, // o emissor, depois da trava
      'api/src/fiscal/events/returns/return.service.ts': 2, // devolução e complementar (nova e repetida)
      'api/src/fiscal/origins/auto-issue.consumer.ts': 1, // emissão automática → porta
      'api/src/fiscal/origins/auto-issue.issuer.ts': 1, // porta → serviço
      'api/src/fiscal/origins/origin-fiscal.service.ts': 1, // venda, contrato, PDV e OS
      'api/src/plugins/fiscal-documents.ts': 2, // manual e por origem (transporte, manifesto, DC-e, NFCom, NFGas)
      'api/src/plugins/fiscal-returns.ts': 3, // devolução de emitida, de recebida e complementar
      'api/src/plugins/sales-fiscal.ts': 1, // rotas da venda, do contrato e do PDV
    });
  });
  it('só o serviço de emissão reserva a nota', () => {
    const fiscal = files.filter((file) => file.path.startsWith('api/src/fiscal/') || file.path.startsWith('api/src/plugins/'));
    expect(occurrences(/\.insertReservation\s*\(/gu, fiscal), hint).toEqual({ [SERVICE]: 1 });
    expect(occurrences(/INSERT INTO (?:public\.)?fiscal_documents\b/giu, files.filter((file) => file.path.endsWith('.ts'))), hint)
      .toEqual({ 'api/src/fiscal/issuance/fiscal-document.repository.ts': 1 });
  });

  it('no serviço, a trava vem antes de escolher o emissor, de gastar a cota e de reservar', () => {
    const text = withoutComments(readFileSync(join(BACKEND, SERVICE), 'utf8'));
    const prepare = text.slice(text.indexOf('private async prepareIssue'), text.indexOf('private async checkOrigin'));
    const order = ['screenRelease(', 'composer.preflight', 'composer.compose(', 'assertReleased('].map((part) => prepare.indexOf(part));
    expect(order.every((position) => position > 0), String(order)).toBe(true);
    expect([...order].sort((a, b) => a - b)).toEqual(order);
    const reserve = text.slice(text.indexOf('private async reserveAndSend'), text.indexOf('private async applyLateSendResult'));
    expect(reserve.indexOf('this.prepareIssue(')).toBeGreaterThan(0);
    expect(reserve.indexOf('this.prepareIssue(')).toBeLessThan(reserve.indexOf('quota?.consume('));
    expect(occurrences(/this\.send\(/gu, [{ path: SERVICE, text }])).toEqual({ [SERVICE]: 1 });
  });

  it('quem monta o serviço de emissão e quem o chama está na lista, e ninguém troca a trava', () => {
    expect(occurrences(/new FiscalIssuanceService\b/gu, files), hint).toEqual({
      'api/src/fiscal/issuance/recheck.job.ts': 1,
      'api/src/fiscal/origins/auto-issue.runtime.ts': 1,
      'api/src/plugins/fiscal-documents.ts': 1,
      'api/src/plugins/fiscal-returns.ts': 1,
      'api/src/plugins/sales-fiscal.ts': 1,
    });
    expect(occurrences(/\bissuance\.issue\s*\(/gu, files), hint).toEqual({
      'api/src/fiscal/events/returns/return.service.ts': 2,
      'api/src/fiscal/origins/auto-issue.issuer.ts': 1,
      'api/src/fiscal/origins/origin-fiscal.service.ts': 1,
    });
    expect(occurrences(/\bcreateReleaseGates\b|\breleaseGates\s*[:=]/gu, files.filter((file) => !file.path.startsWith('api/src/fiscal/release-gates/') && file.path !== SERVICE)),
      'a trava de produção é a do arquivo versionado; só teste passa outra').toEqual({});
  });

  it('evento de nota não vira emissão: EPEC e outros eventos que emitem não são pedidos pelo DZ23', () => {
    expect(occurrences(/\.registerEvent\s*!?\(/gu, files), hint).toEqual({
      'api/src/fiscal/manifest/mdfe-events.service.ts': 1, // encerramento, condutor e DF-e de MDF-e já autorizado
      'api/src/fiscal/providers/open-notas/v2/client.ts': 2, // cancelamento e carta de correção
      'api/src/fiscal/transport/cte-events.ts': 1, // comprovante de entrega de CT-e já autorizado
    });
    const outsideProviders = files.filter((file) => file.path.startsWith('api/src/fiscal/') && !file.path.startsWith('api/src/fiscal/providers/'));
    expect(occurrences(/kind:\s*'epec'/gu, outsideProviders), hint).toEqual({});
  });

  it('o caminho antigo da Focus continua só de leitura', () => {
    const legacy = files.filter((file) => file.path.startsWith('api/src/fiscal-focus/') || file.path === 'api/src/plugins/public-fiscal-focus.ts');
    expect(legacy.length).toBeGreaterThan(5);
    expect(occurrences(/\.(?:issue|submit|emit|createDocument|submitDocument)\s*\(/gu, legacy), hint).toEqual({});
  });

  it('o próprio vigia acusa um caminho novo', () => {
    expect(occurrences(/\.issue\s*[!?]?\.?\(/gu, [{ path: 'novo.ts', text: 'await resolved.client.issue(ctx, req); // x' }])).toEqual({ 'novo.ts': 1 });
    expect(occurrences(/\bissuance\.issue\s*\(/gu, [{ path: 'novo.ts', text: '/* issuance.issue( */ await this.deps.issuance.issue(ctx, {})' }])).toEqual({ 'novo.ts': 1 });
  });
});
