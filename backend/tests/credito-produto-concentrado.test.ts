import { describe, expect, it } from 'vitest';

import { acquisitionCreditRules, creditWithheldReason, recoverableCredits } from '../shared/src/acquisition-credits.js';
import { concentratedProduct } from '../shared/src/concentrated-products.js';
import { notaXml } from './helpers/nfe-reforma-fixtures.js';
import { STOCKKEEPER } from './helpers/purchase-receipt-fixtures.js';
import { P, xmlEntryFixture } from './helpers/purchase-xml-entry-fixtures.js';

import type { AcquisitionCreditPolicy } from '../shared/src/acquisition-credits.js';

/*
 * A lei não dá crédito de PIS e Cofins na compra, para revenda, do produto que já pagou o imposto na fábrica ou na importação (Lei 10.637/2002 e
 * Lei 10.833/2003, art. 3º, I, "b"), nem do que a empresa compra para o próprio uso. Quem decide é o produto (NCM), não só a situação escrita na
 * nota. Conta de cada caso: compra de 1.000,00 sem ICMS. Dados SINTETICOS.
 */
const REAL: AcquisitionCreditPolicy = { regime: 'lucro_real', pisCofinsRegime: 'nao_cumulativo', ibsCbsRegime: 'regular' };
const rules = acquisitionCreditRules(REAL);
const compra = (ncm: string | null, emitterCrt: string, cst: string, over = {}) => ({ acquisitionCents: 100_000, icmsCents: 0, pisCst: cst, cofinsCst: cst, emitterCrt, ncm, ...over });
const credito = (...args: Parameters<typeof compra>) => recoverableCredits(rules, compra(...args)).totalCents;
const PARAFUSO = '73181500';

describe('produto que já pagou PIS e Cofins na fábrica', () => {
  it.each([
    ['perfume', '33030010'], ['xampu', '33051000'], ['remédio', '30049099'], ['pneu', '40111000'], ['câmara de ar', '40131010'], ['cerveja', '22030000'],
    ['refrigerante', '22021000'], ['gasolina', '27101259'], ['diesel', '27101921'], ['gás de cozinha', '27111910'], ['etanol', '22071010'], ['carro', '87032310'], ['cigarro', '24022000'],
  ])('%s (%s): sem crédito, com qualquer situação e qualquer fornecedor', (_nome, ncm) => {
    for (const crt of ['1', '2', '3']) for (const cst of ['01', '49', '99']) expect(credito(ncm, crt, cst), `${crt}/${cst}`).toBe(0);
    expect(creditWithheldReason(rules, compra(ncm, '1', '49'))).toBe(concentratedProduct(ncm)!.group);
  });

  it('produto comum: o fornecedor do Simples dá 16,50 e 76,00', () => {
    for (const cst of ['01', '49', '99']) expect(recoverableCredits(rules, compra(PARAFUSO, '1', cst))).toEqual({ icmsCents: 0, pisCents: 1_650, cofinsCents: 7_600, totalCents: 9_250 });
    expect(creditWithheldReason(rules, compra(PARAFUSO, '1', '49'))).toBeNull();
  });

  it.each([['bateria, que pode ser autopeça', '85071000'], ['água, que depende da embalagem', '22011000'], ['sabonete, que depende da exceção da TIPI', '34011190'], ['nota sem NCM', null], ['NCM zerado', '00000000'], ['NCM incompleto', '3303']])(
    '%s: a nota do Simples não diz, então fica sem crédito e com aviso; com a situação 01 o fornecedor já disse que é comum', (_nome, ncm) => {
      for (const cst of ['49', '99']) {
        expect(credito(ncm, '1', cst)).toBe(0);
        expect(creditWithheldReason(rules, compra(ncm, '1', cst))).toBe(concentratedProduct(ncm) ? 'produto_a_conferir' : 'sem_ncm');
      }
      expect(credito(ncm, '1', '01')).toBe(9_250);
      expect(credito(ncm, '3', '01')).toBe(9_250);
    });

  it('o que a lei tira da lista continua comum: higiene bucal, os dois remédios com exceção, óleo lubrificante e gasolina de aviação', () => {
    for (const ncm of ['33061000', '30039056', '30049046', '27101932', '27101251']) expect(credito(ncm, '1', '49'), ncm).toBe(9_250);
  });

  it('não há aviso quando o regime não daria o crédito ou quando o fornecedor já escreveu que não há', () => {
    for (const policy of [{ regime: 'lucro_presumido', pisCofinsRegime: 'cumulativo' }, { regime: 'simples_nacional', pisCofinsRegime: 'simples' }]) {
      expect(creditWithheldReason(acquisitionCreditRules(policy), compra('33030010', '1', '49'))).toBeNull();
    }
    expect(creditWithheldReason(acquisitionCreditRules(REAL, { reform2027: true }), compra('33030010', '1', '49'))).toBeNull();
    for (const [crt, cst] of [['3', '04'], ['1', '04'], ['4', '01'], ['3', '49']] as const) expect(creditWithheldReason(rules, compra('33030010', crt, cst))).toBeNull();
  });
});

describe('compra para uso da empresa', () => {
  it('não dá crédito automático de ICMS, PIS nem Cofins', () => {
    const item = compra(PARAFUSO, '3', '01', { icmsCents: 18_000, ownUse: true });
    expect(recoverableCredits(rules, item).totalCents).toBe(0);
    expect(creditWithheldReason(rules, item)).toBe('uso_proprio');
    expect(creditWithheldReason(acquisitionCreditRules({ regime: 'lucro_presumido', pisCofinsRegime: 'cumulativo' }), item)).toBe('uso_proprio');
    expect(creditWithheldReason(acquisitionCreditRules({ regime: 'simples_nacional', pisCofinsRegime: 'simples' }), item)).toBeNull();
  });
});

describe('entrada pelo XML da nota', () => {
  const entrada = async (ncm: string, ownUse?: boolean) => {
    const f = xmlEntryFixture();
    const id = 'e0000000-0000-4000-8000-000000000081';
    const accessKey = '35270112345678000195550010000081001000081001';
    const xml = new TextDecoder().decode(notaXml({ accessKey, crt: '1', dhEmi: '2027-01-10T10:00:00-03:00', itens: [{ code: 'PARAF-SINT-01', ncm, gtin: '7891234567895', vProd: '1000.00', vICMS: '0.00', vPIS: '0.00', vCOFINS: '0.00' }],
      totais: { vProd: '1000.00', vNF: '1000.00' } })).replace(/(<(?:PIS|COFINS)>.*?<CST>)01/gu, '$149');
    f.addDocument(id, accessKey, new TextEncoder().encode(xml), { acquisitionCredit: REAL, issuedAt: '2027-01-10T10:00:00-03:00' });
    const input = { receivedDocumentId: id, locationId: P.location, ...(ownUse === undefined ? {} : { choices: [{ xmlItem: 1, productId: P.productA, conversionFactor4: 10_000, ownUse }] }) };
    return f.xmlEntries.preview(f.ctx('estoquista-1', STOCKKEEPER), input);
  };

  it('perfume do Simples entra por 1.000,00, com o motivo; parafuso entra por 907,50, sem aviso', async () => {
    const perfume = (await entrada('33030010')).lines[0]!;
    expect(perfume).toMatchObject({ costCents: 100_000, recoverableCredits: { totalCents: 0 }, creditNote: { reason: 'concentrado', message: expect.stringMatching(/fábrica.*contador/su) as string } });
    const parafuso = (await entrada(PARAFUSO)).lines[0]!;
    expect(parafuso).toMatchObject({ costCents: 90_750, recoverableCredits: { totalCents: 9_250 } });
    expect(parafuso).not.toHaveProperty('creditNote');
  });

  it('marcado para uso da empresa, o item entra pelo valor cheio e a prévia muda', async () => {
    const revenda = await entrada(PARAFUSO, false);
    const uso = await entrada(PARAFUSO, true);
    expect([revenda.lines[0]!.costCents, uso.lines[0]!.costCents]).toEqual([90_750, 100_000]);
    expect(uso.lines[0]!.creditNote).toMatchObject({ reason: 'uso_proprio' });
    expect(uso.previewHash).not.toBe(revenda.previewHash);
  });
});
