import { randomUUID } from 'node:crypto';

import { describe, expect, it } from 'vitest';

import {
  ACCOUNTING_EVENT_TYPES,
  ACCOUNTING_EVENT_TYPE_VERSIONS,
  AccountingEventError,
  InMemoryAccountingEventStore,
  accountingEventId,
  accountingPayloadSha256,
  buildAccountingEvent,
  canonicalJsonb,
  correlationRef,
  linesFromLedgerEntries,
  roleOfLedgerEntry,
  validateAccountingEvent,
} from '../api/src/accounting-events/index.js';
import { adjustmentEntries, documentEntries, mirrorEntries, settlementEntries, transferEntries } from '../api/src/finance/ledger/ledger-postings.js';

import type { AccountingEventDraft, AccountingEventPayload } from '../api/src/accounting-events/index.js';
import type { LedgerEntryRow } from '../api/src/finance/ledger/ledger.types.js';

/*
 * F3-AE (ADR-0003): o contrato AccountingEvent sem banco — envelope versionado, id determinístico pela origem
 * (idempotência), total = soma das linhas, estorno só com o original, sem dado pessoal, texto canônico igual
 * ao jsonb::text do Postgres (o SHA-256 bate com o do banco; a paridade real está na integração) e linhas
 * tiradas do razão com o papel de cada valor.
 */
const scope = { tenantId: randomUUID(), companyId: randomUUID() };
const id = () => randomUUID();

function draft(over: Partial<AccountingEventDraft> = {}): AccountingEventDraft {
  const settlementId = id();
  return {
    type: 'finance.settlement.created', occurredOn: '2027-03-10', competence: '2027-03',
    source: { domain: 'finance', entity: 'fin_settlements', entityId: settlementId, eventId: settlementId }, direction: 'receber',
    lines: [{ role: 'principal', amountCents: 40_000, basis: 'caixa', categoryId: id(), costCenterId: null, bankAccountId: id(), ledgerEntryId: id() },
      { role: 'juros', amountCents: 133, basis: 'caixa', categoryId: id(), costCenterId: null, bankAccountId: id(), ledgerEntryId: id() }],
    refs: { settlementId, documentId: id(), installmentIds: [id()], origin: 'manual', method: 'pix' },
    actor: { actorId: 'usuario-ae', actorKind: 'user' }, auditAction: 'finance.settlement.create',
    ...over,
  };
}

const asRows = (rows: ReturnType<typeof documentEntries>): LedgerEntryRow[] => rows.map((row) => ({ ...row, competence: row.entryDate.slice(0, 7), createdAt: '2027-03-10T12:00:00.000Z' }));

describe('F3-AE: contrato AccountingEvent', () => {
  it('catálogo da ADR-0003 §2.2 com versão 1 em todos os tipos', () => {
    // 17 da F3 + 6 da F4-H3 (4 fiscais e 2 de retenção, accounting-event-fiscal.test.ts) + 7 do estoque da F5-H1
    // (inventory-accounting-events.test.ts).
    expect(ACCOUNTING_EVENT_TYPES).toHaveLength(30);
    expect(new Set(Object.values(ACCOUNTING_EVENT_TYPE_VERSIONS))).toEqual(new Set([1]));
    for (const type of ['finance.document.created', 'finance.settlement.reversed', 'payment.unapplied.received', 'payment.batch.executed',
      'banking.reconciliation.undone'] as const) expect(ACCOUNTING_EVENT_TYPES).toContain(type);
  });

  it('id determinístico pela origem: o mesmo fato sempre gera o mesmo id; outro fato, outro id; total = soma das linhas', () => {
    const first = draft();
    const event = buildAccountingEvent(scope, first);
    expect(event.id).toBe(accountingEventId(scope, 'finance', first.source.eventId));
    expect(buildAccountingEvent(scope, first).id).toBe(event.id);
    expect(buildAccountingEvent(scope, draft()).id).not.toBe(event.id);
    expect(buildAccountingEvent({ ...scope, companyId: randomUUID() }, first).id).not.toBe(event.id);
    expect(event).toMatchObject({ schemaVersion: 1, typeVersion: 1, totalCents: 40_133, currency: 'BRL', timezone: 'America/Sao_Paulo', establishmentId: null,
      reversalOf: null, ruleVersion: { money: 'nbr5891-half-even-v1', postings: 'fin-entry:v1' } }); // F3-ARRED: NBR 5891
  });

  it('falha fechada: total adulterado, linha com zero, ligação fora do contrato, estorno sem original ou não-estorno com original', () => {
    const event = buildAccountingEvent(scope, draft());
    const broken = (patch: Partial<AccountingEventPayload>) => () => validateAccountingEvent({ ...event, ...patch });
    expect(broken({ totalCents: 1 })).toThrow(AccountingEventError);
    expect(broken({ lines: [{ ...event.lines[0]!, amountCents: 0 }] })).toThrow(/diferentes de zero/u);
    expect(broken({ refs: { ...event.refs, name: 'Maria' } as never })).toThrow(/fora do contrato/u);
    expect(broken({ id: randomUUID() })).toThrow(/Id do evento/u);
    expect(() => buildAccountingEvent(scope, draft({ type: 'finance.settlement.reversed' }))).toThrow(/Estorno sem o evento original/u);
    expect(() => buildAccountingEvent(scope, draft({ reversalOf: randomUUID() }))).toThrow(/Só estorno/u);
    expect(() => buildAccountingEvent(scope, draft({ lines: [{ role: 'principal', amountCents: 10, basis: 'caixa', categoryId: null, costCenterId: null,
      bankAccountId: null, ledgerEntryId: null }] }))).toThrow(/linha do razão/u);
    expect(() => buildAccountingEvent(scope, draft({ lines: [{ role: 'principal', amountCents: 0.5, basis: null, categoryId: null, costCenterId: null,
      bankAccountId: null, ledgerEntryId: null }] }))).toThrow(AccountingEventError);
  });

  it('F3-FIX8 (A): source, audit, correlation e ruleVersion só com as chaves do contrato (as mesmas que o gatilho do banco aceita)', () => {
    const event = buildAccountingEvent(scope, draft());
    const broken = (patch: Partial<AccountingEventPayload>) => () => validateAccountingEvent({ ...event, ...patch });
    expect(broken({ source: { ...event.source, name: 'Maria' } as never })).toThrow(/source\.name/u);
    expect(broken({ audit: { ...event.audit, email: 'maria@exemplo.test' } as never })).toThrow(/audit\.email/u);
    expect(broken({ correlation: { ...event.correlation, document: '52998224725' } as never })).toThrow(/correlation\.document/u);
    expect(broken({ ruleVersion: { ...event.ruleVersion, note: 'livre' } as never })).toThrow(/ruleVersion\.note/u);
    expect(() => validateAccountingEvent(event)).not.toThrow();
  });

  it('sem dado pessoal: chave de idempotência e id do provedor viram sha256 (uuid fica); só ids nas ligações', () => {
    expect(correlationRef('cliente-joao.silva@exemplo.test-123')).toMatch(/^sha256:[0-9a-f]{32}$/u);
    const uuid = randomUUID();
    expect(correlationRef(uuid.toUpperCase())).toBe(uuid);
    const event = buildAccountingEvent(scope, draft({ correlation: { idempotencyKey: 'titulo-12345678900', causationId: 'pay_abc' } }));
    expect(event.correlation.idempotencyKey).toMatch(/^sha256:/u);
    expect(JSON.stringify(event)).not.toMatch(/12345678900|pay_abc/u);
    expect(() => buildAccountingEvent(scope, draft({ refs: { origin: 'Maria da Silva' } }))).toThrow(/código curto/u);
  });

  it('texto canônico igual ao jsonb::text: chaves por tamanho e depois byte a byte, ", " e ": ", undefined some', () => {
    expect(canonicalJsonb({ b: 1, aa: [1, 'x'], a: null, c: undefined, ab: { z: true, y: false } })).toBe('{"a": null, "b": 1, "aa": [1, "x"], "ab": {"y": false, "z": true}}');
    expect(canonicalJsonb('aspas " e \\ e \n')).toBe('"aspas \\" e \\\\ e \\n"');
    expect(() => canonicalJsonb(1.5)).toThrow(AccountingEventError);
    const event = buildAccountingEvent(scope, draft());
    expect(accountingPayloadSha256(event)).toMatch(/^[0-9a-f]{64}$/u);
    expect(accountingPayloadSha256({ ...event })).toBe(accountingPayloadSha256(event));
  });

  it('linhas do razão: papel pelo tipo da linha (principal, multa, juros, desconto; estorno herda), soma = soma do razão', () => {
    const documentId = id();
    const allocations = [{ categoryId: id(), costCenterId: id(), amountCents: 30_000 }, { categoryId: id(), costCenterId: null, amountCents: 10_000 }];
    const document = { id: documentId, direction: 'receber' as const, partyId: null, competenceDate: '2027-03-01', description: 'x' };
    const docEntries = documentEntries({ document, allocations, actorId: 'u' });
    const settlement = { id: id(), paidOn: '2027-03-12', bankAccountId: id(), principalCents: 40_000, fineCents: 800, interestCents: 120, discountCents: 500 };
    const entries = settlementEntries({ document, allocations, installmentId: id(), settlement, existing: asRows(docEntries), categories: { interest: id(), discount: id() },
      actorId: 'u' });
    const lines = linesFromLedgerEntries(entries, 'receber');
    expect(lines.reduce((sum, line) => sum + line.amountCents, 0)).toBe(entries.reduce((sum, entry) => sum + entry.amountCents, 0));
    expect(new Set(lines.map((line) => line.role))).toEqual(new Set(['principal', 'multa', 'juros', 'desconto']));
    expect(lines.every((line, index) => line.ledgerEntryId === entries[index]!.id && line.basis === entries[index]!.basis)).toBe(true);
    const mirrored = linesFromLedgerEntries(mirrorEntries({ originals: asRows(entries), actorId: 'u' }), 'receber');
    expect(mirrored.map((line) => line.role)).toEqual(lines.map((line) => line.role));
    expect(mirrored.map((line) => line.amountCents)).toEqual(lines.map((line) => -line.amountCents));
  });

  it('transferência: saída e entrada (o estorno mantém o papel); renegociação: acréscimo e abatimento nas duas direções', () => {
    const transfer = transferEntries({ transfer: { id: id(), fromAccountId: id(), toAccountId: id(), amountCents: 5_000, transferDate: '2027-03-01', description: 't' },
      actorId: 'u' });
    expect(linesFromLedgerEntries(transfer, null).map((line) => line.role)).toEqual(['transferencia_saida', 'transferencia_entrada']);
    expect(linesFromLedgerEntries(mirrorEntries({ originals: asRows(transfer), actorId: 'u' }), null).map((line) => line.role))
      .toEqual(['transferencia_saida', 'transferencia_entrada']);
    for (const direction of ['receber', 'pagar'] as const) {
      const document = { id: id(), direction, partyId: null, competenceDate: '2027-03-01', description: 'r' };
      const base = { document, renegotiationId: id(), inherited: [{ categoryId: id(), costCenterId: null, amountCents: 10_000 }], categories: { interest: id(), discount: id() },
        actorId: 'u' };
      expect(linesFromLedgerEntries(adjustmentEntries({ ...base, adjustmentCents: 700 }), direction).map((line) => line.role)).toEqual(['acrescimo_renegociacao']);
      expect(linesFromLedgerEntries(adjustmentEntries({ ...base, adjustmentCents: -700 }), direction).map((line) => line.role)).toEqual(['abatimento_renegociacao']);
    }
    expect(() => roleOfLedgerEntry({ sourceKind: 'desconhecido', amountCents: 1 }, null)).toThrow(AccountingEventError);
  });

  it('log em memória: mesmo fato não duplica; mesmo fato com valor diferente → ACCOUNTING_EVENT_CONFLICT; estorno de estorno e segundo estorno recusados', async () => {
    const store = new InMemoryAccountingEventStore(() => new Date('2027-03-12T15:00:00Z'));
    const original = draft();
    expect(await store.record(undefined, buildAccountingEvent(scope, original))).toMatchObject({ inserted: true });
    expect(await store.record(undefined, buildAccountingEvent(scope, { ...original, actor: { actorId: 'outro', actorKind: 'system' } }))).toMatchObject({ inserted: false });
    await expect(store.record(undefined, buildAccountingEvent(scope, { ...original, lines: [original.lines[0]!] }))).rejects.toMatchObject({ code: 'ACCOUNTING_EVENT_CONFLICT' });
    const originalId = accountingEventId(scope, 'finance', original.source.eventId);
    const reversalId = id();
    const reversal = draft({ type: 'finance.settlement.reversed', source: { domain: 'finance', entity: 'fin_settlements', entityId: reversalId, eventId: reversalId },
      reversalOf: originalId, lines: original.lines.map((line) => ({ ...line, amountCents: -line.amountCents })) });
    await store.record(undefined, buildAccountingEvent(scope, reversal));
    const again = id();
    await expect(store.record(undefined, buildAccountingEvent(scope, { ...reversal, source: { ...reversal.source, entityId: again, eventId: again } })))
      .rejects.toThrow(/já estornado/u);
    const ofReversal = id();
    await expect(store.record(undefined, buildAccountingEvent(scope, { ...reversal, source: { ...reversal.source, entityId: ofReversal, eventId: ofReversal },
      reversalOf: accountingEventId(scope, 'finance', reversalId) }))).rejects.toThrow(/não se estorna/u);
    const page = await store.list(undefined, scope, { limit: 1 });
    expect(page.items).toHaveLength(1);
    expect(page.nextAfterSeq).toBe('1');
    expect((await store.list(undefined, scope, { afterSeq: page.nextAfterSeq! })).items.map((event) => event.type)).toEqual(['finance.settlement.reversed']);
    expect((await store.list(undefined, scope, { competence: '2027-04' })).items).toEqual([]);
    expect((await store.list(undefined, { ...scope, companyId: randomUUID() })).items).toEqual([]);
  });
});
