import { randomUUID } from 'node:crypto';

import { describe, expect, it } from 'vitest';

import { InMemoryFinancePartyReader } from '../api/src/finance/ledger/ledger.service.js';
import { FinanceTitlesService, InMemoryFinanceAttachmentStore, inMemoryFinanceTitlesBackend } from '../api/src/finance/ledger/titles.service.js';
import { defaultCategoryId } from '../api/src/finance/setup/default-chart.js';
import { InMemoryFinanceSetupRepository } from '../api/src/finance/setup/index.js';

import type { EffectiveAccess } from '../api/src/access-control/access.types.js';
import type { TitlesContext } from '../api/src/finance/ledger/titles.service.js';

/*
 * F3-FUSO: "hoje", atraso e vencimento no fuso da EMPRESA (não no do servidor nem no de São Paulo).
 * Relógio fixo: 11/12/2026 04h30 UTC = 10/12 23h30 em Rio Branco (UTC−5) = 11/12 01h30 em São Paulo.
 * Parcela de R$ 300,00 vencendo na quinta 10/12/2026 (dia útil), multa 2 % e juros 1 % ao mês.
 */
const dono = { isOwner: true, grants: [], scopes: { bankAccountIds: 'all', costCenterIds: 'all' } } as unknown as EffectiveAccess;
const NOW = new Date('2026-12-11T04:30:00.000Z');

async function world(timeZone: string | null, at: Date = NOW) {
  const now = () => at;
  const setup = new InMemoryFinanceSetupRepository({ now });
  const scope = { tenantId: 'tenant-fuso', companyId: `empresa-${randomUUID().slice(0, 8)}` };
  await setup.provisionDefaults(scope);
  if (timeZone) setup.setBusinessTimeZone(scope, timeZone);
  const backend = inMemoryFinanceTitlesBackend({ setup, parties: new InMemoryFinancePartyReader(), now });
  const titles = new FinanceTitlesService({ backend, attachments: new InMemoryFinanceAttachmentStore(), charges: null, now });
  const ctx: TitlesContext = { scope, actorId: 'dono', access: dono, audit: async () => undefined };
  const created = await titles.createDocument(ctx, { direction: 'receber', description: 'Venda nº 77', competenceDate: '2026-12-01', ownerId: 'dono',
    fineBp: 200, interestMonthlyBp: 100,
    allocations: [{ categoryId: defaultCategoryId(scope, 'vendas_produtos'), amountCents: 30_000 }], installments: [{ dueDate: '2026-12-10', amountCents: 30_000 }],
    idempotencyKey: `fuso-${randomUUID()}` });
  return { titles, ctx, scope, installmentId: created.installments[0]!.id };
}

describe('F3-FUSO: título vencido no fuso da empresa', () => {
  it('Rio Branco às 23h30 do vencimento: ainda NÃO está vencido (lá ainda é dia 10), sem multa nem juros', async () => {
    const w = await world('America/Rio_Branco');
    const overdue = await w.titles.list(w.ctx, { status: 'vencida' });
    expect(overdue.total).toBe(0);
    expect(overdue.totals.overdueCents).toBe(0);
    const due = await w.titles.amountDue(w.ctx, w.installmentId, undefined);
    expect(due).toMatchObject({ fineCents: 0, interestCents: 0, lateDays: 0, totalCents: 30_000 });
  });

  it('o mesmo instante numa empresa de São Paulo: já é dia 11 → vencido, com multa e 1 dia de juros', async () => {
    const w = await world('America/Sao_Paulo');
    const overdue = await w.titles.list(w.ctx, { status: 'vencida' });
    expect(overdue.total).toBe(1);
    expect(overdue.totals.overdueCents).toBe(30_000);
    const due = await w.titles.amountDue(w.ctx, w.installmentId, undefined);
    expect(due).toMatchObject({ fineCents: 600, lateDays: 1 });
    expect(due.interestCents).toBeGreaterThan(0);
  });

  it('sem fuso gravado vale o padrão America/Sao_Paulo (comportamento de antes)', async () => {
    const w = await world(null);
    expect((await w.titles.list(w.ctx, { status: 'vencida' })).total).toBe(1);
  });

  it('o evento contábil leva a data de negócio da empresa (occurredOn) — instante continua em UTC', async () => {
    const rio = await world('America/Rio_Branco');
    const sp = await world('America/Sao_Paulo');
    const rioEvents = (await rio.titles.accountingEvents.memory.list(undefined, rio.scope)).items;
    const spEvents = (await sp.titles.accountingEvents.memory.list(undefined, sp.scope)).items;
    expect(rioEvents.map((event) => event.occurredOn)).toEqual(['2026-12-10']);
    expect(spEvents.map((event) => event.occurredOn)).toEqual(['2026-12-11']);
  });

  it('Fernando de Noronha (UTC−2) às 00h30 do dia 11 já vê o título de dia 10 vencido (em São Paulo ainda é dia 10, 23h30)', async () => {
    const at = new Date('2026-12-11T02:30:00.000Z');
    const noronha = await world('America/Noronha', at);
    expect((await noronha.titles.list(noronha.ctx, { status: 'vencida' })).total).toBe(1);
    const sp = await world('America/Sao_Paulo', at);
    expect((await sp.titles.list(sp.ctx, { status: 'vencida' })).total).toBe(0);
  });
});
