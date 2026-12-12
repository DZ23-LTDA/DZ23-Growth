import { describe, expect, it } from 'vitest';

import { translateDz23ToFocus } from '../api/src/fiscal/providers/focus/translate/index.js';
import { translateDz23ToOpenNotasV2 } from '../api/src/fiscal/providers/open-notas/v2/translate/index.js';
import { FiscalTranslationError } from '../api/src/fiscal/providers/translation/dz23-document.js';
import { dz23Documento } from './fixtures/dz23-documento-fiscal.js';

import type { FocusTranslationContext } from '../api/src/fiscal/providers/focus/focus-envelope.js';

/*
 * F4-FIX-O7 (item 2): CST 60 / CSOSN 500 (ICMS cobrado antes por substituição tributária). MOC 7.0, Anexo I (Leiaute e
 * Regras de Validação da NF-e e da NFC-e), grupos ICMS60 (N08) e ICMSSN500 (N10g): vBCSTRet, pST, vICMSSubstituto e
 * vICMSSTRet formam um grupo OPCIONAL ("pode ser omitido quando a legislação não exigir a sua informação", NT 2011/004); a
 * regra de validação dos campos N12/N12a (rejeição 938, NT 2018.005 v1.30) os exige quando a operação NÃO é com consumidor
 * final (indFinal = 0), a critério da UF. O DZ23 não guarda o ICMS-ST retido na entrada: com consumidor final, vai só
 * orig + CST/CSOSN; com contribuinte (indFinal 0), RECUSA antes de enviar (nada inventado). Dados SINTETICOS.
 */
type Json = Record<string, any>; // eslint-disable-line @typescript-eslint/no-explicit-any -- JSON livre do corpo traduzido no teste
const ctx: FocusTranslationContext = { cityName: async (city) => ({ '3550308': 'Sao Paulo', '5208707': 'Goiania' })[city] ?? null, rntrc: null };

function retained(simples: boolean, destinatario: 'pj' | 'pf'): Record<string, unknown> {
  const doc = dz23Documento({ simples, destinatario, itens: [{ quantidade: '1', unitario: 10_000, icmsPpm: null }] }) as Json;
  doc.operacao.impostos.icms = simples ? { cst: null, csosn: '500', reducaoBasePpm: 0 } : { cst: '60', csosn: null, reducaoBasePpm: 0 };
  return doc;
}

async function failureOf(run: () => unknown): Promise<FiscalTranslationError> {
  try {
    await run();
  } catch (error) {
    if (error instanceof FiscalTranslationError) return error;
    throw error;
  }
  throw new Error('esperava FiscalTranslationError');
}

describe('F4-FIX-O7 item 2: CST 60 e CSOSN 500 sem o ICMS-ST retido', () => {
  it.each([
    ['CST 60', false],
    ['CSOSN 500', true],
  ] as const)('%s com contribuinte (indFinal 0): open_notas_br e Focus recusam com o campo', async (_label, simples) => {
    for (const run of [() => translateDz23ToOpenNotasV2(retained(simples, 'pj'), 'nfe'), () => translateDz23ToFocus(retained(simples, 'pj'), 'nfe', ctx)]) {
      const error = await failureOf(run);
      expect(error.reason).toBe('FISCAL_TRANSLATION_DATA_MISSING');
      expect(error.field).toBe('itens[0].impostos.icms');
      expect(error.message).toMatch(/ICMS-ST retido/u);
      expect(error.message).toContain(simples ? 'CSOSN 500 para contribuinte' : 'CST 60 para contribuinte');
    }
  });

  it.each([
    ['CST 60', false, 'ICMS60', 'CST', '60'],
    ['CSOSN 500', true, 'ICMSSN500', 'CSOSN', '500'],
  ] as const)('%s com consumidor final (indFinal 1): vai só com orig e o código (grupo opcional)', (_label, simples, group, tag, code) => {
    const body = translateDz23ToOpenNotasV2(retained(simples, 'pf'), 'nfe') as Json;
    expect(body.documento.ide.indFinal).toBe('1');
    expect(body.documento.det[0].imposto.ICMS).toEqual({ [group]: { orig: '0', [tag]: code } });
  });
});
