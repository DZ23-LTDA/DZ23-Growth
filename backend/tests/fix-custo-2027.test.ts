import { createHash } from 'node:crypto';
import { describe, expect, it } from 'vitest';

import { reformCostRules, reformItemOutcome } from '../shared/src/acquisition-reform.js';
import { reformCharges } from '../api/src/fiscal/tax-rules/index.js';
import { parseReceivedInvoiceProducts } from '../api/src/fiscal-focus/fiscal-product-import.service.js';
import { readReceivedProducts } from '../api/src/fiscal/received/product-import.service.js';
import { readNoteAmountDue } from '../api/src/fiscal/received/reform-xml.js';
import { readNfeItems } from '../api/src/purchases/xml-entry/index.js';
import { PURCHASE_XML_ERRORS } from '../api/src/purchases/xml-entry/xml-entry.errors.js';
import { accessWith } from './helpers/purchase-fixtures.js';
import { STOCKKEEPER, newKey, receiptFixture } from './helpers/purchase-receipt-fixtures.js';
import { returnFinanceFixture } from './helpers/purchase-return-fixtures.js';
import { EMITTER_CNPJ, P, PURCHASE_SCOPE, RP, xmlEntryFixture } from './helpers/purchase-xml-entry-fixtures.js';
import { NOTA_2026_KEY, POLICIES_2026, chaveNota, nota2026Xml, notaXml } from './helpers/nfe-reforma-fixtures.js';

import type { AcquisitionCreditPolicy } from '../shared/src/acquisition-credits.js';
import type { Nota } from './helpers/nfe-reforma-fixtures.js';

/*
 * FIX-CUSTO-2027 (R-F6-34 e R-F6-35; regra e fontes em evidencias/F08/K1/CUSTO-2027.md): custo de aquisição e conta a pagar da nota
 * emitida a partir de 01/03/2027, com CBS e IBS por fora. Dados SINTETICOS; valores em centavos, refeitos à mão.
 *
 * EXEMPLO: mercadoria 1.000,00; ICMS 180,00 (por dentro); base CBS/IBS 820,00; CBS 10,4 % = 85,28; IBS 0,1 % = 0,82.
 *   vNF = 1.000,00; vNFTot = 1.000,00 + 85,28 + 0,82 = 1.086,10
 *   Lucro Real ou Presumido: 1.000,00 − 180,00 = 820,00; Simples no regime regular: 1.000,00; Simples na guia única: 1.086,10.
 *
 * REDUÇÕES (3 itens, frete e desconto por item):
 *   1: 1.000,00 − 10,00 + 20,00 = 1.010,00; ICMS 180,00; base 830,00; CBS 86,32; IBS 0,83 → com impostos 1.097,15
 *   2: 500,00 + 10,00 = 510,00; ICMS 60,00; base 450,00; redução de 60 %: CBS 4,16 % = 18,72; IBS 0,04 % = 0,18 → 528,90
 *   3: 200,00; alíquota zero → 200,00
 *   vNF = 1.720,00; CBS 105,04; IBS 1,01; vNFTot = 1.826,05
 *   Regular com ICMS: 830,00 + 450,00 + 200,00 = 1.480,00 = 1.720,00 − 240,00
 */
const REAL: AcquisitionCreditPolicy = { regime: 'lucro_real', pisCofinsRegime: 'nao_cumulativo', ibsCbsRegime: 'regular' };
const PRESUMIDO: AcquisitionCreditPolicy = { regime: 'lucro_presumido', pisCofinsRegime: 'cumulativo', ibsCbsRegime: 'regular' };
const HIBRIDO: AcquisitionCreditPolicy = { regime: 'simples_nacional', pisCofinsRegime: 'simples', ibsCbsRegime: 'simples_hibrido' };
const SIMPLES: AcquisitionCreditPolicy = { regime: 'simples_nacional', pisCofinsRegime: 'simples', ibsCbsRegime: 'simples' };
const EXCESSO: AcquisitionCreditPolicy = { regime: 'simples_excesso_sublimite', pisCofinsRegime: 'simples', ibsCbsRegime: 'simples' };
const MEI: AcquisitionCreditPolicy = { regime: 'mei', pisCofinsRegime: 'simples', ibsCbsRegime: 'simples' };
const IMUNE: AcquisitionCreditPolicy = { regime: 'imune_isenta', pisCofinsRegime: 'cumulativo', ibsCbsRegime: 'regular' };

const DOC = 'e0000000-0000-4000-8000-000000002027';
const EXEMPLO: Nota = {
  accessKey: chaveNota(1), dhEmi: '2027-03-01T00:00:00-03:00',
  itens: [{ code: 'PARAF-SINT-01', gtin: '7891234567895', vProd: '1000.00', vICMS: '180.00', vCBS: '85.28', vIBS: '0.82', vItem: '1086.10' }],
  totais: { vProd: '1000.00', vNF: '1000.00', vCBS: '85.28', vIBS: '0.82', vNFTot: '1086.10' },
};
const REDUCOES: Nota = {
  accessKey: chaveNota(2), dhEmi: '2027-04-10T10:00:00-03:00',
  itens: [
    { code: 'PARAF-SINT-01', gtin: '7891234567895', vProd: '1000.00', vDesc: '10.00', vFrete: '20.00', vICMS: '180.00', vCBS: '86.32', vIBS: '0.83' },
    { code: 'PORCA-SINT-02', vProd: '500.00', vFrete: '10.00', vICMS: '60.00', vCBS: '18.72', vIBS: '0.18' },
    { code: 'ARRUELA-SINT-03', vProd: '200.00', vCBS: '0.00', vIBS: '0.00' },
  ],
  totais: { vProd: '1700.00', vDesc: '10.00', vFrete: '30.00', vNF: '1720.00', vCBS: '105.04', vIBS: '1.01', vNFTot: '1826.05' },
};

type Fixture = Awaited<ReturnType<typeof returnFinanceFixture>>;

/** Cenário com a conta a pagar e a devolução ligadas, e a nota gravada (o total da lista é o vNF, como vem da distribuição). */
async function cenario(nota: Nota, policy: AcquisitionCreditPolicy | null, vNfCents: number, over: { issuedAt?: string | null; issuedOn?: string } = {}) {
  const f = await returnFinanceFixture();
  const issuedAt = over.issuedAt === undefined ? nota.dhEmi ?? null : over.issuedAt;
  f.addDocument(DOC, nota.accessKey, notaXml(nota), { issuedAt, ...(policy ? { acquisitionCredit: policy } : {}) });
  f.notes.add(PURCHASE_SCOPE, {
    id: DOC, accessKey: nota.accessKey, model: 'nfe', environment: 'simulacao', status: 'autorizada', manifestationStatus: 'ciencia', emitterCnpj: EMITTER_CNPJ,
    emitterName: 'Fornecedor SINTETICO Ltda', totalCents: vNfCents, issuedOn: over.issuedOn ?? (issuedAt ?? '2027-03-01').slice(0, 10), payableDocumentId: null,
  });
  return f;
}
const quem = (f: Fixture) => f.ctx('estoquista-1', STOCKKEEPER);
const previa = (f: Fixture) => f.xmlEntries.preview(quem(f), { receivedDocumentId: DOC, locationId: P.location });

async function entrar(f: Fixture, aceitar = true) {
  const preview = await previa(f);
  const result = await f.xmlEntries.confirm(quem(f), {
    receivedDocumentId: DOC, locationId: P.location, previewHash: preview.previewHash, idempotencyKey: newKey('xml27'),
    ...(aceitar && preview.reform && preview.reform.pendingReviewIds.length > 0 ? { acceptedReviewIds: preview.reform.pendingReviewIds } : {}),
  });
  const conta = (await f.documentsOf('nota_recebida', DOC))[0] ?? null;
  return { preview, result, conta };
}
const revisoes = (preview: { reform?: { reviews: Array<{ code: string; blocking: boolean; xmlItem: number | null }> } }) =>
  (preview.reform?.reviews ?? []).map((item) => [item.code, item.xmlItem, item.blocking]);
async function erroDe(work: Promise<unknown>): Promise<{ code?: string; statusCode?: number; details?: Record<string, unknown>; message: string }> {
  return work.then(() => { throw new Error('esperava erro'); }, (error: unknown) => error as { code?: string; statusCode?: number; message: string });
}

describe('FIX-CUSTO-2027: regra pura por regime', () => {
  it('a vigência é pela data de emissão: 28/02/2027 não, 01/03/2027 sim', () => {
    expect(reformCharges('2027-02-28')).toBe(false);
    expect(reformCharges('2027-03-01')).toBe(true);
  });

  it('regime regular guarda o crédito; guia única, MEI e desconhecido somam ao custo', () => {
    const view = (policy: AcquisitionCreditPolicy | null) => { const rules = reformCostRules(policy); return [rules.treatment, rules.reason]; };
    expect(view(REAL)).toEqual(['credito_a_confirmar', 'regime_regular']);
    expect(view(PRESUMIDO)).toEqual(['credito_a_confirmar', 'regime_regular']);
    expect(view(HIBRIDO)).toEqual(['credito_a_confirmar', 'simples_regime_regular']);
    expect(view(SIMPLES)).toEqual(['soma_ao_custo', 'simples_guia_unica']);
    expect(view(MEI)).toEqual(['soma_ao_custo', 'mei']);
    // O MEI fica nas regras do próprio regime (LC 214, art. 41, § 2º): mesmo um perfil incoerente não cria crédito.
    expect(view({ ...MEI, ibsCbsRegime: 'simples_hibrido' })).toEqual(['soma_ao_custo', 'mei']);
    expect(view(EXCESSO)).toEqual(['soma_ao_custo', 'simples_excesso_sublimite']);
    expect(view(IMUNE)).toEqual(['soma_ao_custo', 'imune_isenta']);
    expect(view(null)).toEqual(['soma_ao_custo', 'sem_perfil_fiscal']);
    expect(view({ regime: 'inventado', pisCofinsRegime: null })).toEqual(['soma_ao_custo', 'sem_perfil_fiscal']);
  });

  it('o item: CBS e IBS viram crédito a confirmar ou custo; monofásico e Imposto Seletivo sempre custo', () => {
    const taxes = { cbsCents: 8_528, ibsCents: 82, monoCbsCents: 40_000, monoIbsCents: 1_000, selectiveCents: 5_000, simplesCbsCents: 0, simplesIbsCents: 0, transition408: false };
    expect(reformItemOutcome(reformCostRules(REAL), taxes)).toEqual({ addedToCostCents: 46_000, cbsCreditCents: 8_528, ibsCreditCents: 82 });
    expect(reformItemOutcome(reformCostRules(SIMPLES), taxes)).toEqual({ addedToCostCents: 54_610, cbsCreditCents: 0, ibsCreditCents: 0 });
  });
});

describe('FIX-CUSTO-2027: teste 1 — nota de 2026 não muda nada', () => {
  // Gravado com o código ANTES da mudança (ANTES-previa-2026.json): prévia inteira (sha256 do JSON) e previewHash.
  // O do Lucro Real é o do crédito de PIS e COFINS calculado sobre a compra sem ICMS.
  const ANTES: Record<string, [string, string]> = {
    simples: ['a4760b26cd9d43e9ed621edffb34875d54ecf2fdf1dcac0b839db143409c8c74', '541dc98f98b923f7a706c2e84c6528580d92d64bd2dc84bfddb146b2778b3aca'],
    presumido: ['74a828c211c904146b21c5c48a6c7425523fbc518198a602ba02d5a195f1753d', '1d0569bb00df83afe46a71857d41cc293ca71fc7bed401421106f637c81820d3'],
    real: ['bc66557169136667a7c002a7c4c02cce694dd34ee982e76cf94e17a4ee368da7', '31f7a0c967e19f6cd2f12ff4d05656b566cbe8b4ac753d22bbd7d19c6204dea8'],
    semPerfil: ['a4760b26cd9d43e9ed621edffb34875d54ecf2fdf1dcac0b839db143409c8c74', 'd69353b72b58204cccef83f774380901c091e3852276821b603398e785ddf3ca'],
  };

  it.each(Object.keys(ANTES))('%s: prévia idêntica byte a byte à de antes, com CBS e IBS de teste na nota', async (name) => {
    const f = xmlEntryFixture();
    const policy = POLICIES_2026[name];
    f.addDocument('e0000000-0000-4000-8000-000000002026', NOTA_2026_KEY, nota2026Xml(), { issuedAt: '2026-12-31T23:30:00-03:00', ...(policy ? { acquisitionCredit: policy } : {}) });
    const preview = await f.xmlEntries.preview(f.ctx('estoquista-1', STOCKKEEPER), { receivedDocumentId: 'e0000000-0000-4000-8000-000000002026', locationId: P.location });
    expect([preview.previewHash, createHash('sha256').update(JSON.stringify(preview)).digest('hex')]).toEqual(ANTES[name]);
  });

  it('recebida em março de 2027 (relógio do cenário): custo e conta a pagar de 2026, sem crédito guardado', async () => {
    const nota: Nota = { ...EXEMPLO, accessKey: chaveNota(3, '2612'), dhEmi: '2026-12-31T23:59:59-03:00' };
    const { preview, result, conta } = await entrar(await cenario(nota, REAL, 100_000));
    expect(preview.reform).toBeUndefined();
    expect(result.receipt.totalCostCents).toBe(82_000);
    expect(result.receipt.lines[0]!.reform).toBeUndefined();
    expect(conta!.document.totalCents).toBe(100_000);
  });

  it.each(['2027-01-04', '2027-02-28'])('nota de %s, com CBS e IBS só em destaque: o custo e a conta são os do total da nota, e a devolução volta por eles', async (dia) => {
    for (const [policy, custo] of [[REAL, 82_000], [SIMPLES, 100_000]] as const) {
      const f = await cenario({ ...EXEMPLO, dhEmi: `${dia}T10:00:00-03:00` }, policy, 100_000);
      const { preview, result, conta } = await entrar(f);
      expect([preview.reform, result.receipt.totalCostCents, result.receipt.lines[0]!.reform, conta!.document.totalCents]).toEqual([undefined, custo, undefined, 100_000]);
      const volta = await f.returnLines(result.receiptId, [{ receiptLineId: result.receipt.lines[0]!.id, qtyMilli: 10_000 }]);
      expect([volta.result.purchaseReturn.valueCents, volta.result.purchaseReturn.payableValueCents ?? null]).toEqual([custo, null]);
    }
  });

  it('vale a data escrita pelo emitente: 31/12 às 23h30 em Manaus (00h30 de 01/01 em São Paulo) ainda é 2026', async () => {
    const nota: Nota = { ...EXEMPLO, dhEmi: '2026-12-31T23:30:00-04:00' };
    const { preview, conta } = await entrar(await cenario(nota, SIMPLES, 100_000, { issuedOn: '2027-03-01' }));
    expect(preview.reform).toBeUndefined();
    expect(conta!.document.totalCents).toBe(100_000);
  });
});

describe('FIX-CUSTO-2027: testes 2, 3 e 5 — os três compradores do exemplo', () => {
  it.each([
    ['Lucro Real', REAL, 82_000, 'a_confirmar'], ['Lucro Presumido', PRESUMIDO, 82_000, 'a_confirmar'], ['Simples no regime regular', HIBRIDO, 100_000, 'a_confirmar'],
    ['Simples na guia única', SIMPLES, 108_610, 'sem_credito'], ['MEI', MEI, 108_610, 'sem_credito'],
  ] as const)('%s: custo exato, a pagar 1.086,10 e crédito guardado à parte', async (_name, policy, custo, creditStatus) => {
    const f = await cenario(EXEMPLO, policy, 100_000);
    const { preview, result, conta } = await entrar(f);
    expect(preview.lines[0]!.costCents).toBe(custo);
    expect(preview.reform).toMatchObject({ amountDue: { cents: 108_610, source: 'vnftot' }, pendingReviewIds: [] });
    expect(result.receipt.totalCostCents).toBe(custo);
    expect(f.ledgerRepository.companyRow(PURCHASE_SCOPE, P.productA)).toMatchObject({ qtyMilli: 10_000, valueCents: custo });
    const credito = creditStatus === 'a_confirmar';
    expect(result.receipt.lines[0]!.reform).toMatchObject({ cbsCents: 8_528, ibsCents: 82, creditStatus, cbsCreditCents: credito ? 8_528 : 0, ibsCreditCents: credito ? 82 : 0, payableCents: 108_610 });
    expect(conta!.document.totalCents).toBe(108_610);
    expect(conta!.installments.reduce((sum, row) => sum + row.amountCents, 0)).toBe(108_610);
    // O crédito da reforma nunca se mistura com o de ICMS, PIS e COFINS.
    expect(preview.lines[0]!.recoverableCredits).toEqual({ icmsCents: custo === 82_000 ? 18_000 : 0, pisCents: 0, cofinsCents: 0, totalCents: custo === 82_000 ? 18_000 : 0 });
    const trilha = f.events.find((event) => event.action === 'purchases.xml_entry.confirm');
    expect(trilha?.after).toMatchObject({ reform: { amountDueCents: 108_610, amountDueSource: 'vnftot', creditToConfirmCents: credito ? 8_610 : 0 } });
  });

  it.each([['sem perfil fiscal', null], ['imune ou isenta', IMUNE], ['Simples acima do sublimite', EXCESSO]] as const)('%s: soma ao custo e avisa, sem presumir crédito', async (_name, policy) => {
    const { preview, result } = await entrar(await cenario(EXEMPLO, policy, 100_000));
    expect(result.receipt.totalCostCents).toBe(108_610);
    expect(revisoes(preview)).toEqual([['REGIME_SEM_CREDITO_PRESUMIDO', null, false]]);
  });
});

describe('FIX-CUSTO-2027: teste 4 — nota sem vNFTot e sem vItem', () => {
  it('a pagar = vNF + CBS + IBS, marcado como calculado e avisado; nunca o vNF puro', async () => {
    const nota: Nota = { ...EXEMPLO, itens: [{ ...EXEMPLO.itens[0]!, vItem: undefined }], totais: { vProd: '1000.00', vNF: '1000.00', vCBS: '85.28', vIBS: '0.82' } };
    const { preview, conta } = await entrar(await cenario(nota, PRESUMIDO, 100_000));
    expect(preview.reform!.amountDue).toEqual({ cents: 108_610, source: 'calculado' });
    expect(revisoes(preview)).toEqual([['TOTAL_CALCULADO', null, false]]);
    expect(conta!.document.totalCents).toBe(108_610);
    expect(conta!.document.notes).toContain('valor calculado');
  });
});

describe('FIX-CUSTO-2027: teste 6 — PIS e COFINS na nota de 2027', () => {
  it('sem os grupos PIS e COFINS não falha e não abate nada deles', async () => {
    const parsed = readNfeItems(notaXml(EXEMPLO));
    expect(parsed.valid).toBe(true);
    const { preview } = await entrar(await cenario(EXEMPLO, REAL, 100_000));
    expect(preview.acquisitionCredit).toMatchObject({ regime: 'lucro_real', reason: 'real_abate_icms_2027', abates: { icms: true, pisCofins: false } });
  });

  it('com PIS ou COFINS destacado: não abate, e a pessoa confere', async () => {
    const nota: Nota = { ...EXEMPLO, itens: [{ ...EXEMPLO.itens[0]!, vPIS: '16.50', vCOFINS: '76.00' }] };
    const f = await cenario(nota, REAL, 100_000);
    const preview = await previa(f);
    expect(preview.lines[0]!.costCents).toBe(82_000);
    expect(revisoes(preview)).toEqual([['PIS_COFINS_EM_2027', 1, true]]);
    // Para quem nunca abateu PIS e COFINS (Simples na guia única), é só aviso.
    expect(revisoes(await previa(await cenario(nota, SIMPLES, 100_000)))).toEqual([['PIS_COFINS_EM_2027', 1, false]]);
  });
});

describe('FIX-CUSTO-2027: teste 7 — o que vai para a conferência da pessoa', () => {
  it('indTransicao408 = 1: sem o aceite a entrada é recusada e nada é gravado; com o aceite entra', async () => {
    const nota: Nota = { ...EXEMPLO, itens: [{ ...EXEMPLO.itens[0]!, vCBS: '0.00', vItem: '1000.82', vPIS: '16.50', vCOFINS: '76.00', transicao408: true }],
      totais: { vProd: '1000.00', vNF: '1000.00', vCBS: '0.00', vIBS: '0.82', vNFTot: '1000.82' } };
    const f = await cenario(nota, REAL, 100_000);
    const preview = await previa(f);
    expect(revisoes(preview)).toEqual([['TRANSICAO_ART_408', 1, true]]);
    const body = { receivedDocumentId: DOC, locationId: P.location, previewHash: preview.previewHash, idempotencyKey: newKey('xml408') };
    const recusa = await erroDe(f.xmlEntries.confirm(quem(f), body));
    expect(recusa).toMatchObject({ code: 'PURCHASE_XML_REVIEW_REQUIRED', statusCode: 409 });
    expect(f.ledgerRepository.movements(PURCHASE_SCOPE)).toEqual([]);
    const result = await f.xmlEntries.confirm(quem(f), { ...body, acceptedReviewIds: preview.reform!.pendingReviewIds });
    // PIS e COFINS não saem do custo: a lei não diz se o comprador se credita.
    expect(result.receipt.totalCostCents).toBe(82_000);
    const trilha = f.events.find((event) => event.action === 'purchases.xml_entry.confirm');
    expect(trilha?.after).toMatchObject({ reform: { acceptedReviews: ['TRANSICAO_ART_408:1'] } });
  });

  it('aceite de uma conferência que não existe é recusado', async () => {
    const f = await cenario(EXEMPLO, REAL, 100_000);
    const preview = await previa(f);
    expect(await erroDe(f.xmlEntries.confirm(quem(f), { receivedDocumentId: DOC, locationId: P.location, previewHash: preview.previewHash, idempotencyKey: newKey('xmlx'),
      acceptedReviewIds: ['TRANSICAO_ART_408:1'] }))).toMatchObject({ code: 'PURCHASE_XML_REQUEST_INVALID', statusCode: 422 });
  });

  it('fornecedor do Simples sem o valor do crédito: comprador do regime regular confere; o da guia única não tem o que conferir', async () => {
    const nota: Nota = { ...EXEMPLO, crt: '1', itens: [{ code: 'PARAF-SINT-01', gtin: '7891234567895', vProd: '1000.00' }], totais: { vProd: '1000.00', vNF: '1000.00', vNFTot: '1000.00' } };
    const regular = await previa(await cenario(nota, PRESUMIDO, 100_000));
    expect(revisoes(regular)).toEqual([['CREDITO_SIMPLES_SEM_VALOR', null, true]]);
    expect(regular.reform!.totals).toMatchObject({ creditToConfirmCents: 0 });
    expect(revisoes(await previa(await cenario(nota, SIMPLES, 100_000)))).toEqual([]);
  });

  it('fornecedor do Simples acima do sublimite: traz o IBS mas não a CBS — o crédito que falta também vai para a conferência', async () => {
    const nota: Nota = { ...EXEMPLO, crt: '2', itens: [{ code: 'PARAF-SINT-01', gtin: '7891234567895', vProd: '1000.00', vCBS: '0.00', vIBS: '1.00' }],
      totais: { vProd: '1000.00', vNF: '1000.00', vCBS: '0.00', vIBS: '1.00', vNFTot: '1001.00' } };
    expect(revisoes(await previa(await cenario(nota, PRESUMIDO, 100_000)))).toEqual([['CREDITO_SIMPLES_SEM_VALOR', null, true]]);
  });

  it('fornecedor do Simples com o valor (gTribSN): guarda o crédito a confirmar sem mexer no custo nem no total, e avisa', async () => {
    const nota: Nota = { ...EXEMPLO, crt: '1', itens: [{ code: 'PARAF-SINT-01', gtin: '7891234567895', vProd: '1000.00', simplesCBS: '12.34', simplesIBS: '0.56' }],
      totais: { vProd: '1000.00', vNF: '1000.00', vNFTot: '1000.00' } };
    const { preview, result, conta } = await entrar(await cenario(nota, PRESUMIDO, 100_000));
    expect(revisoes(preview)).toEqual([['CREDITO_SIMPLES_NO_PRECO', null, false]]);
    expect(result.receipt.lines[0]!.reform).toMatchObject({ cbsCreditCents: 1_234, ibsCreditCents: 56, addedToCostCents: 0 });
    expect([result.receipt.totalCostCents, conta!.document.totalCents]).toEqual([100_000, 100_000]);
  });

  it.each([
    ['CBS dos itens ≠ total', { vCBS: '85.29', vNFTot: '1086.11' }, ['SOMA_CBS_DIFERENTE', 'SOMA_ITENS_DIFERENTE']],
    ['IBS dos itens ≠ total', { vIBS: '0.83', vNFTot: '1086.11' }, ['SOMA_IBS_DIFERENTE', 'SOMA_ITENS_DIFERENTE']],
    ['vNFTot ≠ vNF + impostos', { vNFTot: '1086.00' }, ['TOTAL_DA_NOTA_DIFERENTE', 'SOMA_ITENS_DIFERENTE']],
  ] as const)('%s: vai para conferência, sem ajuste calado', async (_name, totais, codes) => {
    const preview = await previa(await cenario({ ...EXEMPLO, itens: [{ ...EXEMPLO.itens[0]!, vItem: undefined }], totais: { ...EXEMPLO.totais, ...totais } }, REAL, 100_000));
    expect(revisoes(preview)).toEqual(codes.map((code) => [code, null, true]));
  });

  it('soma dos vItem diferente do vNFTot: vai para conferência com os dois valores', async () => {
    const preview = await previa(await cenario({ ...EXEMPLO, itens: [{ ...EXEMPLO.itens[0]!, vItem: '1086.00' }] }, REAL, 100_000));
    expect(preview.reform!.reviews).toEqual([expect.objectContaining({ code: 'SOMA_VITEM_DIFERENTE', blocking: true, expectedCents: 108_610, foundCents: 108_600 })]);
  });

  it('quem não vê custo não recebe valores da reforma, mas recebe os avisos', async () => {
    const f = await cenario({ ...EXEMPLO, itens: [{ ...EXEMPLO.itens[0]!, vItem: '1086.00' }] }, REAL, 100_000);
    const preview = await f.xmlEntries.preview(f.ctx('sem-custo', accessWith(['create'])), { receivedDocumentId: DOC, locationId: P.location });
    expect(preview.costVisible).toBe(false);
    expect(preview.lines[0]!.reform).toBeUndefined();
    expect(preview.reform).not.toHaveProperty('amountDue');
    expect(preview.reform).not.toHaveProperty('totals');
    expect(preview.reform!.reviews[0]).not.toHaveProperty('expectedCents');
    expect(revisoes(preview)).toEqual([['SOMA_VITEM_DIFERENTE', null, true]]);
  });

  it('mensagens em português e sem nome técnico', async () => {
    expect(PURCHASE_XML_ERRORS.PURCHASE_XML_REVIEW_REQUIRED.message).toMatch(/confira|Confira/u);
    for (const policy of [REAL, HIBRIDO, SIMPLES, MEI, EXCESSO, IMUNE, null]) expect(reformCostRules(policy).message).not.toMatch(/Cents|ibsCbs|\b(the|is|not)\b/u);
  });
});

describe('FIX-CUSTO-2027: rateio, reduções, Imposto Seletivo, monofásico, lotes', () => {
  it('três itens com reduções diferentes, frete e desconto: valores exatos e soma igual ao total', async () => {
    const custos = async (policy: AcquisitionCreditPolicy) => {
      const { result, conta } = await entrar(await cenario(REDUCOES, policy, 172_000));
      expect(conta!.document.totalCents).toBe(182_605);
      expect(result.receipt.lines.map((line) => line.reform!.payableCents)).toEqual([109_715, 52_890, 20_000]);
      return [...result.receipt.lines.map((line) => line.costCents), result.receipt.totalCostCents];
    };
    expect(await custos(REAL)).toEqual([83_000, 45_000, 20_000, 148_000]);
    expect(await custos(HIBRIDO)).toEqual([101_000, 51_000, 20_000, 172_000]);
    expect(await custos(SIMPLES)).toEqual([109_715, 52_890, 20_000, 182_605]);
  });

  it('frete e desconto só no total: rateio pelo líquido, soma dos custos = vNFTot ao centavo', async () => {
    // Líquido 3300 cada (desconto 33/33/34 sobre 3333/3333/3334); frete 334/333/333; CBS 301/302/303; IBS 3 cada.
    const nota: Nota = { accessKey: chaveNota(4), dhEmi: '2027-03-01T08:00:00-03:00',
      itens: [
        { code: 'PARAF-SINT-01', gtin: '7891234567895', vProd: '33.33', vCBS: '3.01', vIBS: '0.03' }, { code: 'PORCA-SINT-02', vProd: '33.33', vCBS: '3.02', vIBS: '0.03' },
        { code: 'ARRUELA-SINT-03', vProd: '33.34', vCBS: '3.03', vIBS: '0.03' }],
      totais: { vProd: '100.00', vDesc: '1.00', vFrete: '10.00', vNF: '109.00', vCBS: '9.06', vIBS: '0.09', vNFTot: '118.15' } };
    const { result } = await entrar(await cenario(nota, SIMPLES, 10_900));
    expect(result.receipt.lines.map((line) => line.costCents)).toEqual([3_938, 3_938, 3_939]);
    expect(result.receipt.totalCostCents).toBe(11_815);
    expect(result.receipt.lines.reduce((sum, line) => sum + line.reform!.payableCents, 0)).toBe(11_815);
  });

  it('Imposto Seletivo destacado soma ao custo em qualquer regime, entra no total e avisa', async () => {
    const nota: Nota = { ...EXEMPLO, itens: [{ ...EXEMPLO.itens[0]!, vIS: '50.00', vItem: '1136.10' }], totais: { ...EXEMPLO.totais, vIS: '50.00', vNFTot: '1136.10' } };
    const { preview, result, conta } = await entrar(await cenario(nota, REAL, 100_000));
    expect(revisoes(preview)).toEqual([['IMPOSTO_SELETIVO_NO_CUSTO', 1, false]]);
    expect([result.receipt.totalCostCents, conta!.document.totalCents]).toEqual([87_000, 113_610]);
  });

  it('combustível monofásico: entra no custo (LC 214, art. 180: revenda não credita) e o regime regular confere', async () => {
    const nota: Nota = { accessKey: chaveNota(5), dhEmi: '2027-03-15T08:00:00-03:00',
      itens: [{ code: 'PARAF-SINT-01', gtin: '7891234567895', vProd: '5000.00', monoCBS: '400.00', monoIBS: '10.00' }],
      totais: { vProd: '5000.00', vNF: '5000.00', monoCBS: '400.00', monoIBS: '10.00', vNFTot: '5410.00' } };
    const regular = await entrar(await cenario(nota, REAL, 500_000));
    expect(revisoes(regular.preview)).toEqual([['COMBUSTIVEL_MONOFASICO', 1, true]]);
    expect([regular.result.receipt.totalCostCents, regular.conta!.document.totalCents]).toEqual([541_000, 541_000]);
    expect(regular.result.receipt.lines[0]!.reform).toMatchObject({ monoCbsCents: 40_000, monoIbsCents: 1_000, creditStatus: 'sem_credito', cbsCreditCents: 0, ibsCreditCents: 0 });
    const simples = await entrar(await cenario(nota, SIMPLES, 500_000));
    expect(revisoes(simples.preview)).toEqual([]);
    expect(simples.result.receipt.totalCostCents).toBe(541_000);
  });

  it('item com dois lotes: custo, crédito e parte a pagar repartidos sem perder centavo', async () => {
    const nota: Nota = { ...EXEMPLO, itens: [{ ...EXEMPLO.itens[0]!, code: 'LEITE-SINT', gtin: undefined, qty: '3.0000',
      rastro: [{ code: 'L-A', qty: '1.0000', dVal: '2028-01-31' }, { code: 'L-B', qty: '2.0000', dVal: '2028-02-28' }] }] };
    const f = await cenario(nota, HIBRIDO, 100_000);
    const { result } = await entrar(f);
    expect(f.ledgerRepository.companyRow(PURCHASE_SCOPE, RP.lotProduct)).toMatchObject({ valueCents: 100_000 });
    const soma = (pick: (line: (typeof result.receipt.lines)[number]) => number) => result.receipt.lines.reduce((sum, line) => sum + pick(line), 0);
    expect(result.receipt.lines).toHaveLength(2);
    expect([soma((line) => line.costCents), soma((line) => line.reform!.cbsCreditCents), soma((line) => line.reform!.ibsCreditCents), soma((line) => line.reform!.payableCents)])
      .toEqual([100_000, 8_528, 82, 108_610]);
  });
});

describe('FIX-CUSTO-2027: devolução ao fornecedor', () => {
  it('Lucro Real, em duas partes: o estoque volta por 820,00 e a conta por 1.086,10, sem sobrar centavo', async () => {
    const f = await cenario(EXEMPLO, REAL, 100_000);
    const { result } = await entrar(f);
    const lineId = result.receipt.lines[0]!.id;
    const primeira = await f.returnLines(result.receiptId, [{ receiptLineId: lineId, qtyMilli: 4_000 }]);
    expect(primeira.preview.finance).toMatchObject({ estimatedAbatementCents: 43_444, estimatedSupplierCreditCents: 0 });
    expect(primeira.result.purchaseReturn).toMatchObject({ valueCents: 32_800, payableValueCents: 43_444, abatedCents: 43_444, supplierCreditCents: 0, financeOutcome: 'abatimento' });
    const segunda = await f.returnLines(result.receiptId, [{ receiptLineId: lineId, qtyMilli: 6_000 }]);
    expect(segunda.result.purchaseReturn).toMatchObject({ valueCents: 49_200, payableValueCents: 65_166, abatedCents: 65_166 });
    expect(f.ledgerRepository.companyRow(PURCHASE_SCOPE, P.productA)).toMatchObject({ qtyMilli: 0, valueCents: 0 });
    expect(await f.finance.openCents(undefined, PURCHASE_SCOPE, result.payableDocumentId!)).toBe(0);
  });

  it('conta já paga: o crédito do fornecedor é o valor cobrado (1.086,10), não o custo', async () => {
    const f = await cenario(EXEMPLO, PRESUMIDO, 100_000);
    const { result } = await entrar(f);
    await f.pay(result.payableDocumentId!, 108_610);
    const volta = await f.returnLines(result.receiptId, [{ receiptLineId: result.receipt.lines[0]!.id, qtyMilli: 10_000 }]);
    expect(volta.result.purchaseReturn).toMatchObject({ valueCents: 82_000, payableValueCents: 108_610, abatedCents: 0, supplierCreditCents: 108_610, financeOutcome: 'credito_fornecedor' });
  });

  it('nota de 2026: a devolução continua abatendo a conta pelo valor que sai do estoque', async () => {
    const f = await cenario({ ...EXEMPLO, dhEmi: '2026-12-31T10:00:00-03:00' }, REAL, 100_000);
    const { result } = await entrar(f);
    const volta = await f.returnLines(result.receiptId, [{ receiptLineId: result.receipt.lines[0]!.id, qtyMilli: 10_000 }]);
    expect(volta.result.purchaseReturn).toMatchObject({ valueCents: 82_000, abatedCents: 82_000 });
    expect(volta.result.purchaseReturn.payableValueCents ?? null).toBeNull();
  });
});

describe('FIX-F6-W6: nota de 2027 de uma compra já recebida à mão', () => {
  it('antes de ligar, a recusa diz quanto o fornecedor cobra (a conta do recebimento não muda sozinha); quem não vê custo não recebe o valor', async () => {
    const f = await cenario(EXEMPLO, REAL, 100_000);
    const manual = await f.manualReceipt({ lines: [{ orderLineId: null, productId: P.productA, qtyMilli: 10_000, purchaseUnit: 'UN', conversionFactor4: 10_000, unitPriceCents: 10_000, discountCents: 0, ipiCents: 0, icmsStCents: 0 }] });
    const recusa = await erroDe(previa(f));
    expect(recusa).toMatchObject({ code: 'PURCHASE_XML_OPEN_MANUAL_RECEIPT', statusCode: 409, details: { noteAmountDueCents: 108_610, openReceipts: [expect.objectContaining({ id: manual.receipt.id, totalCostCents: 100_000 })] } });
    const semCusto = await erroDe(f.xmlEntries.preview(f.ctx('sem-custo', accessWith(['create'])), { receivedDocumentId: DOC, locationId: P.location }));
    expect(semCusto.details).not.toHaveProperty('noteAmountDueCents');
  });
});
describe('recebimento feito à mão: o valor cobrado só é pedido depois do início da cobrança', () => {
  // 23h30 de 28/02 em São Paulo ainda é fevereiro; meia hora depois já é março.
  it.each([['2027-01-04T15:00:00Z', false], ['2027-03-01T02:30:00Z', false], ['2027-03-01T03:30:00Z', true]] as const)('%s: pede = %s', async (agora, pede) => {
    const f = receiptFixture({ now: () => new Date(agora) });
    const ctx = f.ctx('comprador-1');
    const criar = async () => {
      const { receipt } = await f.receipts.start(ctx, { supplierPartyId: P.supplierA, locationId: P.location }, newKey('receb'));
      await f.receipts.setLines(ctx, receipt.id, [{ orderLineId: null, productId: P.productA, qtyMilli: 10_000, purchaseUnit: 'UN', conversionFactor4: 10_000, unitPriceCents: 10_000, discountCents: 0, ipiCents: 0, icmsStCents: 0 }], receipt.version);
      return receipt.id;
    };
    const confirma = async (id: string, extra: object = {}) => {
      const preview = await f.receipts.preview(ctx, id);
      return { preview, result: await f.receipts.confirm(ctx, id, { previewHash: preview.previewHash, idempotencyKey: newKey('conf'), acceptedDivergenceIds: preview.pendingDivergenceIds, ...extra }) };
    };
    const id = await criar();
    const { preview, result } = await confirma(id);
    expect([preview.chargedAmount?.status, result.chargedAmount?.status]).toEqual(pede ? ['nao_informado', 'nao_informado'] : [undefined, undefined]);
    const [linha] = (await f.receipts.list(ctx, { withoutNote: true })).items;
    expect([linha!.id, linha!.chargedAmount?.status]).toEqual([id, pede ? 'nao_informado' : undefined]);
    const informado = confirma(await criar(), { chargedCents: 108_610 });
    if (pede) expect((await informado).result.chargedAmount).toEqual({ status: 'informado', chargedCents: 108_610 });
    else await expect(informado).rejects.toMatchObject({ code: 'PURCHASE_RECEIPT_INVALID' });
  });
});

describe('FIX-CUSTO-2027: valor devido lido do XML e importação de produtos', () => {
  it('leitura do valor devido: 2026 = vNF; 2027 = vNFTot ou calculado; sem dhEmi usa a data informada; XML ruim = nulo', () => {
    expect(readNoteAmountDue(nota2026Xml(), null)).toEqual({ source: 'vnf', cents: null });
    expect(readNoteAmountDue(notaXml(EXEMPLO), null)).toEqual({ source: 'vnftot', cents: 108_610 });
    expect(readNoteAmountDue(notaXml({ ...EXEMPLO, totais: { ...EXEMPLO.totais, vNFTot: undefined } }), null)).toEqual({ source: 'calculado', cents: 108_610 });
    const semData = { ...EXEMPLO, dhEmi: undefined };
    expect(readNoteAmountDue(notaXml(semData), '2026-12-31')).toEqual({ source: 'vnf', cents: null });
    expect(readNoteAmountDue(notaXml(semData), '2027-03-01')).toEqual({ source: 'vnftot', cents: 108_610 });
    expect(readNoteAmountDue(new TextEncoder().encode('<x/>'), null)).toBeNull();
  });

  it('importação de produtos pelo XML guardado: nota de 2027 sem PIS e COFINS traz os itens, sem custo nem imposto no preço', () => {
    const products = readReceivedProducts(notaXml(REDUCOES));
    expect(products.valid).toBe(true);
    expect(products.items.map((item) => item.supplierCode)).toEqual(['PARAF-SINT-01', 'PORCA-SINT-02', 'ARRUELA-SINT-03']);
  });

  const json = (dhEmi: string, imposto: Record<string, unknown> | null) => ({ nfeProc: { NFe: { infNFe: { ide: { dhEmi },
    det: [{ nItem: '1', prod: { cProd: 'A', xProd: 'Produto SINTETICO', qCom: '10.0000', vUnCom: '100.00', vProd: '1000.00' }, imposto: imposto ?? {} }],
    total: { ICMSTot: { vProd: '1000.00', vNF: '1000.00' } } } } } });
  const IMPOSTO = { ICMS: { ICMS00: { vICMS: '180.00' } }, IBSCBS: { gIBSCBS: { vIBS: '0.82', gCBS: { vCBS: '85.28' } } } };

  it('importação por chave (F2-I2): sem regime conhecido, o custo informativo de 2027 soma CBS e IBS; o de 2026 não muda', () => {
    expect(parseReceivedInvoiceProducts(json('2027-03-01T00:00:00-03:00', IMPOSTO))[0]!.stock.costCents).toBe(108_610);
    for (const dia of ['2026-12-31', '2027-01-04', '2027-02-28']) expect(parseReceivedInvoiceProducts(json(`${dia}T23:59:59-03:00`, IMPOSTO))[0]!.stock.costCents, dia).toBe(100_000);
    expect(parseReceivedInvoiceProducts(json('2027-03-01T00:00:00-03:00', null))[0]!.stock.costCents).toBe(100_000);
    expect(parseReceivedInvoiceProducts(json('2027-03-01T00:00:00-03:00', { IBSCBS: { gIBSCBS: { vIBS: '0,82', gCBS: { vCBS: '85.28' } } } }))[0]!.stock.costCents).toBeNull();
  });
});