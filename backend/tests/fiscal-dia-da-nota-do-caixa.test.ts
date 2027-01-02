import { beforeEach, describe, expect, it } from 'vitest';

import { posSaleDayOf } from '../api/src/pos/pos-sale-day.js';
import { createPosOriginReader } from '../api/src/fiscal/origins/pos-origin.reader.js';
import { salesFiscalHarness } from './helpers/sales-fiscal-harness.js';

import type { PosSaleMoment } from '../api/src/pos/pos-sale-day.js';
import type { SalesFiscalHarness } from './helpers/sales-fiscal-harness.js';

/*
 * REQ-F4-095, REQ-F4-092/159: o dia da venda do caixa é o da hora em que ela foi feita, no fuso do estabelecimento do caixa, também na virada
 * do mês e do ano, e é ele que escolhe a regra. Dados SINTETICOS.
 */
const SCOPE = { tenantId: 'tenant-SINTETICO-dia', companyId: 'company-SINTETICO-dia' };
const POS_SALE = '0c5a0000-0000-4000-8000-0000000000d1';
const origin = { kind: 'pdv' as const, id: POS_SALE };
const moment = (timeZone: string, recordedAt: string, soldOfflineAt: string | null = null, shiftOpenedAt = '2026-12-31T12:00:00.000Z'): PosSaleMoment => ({
  timeZone, recordedAt: new Date(recordedAt), soldOfflineAt: soldOfflineAt === null ? null : new Date(soldOfflineAt), shiftOpenedAt: new Date(shiftOpenedAt) });
let h: SalesFiscalHarness;

async function sold(at: PosSaleMoment, partyId?: string) {
  const sale = await h.posSale(POS_SALE, [{ itemId: h.mesa.id, quantity: '1', unitPriceCents: 100_000 }], partyId);
  h.posMoments.set(POS_SALE, at);
  return sale;
}

beforeEach(async () => { h = await salesFiscalHarness(SCOPE); });

describe('dia da venda do caixa (REQ-F4-095)', () => {
  it.each([
    ['sem internet, 23h30 de 31/12 em Manaus', moment('America/Manaus', '2027-01-01T13:00:00Z', '2027-01-01T03:30:00Z'), '2026-12-31'],
    ['sem internet, 23h30 de 31/12 no Acre', moment('America/Rio_Branco', '2027-01-01T13:00:00Z', '2027-01-01T04:30:00Z'), '2026-12-31'],
    ['sem internet, 23h30 de 31/12 em Noronha', moment('America/Noronha', '2027-01-01T13:00:00Z', '2027-01-01T01:30:00Z'), '2026-12-31'],
    ['sem internet, 00h30 de 01/01 em Noronha (23h30 de 31/12 em Brasília)', moment('America/Noronha', '2027-01-01T13:00:00Z', '2027-01-01T02:30:00Z'), '2027-01-01'],
    ['com internet, 23h30 de 31/12 em Manaus', moment('America/Manaus', '2027-01-01T03:30:00Z'), '2026-12-31'],
    ['com internet, 23h30 de 30/11 no Acre', moment('America/Rio_Branco', '2026-12-01T04:30:00Z', null, '2026-11-30T12:00:00Z'), '2026-11-30'],
    ['o aparelho diz 31/12 e o turno foi aberto em 01/01: vale a abertura', moment('America/Sao_Paulo', '2027-01-01T13:00:00Z', '2027-01-01T02:59:00Z', '2027-01-01T03:02:00Z'), '2027-01-01'],
  ])('%s', async (_case, at, day) => {
    expect(posSaleDayOf(at)).toBe(day);
    await sold(at);
    expect((await h.origins.read(null, SCOPE, origin, { actorId: 'dono' })).factDate).toBe(day);
  });

  it('prévia e nota saem com o mesmo dia, e a regra é a de 2026', async () => {
    await sold(moment('America/Manaus', '2027-01-01T13:00:00Z', '2027-01-01T03:30:00Z'));
    const preview = await h.service.preview(h.actor(), origin, { type: 'nfce' });
    expect(preview.factDate).toBe('2026-12-31');
    expect(preview.preview.rules.map((rule) => rule.id)).toContain('nacional.cbs.ano-teste-2026');
    const issued = await h.service.issue(h.actor(), origin, { type: 'nfce', previewHash: preview.previewHash, idempotencyKey: 'chave-dia-SINTETICO-0001' });
    expect(issued.document).toMatchObject({ status: 'autorizada', factDate: '2026-12-31' });
  });

  it('00h30 de 01/01/2027 no estabelecimento usa a regra de janeiro de 2027, e não a de 2026', async () => {
    await sold(moment('America/Manaus', '2027-01-01T04:30:00Z'));
    const preview = await h.service.preview(h.actor(), origin, { type: 'nfce' });
    expect(preview.factDate).toBe('2027-01-01');
    const rules = preview.preview.rules.map((rule) => rule.id);
    expect(rules).not.toContain('nacional.cbs.ano-teste-2026');
    expect(rules).toContain('nacional.cbs.teste-2027');
  });

  it('o cadastro do cliente é lido na data da venda', async () => {
    const asked: string[] = [];
    const { sources } = h;
    await sold(moment('America/Rio_Branco', '2027-01-01T13:00:00Z', '2027-01-01T04:30:00Z'), h.cliente.id);
    const reader = createPosOriginReader({ ...sources, party: (tx, scope, id, factDate) => { asked.push(factDate); return sources.party(tx, scope, id, factDate); } });
    await reader.read(null, SCOPE, origin, { actorId: 'dono' });
    expect(new Set(asked)).toEqual(new Set(['2026-12-31']));
  });

  it('sem a hora da venda no caixa, vale o dia gravado na venda', async () => {
    const sale = await h.posSale(POS_SALE, [{ itemId: h.mesa.id, quantity: '1', unitPriceCents: 100_000 }]);
    expect((await h.origins.read(null, SCOPE, origin, { actorId: 'dono' })).factDate).toBe(sale.issueDate);
  });
});
