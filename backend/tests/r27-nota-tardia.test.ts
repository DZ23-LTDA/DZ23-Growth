import { randomUUID } from 'node:crypto';

import { describe, expect, it, vi } from 'vitest';

import { posMirrorMarker } from '../api/src/commissions/pos-commission.bridge.js';
import { contractCycleOriginId } from '../api/src/fiscal/origins/index.js';
import { POS_SYSTEM_ACTOR } from '../api/src/pos/pos-sales.bridge.js';
import { JANUARY, LUCRO_REAL, MARCH, MEI, SIMPLES, januaryHarness } from './helpers/fiscal-january-harness.js';
import { NFCE_RULE, NFE_RULE } from './helpers/sales-fiscal-harness.js';

import type { PosSaleMoment } from '../api/src/pos/pos-sale-day.js';

vi.mock('../data/liberacao-fiscal/reforma-2027.json', async (original) => (await import('./helpers/r27-nota-tardia.js')).comNotaTardia(await original()));

/*
 * Venda de dezembro de 2026 com nota em janeiro ou fevereiro de 2027: sai com os impostos da data da venda, iguais aos da nota que sairia em
 * dezembro. Até 28/02/2027 não há CBS nem IBS a pagar e o PIS e a COFINS continuam (Comunicado Conjunto RFB/CGIBS; LC 214/2025, arts. 408 e
 * 542). Só vale para a operação que o SERVIDOR gravou em 2026: a data digitada não prova nada. As linhas que
 * abrem são de memória, sem prova de produção. Provedor falso: "autorizada" aqui não é SEFAZ. Dados SINTETICOS.
 */
const SCOPE = { tenantId: 'tenant-SINTETICO-tardia', companyId: 'company-SINTETICO-tardia' };
const FEBRUARY_END = '2027-03-01T02:59:00.000Z';
const semIcms = { icms: { cst: null, csosn: '102' }, pisCofins: { cst: '49' } };

async function cenario(profile?: typeof LUCRO_REAL, sale?: object) {
  const h = await januaryHarness(SCOPE, { ...(profile ? { profile } : {}), ...(sale ? { sale } : {}) });
  const vender = async (issueDate = '2026-12-20') => ({ kind: 'venda' as const, id: (await h.sales.create(h.salesContext(), { kind: 'venda', idempotencyKey: h.key(), partyId: h.cliente.id,
    issueDate, fiscalOperationRuleId: NFE_RULE, items: [{ itemId: h.mesa.id, quantity: '1', unitPriceCents: 100_000 }] })).id });
  const emitir = async (origin: Awaited<ReturnType<typeof vender>>) => {
    const seen = await h.service.preview(h.actor(), origin, { type: 'nfe' });
    const { document } = await h.service.issue(h.actor(), origin, { type: 'nfe', previewHash: seen.previewHash, idempotencyKey: h.key() });
    return { document, taxes: Object.values(await h.taxesOf(document.id))[0]! };
  };
  return { h, vender, emitir };
}

describe('nota de venda de dezembro de 2026 emitida em 2027', () => {
  it.each([['Lucro Presumido', undefined, 533, 2_460], ['Lucro Real', LUCRO_REAL, 1_353, 6_232]] as const)(
    '%s: em janeiro e no último minuto de fevereiro, os mesmos impostos da nota de dezembro', async (_label, profile, pis, cofins) => {
      const { h, vender, emitir } = await cenario(profile);
      const [noPrazo, janeiro, fevereiro] = [await vender(), await vender(), await vender()];
      const dezembro = await emitir(noPrazo);
      expect(dezembro.taxes.filter((line) => ['pis', 'cofins'].includes(line.taxKind)).map((line) => [line.baseCents, line.amountCents])).toEqual([[82_000, pis], [82_000, cofins]]);
      expect(dezembro.taxes.find((line) => line.taxKind === 'cbs')).toMatchObject({ ratePpm: 9_000, informative: true });
      for (const [instante, origem] of [[JANUARY, janeiro], [FEBRUARY_END, fevereiro]] as const) {
        h.at(instante);
        const tardia = await emitir(origem);
        expect(tardia.document).toMatchObject({ status: 'autorizada', factDate: '2026-12-20', totals: { documentCents: 100_000 } });
        expect(tardia.taxes).toEqual(dezembro.taxes);
      }
    });

  it.each([['Simples', SIMPLES], ['MEI', MEI]] as const)('%s: sai sem PIS, COFINS, CBS ou IBS a cobrar', async (_label, profile) => {
    const { h, vender, emitir } = await cenario(profile, semIcms);
    const origem = await vender();
    h.at(JANUARY);
    const { document, taxes } = await emitir(origem);
    expect(document).toMatchObject({ status: 'autorizada', factDate: '2026-12-20', totals: { documentCents: 100_000 } });
    expect(taxes.filter((line) => !line.informative && line.amountCents > 0)).toEqual([]);
  });

  it.each([['homologacao', undefined], ['producao', true]] as const)('a prévia responde pelo ambiente do emissor: %s', async (environment, blocked) => {
    const { h, vender } = await cenario();
    const origem = await vender();
    h.at(JANUARY);
    const service = Object.assign(Object.create(Object.getPrototypeOf(h.service)) as typeof h.service, h.service, {
      deps: { ...(h.service as unknown as { deps: object }).deps, issuer: async () => ({ id: 'open_notas_br', label: 'Emissor SINTETICO', environment, simulated: false, available: true, message: null }) } });
    const seen = await service.preview(h.actor(), origem, { type: 'nfe' });
    expect([seen.environment, (seen as { blocked?: true }).blocked]).toEqual([environment, blocked]);
  });

  it('a partir de 01/03/2027, e para venda feita em 2027, a trava continua fechada', async () => {
    const { h, vender, emitir } = await cenario();
    const [dezembro, venda2027] = [await vender(), await vender('2027-01-10')];
    h.at(JANUARY);
    await expect(emitir(venda2027)).rejects.toMatchObject({ code: 'FISCAL_RELEASE_BLOCKED' });
    h.at(MARCH);
    await expect(emitir(dezembro)).rejects.toMatchObject({ code: 'FISCAL_RELEASE_BLOCKED', message: expect.stringMatching(/valeu até 28\/02\/2027/u) });
    expect(h.provider.issued).toHaveLength(0);
  });
});

type Cenario = Awaited<ReturnType<typeof cenario>>;
/** Pela prévia a pessoa já lê o motivo; pela emissão, a recusa é antes do emissor e de qualquer número. */
async function recusada({ h }: Cenario, origin: { kind: 'venda' | 'pdv' | 'contrato_ciclo'; id: string }, type: 'nfe' | 'nfce', motivo: RegExp) {
  const seen = await h.service.preview(h.actor(), origin, { type });
  expect(seen).toMatchObject({ blocked: true });
  expect(seen.preview.warnings[0]).toMatch(motivo);
  await expect(h.service.issue(h.actor(), origin, { type, previewHash: seen.previewHash, idempotencyKey: h.key() }))
    .rejects.toMatchObject({ code: 'FISCAL_RELEASE_BLOCKED', message: expect.stringMatching(motivo) });
  expect(h.provider.issued).toHaveLength(0);
}
const GRAVADA_DEPOIS = /só foi gravada no DZ23 em 15\/01\/2027.*contador/su;

describe('a venda de 2026 tem de ter sido gravada pelo servidor em 2026', () => {
  it('venda digitada em janeiro com data de dezembro não emite, e o motivo manda ao contador', async () => {
    const c = await cenario();
    c.h.at(JANUARY);
    await recusada(c, await c.vender('2026-12-31'), 'nfe', GRAVADA_DEPOIS);
  });

  it.each(['orcamento', 'pedido'] as const)('%s de dezembro que virou venda em janeiro, com data de dezembro: não emite', async (kind) => {
    const c = await cenario();
    const { h } = c;
    const origem = await h.sales.create(h.salesContext(), { kind, idempotencyKey: h.key(), partyId: h.cliente.id, issueDate: '2026-12-20', fiscalOperationRuleId: NFE_RULE,
      items: [{ itemId: h.mesa.id, quantity: '1', unitPriceCents: 100_000 }] });
    h.at(JANUARY);
    const dados = { idempotencyKey: h.key(), issueDate: '2026-12-31' };
    const venda = kind === 'orcamento' ? await h.sales.convert(h.salesContext(), origem.id, { to: 'venda', ...dados }) : await h.sales.invoiceOrder(h.salesContext(), origem.id, dados);
    expect(venda).toMatchObject({ kind: 'venda', issueDate: '2026-12-31' });
    await recusada(c, { kind: 'venda', id: venda.id }, 'nfe', GRAVADA_DEPOIS);
  });

  it('competência de dezembro do contrato cobrada em janeiro: não emite; cobrada em dezembro, emite', async () => {
    const c = await cenario();
    const { h } = c;
    const cobrar = async (number: number) => {
      const contract = await h.contracts.transaction((tx) => h.contracts.create(tx, SCOPE, { number, partyId: h.cliente.id, ownerId: 'user-dono', status: 'ativo',
        billing: { frequency: 'mensal', dayOfMonth: 10, startDate: '2026-12-01', end: { mode: 'sem_fim' }, paymentMethod: 'pix', generateDaysBefore: 5, installmentsPerBilling: 1 },
        items: [{ itemId: h.mesa.id, description: 'Mesa SINTETICO', quantity: '1', unitPriceCents: 100_000 }] }, 'user-dono'));
      const sale = await h.store.transaction(SCOPE, (tx) => h.sales.createConfirmedSaleInTransaction(tx, h.salesContext('sistema:cobranca-recorrente'), {
        idempotencyKey: h.key(), origin: 'contrato', contractId: contract.id, partyId: h.cliente.id, issueDate: '2026-12-10', fiscalOperationRuleId: NFE_RULE,
        items: [{ itemId: h.mesa.id, quantity: '1', unitPriceCents: 100_000 }] }));
      const billing = await h.contracts.transaction((tx) => h.contracts.insertBillingOnce(tx, SCOPE, { contractId: contract.id, competence: '2026-12', dueDate: '2026-12-10', amountCents: 100_000,
        salesDocumentId: sale.id }, 'sistema'));
      return { kind: 'contrato_ciclo' as const, id: contractCycleOriginId(contract.id, billing!.id) };
    };
    const noPrazo = await cobrar(1);
    h.at(JANUARY);
    await recusada(c, await cobrar(2), 'nfe', GRAVADA_DEPOIS);
    const seen = await h.service.preview(h.actor(), noPrazo, { type: 'nfe' });
    const { document } = await h.service.issue(h.actor(), noPrazo, { type: 'nfe', previewHash: seen.previewHash, idempotencyKey: h.key() });
    expect(document).toMatchObject({ status: 'autorizada', factDate: '2026-12-01' });
  });

  it.each([
    ['23h59 de 31/12 em São Paulo', '2027-01-01T02:59:00.000Z', true],
    ['meia-noite de 01/01 em São Paulo', '2027-01-01T03:00:00.000Z', false],
  ] as const)('a virada é a do fuso da empresa: gravada às %s', async (_label, gravada, emite) => {
    const c = await cenario();
    c.h.at(gravada);
    const origem = await c.vender('2026-12-31');
    c.h.at(JANUARY);
    if (emite) expect((await c.emitir(origem)).document.status).toBe('autorizada');
    else await recusada(c, origem, 'nfe', /só foi gravada no DZ23 em 01\/01\/2027/u);
  });

  it('cancelar e refazer em janeiro não traz de volta o registro de dezembro', async () => {
    const c = await cenario();
    const antiga = await c.vender('2026-12-31');
    c.h.at(JANUARY);
    await c.h.sales.cancel(c.h.salesContext(), antiga.id, { reason: 'Refazer SINTETICO' });
    await recusada(c, await c.vender('2026-12-31'), 'nfe', GRAVADA_DEPOIS);
  });
});

describe('venda do caixa de dezembro com NFC-e em janeiro', () => {
  /** O espelho em Vendas é sempre gravado em janeiro; o que vale é o caixa. `null` = sem registro no caixa. */
  async function caixa(momento: Omit<PosSaleMoment, 'timeZone' | 'shiftOpenedAt'> & { timeZone?: string } | null) {
    const c = await cenario();
    const { h } = c;
    const id = randomUUID();
    h.posSales.set(id, 'concluida');
    if (momento) h.posMoments.set(id, { timeZone: 'America/Sao_Paulo', shiftOpenedAt: new Date('2026-12-31T12:00:00Z'), ...momento });
    h.at(JANUARY);
    await h.store.transaction(SCOPE, (tx) => h.sales.createConfirmedSaleInTransaction(tx, h.salesContext(POS_SYSTEM_ACTOR), { idempotencyKey: `pdv-venda:${id}`, origin: 'pdv', partyId: h.cliente.id, overrideCreditLimit: true,
      issueDate: '2026-12-31', internalNotes: posMirrorMarker(id), fiscalOperationRuleId: NFCE_RULE, items: [{ itemId: h.mesa.id, quantity: '1', unitPriceCents: 10_000 }] },
    ));
    return { c, origem: { kind: 'pdv' as const, id } };
  }
  const em = (texto: string) => new Date(texto);

  it.each([
    ['com internet às 23h30 de 31/12 em São Paulo', { recordedAt: em('2027-01-01T02:30:00Z'), soldOfflineAt: null, shiftClosedAt: null }],
    ['com internet às 23h30 de 31/12 em Manaus, com a nota pela matriz em São Paulo', { recordedAt: em('2027-01-01T03:30:00Z'), soldOfflineAt: null, shiftClosedAt: null, timeZone: 'America/Manaus' }],
    ['sem internet, recebida em 05/01, com o turno fechado em 31/12', { recordedAt: em('2027-01-05T15:00:00Z'), soldOfflineAt: em('2026-12-31T22:00:00Z'), shiftClosedAt: em('2027-01-01T02:50:00Z') }],
    ['sem internet, recebida às 23h58 de 31/12, com o aparelho 4 minutos adiantado', { recordedAt: em('2027-01-01T02:58:00Z'), soldOfflineAt: em('2027-01-01T03:02:00Z'), shiftClosedAt: null }],
  ])('%s: é de 2026, e a NFC-e sai em janeiro', async (_label, momento) => {
    const { c: { h }, origem } = await caixa(momento);
    const seen = await h.service.preview(h.actor(), origem, { type: 'nfce' });
    const { document } = await h.service.issue(h.actor(), origem, { type: 'nfce', previewHash: seen.previewHash, idempotencyKey: h.key() });
    expect(document).toMatchObject({ type: 'nfce', status: 'autorizada', factDate: '2026-12-31', totals: { documentCents: 10_000 } });
  });

  it.each([
    ['o turno de 31/12 ainda aberto: vale o dia em que chegou', null, 'America/Sao_Paulo', '2027-01-05'],
    ['o turno de 31/12 fechado em 01/01', em('2027-01-01T03:10:00Z'), 'America/Sao_Paulo', '2027-01-01'],
    ['o turno fechado às 00h10 de 01/01 em Noronha, ainda 31/12 em São Paulo', em('2027-01-01T02:10:00Z'), 'America/Noronha', '2027-01-01'],
  ])('sem internet, recebida em 05/01, com %s: a venda é de 2027, e a nota tardia não a cobre', async (_label, shiftClosedAt, timeZone, factDate) => {
    const { c, origem } = await caixa({ recordedAt: em('2027-01-05T15:00:00Z'), soldOfflineAt: em('2026-12-31T22:00:00Z'), shiftClosedAt, timeZone });
    const seen = await c.h.service.preview(c.h.actor(), origem, { type: 'nfce' });
    expect(seen).toMatchObject({ blocked: true, factDate });
    await expect(c.h.service.issue(c.h.actor(), origem, { type: 'nfce', previewHash: seen.previewHash, idempotencyKey: c.h.key() })).rejects.toMatchObject({ code: 'FISCAL_RELEASE_BLOCKED' });
    expect(c.h.provider.issued).toHaveLength(0);
  });

  it('venda sem registro no caixa: fechada', async () => {
    const { c, origem } = await caixa(null);
    await recusada(c, origem, 'nfce', /nada gravado no DZ23 até 31\/12\/2026/u);
  });
});

describe('a nota tardia com a marcação de nota por outro sistema e a emissão automática', () => {
  const sistema = ({ h }: Cenario) => ({ ...h.actor(), actorKind: 'sistema' as const });

  it('venda marcada não emite em janeiro; desfeita a marcação, a pessoa emite', async () => {
    const c = await cenario();
    const origem = await c.vender();
    c.h.marks.set(origem.id, 'valendo');
    c.h.at(JANUARY);
    await expect(c.emitir(origem)).rejects.toMatchObject({ code: 'FISCAL_SALE_MARKED' });
    c.h.marks.set(origem.id, 'desfeita');
    expect((await c.emitir(origem)).document.status).toBe('autorizada');
  });

  it('a automática não emite nota tardia: pede a conferência de uma pessoa, porque a nota pode já ter saído por outro sistema', async () => {
    const c = await cenario();
    const [emDezembro, emJaneiro] = [await c.vender(), await c.vender()];
    const emitir = async (origem: typeof emDezembro) => {
      const seen = await c.h.service.preview(sistema(c), origem, { type: 'nfe' });
      return c.h.service.issue(sistema(c), origem, { type: 'nfe', previewHash: seen.previewHash, idempotencyKey: c.h.key() });
    };
    expect((await emitir(emDezembro)).document.status).toBe('autorizada');
    c.h.at(JANUARY);
    await expect(emitir(emJaneiro)).rejects.toMatchObject({ code: 'FISCAL_RELEASE_BLOCKED', message: expect.stringMatching(/não sai sozinha.*outro sistema/su) });
    expect(c.h.provider.issued).toHaveLength(1);
    expect((await c.emitir(emJaneiro)).document.status).toBe('autorizada');
  });
});
