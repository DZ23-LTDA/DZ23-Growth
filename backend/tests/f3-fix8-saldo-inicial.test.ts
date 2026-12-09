import { describe, expect, it, vi } from 'vitest';

import { InMemoryAccountingEventStore } from '../api/src/accounting-events/index.js';
import { openingBalanceAccountingEvent, openingBalanceFactId } from '../api/src/accounting-events/opening-balance.event.js';
import { FinanceSetupService, inMemoryFinanceSetupBackend } from '../api/src/finance/setup/setup.service.js';
import { bankBalancesImportWriter } from '../api/src/imports/targets/bank-opening-balances.target.js';

import type { AccountingEvent } from '../api/src/accounting-events/index.js';
import type { BankBalanceRecord } from '../api/src/imports/targets/bank-opening-balances.target.js';

/*
 * F3-FIX8 (C): a importação de saldo inicial (alvo bank-opening-balances) grava saldo e abertura da conta — fato
 * financeiro (ADR-0003) — e por isso emite `finance.bank_account.opening_balance_set` na MESMA transação, ao importar
 * e ao desfazer, com o mesmo evento que a tela de contas emite (builder único em accounting-events) e id estável
 * (sem relógio de parede).
 */
const scope = { tenantId: 'tenant-fix8', companyId: 'company-fix8' };

function fixture(now = () => new Date('2026-12-09T10:00:00.000Z')) {
  const backend = inMemoryFinanceSetupBackend({ now });
  const events = new InMemoryAccountingEventStore(now);
  const writer = bankBalancesImportWriter<unknown, unknown>({
    read: (_scope, work) => work(undefined), pick: (tx) => tx, setup: backend.memory.repository, probe: backend.memory.ledger, now, events,
  } as Parameters<typeof bankBalancesImportWriter<unknown, unknown>>[0]);
  const audits: string[] = [];
  const options = (record?: BankBalanceRecord) => ({ audit: async (event: { action: string }) => { audits.push(event.action); },
    ...(record ? { record: record as unknown as Record<string, unknown> } : {}) });
  return { backend, events, writer, audits, options };
}

async function account(fx: ReturnType<typeof fixture>, openingBalanceCents = 0) {
  return fx.backend.memory.repository.saveBankAccount(undefined, scope, { name: 'Conta FIX8', kind: 'corrente', openingDate: '2026-01-01', openingBalanceCents }, 'dona');
}

const strip = (event: AccountingEvent) => {
  const { seq: _seq, recordedAt: _at, payloadSha256: _sha, ...payload } = event;
  return payload;
};

describe('F3-FIX8 (C): importação de saldo inicial emite o evento contábil', () => {
  it('importar → finance.bank_account.opening_balance_set com a diferença, autor e id derivado de antes/depois (sem relógio)', async () => {
    const fx = fixture();
    const before = await account(fx, 2_000);
    const record: BankBalanceRecord = { accountId: before.id, openingDate: '2026-10-01', openingBalanceCents: 100_000,
      previousOpeningDate: before.openingDate, previousOpeningBalanceCents: before.openingBalanceCents };
    await fx.writer.createMany(undefined, scope, [record as unknown as Record<string, unknown>], 'dona', 'lote-1', fx.options());
    const events = fx.events.all(scope);
    expect(events.map((event) => [event.type, event.totalCents, event.audit.auditAction, event.audit.actorId])).toEqual([
      ['finance.bank_account.opening_balance_set', 98_000, 'finance.bank_account.opening_import', 'dona']]);
    const after = { id: before.id, openingBalanceCents: 100_000, openingDate: '2026-10-01' };
    expect(events[0]!.source).toEqual({ domain: 'finance', entity: 'fin_bank_accounts', entityId: before.id, eventId: openingBalanceFactId(before, after) });
    expect(events[0]).toMatchObject({ occurredOn: '2026-10-01', competence: '2026-10',
      lines: [{ role: 'saldo_inicial', amountCents: 98_000, basis: null, bankAccountId: before.id, ledgerEntryId: null }] });
    expect(strip(events[0]!)).toEqual(openingBalanceAccountingEvent(scope, { after, before, actorId: 'dona', auditAction: 'finance.bank_account.opening_import' }));
    expect(fx.audits).toEqual(['finance.bank_account.opening_import']);
  });

  it('desfazer → outro evento com a diferença contrária (outro fato, ligado à versão importada)', async () => {
    const fx = fixture();
    const before = await account(fx, 0);
    const record: BankBalanceRecord = { accountId: before.id, openingDate: '2026-10-01', openingBalanceCents: 100_000,
      previousOpeningDate: before.openingDate, previousOpeningBalanceCents: 0 };
    await fx.writer.createMany(undefined, scope, [record as unknown as Record<string, unknown>], 'dona', 'lote-1', fx.options());
    const imported = (await fx.backend.memory.repository.listBankAccounts(undefined, scope)).find((item) => item.id === before.id)!;
    await fx.writer.remove(undefined, scope, before.id, 'dona', fx.options(record));
    const events = fx.events.all(scope);
    expect(events.map((event) => [event.totalCents, event.audit.auditAction, event.occurredOn])).toEqual([
      [100_000, 'finance.bank_account.opening_import', '2026-10-01'], [-100_000, 'finance.bank_account.opening_import_undo', '2026-01-01']]);
    expect(events[1]!.source.eventId).toBe(openingBalanceFactId(imported, { id: before.id, openingBalanceCents: 0, openingDate: '2026-01-01' }));
    expect(new Set(events.map((event) => event.id)).size).toBe(2);
  });

  it('mesmo evento da tela de contas para a mesma mudança (builder único) e id que não muda com o relógio', async () => {
    // F3-FIX9 (item 9): o relógio que a importação recebe (writer, evento e repositório) MUDA de verdade entre as duas
    // rodadas — o instante gravado no evento prova que ele chegou ao código —, e o id do fato continua o derivado só de
    // antes/depois (mesma conta, mesmos valores, mesma versão da conta).
    const runs: Array<{ fact: string; expected: string; recordedAt: string }> = [];
    for (const clock of ['2026-12-09T10:00:00.000Z', '2031-05-01T23:59:59.000Z']) {
      let now = new Date('2026-12-09T10:00:00.000Z');
      const fx = fixture(() => now);
      const before = await account(fx, 500);
      now = new Date(clock);
      await fx.writer.createMany(undefined, scope, [{ accountId: before.id, openingDate: '2026-09-01', openingBalanceCents: 700, previousOpeningDate: before.openingDate,
        previousOpeningBalanceCents: 500 } as unknown as Record<string, unknown>], 'dona', 'lote', fx.options());
      const event = fx.events.all(scope)[0]!;
      runs.push({ fact: event.source.eventId, expected: openingBalanceFactId(before, { id: before.id, openingBalanceCents: 700, openingDate: '2026-09-01' }),
        recordedAt: event.recordedAt });
    }
    expect(runs.map((run) => run.recordedAt)).toEqual(['2026-12-09T10:00:00.000Z', '2031-05-01T23:59:59.000Z']);
    for (const run of runs) expect(run.fact).toBe(run.expected);
    // A função do id não lê relógio: os mesmos antes/depois dão o mesmo id em qualquer instante.
    const sample = { id: '0b6f7f2e-2a51-4f4f-9c69-3d6c2f6a0a01', openingBalanceCents: 500, openingDate: '2026-01-01', updatedAt: '2026-12-09T10:00:00.000Z' };
    const after = { id: sample.id, openingBalanceCents: 700, openingDate: '2026-09-01' };
    const first = openingBalanceFactId(sample as never, after);
    vi.useFakeTimers({ now: new Date('2031-05-01T23:59:59.000Z') });
    try {
      expect(openingBalanceFactId(sample as never, after)).toBe(first);
    } finally {
      vi.useRealTimers();
    }

    // A tela de contas (FinanceSetupService) e o builder único dão o mesmo payload para a mesma mudança.
    const twin = fixture();
    const events = new InMemoryAccountingEventStore();
    const screen = new FinanceSetupService({ ...twin.backend, events });
    const created = await account(twin, 500);
    await screen.updateBankAccount({ scope, actorId: 'dona', audit: async () => undefined }, 'all', created.id, { openingBalanceCents: 700, openingDate: '2026-09-01' });
    const fromScreen = events.all(scope).find((event) => event.audit.auditAction === 'finance.bank_account.update')!;
    expect(strip(fromScreen)).toEqual(openingBalanceAccountingEvent(scope, { after: { id: created.id, openingBalanceCents: 700, openingDate: '2026-09-01' }, before: created,
      actorId: 'dona', auditAction: 'finance.bank_account.update' }));
  });

  it('sem mudança (mesmo saldo e mesma data) → nenhum evento', async () => {
    const fx = fixture();
    const before = await account(fx, 300);
    await fx.writer.createMany(undefined, scope, [{ accountId: before.id, openingDate: before.openingDate, openingBalanceCents: 300, previousOpeningDate: before.openingDate,
      previousOpeningBalanceCents: 300 } as unknown as Record<string, unknown>], 'dona', 'lote', fx.options());
    expect(fx.events.all(scope)).toEqual([]);
    expect(fx.audits).toEqual(['finance.bank_account.opening_import']);
  });
});
