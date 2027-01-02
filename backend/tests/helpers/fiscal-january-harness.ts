import {
  FiscalCancellationService,
} from '../../api/src/fiscal/events/index.js';
import {
  FiscalComplementaryService,
  FiscalReturnService,
  emittedReturnOriginals,
  inMemoryFiscalReturnBackend,
  withFiscalReturns,
} from '../../api/src/fiscal/events/returns/index.js';
import { FiscalIssuanceService, createTaxFiscalDocumentComposer } from '../../api/src/fiscal/issuance/index.js';
import { OriginFiscalService, withOriginDrafts } from '../../api/src/fiscal/origins/index.js';
import { FiscalPreviewService } from '../../api/src/fiscal/tax-engine/preview.service.js';
import { MATRIZ, catalogRepository, officialCodeLookup, operationFor, profileFor, recordScenarioRules, resolverOf } from './fiscal-cenarios.js';
import { cancelRegistered } from './fiscal-cancellation-fakes.js';
import { authorizedOutcome, fakeQuota } from './fiscal-issuance-fakes.js';
import { COMPLEMENTARY_RULE, NFE_MODEL_CAPABILITIES, RETURN_PURCHASE_RULE, RETURN_RULE } from './fiscal-return-harness.js';
import { NFE_RULE, salesFiscalHarness } from './sales-fiscal-harness.js';

import type { FiscalReturnBackend, HeldReturnEffectsPort, ReceivedReturnSource } from '../../api/src/fiscal/events/returns/index.js';
import type { FiscalIssuanceBackend, FiscalScope } from '../../api/src/fiscal/issuance/index.js';
import type { FiscalReturnEffectsPort } from '../../api/src/fiscal/issuance/fiscal-document.types.js';
import type { FiscalProfileVersion } from '../../api/src/fiscal/profile/fiscal-profile.types.js';
import type { TaxCalculationRepository } from '../../api/src/fiscal/tax-engine/calculation.repository.js';
import type { ItemTaxLine } from '../../api/src/fiscal/tax-engine/calculation.types.js';
import type { SalesDocumentCommand } from '../../api/src/sales/sales.service.js';
import type { ScenarioRule } from './fiscal-cenarios.js';

/*
 * R27-JAN: venda faturada em dezembro de 2026 e devolução/complementar com o relógio andando para janeiro de 2027. Prévia, emissão,
 * devolução e cancelamento REAIS; provedor falso, tudo em memória. Quem abre a trava é o teste (arquivo de liberação em memória, por
 * `vi.mock` do JSON); aqui nada a contorna. Dados SINTETICOS.
 */
/** Vale para o arquivo de teste inteiro: no banco, chave de envio e chave de acesso não se repetem entre os cenários. */
let seq = 0;

export interface JanuaryStorage {
  documents: FiscalIssuanceBackend;
  returns: FiscalReturnBackend;
  calculations: TaxCalculationRepository<unknown>;
}
type RuleOverrides = NonNullable<Parameters<typeof operationFor>[0]>;
const REFORM = { cstIbsCbs: '000', cclasstrib: '000001' };
export const DECEMBER = '2026-12-20T12:00:00.000Z';
export const JANUARY = '2027-01-15T12:00:00.000Z';
/** CBS e IBS já cobrados; PIS e COFINS acabados. */
export const MARCH = '2027-03-15T12:00:00.000Z';

export const LUCRO_REAL: Partial<FiscalProfileVersion> = { regime: 'lucro_real', crt: '3', pisCofinsRegime: 'nao_cumulativo', ibsCbsRegime: 'regular' };
export const SIMPLES: Partial<FiscalProfileVersion> = { regime: 'simples_nacional', crt: '1', pisCofinsRegime: 'simples', ibsCbsRegime: 'simples' };
export const MEI: Partial<FiscalProfileVersion> = { regime: 'mei', crt: '4', pisCofinsRegime: 'simples', ibsCbsRegime: 'simples' };

const ICMS_SP: ScenarioRule = { id: 'empresa.icms.interna.sp.SINTETICO', sintetico: true, taxKind: 'icms', match: { ufOrigin: 'SP', ufDestination: 'SP' }, ratePpm: 180000 };

const QUIET_EFFECTS: HeldReturnEffectsPort<unknown> = { recordReturn: async () => ({ outcome: 'sem_efeito', replayed: false }), handDiscountCents: async () => 0, undoHeld: async () => undefined };

export async function januaryHarness(scope: FiscalScope, options: {
  profile?: Partial<FiscalProfileVersion>; sale?: RuleOverrides; back?: RuleOverrides; purchase?: RuleOverrides; complement?: RuleOverrides;
  rules?: ScenarioRule[]; received?: ReceivedReturnSource;
  /** Alíquota interna de SP, no lugar dos 18%: para a regra cadastrada mudar entre a venda e a devolução. */
  icms?: ScenarioRule[];
  /** Armazenamento do Postgres (teste de integração); sem isto, tudo em memória. */
  storage?: JanuaryStorage;
  /** Efeito financeiro da devolução autorizada. */
  returnEffects?: FiscalReturnEffectsPort;
  /** Financeiro da devolução guardada. Padrão: aceita e não anota. */
  heldEffects?: HeldReturnEffectsPort<unknown>;
} = {}) {
  const time = { value: new Date(DECEMBER) };
  const h = await salesFiscalHarness(scope, { recordedNow: () => new Date(time.value) });
  const clock = { now: () => new Date(time.value) };
  if (options.profile) h.context.state.profiles.set(MATRIZ, profileFor(MATRIZ, options.profile));
  const set = (id: string, base: RuleOverrides, extra: RuleOverrides = {}) => h.context.state.operations.set(id, operationFor({ id, ibsCbs: REFORM, ...base, ...extra }));
  set(NFE_RULE, { name: 'Venda SINTETICO' }, options.sale);
  set(RETURN_RULE, { name: 'Devolução de venda SINTETICO', purpose: 'devolucao', cfopInternal: '1202', cfopInterstate: '2202', cfopExport: null, pisCofins: { cst: '08' } }, options.back);
  set(RETURN_PURCHASE_RULE, { name: 'Devolução de compra SINTETICO', purpose: 'devolucao', cfopInternal: '5202', cfopInterstate: '6202', cfopExport: null, pisCofins: { cst: '08' } }, options.purchase);
  set(COMPLEMENTARY_RULE, { name: 'Complemento SINTETICO', purpose: 'complementar', pisCofins: { cst: '08' } }, options.complement);

  const taxRules = catalogRepository();
  recordScenarioRules(taxRules, [...(options.icms ?? [ICMS_SP]), ...(options.rules ?? [])], scope);
  // O resolvedor recusa consulta com instante no futuro: o relógio dele anda junto.
  const resolver = { resolve: (...args: Parameters<ReturnType<typeof resolverOf>['resolve']>) => resolverOf(taxRules, time.value.toISOString()).resolve(...args) } as ReturnType<typeof resolverOf>;
  const preview = new FiscalPreviewService({ context: h.context, resolver, codes: () => officialCodeLookup(), clock });
  const base = h.provider.capabilities();
  h.provider.capabilities = () => ({ ...base, byModel: { ...base.byModel, nfe: NFE_MODEL_CAPABILITIES } });
  h.provider.issueScript = (_reference, type) => authorizedOutcome(type, ++seq, { authorizedAt: time.value.toISOString() });
  h.provider.cancelScript = (_reference, type) => cancelRegistered(type, ++seq, { registeredAt: time.value.toISOString() });

  const documents: FiscalIssuanceBackend = options.storage?.documents ?? h.fiscal;
  const calculations: TaxCalculationRepository<unknown> = options.storage?.calculations ?? h.calculationSink;
  const backend = options.storage?.returns ?? inMemoryFiscalReturnBackend(h.fiscal, h.calculationSink);
  const routing = withFiscalReturns({ origins: h.origins, composer: withOriginDrafts(createTaxFiscalDocumentComposer(preview), h.drafts) }, backend, h.drafts);
  const { saleMarks } = h;
  const issuance = new FiscalIssuanceService({ saleMarks, backend: documents, origins: routing.origins, composer: routing.composer, calculations,
    providers: h.providers, quota: fakeQuota(), clock, ...(options.returnEffects ? { returnEffects: options.returnEffects } : {}),
    // Em memória não há banco para ler o fuso: vale o do estabelecimento do cenário.
    ...(options.storage ? {} : { timeZones: { of: async (_tx: unknown, _scope: FiscalScope, id: string) => h.establishments.get(id)?.timeZone } }) });
  const service = new OriginFiscalService({ backend: documents, origins: h.origins, drafts: h.drafts, preview, issuance, links: h.links, clock, saleMarks });
  const originals = emittedReturnOriginals({ documents, origins: h.origins, drafts: h.drafts, calculations });
  const deps = { backend, documents, originals, ...(options.received ? { received: options.received } : {}), drafts: h.drafts, preview, issuance,
    providers: h.providers, clock, effects: options.heldEffects ?? QUIET_EFFECTS };
  const returns = new FiscalReturnService(deps);
  const complementary = new FiscalComplementaryService(deps);
  const cancellation = new FiscalCancellationService({ backend: documents, providers: h.providers, clock });
  const key = () => `chave-r27jan-SINTETICO-${String(++seq).padStart(6, '0')}`;

  /** Impostos gravados no cálculo da nota, por item. */
  const taxesOf = async (documentId: string): Promise<Record<string, ItemTaxLine[]>> => {
    const calculation = await documents.transaction(scope, async (tx) => (await calculations.get(tx, scope, (await documents.repository.findById(tx, scope, documentId))!.calculationId))!);
    return Object.fromEntries(calculation.result.items.map((item) => [item.itemId, item.taxes as ItemTaxLine[]]));
  };
  /** Venda faturada em NF-e. Os itens da nota voltam na ordem da venda, com o id da linha. */
  const invoiced = async (command: Pick<SalesDocumentCommand, 'items'> & Partial<SalesDocumentCommand>) => {
    const sale = await h.sales.create(h.salesContext(), { kind: 'venda', idempotencyKey: key(), partyId: h.cliente.id, ...command });
    const origin = { kind: 'venda' as const, id: sale.id };
    const seen = await service.preview(h.actor(), origin, { type: 'nfe' });
    const { document } = await service.issue(h.actor(), origin, { type: 'nfe', previewHash: seen.previewHash, idempotencyKey: key() });
    return { document, items: Object.keys(await taxesOf(document.id)), taxes: await taxesOf(document.id) };
  };
  const refOf = (documentId: string) => ({ source: 'emitida' as const, documentId });
  const giveBack = async (documentId: string, lines: Array<{ itemId: string; quantity: string }>) => {
    const seen = await returns.preview(h.actor(), refOf(documentId), { lines });
    const { document, request } = await returns.issue(h.actor(), refOf(documentId), { lines, previewHash: seen.previewHash, idempotencyKey: key() });
    return { document, request, seen, taxes: await taxesOf(document.id) };
  };
  const cancel = async (documentId: string) => {
    const seen = await cancellation.preview(h.actor(), documentId);
    return cancellation.cancel(h.actor(), documentId, { justification: 'Devolução SINTETICA cancelada', previewHash: seen.previewHash, idempotencyKey: key() });
  };
  return { ...h, preview, issuance, service, returnsBackend: backend, returns, complementary, taxesOf, invoiced, giveBack, cancel, refOf, key,
    at: (iso: string) => { time.value = new Date(iso); } };
}

export type JanuaryHarness = Awaited<ReturnType<typeof januaryHarness>>;

export const REFORM_KINDS = ['cbs', 'ibs_uf', 'ibs_mun'] as const;
/** Base, alíquota e valor de CBS e IBS, para comparar notas. */
export const reformOf = (taxes: readonly ItemTaxLine[]) => taxes.filter((line) => (REFORM_KINDS as readonly string[]).includes(line.taxKind))
  .map(({ taxKind, cst, baseCents, ratePpm, amountCents, informative, detail }) => ({ taxKind, cst, baseCents, ratePpm, amountCents, informative, ...(detail ? { detail } : {}) }));
