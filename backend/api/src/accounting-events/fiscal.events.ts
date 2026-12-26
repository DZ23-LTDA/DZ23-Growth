import { businessDateOf } from '../../../shared/src/business-date.js';
import { hasEngine, isFiscalDocumentModel } from '../../../shared/src/fiscal-document-models.js';
import {
  ACCOUNTING_ACTOR_KINDS,
  ACCOUNTING_TAX_KINDS,
  ACCOUNTING_WITHHOLDING_KINDS,
  AccountingEventError,
} from './accounting-event.js';
import { buildAccountingEvent, competenceOf } from './accounting-event.builder.js';

import type {
  AccountingActorKind,
  AccountingEventLine,
  AccountingEventPayload,
  AccountingEventRefs,
  AccountingFiscalEnvironment,
  AccountingScope,
  AccountingTaxKind,
  AccountingValueRole,
  AccountingWithholdingKind,
} from './accounting-event.js';

/**
 * F4-H3 (REQ-F4-052, REQ-F4-050; plano da F4, decisão 11; adendo DEC-69 §4; ADR-0003 adendo F4; ADR-0006 §2.2/§2.4):
 * fato fiscal → `AccountingEvent`. Funções puras; quem grava é o `FiscalAccountingRecorder`, na MESMA transação do fato.
 *
 * - `fiscal.document.authorized`: nota emitida autorizada (todos os modelos com motor, menos o MDF-e e a declaração de conteúdo — não são
 *   operação com valor a contabilizar, decisão 15 do adendo). Linhas fora do razão (`basis: null`): `valor_documento`
 *   (o total da nota gravado no documento) e os tributos SOMADOS POR TIPO a partir do snapshot do cálculo (C1), nunca
 *   recalculados: `tributo_destacado`, `tributo_informativo` (só destaque) e `tributo_retido` (retido pelo tomador).
 *   O `totalCents` é a soma de controle das linhas (contrato da ADR-0003): quem lê o valor da nota lê `valor_documento`.
 * - `fiscal.document.returned`: a nota de DEVOLUÇÃO autorizada (finalidade `devolucao`, que aponta a nota devolvida),
 *   com sinal de dedução (receber: negativo).
 * - `fiscal.document.cancelled`: estorno do autorizado/devolvido (linhas espelhadas, mesma competência; na devolução, a
 *   competência é a do estorno no financeiro, `finance/period-lock/reversal-date.ts`; data do fato =
 *   data civil do registro do evento de cancelamento no fuso do estabelecimento).
 * - `fiscal.received.registered`: nota recebida autorizada com o XML completo guardado (a pagar: negativo).
 * - `finance.withholding.recorded` / `finance.withholding.reversed`: retenção da H4 (baixa sem caixa no razão por
 *   competência, ADR-0006 §2.2); prontos aqui para a H4 só montar com as linhas do razão dela.
 *
 * Idempotência: o id do fato é estável (`<id da nota>:autorizacao`, `:cancelamento`, `<id da recebida>:registro`) e o id
 * do evento sai por HKDF (`dz23:acc-event:v1`, `accountingEventId`): reconsulta, aviso repetido ou outro caminho batem no
 * mesmo evento. Sem dado pessoal: só ids, códigos e a chave de acesso.
 */

/**
 * Modelos que geram evento contábil: operação com valor fiscal a contabilizar. Lista FECHADA (modelo novo não gera evento
 * até entrar aqui): o MDF-e e a declaração de conteúdo ficam de fora (adendo DEC-69, decisão 15), como os sem motor.
 */
export const FISCAL_MODELS_WITH_ACCOUNTING_EVENT = ['nfe', 'nfce', 'nfse', 'nfse_nacional', 'cte', 'cteos', 'cte_simplificado', 'nfcom', 'nfgas'] as const;

export function fiscalModelHasAccountingEvent(model: string): boolean {
  return isFiscalDocumentModel(model) && hasEngine(model) && (FISCAL_MODELS_WITH_ACCOUNTING_EVENT as readonly string[]).includes(model);
}

/** Ids dos fatos (texto estável; o id do evento sai deles por HKDF). */
export const fiscalAccountingFactId = Object.freeze({
  authorization: (documentId: string) => `${documentId.toLowerCase()}:autorizacao`,
  cancellation: (documentId: string) => `${documentId.toLowerCase()}:cancelamento`,
  received: (receivedId: string) => `${receivedId.toLowerCase()}:registro`,
});

export const FISCAL_DOCUMENTS_ENTITY = 'fiscal_documents';
export const FISCAL_RECEIVED_ENTITY = 'fiscal_received_documents';

/** Quem fez o fato (o mesmo formato dos contextos do fiscal; o tipo da F3 também vale). */
export interface FiscalAccountingActor {
  actorId: string;
  actorKind: 'pessoa' | 'sistema' | AccountingActorKind;
}

/** O que o evento precisa da nota emitida (o `FiscalDocumentRow` da D4 tem tudo isto). */
export interface FiscalDocumentFact {
  id: string;
  establishmentId: string;
  environment: AccountingFiscalEnvironment;
  type: string;
  purpose: string;
  origin: { kind: string; id: string };
  accessKey: string | null;
  /** Data do fato gerador (AAAA-MM-DD, fuso do estabelecimento). */
  factDate: string;
  calculationId: string;
  totals: { documentCents: number };
  /** Nota original (devolução). */
  referencedDocumentId: string | null;
}

/** Linha de tributo do snapshot do cálculo (`TaxCalculationTaxLine`, C1). */
export interface FiscalTaxLineFact {
  taxKind: AccountingTaxKind;
  amountCents: number;
  informative: boolean;
  withheld: boolean;
}

/** O que o evento precisa da nota recebida (o `ReceivedRow` da F1 tem tudo isto). */
export interface FiscalReceivedFact {
  id: string;
  establishmentId: string;
  environment: AccountingFiscalEnvironment;
  model: string;
  accessKey: string;
  issuedAt: string | null;
  totalCents: number | null;
  providerStatus: string;
  xmlDownloaded: boolean;
}

/** Linha do razão da retenção (a H4 grava em `fin_ledger_entries` e passa aqui). */
export interface WithholdingLedgerEntry {
  id: string;
  basis: 'competencia' | 'caixa';
  amountCents: number;
  categoryId: string | null;
  costCenterId: string | null;
}

export interface WithholdingRecordedInput {
  /** Id da baixa `retencao` (ADR-0006 §2.2: `deterministicUuid('dz23:fin-withholding:v1', …)`). */
  settlementId: string;
  fiscalDocumentId: string;
  financeDocumentId: string;
  installmentId: string;
  taxKind: AccountingWithholdingKind;
  direction: 'receber' | 'pagar';
  /** `factDate` da porta (data do fato da nota). */
  occurredOn: string;
  fiscalEnvironment: AccountingFiscalEnvironment;
  ledgerEntries: readonly WithholdingLedgerEntry[];
  actor: FiscalAccountingActor;
}

export interface WithholdingReversedInput {
  original: AccountingEventPayload;
  /** Id da baixa de estorno da retenção. */
  reversalSettlementId: string;
  occurredOn: string;
  /** Linhas do razão do estorno: o espelho das do original, na mesma ordem. */
  ledgerEntries: readonly WithholdingLedgerEntry[];
  actor: FiscalAccountingActor;
}

const invalid = (message: string) => new AccountingEventError('ACCOUNTING_EVENT_INVALID', message);
const ACCESS_KEY = /^(?:[0-9A-Z]{44}|[0-9]{50})$/u;
const ROLE_ORDER: readonly AccountingValueRole[] = ['tributo_destacado', 'tributo_informativo', 'tributo_retido'];

function actorOf(actor: FiscalAccountingActor): { actorId: string; actorKind: AccountingActorKind } {
  if (actor.actorKind === 'pessoa') return { actorId: actor.actorId, actorKind: 'user' };
  if (actor.actorKind === 'sistema') return { actorId: actor.actorId, actorKind: 'system' };
  if ((ACCOUNTING_ACTOR_KINDS as readonly string[]).includes(actor.actorKind)) return { actorId: actor.actorId, actorKind: actor.actorKind };
  throw invalid('Tipo do autor do fato fiscal desconhecido.');
}

function safeCents(value: unknown, label: string): number {
  if (typeof value !== 'number' || !Number.isSafeInteger(value) || value < 0) throw invalid(`${label}: centavos inteiros não negativos.`);
  return value;
}

/** Chave de acesso só quando tem a forma de chave (a NFS-e municipal não tem); o id da nota sempre vai. */
function accessKeyRef(accessKey: string | null): Pick<AccountingEventRefs, 'accessKey'> {
  return accessKey !== null && ACCESS_KEY.test(accessKey) ? { accessKey } : {};
}

export function dateOfInstant(instant: string, timeZone: string, label: string): string {
  const parsed = Date.parse(instant);
  if (!Number.isFinite(parsed)) throw invalid(`${label}: instante inválido.`);
  return businessDateOf(new Date(parsed), timeZone);
}

/**
 * Linhas de tributo do snapshot (`fiscal_tax_calculations.result`). Falha fechada se o formato não for o do motor
 * (nunca inventa nem completa valor).
 */
export function fiscalTaxLinesFromSnapshot(result: unknown): FiscalTaxLineFact[] {
  const items = (result as { items?: unknown } | null)?.items;
  if (!Array.isArray(items)) throw invalid('Snapshot do cálculo sem a lista de itens.');
  const lines: FiscalTaxLineFact[] = [];
  for (const item of items) {
    const taxes = (item as { taxes?: unknown } | null)?.taxes;
    if (!Array.isArray(taxes)) throw invalid('Item do snapshot do cálculo sem a lista de tributos.');
    for (const tax of taxes as Array<Record<string, unknown>>) {
      if (!tax || typeof tax !== 'object' || !(ACCOUNTING_TAX_KINDS as readonly unknown[]).includes(tax.taxKind)) throw invalid('Tributo do snapshot fora do catálogo.');
      if (typeof tax.informative !== 'boolean' || typeof tax.withheld !== 'boolean') throw invalid('Tributo do snapshot sem as marcas de destaque e retenção.');
      lines.push({ taxKind: tax.taxKind as AccountingTaxKind, amountCents: safeCents(tax.amountCents, 'Tributo do snapshot'), informative: tax.informative, withheld: tax.withheld });
    }
  }
  return lines;
}

/** Tributos somados por papel e tipo, na ordem do catálogo (determinística: o mesmo fato dá as mesmas linhas). */
function taxEventLines(taxLines: readonly FiscalTaxLineFact[], sign: 1 | -1): AccountingEventLine[] {
  const sums = new Map<string, number>();
  for (const line of taxLines) {
    const role: AccountingValueRole = line.withheld ? 'tributo_retido' : line.informative ? 'tributo_informativo' : 'tributo_destacado';
    const key = `${role}|${line.taxKind}`;
    const total = (sums.get(key) ?? 0) + safeCents(line.amountCents, 'Tributo');
    if (!Number.isSafeInteger(total)) throw invalid('Soma dos tributos fora do inteiro seguro.');
    sums.set(key, total);
  }
  const lines: AccountingEventLine[] = [];
  for (const role of ROLE_ORDER) {
    for (const taxKind of ACCOUNTING_TAX_KINDS) {
      const amount = sums.get(`${role}|${taxKind}`) ?? 0;
      if (amount !== 0) lines.push(infoLine(role, amount * sign, taxKind));
    }
  }
  return lines;
}

function infoLine(role: AccountingValueRole, amountCents: number, taxKind?: AccountingTaxKind): AccountingEventLine {
  return { role, ...(taxKind === undefined ? {} : { taxKind }), amountCents, basis: null, categoryId: null, costCenterId: null, bankAccountId: null, ledgerEntryId: null };
}

function documentRefs(document: FiscalDocumentFact): AccountingEventRefs {
  return {
    fiscalDocumentId: document.id, ...accessKeyRef(document.accessKey), fiscalEnvironment: document.environment, fiscalModel: document.type,
    fiscalPurpose: document.purpose, calculationId: document.calculationId, origin: document.origin.kind,
    ...(document.purpose === 'devolucao' && document.referencedDocumentId !== null ? { returnedDocumentId: document.referencedDocumentId } : {}),
  };
}

/**
 * Nota emitida autorizada → `fiscal.document.authorized` (ou `fiscal.document.returned` na devolução). `null` para os
 * modelos sem evento contábil (fora de `FISCAL_MODELS_WITH_ACCOUNTING_EVENT`).
 */
export function fiscalDocumentAccountingEvent(scope: AccountingScope, input: {
  document: FiscalDocumentFact; taxLines: readonly FiscalTaxLineFact[]; timeZone: string; actor: FiscalAccountingActor;
}): AccountingEventPayload | null {
  const { document } = input;
  if (!fiscalModelHasAccountingEvent(document.type)) return null;
  const returned = document.purpose === 'devolucao';
  if (returned && document.referencedDocumentId === null) throw invalid('Nota de devolução sem a nota devolvida.');
  const sign: 1 | -1 = returned ? -1 : 1;
  const documentCents = safeCents(document.totals?.documentCents, 'Valor do documento');
  const lines = [...(documentCents === 0 ? [] : [infoLine('valor_documento', documentCents * sign)]), ...taxEventLines(input.taxLines, sign)];
  return buildAccountingEvent(scope, {
    type: returned ? 'fiscal.document.returned' : 'fiscal.document.authorized',
    occurredOn: document.factDate, competence: competenceOf(document.factDate),
    source: { domain: 'fiscal', entity: FISCAL_DOCUMENTS_ENTITY, entityId: document.id, eventId: fiscalAccountingFactId.authorization(document.id) },
    direction: 'receber', lines, refs: documentRefs(document),
    actor: actorOf(input.actor), auditAction: returned ? 'fiscal.accounting.returned' : 'fiscal.accounting.authorized',
    timeZone: input.timeZone, establishmentId: document.establishmentId,
  });
}

/** Cancelamento homologado → `fiscal.document.cancelled`, estorno do evento da autorização (ou da devolução). */
export function fiscalCancellationAccountingEvent(scope: AccountingScope, input: {
  document: FiscalDocumentFact; original: AccountingEventPayload; cancelledAt: string; timeZone: string; actor: FiscalAccountingActor;
  /** R27 DIN-1: o dia em que o estorno entra, o mesmo do financeiro (`finance/period-lock/reversal-date.ts`). Padrão: a competência do original. */
  reversedOn?: string;
}): AccountingEventPayload {
  const { document, original } = input;
  if (original.type !== 'fiscal.document.authorized' && original.type !== 'fiscal.document.returned') {
    throw invalid('O cancelamento só estorna a autorização (ou a devolução) da nota; estorno não se estorna.');
  }
  if (original.refs.fiscalDocumentId !== document.id.toLowerCase()) throw invalid('O evento original é de outra nota.');
  return buildAccountingEvent(scope, {
    type: 'fiscal.document.cancelled',
    occurredOn: dateOfInstant(input.cancelledAt, input.timeZone, 'Registro do cancelamento'), competence: input.reversedOn === undefined ? original.competence : competenceOf(input.reversedOn),
    source: { domain: 'fiscal', entity: FISCAL_DOCUMENTS_ENTITY, entityId: document.id, eventId: fiscalAccountingFactId.cancellation(document.id) },
    direction: original.direction,
    lines: original.lines.map((line) => ({ ...line, amountCents: -line.amountCents })),
    refs: { ...original.refs }, reversalOf: original.id,
    actor: actorOf(input.actor), auditAction: 'fiscal.accounting.cancelled', timeZone: input.timeZone, establishmentId: original.establishmentId,
  });
}

/** Nota recebida autorizada com o XML completo guardado → `fiscal.received.registered`. `null` quando ainda não é fato. */
export function fiscalReceivedAccountingEvent(scope: AccountingScope, input: {
  received: FiscalReceivedFact; timeZone: string; actor: FiscalAccountingActor;
}): AccountingEventPayload | null {
  const { received } = input;
  if (received.providerStatus !== 'autorizada' || !received.xmlDownloaded || received.issuedAt === null || received.totalCents === null) return null;
  if (!fiscalModelHasAccountingEvent(received.model)) return null;
  const total = safeCents(received.totalCents, 'Valor da nota recebida');
  if (total === 0) return null;
  const occurredOn = dateOfInstant(received.issuedAt, input.timeZone, 'Emissão da nota recebida');
  return buildAccountingEvent(scope, {
    type: 'fiscal.received.registered', occurredOn, competence: competenceOf(occurredOn),
    source: { domain: 'fiscal', entity: FISCAL_RECEIVED_ENTITY, entityId: received.id, eventId: fiscalAccountingFactId.received(received.id) },
    direction: 'pagar', lines: [infoLine('valor_documento', -total)],
    refs: { receivedDocumentId: received.id, ...accessKeyRef(received.accessKey), fiscalEnvironment: received.environment, fiscalModel: received.model },
    actor: actorOf(input.actor), auditAction: 'fiscal.accounting.received', timeZone: input.timeZone, establishmentId: received.establishmentId,
  });
}

/* ------------------------------------------------------------------------------------------------
 * Contrato F3↔F4 (H4, ADR-0006 §2.2/§2.4): a retenção no razão por competência
 * ---------------------------------------------------------------------------------------------- */

function withholdingLines(entries: readonly WithholdingLedgerEntry[], taxKind: AccountingWithholdingKind): AccountingEventLine[] {
  if (entries.length === 0) throw invalid('Retenção sem a linha do razão.');
  return entries.map((entry) => {
    if (entry.basis !== 'competencia') throw invalid('Retenção entra no razão só por competência (baixa sem caixa).');
    return { role: 'retencao', taxKind, amountCents: entry.amountCents, basis: 'competencia', categoryId: entry.categoryId, costCenterId: entry.costCenterId,
      bankAccountId: null, ledgerEntryId: entry.id };
  });
}

/** Baixa `retencao` gravada pela H4 → `finance.withholding.recorded`. */
export function withholdingRecordedAccountingEvent(scope: AccountingScope, input: WithholdingRecordedInput): AccountingEventPayload {
  if (!(ACCOUNTING_WITHHOLDING_KINDS as readonly string[]).includes(input.taxKind)) throw invalid('Tributo fora da lista de retenção na fonte do contrato (ADR-0006 §2.2).');
  return buildAccountingEvent(scope, {
    type: 'finance.withholding.recorded', occurredOn: input.occurredOn, competence: competenceOf(input.occurredOn),
    source: { domain: 'finance', entity: 'fin_settlements', entityId: input.settlementId, eventId: input.settlementId.toLowerCase() },
    direction: input.direction, lines: withholdingLines(input.ledgerEntries, input.taxKind),
    refs: { fiscalDocumentId: input.fiscalDocumentId, documentId: input.financeDocumentId, installmentIds: [input.installmentId], settlementId: input.settlementId,
      taxKind: input.taxKind, fiscalEnvironment: input.fiscalEnvironment },
    actor: actorOf(input.actor), auditAction: 'finance.withholding.record',
  });
}

/** Estorno da baixa `retencao` (cancelamento da nota) → `finance.withholding.reversed`, espelho do recorded; `occurredOn` = o dia do estorno no razão (R27 DIN-1). */
export function withholdingReversedAccountingEvent(scope: AccountingScope, input: WithholdingReversedInput): AccountingEventPayload {
  const { original } = input;
  if (original.type !== 'finance.withholding.recorded' || original.refs.taxKind === undefined) throw invalid('O estorno da retenção só desfaz uma retenção gravada.');
  const lines = withholdingLines(input.ledgerEntries, original.refs.taxKind);
  if (lines.length !== original.lines.length || lines.some((line, index) => line.amountCents !== -original.lines[index]!.amountCents)) {
    throw invalid('O estorno da retenção precisa ser o espelho das linhas da retenção original.');
  }
  return buildAccountingEvent(scope, {
    type: 'finance.withholding.reversed', occurredOn: input.occurredOn, competence: competenceOf(input.occurredOn),
    source: { domain: 'finance', entity: 'fin_settlements', entityId: input.reversalSettlementId, eventId: input.reversalSettlementId.toLowerCase() },
    direction: original.direction, lines, refs: { ...original.refs }, reversalOf: original.id,
    actor: actorOf(input.actor), auditAction: 'finance.withholding.reverse',
  });
}
