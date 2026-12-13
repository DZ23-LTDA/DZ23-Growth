import { describe, expect, it } from 'vitest';

import { OPEN_NOTAS_V2_MODELS, OpenNotasV2Error, toOpenNotasV2 } from '../api/src/fiscal/providers/open-notas/index.js';
import { conferir, Recusa } from '../scripts/simuladores/open-notas/envelope.js';
import { MODELOS_SIMULADOS } from '../scripts/simuladores/open-notas/modelos/index.js';
import { clone, documentoV2 } from './fixtures/open-notas/documentos-v2.js';

/*
 * F4 (achado antigo da auditoria): o `ide` de NF-e, NFC-e, NFCom e NFGás no contrato v2 aceitava `ide: {}` — o cliente do
 * DZ23 e o simulador só conferiam que o grupo existia. Agora os campos do `ide` que o CLIENTE informa (os que o emissor
 * não preenche: série, número, cNF, cDV e ambiente são do emissor, ONB-023) são obrigatórios:
 *  - NF-e/NFC-e (MOC 7.0 Anexo I, grupo B): natOp, mod (55/65), tpNF, idDest, cMunFG, tpEmis, finNFe, indFinal, indPres;
 *  - NFCom (MOC NFCom 1.00a Anexo I, grupo B): mod 62, cMunFG, finNFCom, tpFat;
 *  - NFGás (MOC NFGas 1.00g Anexo I, grupo B): mod 76, cMunFG, finNFGas, tpFat.
 */
const REF = `IDEOBRIG${'0'.repeat(23)}1`;
const CAMPOS = {
  nfe: ['ide.natOp', 'ide.mod', 'ide.tpNF', 'ide.idDest', 'ide.cMunFG', 'ide.tpEmis', 'ide.finNFe', 'ide.indFinal', 'ide.indPres'],
  nfce: ['ide.natOp', 'ide.mod', 'ide.tpNF', 'ide.idDest', 'ide.cMunFG', 'ide.tpEmis', 'ide.finNFe', 'ide.indFinal', 'ide.indPres'],
  nfcom: ['ide.mod', 'ide.cMunFG', 'ide.finNFCom', 'ide.tpFat'],
  nfgas: ['ide.mod', 'ide.cMunFG', 'ide.finNFGas', 'ide.tpFat'],
} as const;

function semIde(type: keyof typeof CAMPOS) {
  const doc = clone(documentoV2(type)) as Record<string, unknown> & { documento: Record<string, unknown> };
  doc.documento.ide = {};
  return doc;
}

describe('ide obrigatório no contrato v2 (cliente do DZ23)', () => {
  it.each(Object.keys(CAMPOS) as Array<keyof typeof CAMPOS>)('%s: o documento completo passa', (type) => {
    expect(() => toOpenNotasV2(documentoV2(type), type, { reference: REF, replaces: null, environment: 'simulacao' })).not.toThrow();
  });

  it.each(Object.keys(CAMPOS) as Array<keyof typeof CAMPOS>)('%s: `ide: {}` é recusado com cada campo que falta', (type) => {
    let error: unknown;
    try {
      OPEN_NOTAS_V2_MODELS[type].build(semIde(type));
    } catch (caught) {
      error = caught;
    }
    expect(error).toBeInstanceOf(OpenNotasV2Error);
    const campos = ((error as OpenNotasV2Error).details ?? []).map((detail) => detail.campo);
    expect(campos).toEqual(expect.arrayContaining([...CAMPOS[type]]));
  });

  it.each([['nfcom', '62'], ['nfgas', '76']] as const)('%s: mod diferente do modelo é recusado', (type, mod) => {
    const doc = clone(documentoV2(type)) as { documento: { ide: Record<string, unknown> } };
    doc.documento.ide.mod = mod === '62' ? '76' : '62';
    expect(() => OPEN_NOTAS_V2_MODELS[type].build(doc)).toThrow(OpenNotasV2Error);
  });
});

describe('ide obrigatório no simulador do open_notas_br', () => {
  it.each(Object.keys(CAMPOS) as Array<keyof typeof CAMPOS>)('%s: `ide: {}` é recusado com 422 e cada campo que falta', (type) => {
    const modelo = MODELOS_SIMULADOS.find((entry) => entry.tipo === type)!;
    let error: unknown;
    try {
      conferir(semIde(type).documento, modelo.conferencias, { xNome: 'Emitente SINTETICO', IE: '1', CRT: '3', enderEmit: { cMun: '5208707', UF: 'GO' } });
    } catch (caught) {
      error = caught;
    }
    expect(error).toBeInstanceOf(Recusa);
    const campos = (error as Recusa).detalhes.map((detail) => detail.campo);
    expect(campos).toEqual(expect.arrayContaining([...CAMPOS[type]]));
  });
});
