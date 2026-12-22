import { randomUUID } from 'node:crypto';

import { describe, expect, it } from 'vitest';

import {
  ACCOUNTING_EVENT_TYPES,
  ACCOUNTING_REVERSAL_TYPES,
  ACCOUNTING_SOURCE_DOMAINS,
  ACCOUNTING_TAX_KINDS,
  ACCOUNTING_VALUE_ROLES,
  AccountingEventError,
  FISCAL_MODELS_WITH_ACCOUNTING_EVENT,
  FiscalAccountingRecorder,
  InMemoryAccountingEventStore,
  accountingEventId,
  fiscalAccountingFactId,
  fiscalCancellationAccountingEvent,
  fiscalDocumentAccountingEvent,
  fiscalModelHasAccountingEvent,
  fiscalReceivedAccountingEvent,
  fiscalTaxLinesFromSnapshot,
  isAccountingRelevant,
  validateAccountingEvent,
  withholdingRecordedAccountingEvent,
  withholdingReversedAccountingEvent,
} from '../api/src/accounting-events/index.js';
import { FiscalArchiveService, inMemoryFiscalArchiveBackend } from '../api/src/fiscal/archive/index.js';
import { FiscalCancellationService } from '../api/src/fiscal/events/index.js';
import { FiscalIssuanceService, inMemoryFiscalIssuanceBackend } from '../api/src/fiscal/issuance/index.js';
import { FiscalReceivedService, inMemoryFiscalReceivedBackend } from '../api/src/fiscal/received/index.js';
import { TAX_KINDS } from '../api/src/fiscal/tax-rules/tax-rule.types.js';
import { FISCAL_DOCUMENT_MODELS, hasEngine } from '../shared/src/fiscal-document-models.js';
import { MemoryArchiveStorage } from './helpers/fiscal-archive-fakes.js';
import { cancelRegistered, cancelledConsult } from './helpers/fiscal-cancellation-fakes.js';
import {
  FakeFiscalProvider,
  SINTETICO_EST,
  authorizedOutcome,
  calculations,
  fakeComposer,
  fakeOrigins,
  fakeQuota,
  fakeResolver,
  outcome,
} from './helpers/fiscal-issuance-fakes.js';
import { FakeReceivedClient, MATRIZ_CNPJ, fakeReceivedSource, receivedItem, receivedXml } from './helpers/fiscal-received-fakes.js';

import type {
  AccountingEventPayload,
  FiscalAccountingActor,
  FiscalDocumentFact,
  FiscalReceivedFact,
} from '../api/src/accounting-events/index.js';
import type { FiscalActorContext, FiscalDocumentType } from '../api/src/fiscal/issuance/index.js';

/*
 * F4-H3 (REQ-F4-052, REQ-F4-050; ADR-0003 adendo F4; ADR-0006 §2.2/§2.4): os fatos fiscais viram AccountingEvent imutável,
 * idempotente (um fato = um evento, mesmo com reconsulta ou aviso repetido), na MESMA transação do fato, sem dado pessoal
 * (só ids e chave de acesso). Valores do snapshot do cálculo (nunca recalculados). MDF-e e DC-e não geram evento
 * (adendo DEC-69 §4, decisão 15). Contrato pronto para a H4 (finance.withholding.*) e para a E4 (devolução).
 * Sem banco e sem rede; dados SINTETICOS.
 */
const SCOPE = { tenantId: 'tenant-sintetico', companyId: 'company-sintetico' };
const USER: FiscalAccountingActor = { actorId: 'dono-sintetico', actorKind: 'pessoa' };
const SP = 'America/Sao_Paulo';

/** Snapshot SINTETICO de um cálculo de NF-e com 2 itens: ICMS, IPI destacado, PIS informativo e ISS retido. */
function snapshotResult() {
  const line = (taxKind: string, amountCents: number, flags: { informative?: boolean; withheld?: boolean } = {}) => ({
    taxKind, cst: null, baseCents: 10_000, ratePpm: 1, amountCents, ruleId: 'regra-sintetico', ruleVersion: 1,
    informative: flags.informative ?? false, withheld: flags.withheld ?? false,
  });
  return {
    items: [
      { itemId: '1', taxes: [line('icms', 1_800), line('ipi', 500), line('pis', 165, { informative: true })] },
      { itemId: '2', taxes: [line('icms', 901), line('iss', 250, { withheld: true }), line('cbs', 0)] },
    ],
    totals: { documentCents: 20_500, icms: { amountCents: 2_701 }, ipi: { amountCents: 500 }, pis: { amountCents: 165 }, iss: { amountCents: 250 },
      cbs: { amountCents: 0 } },
  };
}

function documentFact(over: Partial<FiscalDocumentFact> = {}): FiscalDocumentFact {
  return {
    id: randomUUID(), establishmentId: SINTETICO_EST, environment: 'producao', type: 'nfe', purpose: 'normal',
    origin: { kind: 'venda', id: randomUUID() }, accessKey: '35261212345678000195550010000000011000000014', factDate: '2026-12-10',
    calculationId: randomUUID(), totals: { documentCents: 20_500 }, referencedDocumentId: null,
    ...over,
  };
}

const forbiddenPersonal = /Cliente|Maria|Silva|@|52998224725|11222333000181|Rua|telefone|email|nome/iu;

describe('F4-H3: catálogo do contrato (ADR-0003 + ADR-0006)', () => {
  it('domínio fiscal, tipos fiscais e de retenção, papéis e estornos novos, sem tirar nenhum da F3', () => {
    // F5-H1 acrescentou o domínio `inventory` e os 7 tipos do estoque (inventory-accounting-events.test.ts); a F4 continua inteira.
    expect(ACCOUNTING_SOURCE_DOMAINS).toEqual(['finance', 'payments', 'banking', 'fiscal', 'inventory']);
    for (const type of ['fiscal.document.authorized', 'fiscal.document.cancelled', 'fiscal.document.returned', 'fiscal.received.registered',
      'finance.withholding.recorded', 'finance.withholding.reversed'] as const) expect(ACCOUNTING_EVENT_TYPES).toContain(type);
    expect(ACCOUNTING_EVENT_TYPES).toHaveLength(30);
    expect(ACCOUNTING_EVENT_TYPES.filter((type) => !type.startsWith('inventory.'))).toHaveLength(23);
    for (const role of ['valor_documento', 'tributo_destacado', 'tributo_retido', 'tributo_informativo', 'retencao'] as const) expect(ACCOUNTING_VALUE_ROLES).toContain(role);
    expect(ACCOUNTING_REVERSAL_TYPES).toEqual(expect.arrayContaining(['fiscal.document.cancelled', 'finance.withholding.reversed', 'finance.settlement.reversed']));
    // O catálogo de tributos do evento é o mesmo do motor (C1).
    expect([...ACCOUNTING_TAX_KINDS]).toEqual([...TAX_KINDS]);
  });

  it('modelos: todo modelo com motor gera evento, menos MDF-e e DC-e (adendo DEC-69, decisão 15)', () => {
    const withEvent = FISCAL_DOCUMENT_MODELS.filter((model) => fiscalModelHasAccountingEvent(model));
    expect(withEvent).toEqual(['nfe', 'nfce', 'nfse', 'nfse_nacional', 'cte', 'cteos', 'cte_simplificado', 'nfcom', 'nfgas']);
    expect([...FISCAL_MODELS_WITH_ACCOUNTING_EVENT]).toEqual(withEvent);
    // Com motor e sem evento: só MDF-e e DC-e.
    expect(FISCAL_DOCUMENT_MODELS.filter((model) => hasEngine(model) && !fiscalModelHasAccountingEvent(model))).toEqual(['mdfe', 'dce']);
    for (const model of FISCAL_DOCUMENT_MODELS) if (!hasEngine(model)) expect(fiscalModelHasAccountingEvent(model)).toBe(false);
  });
});

describe('F4-H3: evento da nota autorizada', () => {
  it('autorizada gera um evento com valor do documento e tributos destacados', () => {
    const document = documentFact();
    const taxLines = fiscalTaxLinesFromSnapshot(snapshotResult());
    const event = fiscalDocumentAccountingEvent(SCOPE, { document, taxLines, timeZone: SP, actor: USER })!;
    expect(event).toMatchObject({
      type: 'fiscal.document.authorized', typeVersion: 1, establishmentId: SINTETICO_EST, occurredOn: '2026-12-10', competence: '2026-12', timezone: SP,
      source: { domain: 'fiscal', entity: 'fiscal_documents', entityId: document.id, eventId: fiscalAccountingFactId.authorization(document.id) },
      direction: 'receber', reversalOf: null,
      refs: { fiscalDocumentId: document.id, accessKey: document.accessKey, fiscalEnvironment: 'producao', fiscalModel: 'nfe', fiscalPurpose: 'normal',
        calculationId: document.calculationId, origin: 'venda' },
      audit: { actorId: USER.actorId, actorKind: 'user' },
    });
    expect(event.id).toBe(accountingEventId(SCOPE, 'fiscal', `${document.id}:autorizacao`));
    // Tributos somados por tipo a partir do snapshot (nunca recalculados); zero não vira linha; todos fora do razão.
    expect(event.lines).toEqual([
      { role: 'valor_documento', amountCents: 20_500, basis: null, categoryId: null, costCenterId: null, bankAccountId: null, ledgerEntryId: null },
      { role: 'tributo_destacado', taxKind: 'icms', amountCents: 2_701, basis: null, categoryId: null, costCenterId: null, bankAccountId: null, ledgerEntryId: null },
      { role: 'tributo_destacado', taxKind: 'ipi', amountCents: 500, basis: null, categoryId: null, costCenterId: null, bankAccountId: null, ledgerEntryId: null },
      { role: 'tributo_informativo', taxKind: 'pis', amountCents: 165, basis: null, categoryId: null, costCenterId: null, bankAccountId: null, ledgerEntryId: null },
      { role: 'tributo_retido', taxKind: 'iss', amountCents: 250, basis: null, categoryId: null, costCenterId: null, bankAccountId: null, ledgerEntryId: null },
    ]);
    expect(event.totalCents).toBe(20_500 + 2_701 + 500 + 165 + 250);
    expect(() => validateAccountingEvent(event)).not.toThrow();
  });

  it('todos os modelos com motor geram o evento; nota sem chave (NFS-e municipal) não leva accessKey', () => {
    for (const type of ['nfe', 'nfce', 'nfse', 'nfse_nacional', 'cte', 'cteos', 'cte_simplificado', 'nfcom', 'nfgas'] as const) {
      const accessKey = type === 'nfse' ? null : type === 'nfse_nacional' ? '3'.repeat(50) : '3'.repeat(44);
      const event = fiscalDocumentAccountingEvent(SCOPE, { document: documentFact({ type, accessKey }), taxLines: [], timeZone: SP, actor: USER });
      expect(event?.type, type).toBe('fiscal.document.authorized');
      expect(event?.refs.fiscalModel).toBe(type);
      if (type === 'nfse') expect(event?.refs).not.toHaveProperty('accessKey');
    }
  });

  it('MDF-e autorizado não gera AccountingEvent', () => {
    expect(fiscalDocumentAccountingEvent(SCOPE, { document: documentFact({ type: 'mdfe', accessKey: '3'.repeat(44) }), taxLines: [], timeZone: SP, actor: USER })).toBeNull();
  });

  it('DC-e não gera AccountingEvent', () => {
    expect(fiscalDocumentAccountingEvent(SCOPE, { document: documentFact({ type: 'dce', accessKey: '3'.repeat(44) }), taxLines: [], timeZone: SP, actor: USER })).toBeNull();
  });

  it('devolução autorizada vira fiscal.document.returned, com sinal de dedução e a nota devolvida', () => {
    const original = randomUUID();
    const document = documentFact({ purpose: 'devolucao', origin: { kind: 'devolucao', id: randomUUID() }, referencedDocumentId: original, totals: { documentCents: 5_000 } });
    const event = fiscalDocumentAccountingEvent(SCOPE, { document, taxLines: [{ taxKind: 'icms', amountCents: 900, informative: false, withheld: false }], timeZone: SP, actor: USER })!;
    expect(event).toMatchObject({ type: 'fiscal.document.returned', direction: 'receber', refs: { returnedDocumentId: original, fiscalPurpose: 'devolucao' } });
    expect(event.lines.map((line) => [line.role, line.amountCents])).toEqual([['valor_documento', -5_000], ['tributo_destacado', -900]]);
  });

  it('snapshot fora do formato falha fechado (nunca inventa valor)', () => {
    expect(() => fiscalTaxLinesFromSnapshot({ items: [{ itemId: '1', taxes: [{ taxKind: 'icms', amountCents: 1.5, informative: false, withheld: false }] }] })).toThrow(AccountingEventError);
    expect(() => fiscalTaxLinesFromSnapshot({ items: [{ itemId: '1', taxes: [{ taxKind: 'imposto_inventado', amountCents: 1, informative: false, withheld: false }] }] })).toThrow(AccountingEventError);
    expect(() => fiscalTaxLinesFromSnapshot(null)).toThrow(AccountingEventError);
  });
});

describe('F4-H3: cancelamento, relevância e dado pessoal', () => {
  it('cancelada gera reversão ligada ao evento original', () => {
    const document = documentFact();
    const original = fiscalDocumentAccountingEvent(SCOPE, { document, taxLines: fiscalTaxLinesFromSnapshot(snapshotResult()), timeZone: SP, actor: USER })!;
    // Cancelamento homologado às 01:30 UTC de 01/01/2027 = 31/12/2026 no fuso de São Paulo.
    const reversal = fiscalCancellationAccountingEvent(SCOPE, { document, original, cancelledAt: '2027-01-01T01:30:00.000Z', timeZone: SP, actor: USER });
    expect(reversal).toMatchObject({
      type: 'fiscal.document.cancelled', reversalOf: original.id, occurredOn: '2026-12-31', competence: original.competence, direction: 'receber',
      source: { domain: 'fiscal', entity: 'fiscal_documents', entityId: document.id, eventId: `${document.id}:cancelamento` },
    });
    expect(reversal.lines.map((line) => line.amountCents)).toEqual(original.lines.map((line) => -line.amountCents));
    expect(reversal.lines.map((line) => line.role)).toEqual(original.lines.map((line) => line.role));
    expect(reversal.totalCents).toBe(-original.totalCents);
    expect(() => fiscalCancellationAccountingEvent(SCOPE, { document, original: reversal, cancelledAt: '2027-01-01T01:30:00.000Z', timeZone: SP, actor: USER }))
      .toThrow(/não se estorna|só estorna/u);
  });

  it('evento de simulação não é relevante para a contabilidade', () => {
    const build = (environment: FiscalDocumentFact['environment']) =>
      fiscalDocumentAccountingEvent(SCOPE, { document: documentFact({ environment }), taxLines: [], timeZone: SP, actor: USER })!;
    expect(isAccountingRelevant(build('producao'))).toBe(true);
    expect(isAccountingRelevant(build('homologacao'))).toBe(false);
    expect(isAccountingRelevant(build('simulacao'))).toBe(false);
    // Evento da F3 (sem ambiente fiscal) continua relevante.
    const settlementId = randomUUID();
    const finance = { ...build('producao'), type: 'finance.settlement.created' } as AccountingEventPayload;
    expect(isAccountingRelevant({ ...finance, source: { domain: 'finance', entity: 'fin_settlements', entityId: settlementId, eventId: settlementId }, refs: {} })).toBe(true);
    // Retenção de nota de simulação também fica fora.
    expect(isAccountingRelevant(withholding({ fiscalEnvironment: 'simulacao' }))).toBe(false);
  });

  it('sem nome, CPF ou e-mail no payload', () => {
    const event = fiscalDocumentAccountingEvent(SCOPE, { document: documentFact(), taxLines: fiscalTaxLinesFromSnapshot(snapshotResult()), timeZone: SP, actor: USER })!;
    expect(JSON.stringify(event)).not.toMatch(forbiddenPersonal);
    // Ligação nova fora do contrato (nome do destinatário, documento) é recusada.
    expect(() => validateAccountingEvent({ ...event, refs: { ...event.refs, recipientName: 'Maria' } as never })).toThrow(/fora do contrato/u);
    expect(() => validateAccountingEvent({ ...event, refs: { ...event.refs, accessKey: 'Maria da Silva' } })).toThrow(/chave de acesso/u);
    expect(() => validateAccountingEvent({ ...event, lines: [{ ...event.lines[1]!, note: 'cpf 52998224725' } as never, ...event.lines.slice(2)] })).toThrow(AccountingEventError);
    const received = fiscalReceivedAccountingEvent(SCOPE, { received: receivedFact(), timeZone: SP, actor: { actorId: 'sistema:captura-recebidas', actorKind: 'sistema' } })!;
    expect(JSON.stringify(received)).not.toMatch(forbiddenPersonal);
  });

  it('falha fechada: papel fiscal fora do evento fiscal, tributo sem tipo, ambiente ausente, estabelecimento fora do fiscal', () => {
    const event = fiscalDocumentAccountingEvent(SCOPE, { document: documentFact(), taxLines: fiscalTaxLinesFromSnapshot(snapshotResult()), timeZone: SP, actor: USER })!;
    const broken = (patch: Partial<AccountingEventPayload>) => () => validateAccountingEvent({ ...event, ...patch });
    const { taxKind: _taxKind, ...untyped } = event.lines[1]!;
    expect(broken({ lines: [event.lines[0]!, untyped, ...event.lines.slice(2)] })).toThrow(/tipo do tributo/u);
    expect(broken({ lines: [{ ...event.lines[0]!, basis: 'competencia', ledgerEntryId: randomUUID() }, ...event.lines.slice(1)] })).toThrow(/fora do razão/u);
    const { fiscalEnvironment: _env, ...refs } = event.refs;
    expect(broken({ refs })).toThrow(/ambiente/u);
    expect(broken({ establishmentId: null })).toThrow(/estabelecimento/iu);
    expect(broken({ lines: [{ ...event.lines[0]!, role: 'principal' }] })).toThrow(/papéis do documento fiscal/u);
  });
});

/* ------------------------------------------------------------------------------------------------
 * Contrato da H4 (ADR-0006 §2.2/§2.4): retenção no razão por competência e a reversão no cancelamento
 * ---------------------------------------------------------------------------------------------- */

function withholding(over: { fiscalEnvironment?: 'simulacao' | 'homologacao' | 'producao' } = {}) {
  return withholdingRecordedAccountingEvent(SCOPE, {
    settlementId: randomUUID(), fiscalDocumentId: randomUUID(), financeDocumentId: randomUUID(), installmentId: randomUUID(), taxKind: 'iss',
    direction: 'receber', occurredOn: '2026-12-10', fiscalEnvironment: over.fiscalEnvironment ?? 'producao',
    ledgerEntries: [{ id: randomUUID(), basis: 'competencia', amountCents: -5_000, categoryId: randomUUID(), costCenterId: null }],
    actor: USER,
  });
}

describe('F4-H3: tipos da retenção prontos para a H4', () => {
  it('finance.withholding.recorded: linha retencao em competência ligada à linha do razão, com o tributo e a nota', () => {
    const event = withholding();
    expect(event).toMatchObject({ type: 'finance.withholding.recorded', source: { domain: 'finance', entity: 'fin_settlements' }, direction: 'receber',
      refs: { taxKind: 'iss', fiscalEnvironment: 'producao' } });
    expect(event.lines).toHaveLength(1);
    expect(event.lines[0]).toMatchObject({ role: 'retencao', taxKind: 'iss', basis: 'competencia', amountCents: -5_000, bankAccountId: null });
    expect(event.refs.fiscalDocumentId).toMatch(/^[0-9a-f-]{36}$/u);
    expect(() => withholdingRecordedAccountingEvent(SCOPE, { ...withholdingInput(), ledgerEntries: [{ id: randomUUID(), basis: 'caixa', amountCents: -1, categoryId: null, costCenterId: null }] }))
      .toThrow(/competência/u);
    expect(() => withholdingRecordedAccountingEvent(SCOPE, { ...withholdingInput(), taxKind: 'icms' as never })).toThrow(/retenção/u);
  });

  it('finance.withholding.reversed estorna o recorded (espelho das linhas, mesma retenção)', () => {
    const original = withholding();
    const reversalId = randomUUID();
    const reversal = withholdingReversedAccountingEvent(SCOPE, {
      original, reversalSettlementId: reversalId, occurredOn: '2026-12-20', actor: USER,
      ledgerEntries: original.lines.map((line) => ({ id: randomUUID(), basis: 'competencia' as const, amountCents: -line.amountCents, categoryId: line.categoryId, costCenterId: null })),
    });
    expect(reversal).toMatchObject({ type: 'finance.withholding.reversed', reversalOf: original.id, source: { eventId: reversalId },
      refs: { taxKind: 'iss', fiscalDocumentId: original.refs.fiscalDocumentId } });
    expect(reversal.totalCents).toBe(-original.totalCents);
    expect(() => withholdingReversedAccountingEvent(SCOPE, { original, reversalSettlementId: randomUUID(), occurredOn: '2026-12-20', actor: USER,
      ledgerEntries: [{ id: randomUUID(), basis: 'competencia', amountCents: 1, categoryId: null, costCenterId: null }] })).toThrow(/espelho/u);
  });
});

function withholdingInput() {
  return {
    settlementId: randomUUID(), fiscalDocumentId: randomUUID(), financeDocumentId: randomUUID(), installmentId: randomUUID(), taxKind: 'irrf' as const,
    direction: 'receber' as const, occurredOn: '2026-12-10', fiscalEnvironment: 'producao' as const,
    ledgerEntries: [{ id: randomUUID(), basis: 'competencia' as const, amountCents: -1_500, categoryId: null, costCenterId: null }], actor: USER,
  };
}

function receivedFact(over: Partial<FiscalReceivedFact> = {}): FiscalReceivedFact {
  return {
    id: randomUUID(), establishmentId: SINTETICO_EST, environment: 'producao', model: 'nfe', accessKey: '35261298765432000110550010000000071000000079',
    issuedAt: '2026-12-09T13:00:00.000Z', totalCents: 12_345, providerStatus: 'autorizada', xmlDownloaded: true, ...over,
  };
}

describe('F4-H3: nota recebida registrada (XML completo)', () => {
  it('recebida autorizada com XML completo gera fiscal.received.registered a pagar; resumo, cancelada ou sem valor não geram', () => {
    const fact = receivedFact();
    const event = fiscalReceivedAccountingEvent(SCOPE, { received: fact, timeZone: SP, actor: { actorId: 'sistema:captura-recebidas', actorKind: 'sistema' } })!;
    expect(event).toMatchObject({ type: 'fiscal.received.registered', direction: 'pagar', occurredOn: '2026-12-09', competence: '2026-12',
      source: { domain: 'fiscal', entity: 'fiscal_received_documents', entityId: fact.id, eventId: `${fact.id}:registro` },
      refs: { receivedDocumentId: fact.id, accessKey: fact.accessKey, fiscalModel: 'nfe', fiscalEnvironment: 'producao' }, audit: { actorKind: 'system' } });
    expect(event.lines).toEqual([{ role: 'valor_documento', amountCents: -12_345, basis: null, categoryId: null, costCenterId: null, bankAccountId: null, ledgerEntryId: null }]);
    for (const over of [{ xmlDownloaded: false }, { providerStatus: 'cancelada' as const }, { totalCents: null }, { totalCents: 0 }, { issuedAt: null }]) {
      expect(fiscalReceivedAccountingEvent(SCOPE, { received: receivedFact(over), timeZone: SP, actor: USER }), JSON.stringify(over)).toBeNull();
    }
  });
});

/* ------------------------------------------------------------------------------------------------
 * Ponto de ligação: emissão (envio e reconsulta), cancelamento e captura de recebidas, na mesma transação
 * ---------------------------------------------------------------------------------------------- */

function setup(environment: 'simulacao' | 'producao' = 'simulacao') {
  let now = new Date('2026-12-10T15:00:00.000Z');
  const clock = { now: () => new Date(now.getTime()) };
  const backend = inMemoryFiscalIssuanceBackend();
  const provider = new FakeFiscalProvider();
  provider.cancelScript = (_reference, type) => cancelRegistered(type);
  const resolver = fakeResolver(provider, environment);
  const composer = fakeComposer();
  const calcs = calculations();
  const store = new InMemoryAccountingEventStore(clock.now);
  const transactions: unknown[] = [];
  const recorder = new FiscalAccountingRecorder({ calculations: calcs, events: store, timeZones: { of: async () => SP } });
  const tracked = {
    onDocumentAuthorized: async (...args: Parameters<FiscalAccountingRecorder['onDocumentAuthorized']>) => { transactions.push(args[0]); return recorder.onDocumentAuthorized(...args); },
    onDocumentCancelled: async (...args: Parameters<FiscalAccountingRecorder['onDocumentCancelled']>) => { transactions.push(args[0]); return recorder.onDocumentCancelled(...args); },
    onReceivedRegistered: recorder.onReceivedRegistered.bind(recorder),
  };
  const issuance = new FiscalIssuanceService({
    backend, origins: fakeOrigins(), composer, calculations: calcs, providers: resolver, quota: fakeQuota(), clock, accounting: tracked,
  });
  const cancellation = new FiscalCancellationService({ backend, providers: resolver, clock, accounting: tracked });
  const actor = (): FiscalActorContext => ({ ...SCOPE, actorId: 'dono-1', actorKind: 'pessoa', ownOnly: false, audit: async () => undefined });
  let seq = 0;
  const issue = async (type: FiscalDocumentType = 'nfe', script?: () => ReturnType<typeof authorizedOutcome>) => {
    provider.issueScript = (_reference, kind) => (script ? script() : authorizedOutcome(kind, 1, { environment, authority: environment === 'producao' ? 'sefaz' : 'simulador' }));
    const { document } = await issuance.issue(actor(), {
      origin: { kind: 'manual', id: `origem-h3-${++seq}` }, type, establishmentId: SINTETICO_EST, previewHash: composer.previewHash(), idempotencyKey: `chave-h3-${seq}-sintetico`,
    });
    return document;
  };
  const advance = (ms: number) => { now = new Date(now.getTime() + ms); };
  return { backend, provider, issuance, cancellation, store, issue, actor, advance, transactions };
}

describe('F4-H3: emissão e cancelamento gravam o evento na mesma transação', () => {
  it('nota autorizada no envio grava o evento com os tributos do snapshot, na transação do resultado', async () => {
    const env = setup();
    const document = await env.issue('nfe');
    expect(document.status).toBe('autorizada');
    const events = env.store.all(SCOPE);
    expect(events).toHaveLength(1);
    expect(events[0]).toMatchObject({ type: 'fiscal.document.authorized', refs: { fiscalDocumentId: document.id, fiscalEnvironment: 'simulacao' } });
    expect(events[0]!.lines.map((line) => [line.role, line.taxKind ?? null, line.amountCents])).toEqual([['valor_documento', null, 10_000], ['tributo_destacado', 'icms', 1_800]]);
    expect(env.transactions).toHaveLength(1);
  });

  it('repetir o fato não cria outro evento', async () => {
    const env = setup();
    const document = await env.issue('nfe');
    const row = await env.backend.transaction(SCOPE, (tx) => env.backend.repository.findById(tx, SCOPE, document.id));
    const recorder = new FiscalAccountingRecorder({ calculations: calculations(), events: env.store, timeZones: { of: async () => SP } });
    // Aviso repetido / reconsulta que chega depois: o mesmo fato bate no único e não grava de novo (nem precisa do cálculo).
    await expect(recorder.onDocumentAuthorized({}, SCOPE, row!, USER)).resolves.toEqual({ recorded: false, eventId: env.store.all(SCOPE)[0]!.id });
    await env.issuance.refresh(env.actor(), document.id);
    expect(env.store.all(SCOPE)).toHaveLength(1);
  });

  it('reconsulta que tira da incerteza para autorizada grava o evento uma vez', async () => {
    const env = setup();
    const document = await env.issue('nfe', () => outcome('situacao_incerta'));
    expect(env.store.all(SCOPE)).toHaveLength(0);
    env.provider.consultScript = (_reference, kind) => authorizedOutcome(kind);
    await env.issuance.refresh(env.actor(), document.id);
    await env.issuance.refresh(env.actor(), document.id);
    expect(env.store.all(SCOPE).map((event) => event.type)).toEqual(['fiscal.document.authorized']);
  });

  it('MDF-e autorizado não gera AccountingEvent (também pela emissão)', async () => {
    const env = setup();
    const document = await env.issue('mdfe');
    expect(document.status).toBe('autorizada');
    expect(env.store.all(SCOPE)).toHaveLength(0);
  });

  it('cancelamento homologado (pedido e reconsulta) grava a reversão ligada ao original, uma vez', async () => {
    const env = setup();
    const document = await env.issue('nfe');
    const preview = await env.cancellation.preview(env.actor(), document.id);
    env.advance(60_000);
    await env.cancellation.cancel(env.actor(), document.id, { justification: 'Pedido SINTETICO cancelado a pedido do cliente', previewHash: preview.previewHash,
      idempotencyKey: 'chave-cancelamento-h3-sintetico-1' });
    const events = env.store.all(SCOPE);
    expect(events.map((event) => event.type)).toEqual(['fiscal.document.authorized', 'fiscal.document.cancelled']);
    expect(events[1]!.reversalOf).toBe(events[0]!.id);

    // Outra nota: cancelamento pendente concluído pela reconsulta.
    const second = await env.issue('nfe');
    env.provider.cancelScript = () => ({ status: 'processando', documentStatus: 'cancelamento_pendente', raw: { marca: 'SINTETICO' } } as never);
    const secondPreview = await env.cancellation.preview(env.actor(), second.id);
    await env.cancellation.cancel(env.actor(), second.id, { justification: 'Pedido SINTETICO cancelado a pedido do cliente', previewHash: secondPreview.previewHash,
      idempotencyKey: 'chave-cancelamento-h3-sintetico-2' });
    expect(env.store.all(SCOPE).filter((event) => event.type === 'fiscal.document.cancelled')).toHaveLength(1);
    env.provider.consultScript = (_reference, kind) => cancelledConsult(kind);
    await env.issuance.refresh(env.actor(), second.id);
    await env.issuance.refresh(env.actor(), second.id);
    const cancelled = env.store.all(SCOPE).filter((event) => event.type === 'fiscal.document.cancelled');
    expect(cancelled).toHaveLength(2);
    expect(cancelled[1]!.refs.fiscalDocumentId).toBe(second.id);
  });

  it('nota cancelada sem evento de autorização anterior (ligada depois) grava o original e a reversão', async () => {
    const env = setup();
    const document = await env.issue('nfe');
    const row = await env.backend.transaction(SCOPE, (tx) => env.backend.repository.findById(tx, SCOPE, document.id));
    const fresh = new InMemoryAccountingEventStore();
    const calcs = calculations();
    const snapshot = { tenantId: SCOPE.tenantId, companyId: SCOPE.companyId, establishmentId: SINTETICO_EST, input: { marca: 'SINTETICO' }, factDate: '2026-12-10',
      knownAt: new Date('2026-12-10T15:00:00.000Z'), engineVersion: 'fiscal-engine:v1', roundingRule: 'nbr5891-half-even-v1', rules: [{ id: 'regra-sintetico', version: 1 }],
      result: snapshotResult(), totalCents: 3_616, createdBy: 'teste' };
    const inserted = await calcs.insert({}, snapshot);
    const recorder = new FiscalAccountingRecorder({ calculations: calcs, events: fresh, timeZones: { of: async () => SP } });
    await recorder.onDocumentCancelled({}, SCOPE, { ...row!, calculationId: inserted.id, status: 'cancelada', cancelledAt: '2026-12-11T12:00:00.000Z' }, USER);
    const events = fresh.all(SCOPE);
    expect(events.map((event) => event.type)).toEqual(['fiscal.document.authorized', 'fiscal.document.cancelled']);
    expect(events[0]!.occurredOn).toBe('2026-12-10');
    expect(events[1]!.occurredOn).toBe('2026-12-11');
  });

  it('falha ao gravar o evento desfaz a transição (o fato e o evento andam juntos)', async () => {
    const env = setup();
    const failing = new FiscalIssuanceService({
      backend: env.backend, origins: fakeOrigins(), composer: fakeComposer(), calculations: calculations(), providers: fakeResolver(env.provider), quota: fakeQuota(),
      clock: { now: () => new Date('2026-12-10T15:00:00.000Z') },
      accounting: { onDocumentAuthorized: async () => { throw new AccountingEventError('ACCOUNTING_EVENT_INVALID', 'SINTETICO'); },
        onDocumentCancelled: async () => ({ recorded: false, eventId: null }), onReceivedRegistered: async () => ({ recorded: false, eventId: null }) },
    });
    env.provider.issueScript = (_reference, kind) => authorizedOutcome(kind);
    await expect(failing.issue(env.actor(), { origin: { kind: 'manual', id: 'origem-h3-falha' }, type: 'nfe', establishmentId: SINTETICO_EST,
      previewHash: fakeComposer().previewHash(), idempotencyKey: 'chave-h3-falha-sintetico' })).rejects.toThrow(AccountingEventError);
  });
});

describe('F4-H3: captura de recebidas grava o evento com o XML completo', () => {
  it('repetir o registro da recebida não duplica', async () => {
    const store = new InMemoryAccountingEventStore();
    const recorder = new FiscalAccountingRecorder({ calculations: calculations(), events: store, timeZones: { of: async () => SP } });
    const fact = receivedFact();
    await recorder.onReceivedRegistered({}, SCOPE, fact, { actorId: 'sistema:captura-recebidas', actorKind: 'sistema' });
    await recorder.onReceivedRegistered({}, SCOPE, fact, { actorId: 'sistema:captura-recebidas', actorKind: 'sistema' });
    expect(store.all(SCOPE).map((event) => event.type)).toEqual(['fiscal.received.registered']);
  });

  it('XML completo guardado pela captura → fiscal.received.registered (o resumo, não)', async () => {
    const TENANT = 'tenant-f1-sintetico';
    const COMPANY = 'company-f1-sintetico';
    const clock = { now: () => new Date('2026-12-10T15:00:00.000Z') };
    const establishments = [{ id: SINTETICO_EST, cnpj: MATRIZ_CNPJ, isHeadOffice: true, tenantId: TENANT, companyId: COMPANY, active: true }];
    const archiveBackend = inMemoryFiscalArchiveBackend({ issuance: inMemoryFiscalIssuanceBackend(), establishments: {} });
    const backend = inMemoryFiscalReceivedBackend({ establishments, archive: archiveBackend.repository });
    const archive = new FiscalArchiveService({ backend: archiveBackend, storage: new MemoryArchiveStorage(clock), clock, received: backend.archivePort });
    const client = new FakeReceivedClient();
    const store = new InMemoryAccountingEventStore();
    const accounting = new FiscalAccountingRecorder({ calculations: calculations(), events: store, timeZones: { of: async () => SP } });
    const service = new FiscalReceivedService({ backend, source: fakeReceivedSource(client, 'simulacao'), archive, clock, accounting });
    const complete = receivedItem(1, { payloadKind: 'completo' });
    client.page(null, { items: [complete, receivedItem(2)] });
    client.xml.set(complete.accessKey, receivedXml(complete));
    const ctx = { tenantId: TENANT, companyId: COMPANY, actorId: 'comprador-1', actorKind: 'pessoa' as const, audit: async () => undefined };
    expect(await service.capture(ctx, SINTETICO_EST)).toMatchObject({ inserted: 2, xmlStored: 1 });
    const row = backend.repository.rows.find((item) => item.accessKey === complete.accessKey)!;
    const events = store.all({ tenantId: TENANT, companyId: COMPANY });
    expect(events).toHaveLength(1);
    expect(events[0]).toMatchObject({ type: 'fiscal.received.registered', direction: 'pagar',
      refs: { receivedDocumentId: row.id, accessKey: complete.accessKey, fiscalEnvironment: 'simulacao', fiscalModel: 'nfe' } });
  });
});
