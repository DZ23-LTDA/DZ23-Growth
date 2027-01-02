import { beforeEach, describe, expect, it } from 'vitest';

import { posSaleDayOf, readPosSaleDay } from '../api/src/pos/pos-sale-day.js';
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
const moment = (timeZone: string, recordedAt: string, soldOfflineAt: string | null = null, shiftClosedAt: string | null = null, shiftOpenedAt = '2026-12-31T12:00:00.000Z'): PosSaleMoment => ({
  timeZone, recordedAt: new Date(recordedAt), soldOfflineAt: soldOfflineAt === null ? null : new Date(soldOfflineAt), shiftOpenedAt: new Date(shiftOpenedAt),
  shiftClosedAt: shiftClosedAt === null ? null : new Date(shiftClosedAt) });
let h: SalesFiscalHarness;

async function sold(at: PosSaleMoment, partyId?: string) {
  const sale = await h.posSale(POS_SALE, [{ itemId: h.mesa.id, quantity: '1', unitPriceCents: 100_000 }], partyId);
  h.posMoments.set(POS_SALE, at);
  return sale;
}

beforeEach(async () => { h = await salesFiscalHarness(SCOPE); });

describe('dia da venda do caixa (REQ-F4-095)', () => {
  it.each([
    ['sem internet, 23h30 de 31/12 em Manaus, turno fechado às 23h50', moment('America/Manaus', '2027-01-01T13:00:00Z', '2027-01-01T03:30:00Z', '2027-01-01T03:50:00Z'), '2026-12-31'],
    ['sem internet, 23h30 de 31/12 no Acre, turno fechado às 23h50', moment('America/Rio_Branco', '2027-01-01T13:00:00Z', '2027-01-01T04:30:00Z', '2027-01-01T04:50:00Z'), '2026-12-31'],
    ['sem internet, 23h30 de 31/12 em Noronha, turno fechado às 23h50', moment('America/Noronha', '2027-01-01T13:00:00Z', '2027-01-01T01:30:00Z', '2027-01-01T01:50:00Z'), '2026-12-31'],
    ['sem internet, 23h30 de 31/12, recebida em janeiro com o turno ainda aberto: vale o dia em que o servidor recebeu', moment('America/Manaus', '2027-01-02T13:00:00Z', '2027-01-01T03:30:00Z'), '2027-01-02'],
    ['sem internet, 23h30 de 31/12, turno fechado só depois da virada', moment('America/Manaus', '2027-01-02T13:00:00Z', '2027-01-01T03:30:00Z', '2027-01-01T04:20:00Z'), '2027-01-01'],
    ['o aparelho data 10h de 01/01, com o turno fechado às 23h de 31/12: o fechamento não prova essa venda', moment('America/Sao_Paulo', '2027-01-03T13:00:00Z', '2027-01-01T13:00:00Z', '2027-01-01T02:00:00Z'), '2027-01-01'],
    ['o aparelho data 23h40 de 31/12, com o turno fechado às 23h37: vale o dia em que chegou', moment('America/Sao_Paulo', '2027-01-03T13:00:00Z', '2027-01-01T02:40:00Z', '2027-01-01T02:37:00Z'), '2027-01-03'],
    ['o aparelho data dois minutos depois do fechamento, no meio do ano: o dia não muda', moment('America/Sao_Paulo', '2026-11-11T13:00:00Z', '2026-11-10T21:02:00Z', '2026-11-10T21:00:00Z', '2026-11-10T12:00:00Z'), '2026-11-10'],
    ['aparelho atrasado: diz 30/12, recebida em 05/01 com o turno aberto desde 30/12', moment('America/Sao_Paulo', '2027-01-05T15:00:00Z', '2026-12-30T15:00:00Z', null, '2026-12-30T12:00:00Z'), '2027-01-05'],
    ['aparelho 4 minutos adiantado: recebida às 23h58 de 31/12', moment('America/Sao_Paulo', '2027-01-01T02:58:00Z', '2027-01-01T03:02:00Z'), '2026-12-31'],
    ['sem internet, no meio do ano: vale a hora em que foi feita', moment('America/Sao_Paulo', '2026-11-12T13:00:00Z', '2026-11-10T15:00:00Z', null, '2026-11-10T12:00:00Z'), '2026-11-10'],
    ['sem internet, 00h30 de 01/01 em Noronha (23h30 de 31/12 em Brasília)', moment('America/Noronha', '2027-01-01T13:00:00Z', '2027-01-01T02:30:00Z'), '2027-01-01'],
    ['sem internet, 31/12/2027, recebida em 03/01/2028 com o turno aberto: a mesma regra em toda virada de ano', moment('America/Sao_Paulo', '2028-01-03T15:00:00Z', '2027-12-31T22:00:00Z', null, '2027-12-31T12:00:00Z'), '2028-01-03'],
    ['sem internet, 23h30 de 28/02/2027, recebida em 01/03 com o turno ainda aberto: vale o dia em que o servidor recebeu', moment('America/Sao_Paulo', '2027-03-01T13:00:00Z', '2027-03-01T02:30:00Z', null, '2027-02-28T12:00:00Z'), '2027-03-01'],
    ['sem internet, 28/02/2027, turno fechado às 23h59 no fuso do caixa', moment('America/Manaus', '2027-03-05T13:00:00Z', '2027-03-01T03:30:00Z', '2027-03-01T03:59:59Z', '2027-02-28T12:00:00Z'), '2027-02-28'],
    ['sem internet, 28/02/2027, turno fechado à meia-noite', moment('America/Manaus', '2027-03-05T13:00:00Z', '2027-03-01T03:30:00Z', '2027-03-01T04:00:00Z', '2027-02-28T12:00:00Z'), '2027-03-01'],
    ['o aparelho data 23h40 de 28/02, com o turno fechado às 23h37: vale o dia em que chegou', moment('America/Sao_Paulo', '2027-03-05T15:00:00Z', '2027-03-01T02:40:00Z', '2027-03-01T02:37:00Z', '2027-02-28T12:00:00Z'), '2027-03-05'],
    ['aparelho atrasado: diz 31/12, recebida em março com o turno aberto', moment('America/Sao_Paulo', '2027-03-04T15:00:00Z', '2026-12-31T22:00:00Z'), '2027-03-04'],
    ['sem internet, 20/01/2027, recebida em 10/02: sem virada no meio, vale a hora em que foi feita', moment('America/Sao_Paulo', '2027-02-10T15:00:00Z', '2027-01-20T15:00:00Z', null, '2027-01-20T12:00:00Z'), '2027-01-20'],
    ['sem internet, 02/03/2027, recebida em 05/03: sem virada no meio', moment('America/Sao_Paulo', '2027-03-05T15:00:00Z', '2027-03-02T15:00:00Z', null, '2027-03-02T12:00:00Z'), '2027-03-02'],
    ['com internet, 23h30 de 31/12 em Manaus', moment('America/Manaus', '2027-01-01T03:30:00Z'), '2026-12-31'],
    ['com internet, 23h30 de 30/11 no Acre', moment('America/Rio_Branco', '2026-12-01T04:30:00Z', null, null, '2026-11-30T12:00:00Z'), '2026-11-30'],
    ['o aparelho diz 31/12 e o turno foi aberto em 01/01: vale a abertura', moment('America/Sao_Paulo', '2027-01-01T13:00:00Z', '2027-01-01T02:59:00Z', null, '2027-01-01T03:02:00Z'), '2027-01-01'],
  ])('%s', async (_case, at, day) => {
    const { day: found, movedFrom } = posSaleDayOf(at);
    expect(found).toBe(day);
    // A virada só leva a venda para a frente, e diz de que dia ela saiu.
    expect(movedFrom === undefined || movedFrom < day).toBe(true);
    await sold(at);
    expect((await h.origins.read(null, SCOPE, origin, { actorId: 'dono' })).factDate).toBe(day);
  });

  it('a venda que a virada mudou de dia diz o dia do aparelho; a que tem prova, ou não cruzou virada, não', () => {
    const fevereiro = (recordedAt: string, closedAt: string | null = null) => posSaleDayOf(moment('America/Sao_Paulo', recordedAt, '2027-02-28T22:00:00Z', closedAt, '2027-02-28T12:00:00Z'));
    expect(fevereiro('2027-03-01T13:00:00Z')).toEqual({ day: '2027-03-01', provenOn: '2027-03-01', movedFrom: '2027-02-28' });
    expect(fevereiro('2027-03-01T13:00:00Z', '2027-03-01T02:00:00Z')).toEqual({ day: '2027-02-28', provenOn: '2027-02-28' });
    expect(fevereiro('2027-02-28T22:30:00Z')).toEqual({ day: '2027-02-28', provenOn: '2027-02-28' });
  });

  it('nunca antes da abertura do turno, também fora da virada', () => {
    expect(posSaleDayOf(moment('America/Sao_Paulo', '2026-11-12T13:00:00Z', '2026-11-08T15:00:00Z', null, '2026-11-10T12:00:00Z'))).toEqual({ day: '2026-11-10', provenOn: '2026-11-12' });
  });

  it('nota autorizada com o dia de fevereiro não é refeita quando a prova da venda muda', async () => {
    await sold(moment('America/Sao_Paulo', '2027-02-28T22:30:00Z', '2027-02-28T22:00:00Z', null, '2027-02-28T12:00:00Z'));
    const preview = await h.service.preview(h.actor(), origin, { type: 'nfce' });
    const issue = (idempotencyKey: string) => h.service.issue(h.actor(), origin, { type: 'nfce', previewHash: preview.previewHash, idempotencyKey });
    const issued = await issue('chave-dia-SINTETICO-0002');
    expect(issued.document).toMatchObject({ status: 'autorizada', factDate: '2027-02-28' });
    h.posMoments.set(POS_SALE, moment('America/Sao_Paulo', '2027-03-04T15:00:00Z', '2027-02-28T22:00:00Z', null, '2027-02-28T12:00:00Z'));
    expect((await issue('chave-dia-SINTETICO-0002')).document).toMatchObject({ id: issued.document.id, status: 'autorizada', factDate: '2027-02-28' });
    await expect(issue('chave-dia-SINTETICO-0003')).rejects.toThrow();
  });

  it('venda ainda não gravada: o preço usa a hora do servidor como chegada, e dá o mesmo dia de depois de gravada', async () => {
    const turno = { opened_at: new Date('2026-12-31T12:00:00Z'), time_zone: 'America/Manaus' };
    const day = (row: object) => readPosSaleDay({ execute: async () => ({ rows: [{ ...turno, server_now: new Date('2027-03-04T15:00:00Z'), ...row }] }) } as never, SCOPE, POS_SALE,
      { shiftId: POS_SALE, soldOfflineAt: new Date('2027-01-01T03:30:00Z') }).then((sold) => sold?.day);
    expect(await day({ closed_at: null })).toBe('2027-03-04');
    expect(await day({ closed_at: new Date('2027-01-01T03:50:00Z') })).toBe('2026-12-31');
    expect(await day({ closed_at: null, created_at: new Date('2027-03-04T15:00:00Z'), sold_at: new Date('2027-01-01T03:30:00Z') })).toBe('2027-03-04');
  });

  it('prévia e nota saem com o mesmo dia, e a regra é a de 2026', async () => {
    await sold(moment('America/Manaus', '2027-01-01T13:00:00Z', '2027-01-01T03:30:00Z', '2027-01-01T03:50:00Z'));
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
    await sold(moment('America/Rio_Branco', '2027-01-01T13:00:00Z', '2027-01-01T04:30:00Z', '2027-01-01T04:50:00Z'), h.cliente.id);
    const reader = createPosOriginReader({ ...sources, party: (tx, scope, id, factDate) => { asked.push(factDate); return sources.party(tx, scope, id, factDate); } });
    await reader.read(null, SCOPE, origin, { actorId: 'dono' });
    expect(new Set(asked)).toEqual(new Set(['2026-12-31']));
  });

  it('sem a hora da venda no caixa, vale o dia gravado na venda', async () => {
    const sale = await h.posSale(POS_SALE, [{ itemId: h.mesa.id, quantity: '1', unitPriceCents: 100_000 }]);
    expect((await h.origins.read(null, SCOPE, origin, { actorId: 'dono' })).factDate).toBe(sale.issueDate);
  });
});
