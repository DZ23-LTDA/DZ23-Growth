/**
 * F4-M5 (REQ-F4-112): compositor da NFCom (porta `FiscalDocumentComposer` da D4) e a prévia da tela — o MESMO cálculo,
 * o mesmo `previewHash` (regra 6).
 *
 *  1. a origem é o ciclo do contrato (`contrato_ciclo`, H1) com o enriquecimento da NFCom (assinante, perfis dos
 *     serviços, cobrança da competência); sem assinante → 422 NFCOM_SUBSCRIBER_MISSING; serviço sem perfil → 422;
 *  2. estabelecimento (A3), perfil fiscal (C2) e a regra de operação "Serviço de comunicação" vigente na data do fato
 *     (a escolhida na venda, se for de NFCom; senão a ÚNICA regra normal de NFCom);
 *  3. impostos pelo motor da M5 (`calculateTelecomTaxes`: ICMS da regra da empresa, PIS/COFINS, IBS/CBS, cClass na tabela
 *     oficial, FUST/FUNTTEL `pendente_fonte`) — recusa 422 TAX_CALCULATION_GAPS com TODAS as lacunas;
 *  4. corpo do `open_notas_br` (`buildNfcomDocument`) com o id do snapshot do cálculo (C1) e o `dhEmi` no fuso do
 *     estabelecimento.
 * Não muda a máquina de estados da D4: só implementa a porta.
 */
import { multiplyQuantity } from '../../../../shared/src/money.js';
import { FiscalIssuanceError } from '../issuance/fiscal-document.types.js';
import { originPayloadOf } from '../origins/origin-composer.js';
import { originIdentificationOf } from '../origins/origin-identification.js';
import { buildTaxCalculationSnapshot } from '../tax-engine/calculation.repository.js';
import { calculateTelecomTaxes } from '../tax-engine/telecom/telecom-tax.js';
import { chargedReformCents, UtilityTaxInputError } from '../tax-engine/utility/utility-tax.js';
import { FiscalPreviewError } from '../tax-engine/preview.service.js';
import { boundEngine, refusedUtility, utilityCalculationSnapshot, utilityPreviewHash, utilityRuleSources } from '../tax-engine/utility/utility-snapshot.js';
import { TaxRuleError } from '../tax-rules/tax-rule.types.js';
import { buildNfcomDocument } from './nfcom-document.builder.js';
import { NFCOM_ENRICHMENT } from './nfcom-origin.enricher.js';
import { TelecomError, ufOfCity } from './nfcom.types.js';

import type { Establishment } from '../../establishments/establishment.types.js';
import type { FiscalDocumentComposer, FiscalDocumentComposition, FiscalOriginActor, FiscalOriginSnapshot, FiscalScope } from '../issuance/fiscal-document.types.js';
import type { OriginDraftDependencies } from '../origins/origin-composer.js';
import type { OriginFiscalPayload } from '../origins/origin.types.js';
import type { OperationRule } from '../profile/fiscal-profile.types.js';
import type { TaxGap } from '../tax-engine/calculation.types.js';
import type { FiscalPreviewDependencies, RuleSourceView } from '../tax-engine/preview.service.js';
import type { UtilityTaxSuccess } from '../tax-engine/utility/utility-tax.js';
import type { NfcomEnrichment } from './nfcom.types.js';

/** tpAssinante 5 (MOC NFCom 1.00a Anexo I, campo 63): órgão da administração pública estadual, suas fundações e autarquias. */
const STATE_PUBLIC_BODY = '5';

export interface UtilityComposerDependencies {
  /** Estabelecimento (A3) e regras de operação vigentes (C2) — as MESMAS peças do rascunho da H1. */
  drafts: OriginDraftDependencies;
  /** Perfil fiscal, resolvedor da C1, tabelas oficiais e relógio injetado (as MESMAS peças da prévia da C5). */
  engine: FiscalPreviewDependencies;
}

export interface UtilityComposeRequest {
  scope: FiscalScope;
  actorId: string;
  origin: FiscalOriginSnapshot;
  establishmentId: string;
  /** Instante de conhecimento: o da D4 na emissão; na prévia, o relógio injetado. */
  knownAt?: Date;
}

/** O que a tela mostra e a emissão usa. */
export interface UtilityComposition extends FiscalDocumentComposition {
  model: 'nfcom' | 'nfgas';
  factDate: string;
  knownAt: string;
  taxes: UtilityTaxSuccess;
  rules: Array<{ id: string; version: number; source: RuleSourceView }>;
  warnings: string[];
}

/** Contexto comum da NFCom e da NFGas: estabelecimento, perfil, regra de operação do modelo e a identificação. */
export async function utilityContext(deps: UtilityComposerDependencies, tx: unknown, request: UtilityComposeRequest, model: 'nfcom' | 'nfgas') {
  const label = model === 'nfcom' ? 'NFCom' : 'NFGas';
  if (request.origin.kind !== 'contrato_ciclo') {
    throw new FiscalIssuanceError('FISCAL_ORIGIN_KIND_NOT_AVAILABLE', `A ${label} sai do ciclo (competência) de um contrato recorrente. Emita a partir do ciclo do contrato.`,
      { originKind: request.origin.kind });
  }
  const knownAt = checkedKnownAt(deps.engine.clock, request.knownAt);
  const payload = originPayloadOf(request.origin);
  const establishment = await deps.drafts.establishment(request.scope, request.establishmentId, tx);
  if (!establishment) throw new FiscalIssuanceError('FISCAL_ESTABLISHMENT_NOT_FOUND');
  const gaps: TaxGap[] = [];
  if (!establishment.active) gaps.push({ code: 'TAX_SETUP_MISSING', itemId: null, taxKind: null, message: `O estabelecimento ${establishment.name} está inativo.` });
  if (!establishment.uf || !establishment.cityIbge) {
    gaps.push({ code: 'TAX_SETUP_MISSING', itemId: null, taxKind: null, message: 'Complete a UF e o município (IBGE) do estabelecimento em Configurações fiscais.' });
  }
  if (!payload.recipient) gaps.push({ code: 'TAX_SETUP_MISSING', itemId: null, taxKind: null, message: `A ${label} precisa do cliente identificado (CPF ou CNPJ) no contrato.` });
  const operation = chooseOperation(await deps.drafts.operationRules(request.scope, request.origin.factDate, tx), payload, model, gaps);
  if (gaps.length > 0 || !operation) throw refusedUtility(gaps);
  const profile = await deps.engine.context.profileAt(request.scope, establishment.id, request.origin.factDate, knownAt);
  const identification = originIdentificationOf(request.origin, payload, establishment, knownAt);
  return { knownAt, payload, establishment: establishment as Establishment & { uf: string; cityIbge: string }, operation, profile, identification };
}

/** A regra escolhida na venda, se for do modelo; senão a ÚNICA regra normal do modelo vigente na data. */
function chooseOperation(rules: readonly OperationRule[], payload: OriginFiscalPayload, model: 'nfcom' | 'nfgas', gaps: TaxGap[]): OperationRule | null {
  const label = model === 'nfcom' ? 'NFCom ("Serviço de comunicação")' : 'NFGas ("Fornecimento de gás")';
  const chosen = payload.operationRuleId ? rules.find((rule) => rule.id.toLowerCase() === payload.operationRuleId!.toLowerCase()) : undefined;
  if (chosen && chosen.documentType === model) return chosen;
  const own = rules.filter((rule) => rule.documentType === model && rule.purpose === 'normal');
  if (own.length === 1) return own[0]!;
  gaps.push({ code: 'TAX_SETUP_MISSING', itemId: null, taxKind: null, message: own.length === 0
    ? `Não há regra de operação de ${label} vigente. Cadastre em Configurações fiscais › Regras de operação (o contador valida).`
    : `Há mais de uma regra de operação de ${label}: escolha a natureza de operação na venda do contrato.` });
  return null;
}

/** `knownAt` conferido contra o relógio injetado (nunca no futuro). */
export function checkedKnownAt(clock: { now(): Date }, knownAt: Date | undefined): Date {
  const now = clock.now();
  const value = knownAt ?? now;
  if (!(value instanceof Date) || Number.isNaN(value.getTime())) throw new TaxRuleError('TAX_KNOWN_AT_INVALID');
  if (value.getTime() > now.getTime()) throw new TaxRuleError('TAX_KNOWN_AT_IN_FUTURE');
  return value;
}

export const itemValueCents = (item: { unitCents: number; quantity: string; discountCents: number }) => multiplyQuantity(item.unitCents, item.quantity) - item.discountCents;

/** Prévia e composição da NFCom (o compositor da D4 e a rota de prévia chamam esta função). */
export async function composeNfcom(deps: UtilityComposerDependencies, tx: unknown, request: UtilityComposeRequest): Promise<UtilityComposition> {
  const enrichment = (request.origin.payload as { enrichments?: Record<string, unknown> }).enrichments?.[NFCOM_ENRICHMENT] as NfcomEnrichment | undefined;
  if (request.origin.kind === 'contrato_ciclo' && !enrichment) throw new TelecomError('NFCOM_SUBSCRIBER_MISSING');
  const { knownAt, payload, establishment, operation, profile, identification } = await utilityContext(deps, tx, request, 'nfcom');
  const data = enrichment!;
  const missingProfile = payload.items.filter((item) => !data.profiles[item.catalogItemId.toLowerCase()]);
  if (missingProfile.length > 0) throw new TelecomError('NFCOM_PRODUCT_PROFILE_MISSING', undefined, { items: missingProfile.map((item) => item.itemId) });
  const consumerUf = ufOfCity(data.subscriber.serviceAddressCityIbge);
  if (!consumerUf) throw new TelecomError('NFCOM_INVALID', 'O município da instalação do assinante não é um código IBGE válido. Corrija o assinante; nada foi enviado.');

  const items = payload.items.map((item) => {
    const profileOf = data.profiles[item.catalogItemId.toLowerCase()]!;
    return { item, profileOf, valueCents: itemValueCents(item) };
  });
  const input = {
    factDate: request.origin.factDate, knownAt,
    establishment: { id: establishment.id, uf: establishment.uf, cityIbge: establishment.cityIbge, profile },
    consumer: { uf: consumerUf, cityIbge: data.subscriber.serviceAddressCityIbge },
    operation,
    items: items.map(({ item, profileOf, valueCents }) => ({ itemId: item.itemId, valueCents, cClass: profileOf.cClass, fustFunttel: profileOf.fustFunttel })),
  };
  const { deps: engineDeps, seen } = boundEngine(deps.engine, request.scope, establishment.id);
  let outcome;
  try {
    outcome = await calculateTelecomTaxes(input, engineDeps);
  } catch (error) {
    if (error instanceof UtilityTaxInputError) throw new FiscalPreviewError('TAX_CALCULATION_INPUT_INVALID', error.message);
    throw error;
  }
  if (!outcome.ok) throw refusedUtility(outcome.gaps);
  // LC 214, arts. 472 e 473: compra pública tem redutor e destina o tributo ao ente que compra. Sem essa conta, não se cobra a alíquota cheia.
  if (data.subscriber.subscriberType === STATE_PUBLIC_BODY && chargedReformCents(outcome.items) > 0) {
    throw refusedUtility([{ code: 'TAX_CALCULATION_UNSUPPORTED', itemId: null, taxKind: 'cbs', message: 'Nota: o assinante está cadastrado como órgão público estadual. Compra pública tem redução na CBS e no IBS, '
      + 'e o DZ23 ainda não faz essa conta. Nada foi calculado. Fale com o contador.' }]);
  }

  const hashInput = { ...input, subscriber: data.subscriber, contract: data.contract, billing: data.billing,
    itemsView: items.map(({ item, profileOf }) => ({ itemId: item.itemId, quantity: item.quantity, unitCents: item.unitCents, discountCents: item.discountCents,
      prepaid: profileOf.prepaid, unit: profileOf.unit })) };
  const previewHash = utilityPreviewHash({ model: 'nfcom', establishmentId: establishment.id, input: hashInput, result: outcome });
  const calculation = utilityCalculationSnapshot({ scope: request.scope, establishmentId: establishment.id, actorId: request.actorId, factDate: request.origin.factDate,
    knownAt, model: 'nfcom', input: hashInput, result: outcome, previewHash });
  const recipient = identification.destinatario;
  const document = buildNfcomDocument({
    calculationId: buildTaxCalculationSnapshot(calculation).id,
    dhEmi: identification.dhEmi,
    emitter: { cnpj: identification.emitente.cnpj, ie: identification.emitente.inscricaoEstadual, crt: profile.crt, name: identification.emitente.nome,
      address: identification.emitente.endereco },
    recipient: { document: recipient?.documento ?? null, name: recipient?.nome ?? '', ie: recipient?.inscricaoEstadual ?? null,
      indIEDest: payload.recipient!.icmsTaxpayer, address: recipient?.endereco ?? null },
    cMunFG: data.subscriber.serviceAddressCityIbge,
    subscriber: data.subscriber, contract: data.contract, billing: data.billing,
    items: items.map(({ item, profileOf }) => {
      const identity = identification.itens.find((entry) => entry.itemId === item.itemId);
      return { itemId: item.itemId, code: identity?.codigo ?? item.catalogItemId, description: item.description, cClass: profileOf.cClass, unit: profileOf.unit,
        prepaid: profileOf.prepaid, quantityDec: item.quantity, unitCents: item.unitCents, discountCents: item.discountCents };
    }),
    taxes: outcome,
  });
  const vNF = ((document as { documento: { total: { vNF_cents: number } } }).documento.total.vNF_cents);
  return {
    model: 'nfcom', factDate: request.origin.factDate, knownAt: knownAt.toISOString(), taxes: outcome,
    rules: utilityRuleSources(outcome, seen, operation), warnings: outcome.warnings,
    previewHash, calculation, totals: { documentCents: vNF, withheldCents: 0, expectedNetCents: vNF }, document, cityIbge: establishment.cityIbge,
  };
}

/** Porta da D4: NFCom → este compositor. */
export function createNfcomComposer(deps: UtilityComposerDependencies): FiscalDocumentComposer {
  return {
    async compose(tx, input): Promise<FiscalDocumentComposition> {
      if (input.type !== 'nfcom') throw new FiscalIssuanceError('FISCAL_DOCUMENT_TYPE_INVALID', 'O compositor da NFCom só compõe NFCom (modelo 62).');
      if (input.purpose !== 'normal') {
        throw new FiscalIssuanceError('FISCAL_DOCUMENT_TYPE_INVALID', 'A NFCom de substituição e a de ajuste ainda não são emitidas pelo DZ23: só a NFCom normal do ciclo.');
      }
      const composed = await composeNfcom(deps, tx, { scope: input.scope, actorId: input.actorId, origin: input.origin, establishmentId: input.establishmentId,
        knownAt: input.knownAt });
      return { previewHash: composed.previewHash, calculation: composed.calculation, totals: composed.totals, document: composed.document, cityIbge: composed.cityIbge };
    },
  };
}


/* ------------------------------------------------------------------------------------------------
 * Prévia pela rota (NFCom e NFGas): o MESMO leitor de origem e o MESMO cálculo da emissão da D4
 * ---------------------------------------------------------------------------------------------- */

export interface UtilityPreviewInput {
  contractId: string;
  cycleId: string;
  establishmentId: string;
}

/** Porta da prévia da NFCom/NFGas para as rotas (lê o ciclo numa transação e compõe depois dela, sem gravar nada). */
export interface UtilityPreviewPort {
  /** `ownOnly`: o contrato de outra pessoa responde como inexistente, antes de qualquer cálculo. */
  preview(scope: FiscalScope, actorId: string, input: UtilityPreviewInput, ownOnly?: boolean): Promise<{ origin: FiscalOriginSnapshot; composition: UtilityComposition }>;
}

export function createUtilityPreviewPort(parts: {
  origins: { read(tx: unknown, scope: FiscalScope, origin: { kind: 'contrato_ciclo'; id: string }, actor: FiscalOriginActor): Promise<FiscalOriginSnapshot> };
  transaction<T>(scope: FiscalScope, work: (tx: unknown) => Promise<T>): Promise<T>;
  compose(tx: unknown, request: UtilityComposeRequest): Promise<UtilityComposition>;
}): UtilityPreviewPort {
  return {
    async preview(scope, actorId, input, ownOnly = false) {
      const id = `${input.contractId.toLowerCase()}:${input.cycleId.toLowerCase()}`;
      const origin = await parts.transaction(scope, (tx) => parts.origins.read(tx, scope, { kind: 'contrato_ciclo', id }, { actorId, ownOnly }));
      // FIX-O17 (M-1): o cálculo (perfil, regras, tabelas) lê pelas conexões dele, com a transação da leitura já fechada.
      const composition = await parts.compose(undefined, { scope, actorId, origin, establishmentId: input.establishmentId.toLowerCase() });
      return { origin, composition };
    },
  };
}

/** Sem a porta ligada (app sem emissão), a prévia responde 409 com o motivo — nunca imposto inventado. */
export const utilityPreviewNotWired: UtilityPreviewPort = {
  async preview() {
    throw new FiscalIssuanceError('FISCAL_ENGINE_NOT_READY', 'A prévia da NFCom/NFGas não está ligada neste ambiente (falta a emissão do ciclo do contrato). Nada foi calculado.');
  },
};
