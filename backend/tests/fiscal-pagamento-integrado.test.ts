import { describe, expect, it } from 'vitest';

import regras from '../data/regras-fiscais/pagamento-integrado.json' with { type: 'json' };
import { originIdentificationParts } from '../api/src/fiscal/origins/origin-identification.js';
import { originPayloadOf } from '../api/src/fiscal/origins/origin-composer.js';
import { inMemoryFiscalOriginSources, type PosCardCharge } from '../api/src/fiscal/origins/origin-sources.js';
import { createPosOriginReader } from '../api/src/fiscal/origins/pos-origin.reader.js';
import { paymentIntegrationNotice } from '../api/src/fiscal/payment-integration/index.js';
import { storeNoticeReader, type StoreNoticeSource } from '../api/src/fiscal/payment-integration/store-notice.js';
import { translateDz23ToFocus } from '../api/src/fiscal/providers/focus/translate/index.js';
import { translateDz23ToOpenNotasV2 } from '../api/src/fiscal/providers/open-notas/v2/translate/index.js';
import { posMirrorSaleId } from '../api/src/pos/pos-mirror-id.js';
import { posConsumerPartyId } from '../api/src/pos/pos-sales.bridge.js';
import { sanitizeAuthorization } from '../api/src/pos/tef/index.js';
import { dz23Documento } from './fixtures/dz23-documento-fiscal.js';
import { MATRIZ } from './helpers/fiscal-cenarios.js';
import { fiscalReturnHarness } from './helpers/fiscal-return-harness.js';
import { caixa2027, type Json } from './helpers/r27-nota-2027.js';
import { matrizSintetica } from './helpers/sales-fiscal-harness.js';

/*
 * Cartão e Pix na nota (NT 2023.004 v1.20, grupo YA; IN 1.608/2025-GSE de Goiás). "Integrado" (tpIntegra 1) só com a cobrança que a maquininha
 * ligada ao DZ23 autorizou para aquela venda, com o CNPJ da credenciadora e a autorização. O resto é "não integrado" (2). Dados SINTETICOS.
 */
const SCOPE = { tenantId: 'tenant-SINTETICO-int', companyId: 'company-SINTETICO-int' };
const CNPJ = '11222333000181';
const VENDA = '33333333-3333-4333-8333-333333333333';
const cobranca = (amountCents: number, method: PosCardCharge['method'] = 'credito', authorizationCode = 'A1B2C3'): PosCardCharge => ({ method, amountCents, acquirerCnpj: CNPJ, authorizationCode });

async function lida(parcelas: Array<[string, number]>, cards: PosCardCharge[], troco = 0) {
  const venda = { id: posMirrorSaleId(SCOPE, VENDA), origin: 'pdv', kind: 'venda', status: 'confirmada', partyId: posConsumerPartyId(SCOPE), issueDate: '2027-01-02', ownerId: 'caixa-1', items: [],
    freightCents: 0, otherCostsCents: 0, totals: { totalCents: parcelas.reduce((sum, [, valor]) => sum + valor, 0) },
    installments: parcelas.map(([method, amountCents], index) => ({ number: index + 1, dueDate: '2027-01-02', amountCents, method })) };
  const sources = inMemoryFiscalOriginSources({ sales: { get: async () => venda as never }, parties: { get: async () => null }, catalog: { get: async () => null },
    posSales: new Map([[VENDA, 'concluida' as const]]), posChange: new Map([[VENDA, troco]]), posCards: new Map([[VENDA, cards]]) });
  const snapshot = await createPosOriginReader(sources).read(null, SCOPE, { kind: 'pdv', id: VENDA } as never, { actorId: 'caixa-1' } as never);
  return { pagamentos: originIdentificationParts('pdv', originPayloadOf(snapshot), 'produto').pagamentos, semCredenciadora: originPayloadOf(snapshot).approvedWithoutAcquirer };
}
const pagamentos = async (...args: Parameters<typeof lida>) => (await lida(...args)).pagamentos;
const integrados = async (...args: Parameters<typeof pagamentos>) => (await pagamentos(...args)).map((entry) => entry.integracao?.autorizacao ?? null);

describe('a origem liga a cobrança da maquininha ao pagamento da venda', () => {
  it('cartão autorizado leva o CNPJ da credenciadora e a autorização; dinheiro e Pix digitado, não', async () => {
    expect(await pagamentos([['cartao_credito', 10_000], ['dinheiro', 5_000], ['pix', 2_000]], [cobranca(10_000)], 500)).toEqual([
      { forma: 'cartao_credito', valorCents: 10_000, vencimento: '2027-01-02', integracao: { cnpj: CNPJ, autorizacao: 'A1B2C3' } },
      { forma: 'dinheiro', valorCents: 5_500, vencimento: '2027-01-02' },
      { forma: 'pix', valorCents: 2_000, vencimento: '2027-01-02' },
    ]);
  });

  it('a mesma cobrança nunca vale para dois pagamentos, e cada um leva a sua', async () => {
    expect(await integrados([['cartao_credito', 3_000], ['cartao_credito', 3_000]], [cobranca(3_000, 'credito', 'X1')])).toEqual(['X1', null]);
    expect(await integrados([['cartao_credito', 3_000], ['cartao_credito', 3_000]], [cobranca(3_000, 'credito', 'X1'), cobranca(3_000, 'credito', 'X2')])).toEqual(['X1', 'X2']);
  });

  it.each([
    ['outro valor', [['cartao_credito', 3_001]], [cobranca(3_000)]],
    ['crédito não serve para débito', [['cartao_debito', 3_000]], [cobranca(3_000)]],
    ['débito não serve para Pix', [['pix', 3_000]], [cobranca(3_000, 'debito')]],
    ['sem cobrança', [['cartao_credito', 3_000]], []],
  ] as Array<[string, Array<[string, number]>, PosCardCharge[]]>)('%s: continua não integrado', async (_nome, parcelas, cards) => {
    expect(await integrados(parcelas, cards)).toEqual([null]);
  });

  it('cobrança aprovada sem o CNPJ da credenciadora continua não integrada, fica marcada para o aviso e não toma o lugar da que tem', async () => {
    const sem = (amountCents: number) => ({ ...cobranca(amountCents), acquirerCnpj: null });
    expect(await lida([['cartao_credito', 3_000], ['pix', 2_000]], [sem(3_000)])).toMatchObject({ semCredenciadora: [true, false],
      pagamentos: [{ forma: 'cartao_credito' }, { forma: 'pix' }] });
    expect(await integrados([['cartao_credito', 3_000]], [sem(3_000)])).toEqual([null]);
    expect(await integrados([['cartao_credito', 3_000]], [sem(3_000), cobranca(3_000, 'credito', 'X2')])).toEqual(['X2']);
    expect(await lida([['cartao_credito', 3_000], ['cartao_credito', 3_000]], [sem(3_000), cobranca(3_000)])).toMatchObject({ semCredenciadora: [false, true] });
    expect((await lida([['cartao_credito', 3_000]], [cobranca(3_000)])).semCredenciadora).toBeUndefined();
  });

  it('sorteio de vendas: o que sai integrado é sempre uma cobrança de verdade, da mesma forma e valor, usada uma vez', async () => {
    let seed = 20_270_101;
    const next = (n: number) => { seed = (seed * 48_271) % 2_147_483_647; return seed % n; };
    for (let round = 0; round < 300; round += 1) {
      const formas = ['cartao_credito', 'cartao_debito', 'pix', 'dinheiro'];
      const parcelas = Array.from({ length: 1 + next(5) }, () => [formas[next(4)]!, 100 * (1 + next(3))] as [string, number]);
      const cards = Array.from({ length: next(5) }, (_, index) => ({ ...cobranca(100 * (1 + next(3)), next(2) ? 'credito' : 'debito', `C${index}`), ...(next(3) ? {} : { acquirerCnpj: null }) }));
      const result = await pagamentos(parcelas, cards);
      const used = result.flatMap((entry) => (entry.integracao ? [entry.integracao.autorizacao] : []));
      expect(new Set(used).size).toBe(used.length);
      for (const entry of result.filter((candidate) => candidate.integracao)) {
        const card = cards.find((candidate) => candidate.authorizationCode === entry.integracao!.autorizacao)!;
        expect([entry.forma, entry.valorCents, card.acquirerCnpj]).toEqual([`cartao_${card.method}`, card.amountCents, CNPJ]);
      }
    }
  });
});

describe('a nota', () => {
  const comPagamento = (pagamento: Json, doc: Json = caixa2027()) => ({ ...doc, identificacao: { ...doc.identificacao, trocoCents: 0,
    pagamentos: [{ valorCents: doc.totais.aPagarCents ?? doc.totais.documentoCents, vencimento: doc.dataFato, ...pagamento }] } });
  const card = (pagamento: Json) => (translateDz23ToOpenNotasV2(comPagamento(pagamento) as never, 'nfce', { semPisCofins: true }) as Json).documento.pag.detPag[0].card;
  const integracao = { cnpj: CNPJ, autorizacao: 'A1B2C3' };

  it('integrado leva tpIntegra 1, CNPJ e cAut; digitado leva só tpIntegra 2; dinheiro não leva o grupo', () => {
    expect(card({ forma: 'cartao_credito', integracao })).toEqual({ tpIntegra: '1', CNPJ, cAut: 'A1B2C3' });
    expect(card({ forma: 'cartao_debito', integracao })).toEqual({ tpIntegra: '1', CNPJ, cAut: 'A1B2C3' });
    for (const forma of ['cartao_credito', 'cartao_debito', 'pix', 'transferencia']) expect(card({ forma })).toEqual({ tpIntegra: '2' });
    expect(card({ forma: 'dinheiro', integracao })).toBeUndefined();
  });

  it('o emissor de reserva não tem os campos da credenciadora: segue como não integrado', async () => {
    const doc = dz23Documento({ itens: [{ quantidade: '1', unitario: 100_000, icmsPpm: 180_000 }] }) as Json;
    const body = await translateDz23ToFocus(comPagamento({ forma: 'cartao_credito', integracao }, doc) as never, 'nfe', { cityName: async () => 'São Paulo', rntrc: null }) as Json;
    expect(body.formas_pagamento[0]).toMatchObject({ tipo_integracao: '2' });
  });
});

describe('a maquininha', () => {
  const resposta = (extra: Json) => sanitizeAuthorization({ status: 'aprovada', transactionRef: 'T1', amountCents: 100, nsu: '1', authorizationCode: 'A1', ...extra }, 100);
  it('o CNPJ da credenciadora só entra quando é válido', () => {
    expect(resposta({ acquirerCnpj: '11.222.333/0001-81' }).acquirerCnpj).toBe(CNPJ);
    for (const acquirerCnpj of [undefined, null, '', '11222333000182', '00000000000000', 11222333000181]) expect(resposta({ acquirerCnpj }).acquirerCnpj).toBeNull();
  });
});

describe('o aviso do estado', () => {
  const aviso = (extra: Partial<Parameters<typeof paymentIntegrationNotice>[0]> = {}) => paymentIntegrationNotice({ uf: 'GO', model: 'nfce', crt: '1', issuedOn: '2027-01-02',
    payments: [{ method: 'pix', integrated: false }], ...extra });

  it('Goiás: diz quem está obrigado na data e quando entram os demais (Anexo Único da IN 1.644/2026-GSE)', () => {
    expect(aviso({ issuedOn: '2026-10-31' })).toMatch(/mais de R\$\s4\.800\.000,00 em 2024\. Quem faturou mais de R\$\s360\.000,00 entra em 01\/11\/2026/u);
    expect(aviso()).toMatch(/mais de R\$\s360\.000,00 em 2024\. As demais empresas, menos o MEI, entram em 01\/02\/2027/u);
    expect(aviso({ issuedOn: '2027-01-31' })).toBe(aviso());
    expect(aviso({ issuedOn: '2027-02-01' })).toContain('A regra vale para toda empresa, menos o MEI. ');
  });

  it.each([
    ['outro estado', { uf: 'SP' }], ['sem estado', { uf: null }], ['MEI', { crt: '4' }], ['nota de serviço', { model: 'nfse' }], ['antes da vigência', { issuedOn: '2026-08-24' }],
    ['dinheiro', { payments: [{ method: 'dinheiro', integrated: false }] }], ['integrado', { payments: [{ method: 'cartao_credito', integrated: true }] }],
  ])('%s: sem aviso', (_nome, extra) => {
    expect(aviso(extra)).toBeNull();
  });

  it('um pagamento digitado entre integrados já avisa', () => {
    expect(aviso({ payments: [{ method: 'cartao_credito', integrated: true }, { method: 'cartao_debito', integrated: false }] })).not.toBeNull();
  });

  it('diz qual foi o caso e o que fazer: pagamento digitado, ou maquininha que aprovou sem o CNPJ da credenciadora', () => {
    const digitado = { method: 'cartao_credito', integrated: false };
    const semCnpj = { ...digitado, approvedWithoutAcquirer: true };
    const [DIGITADO, SEM_CNPJ] = [/foi digitado[\s\S]*cobre pela maquininha ligada ao caixa/u, /A maquininha aprovou[\s\S]*CNPJ da credenciadora[\s\S]*Não cobre de novo/u];
    expect(aviso({ payments: [digitado] })).toMatch(DIGITADO);
    expect(aviso({ payments: [digitado] })).not.toMatch(SEM_CNPJ);
    expect(aviso({ payments: [semCnpj] })).toMatch(SEM_CNPJ);
    expect(aviso({ payments: [semCnpj] })).not.toMatch(DIGITADO);
    const dois = aviso({ payments: [semCnpj, digitado] });
    expect(dois).toMatch(DIGITADO);
    expect(dois).toMatch(SEM_CNPJ);
  });

  it('pagamento que a loja vai receber depois da nota: diz que falta o evento ao Estado e que a nota sozinha não o deixa regular', () => {
    const DEPOIS = /depois da nota[\s\S]*ECONF[\s\S]*O DZ23 ainda não envia esse evento[\s\S]*não deixa esse pagamento regular/u;
    for (const method of ['pix', 'boleto', 'transferencia', 'pix_automatico', 'cartao_credito', 'dinheiro', 'outro']) {
      expect(aviso({ payments: [{ method, integrated: false, later: true }] }), method).toMatch(DEPOIS);
      expect(aviso({ payments: [{ method, integrated: false }] }) ?? '', method).not.toMatch(DEPOIS);
    }
    // "A combinar" é pagamento que ainda não aconteceu, com qualquer vencimento. O que a maquininha ligada já autorizou não está por receber.
    expect(aviso({ payments: [{ method: 'a_combinar', integrated: false }] })).toMatch(DEPOIS);
    expect(aviso({ payments: [{ method: 'cartao_credito', integrated: true, later: true }] })).toBeNull();
    // O Pix por receber ainda não foi digitado; junto de um cartão digitado, os dois casos aparecem.
    expect(aviso({ payments: [{ method: 'pix', integrated: false, later: true }] })).not.toMatch(/foi digitado/u);
    expect(aviso({ payments: [{ method: 'pix', integrated: false, later: true }, { method: 'cartao_debito', integrated: false }] })).toMatch(/foi digitado[\s\S]*depois da nota/u);
    for (const fora of [{ uf: 'SP' }, { crt: '4' }, { issuedOn: '2026-08-24' }]) expect(aviso({ ...fora, payments: [{ method: 'boleto', integrated: false, later: true }] })).toBeNull();
  });

  it('a permissão de enviar o evento sem ligação vale até o dia do catálogo, e o aviso muda no dia seguinte', () => {
    const fim = regras.regras.find((entry) => entry.uf === 'GO')!.pagamentoPosterior.semLigacaoAte;
    expect(fim).toBe('2026-12-31');
    const depois = (issuedOn: string) => aviso({ issuedOn, payments: [{ method: 'boleto', integrated: false, later: true }] });
    expect(depois(fim)).toContain('Até 31/12/2026, o evento pode ser enviado sem essa ligação.');
    expect(depois('2027-01-01')).toContain('A permissão de enviar sem essa ligação acabou em 31/12/2026.');
  });

  it('boleto, vale, cartão da loja e link recebidos na hora: pede para conferir se o meio é eletrônico', () => {
    for (const method of ['boleto', 'outro']) expect(aviso({ payments: [{ method, integrated: false }] }), method).toMatch(/boleto, vale, cartão da loja, pré-pago ou link[\s\S]*contador/u);
  });

  it('na prévia da venda em Goiás aparece e não trava a emissão; em São Paulo não aparece', async () => {
    for (const uf of ['GO', 'SP']) {
      const h = await fiscalReturnHarness(SCOPE);
      h.establishments.set(MATRIZ, matrizSintetica({ companyId: SCOPE.companyId, uf }));
      const sale = await h.sales.create(h.salesContext(), { kind: 'venda', idempotencyKey: `venda-${uf}-SINTETICO`, partyId: h.cliente.id,
        items: [{ itemId: h.mesa.id, quantity: '1', unitPriceCents: 100_000 }], installments: [{ number: 1, dueDate: '2027-02-20', amountCents: 100_000, method: 'pix' }] });
      const preview = await h.service.preview(h.actor(), { kind: 'venda', id: sale.id }, { type: 'nfe' });
      expect(preview.preview.warnings.some((text) => text.includes('Goiás exige') && text.includes('depois da nota'))).toBe(uf === 'GO');
      expect(preview).not.toHaveProperty('blocked');
    }
  });
});

describe('o aviso à loja, antes de emitir', () => {
  const regra = regras.regras.find((entry) => entry.uf === 'GO')!;
  const loja = (id: string, uf: string | null, crt: string | null = '1', extra: Partial<{ active: boolean; timeZone: string }> = {}) => ({ id, uf, crt, active: true, timeZone: 'America/Sao_Paulo', ...extra });
  const ler = (lojas: Array<ReturnType<typeof loja>>, now = '2027-01-02T12:00:00.000Z', id?: string) => {
    const source: StoreNoticeSource = { establishments: async () => lojas, crtOn: async (_scope, establishmentId) => lojas.find((entry) => entry.id === establishmentId)!.crt };
    return storeNoticeReader({ source, clock: { now: () => new Date(now) } })(SCOPE, id);
  };

  it('Goiás: diz quem já está obrigado, a data das demais empresas e a fonte oficial, como estão no catálogo', async () => {
    const [aviso, ...outros] = await ler([loja('a', 'GO')]);
    expect(outros).toEqual([]);
    const demais = regra.faixas.find((faixa) => faixa.acimaDeCents === 0)!.desde.split('-').reverse().join('/');
    expect(aviso).toMatchObject({ uf: 'GO', day: '2027-01-02', source: { label: regra.source.citacao, url: regra.source.url } });
    expect(aviso!.message).toContain(`As demais empresas, menos o MEI, entram em ${demais}.`);
    expect(aviso!.message).toMatch(/mais de R\$\s360\.000,00 em 2024/u);
    expect((await ler([loja('a', 'GO')], '2027-02-01T12:00:00.000Z'))[0]!.message).toContain('A regra vale para toda empresa, menos o MEI.');
  });

  it('avisa também da venda que a loja vai receber depois da nota, que a emissão automática não mostra', async () => {
    const [aviso] = await ler([loja('a', 'GO')]);
    expect(aviso!.message).toMatch(/receber depois da nota[\s\S]*ECONF[\s\S]*acabou em 31\/12\/2026[\s\S]*O DZ23 ainda não envia esse evento/u);
  });

  it('o dia é o da loja, no fuso dela', async () => {
    expect((await ler([loja('a', 'GO')], '2027-02-01T02:59:00.000Z'))[0]).toMatchObject({ day: '2027-01-31' });
    expect((await ler([loja('a', 'GO')], '2027-02-01T03:00:00.000Z'))[0]).toMatchObject({ day: '2027-02-01' });
  });

  it('a filial em Goiás avisa mesmo com a matriz em outro estado, uma vez por estado; pedida uma loja, só ela conta', async () => {
    const lojas = [loja('matriz', 'SP'), loja('f1', 'GO'), loja('f2', 'GO')];
    expect(await ler(lojas)).toHaveLength(1);
    expect(await ler(lojas, undefined, 'matriz')).toEqual([]);
    expect(await ler(lojas, undefined, 'f2')).toHaveLength(1);
  });

  it('sem aviso: outro estado, sem estado, MEI, loja desativada e antes da vigência; sem perfil fiscal, avisa', async () => {
    for (const fora of [loja('a', 'SP'), loja('a', null), loja('a', 'GO', '4'), loja('a', 'GO', '1', { active: false })]) expect(await ler([fora])).toEqual([]);
    expect(await ler([loja('a', 'GO')], '2026-08-24T12:00:00.000Z')).toEqual([]);
    expect(await ler([loja('a', 'GO', null)])).toHaveLength(1);
  });

  it('a falha ao ler o aviso vai para o registro e não sobe para a tela', async () => {
    const erros: unknown[] = [];
    const ruim: StoreNoticeSource = { establishments: async () => { throw new Error('banco fora'); }, crtOn: async () => null };
    expect(await storeNoticeReader({ source: ruim, clock: { now: () => new Date() }, logger: { error: (payload) => { erros.push(payload); } } })(SCOPE)).toEqual([]);
    expect(erros).toHaveLength(1);
  });
});

it('complementar: a autorização é da venda, e não do valor complementado', async () => {
  const h = await fiscalReturnHarness(SCOPE);
  h.establishments.set(MATRIZ, matrizSintetica({ companyId: SCOPE.companyId, stateRegistration: '110042490114', stateRegistrationUf: 'SP' }));
  h.posCards.set(VENDA, [cobranca(100_000)]);
  await h.posSale(VENDA, [{ itemId: h.mesa.id, quantity: '1', unitPriceCents: 100_000 }], h.cliente.id, 'cartao_credito');
  const origin = { kind: 'pdv' as const, id: VENDA };
  const preview = await h.service.preview(h.actor(), origin, { type: 'nfe' });
  const { document } = await h.service.issue(h.actor(), origin, { type: 'nfe', previewHash: preview.previewHash, idempotencyKey: 'chave-int-venda-SINTETICO' });
  const cartao = () => (translateDz23ToOpenNotasV2(h.provider.issued.at(-1)!.document as never, 'nfe', { semPisCofins: true }) as Json).documento.pag.detPag[0].card;
  expect(cartao()).toEqual({ tpIntegra: '1', CNPJ, cAut: 'A1B2C3' });
  const itemId = (await h.returns.related(h.actor(), document.id)).balance![0]!.itemId;
  const input = { kind: 'valor' as const, itemId, amountCents: 5_000, reason: 'Reajuste SINTETICO de preço' };
  const complemento = await h.complementary.preview(h.actor(), document.id, input);
  await h.complementary.issue(h.actor(), document.id, { ...input, previewHash: complemento.previewHash, idempotencyKey: 'chave-int-complemento-SINTETICO' });
  expect(cartao()).toEqual({ tpIntegra: '2' });
});
