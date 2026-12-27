import { randomUUID } from 'node:crypto';

import { describe, expect, it } from 'vitest';

import { InMemoryFinancePartyReader } from '../api/src/finance/ledger/ledger.service.js';
import { FinanceTitlesService, InMemoryFinanceAttachmentStore, inMemoryFinanceTitlesBackend } from '../api/src/finance/ledger/titles.service.js';
import { defaultCategoryId } from '../api/src/finance/setup/default-chart.js';
import { InMemoryFinanceSetupRepository } from '../api/src/finance/setup/index.js';

import type { EffectiveAccess } from '../api/src/access-control/access.types.js';
import type { TitlesContext } from '../api/src/finance/ledger/titles.service.js';

/*
 * F3-FIX7b item 10: depois de reprogramar/cancelar a parcela, o resultado de cada cobrança diz o que de fato
 * aconteceu com ela. Antes, qualquer cobrança devolvida pelo `cancelForInstallment` era rotulada "cancelada" —
 * inclusive a tentativa que terminou 'falhou' (não havia cobrança viva para cancelar) e a que continuou 'ativa'.
 */
const dono = { isOwner: true, grants: [], scopes: { bankAccountIds: 'all', costCenterIds: 'all' } } as unknown as EffectiveAccess;

async function world(returned: { id: string; status: string } | null) {
  const now = () => new Date('2026-12-10T15:00:00.000Z');
  const setup = new InMemoryFinanceSetupRepository({ now });
  const s = { tenantId: 'tenant-fix7b-titulos', companyId: `empresa-${randomUUID().slice(0, 8)}` };
  await setup.provisionDefaults(s);
  const backend = inMemoryFinanceTitlesBackend({ setup, parties: new InMemoryFinancePartyReader(), now });
  const charges = { cancelForInstallment: async () => returned };
  const titles = new FinanceTitlesService({ backend, attachments: new InMemoryFinanceAttachmentStore(), charges: charges as never, now });
  const ctx: TitlesContext = { scope: s, actorId: 'dono', access: dono, audit: async () => undefined };
  const created = await titles.createDocument(ctx, { direction: 'receber', description: 'Venda nº 10', competenceDate: '2026-12-10', ownerId: 'dono',
    allocations: [{ categoryId: defaultCategoryId(s, 'vendas_produtos'), amountCents: 30_000 }], installments: [{ dueDate: '2026-12-20', amountCents: 30_000 }],
    idempotencyKey: `fix7b-titulo-${randomUUID()}` });
  return { titles, ctx, installmentId: created.installments[0]!.id };
}

describe('F3-FIX7b item 10: rótulo da cobrança depois de reprogramar a parcela', () => {
  it('cobrança cancelada (ou expirada) → "cancelada"', async () => {
    for (const status of ['cancelada', 'expirada']) {
      const w = await world({ id: 'c-1', status });
      const result = await w.titles.reschedule(w.ctx, w.installmentId, { dueDate: '2026-12-28', reason: 'pedido do cliente' });
      expect(result.charges).toEqual([{ installmentId: w.installmentId, status: 'cancelada', chargeId: 'c-1' }]);
    }
  });

  it('tentativa que terminou "falhou" (sem cobrança viva no provedor) → "encerrada", nunca "cancelada"', async () => {
    const w = await world({ id: 'c-2', status: 'falhou' });
    const result = await w.titles.reschedule(w.ctx, w.installmentId, { dueDate: '2026-12-28', reason: 'pedido do cliente' });
    expect(result.charges).toEqual([expect.objectContaining({ installmentId: w.installmentId, status: 'encerrada', chargeId: 'c-2' })]);
  });

  it('cobrança que continuou viva (ativa/paga/criando) → "falhou" com o código, a parcela fica alterada', async () => {
    for (const status of ['ativa', 'paga', 'criando']) {
      const w = await world({ id: 'c-3', status });
      const result = await w.titles.reschedule(w.ctx, w.installmentId, { dueDate: '2026-12-28', reason: 'pedido do cliente' });
      expect(result.installment.dueDate).toBe('2026-12-28');
      expect(result.charges).toEqual([expect.objectContaining({ installmentId: w.installmentId, status: 'falhou', chargeId: 'c-3', code: status === 'criando' ? 'CHARGE_BEING_SENT' : 'CHARGE_NOT_CANCELLED' })]);
    }
  });

  it('sem cobrança → lista vazia (como antes)', async () => {
    const w = await world(null);
    expect((await w.titles.reschedule(w.ctx, w.installmentId, { dueDate: '2026-12-28', reason: 'x' })).charges).toEqual([]);
  });
});
