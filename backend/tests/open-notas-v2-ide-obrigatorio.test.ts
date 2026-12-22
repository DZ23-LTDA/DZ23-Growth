import { describe, expect, it } from 'vitest';

import { OPEN_NOTAS_V2_MODELS, OpenNotasV2Error, toOpenNotasV2 } from '../api/src/fiscal/providers/open-notas/index.js';
import { RecusaDeFormato } from '../scripts/simuladores/open-notas/envelope.js';
import { corpoPublico, semCampo, simuladorConfere } from './helpers/open-notas-contrato.js';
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

/**
 * R27-B0: o que o contrato PUBLICADO exige do `ide` (o resto ele tem com padrão ou preenche: `mod`, `cMunFG`, `tpEmis`, `tpFat`...). Quem exige todos
 * os campos do leiaute é o cliente do DZ23 (testes acima), antes de montar o corpo público.
 */
const CAMPOS_PUBLICOS = {
  // NF-e e NFC-e: o contrato tem padrão para tudo do `ide` (até `natOp`); só o cliente do DZ23 garante que nada saia no padrão.
  nfe: [], nfce: [], nfcom: ['documento.ide.cMunFG'], nfgas: ['documento.ide.cMunFG'],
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
  it.each(Object.keys(CAMPOS) as Array<keyof typeof CAMPOS>)('%s: o corpo público completo passa e, sem o campo de `ide` que o contrato exige (na NF-e e na NFC-e ele não tem nenhum), é recusado com 422', (type) => {
    const corpo = corpoPublico(toOpenNotasV2(documentoV2(type), type, { reference: REF, replaces: null, environment: 'simulacao' }), type);
    expect(() => simuladorConfere(corpo, type)).not.toThrow();
    for (const campo of CAMPOS_PUBLICOS[type]) {
      let error: unknown;
      try {
        simuladorConfere(semCampo(corpo, campo), type);
      } catch (caught) {
        error = caught;
      }
      expect(error, campo).toBeInstanceOf(RecusaDeFormato);
      expect((error as RecusaDeFormato).campos.map((item) => item.loc.join('.')), campo).toContain(`body.${campo}`);
    }
  });
});
