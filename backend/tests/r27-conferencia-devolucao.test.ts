import { describe, expect, it, vi } from 'vitest';

import { returnFinanceEffects } from '../api/src/fiscal/events/returns/index.js';
import { computeSettlementLink } from '../api/src/fiscal/settlement/index.js';
import { januaryHarness, reformOf } from './helpers/fiscal-january-harness.js';
import { noReturnRequests } from './helpers/fiscal-return-harness.js';
import valores from './fixtures/reforma-2027/valores.SINTETICO.json' with { type: 'json' };

/*
 * R27-B5 (REQ-R27-023 e 024): os casos V31 e V33 da tabela de valores contra o produto. V31: a conferência compara o recebido com o que o
 * cliente paga. V33: a venda de 2026 devolvida em 2027 abate o que foi vendido, sem CBS nem IBS por fora. A trava da operação anterior
 * é aberta só neste teste; o provedor é falso. Dados SINTETICOS.
 */
vi.mock('../data/liberacao-fiscal/reforma-2027.json', async (original) => {
  const real = (await original<{ default: Record<string, unknown> }>()).default;
  return { default: { ...real, liberacoesOperacaoAnterior: [{ operacao: 'devolucao', contribuinte: 'lucro_presumido', modelo: 'nfe', emissores: ['open_notas_br'],
    evidencia: 'SO NESTE TESTE', liberadoEm: '2026-12-22', validaAte: '2027-04-28' }] } };
});

const SCOPE = { tenantId: 'tenant-SINTETICO-b5', companyId: 'company-SINTETICO-b5' };
const NOTA = '11111111-1111-4111-8111-111111111111';
const { V31, V33 } = valores.casos;

describe('V31: conferência da nota com o recebido', () => {
  it.each(V31.conferencias)('$base: nota de $notaCents, recebido $recebidoCents, falta $pendenteCents', ({ notaCents, recebidoCents, pendenteCents }) => {
    const link = computeSettlementLink({ fiscal: { id: NOTA, status: 'autorizada', totalCents: notaCents, factDate: '2027-03-10' }, withheld: {}, withholdingPending: false,
      notesOnTitle: [{ fiscalDocumentId: NOTA, expectedNetCents: notaCents }], splitStartsOn: null,
      title: { id: NOTA, status: 'ativo', hasOpenInstallment: pendenteCents > 0, cashSettledCents: recebidoCents, discountCents: 0, returnedCents: 0, cancelledInstallments: false,
        renegotiatedInstallments: false, lastSettlementId: null, settledOn: null } });
    expect(link).toMatchObject({ grossCents: notaCents, differenceCents: pendenteCents, state: pendenteCents === 0 ? 'conferido' : 'pendente', reason: null });
  });
});

describe('V33: devolução em 2027 de venda de 2026', () => {
  it('abate o valor vendido e não cobra CBS nem IBS por fora; devolver de novo é recusado', async () => {
    const abatidos: unknown[] = [];
    const h = await januaryHarness(SCOPE, { returnEffects: returnFinanceEffects({ recordReturn: async (_tx, _scope, input) => { abatidos.push(input); return {} as never; } }, noReturnRequests) });
    h.at(`${V33.vendaEm}T12:00:00.000Z`);
    const venda = await h.invoiced({ issueDate: V33.vendaEm, items: [{ itemId: h.mesa.id, quantity: '1', unitPriceCents: V33.vendaCents }] });
    expect(venda.document).toMatchObject({ factDate: V33.vendaEm, totals: { documentCents: V33.vendaCents } });
    h.at(`${V33.devolucaoEm}T12:00:00.000Z`);
    const linha = [{ itemId: venda.items[0]!, quantity: '1' }];
    const devolucao = await h.giveBack(venda.document.id, linha);
    expect(devolucao.document).toMatchObject({ factDate: V33.devolucaoEm, totals: { documentCents: V33.abateCents, expectedNetCents: V33.abateCents } });
    expect((devolucao.document.totals.payableCents ?? devolucao.document.totals.documentCents) - devolucao.document.totals.documentCents).toBe(V33.cbsIbsPorForaCents);
    expect(abatidos).toMatchObject([{ fiscalDocumentId: devolucao.document.id, originalDocumentId: venda.document.id, amountCents: V33.abateCents, factDate: V33.devolucaoEm }]);
    expect(abatidos[0]).not.toHaveProperty('taxes');
    // CBS e IBS voltam como estavam na nota de 2026: só destacados.
    const doItem = (taxes: typeof venda.taxes) => reformOf(taxes[venda.items[0]!]!).map(({ taxKind, baseCents, amountCents, informative }) => ({ taxKind, baseCents, amountCents, informative }));
    expect(doItem(devolucao.taxes)).toEqual(doItem(venda.taxes));
    expect(doItem(devolucao.taxes).every((line) => line.informative)).toBe(true);
    await expect(h.giveBack(venda.document.id, linha)).rejects.toMatchObject({ statusCode: expect.toSatisfy((code: number) => code === 409 || code === 422) });
    expect(abatidos).toHaveLength(1);
  });
});
