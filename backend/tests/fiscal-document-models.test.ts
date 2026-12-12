import { describe, expect, it } from 'vitest';

import {
  FISCAL_ACCESS_KEY_MODELS,
  FISCAL_DOCUMENT_MODELS,
  FISCAL_MODEL_INFO,
  accessKeyMatchesModel,
  hasEngine,
  modelsWithEngine,
  type FiscalDocumentModel,
} from '../shared/src/fiscal-document-models.js';
import { accessKeyCheckDigit } from '../shared/src/fiscal-keys.js';
import { DOCUMENT_KINDS } from '../api/src/fiscal/providers/index.js';

/*
 * F4-D1b (DEC-69): catálogo único de modelos de documento fiscal eletrônico, usado pelo backend e pelo front.
 * Fontes: MOC 7.0 (K1 nfe-moc-7.0), MOC CT-e 4.00 (K2 cte-moc-4.00-visao-geral, cte-schemas-pl-4.00), NT CT-e
 * 2024.002 v1.05 (K2), MOC MDF-e 3.00b (K2), MOC NFCom 1.00a (K2), MOC NFGas 1.00g (K2), Manual DC-e 1.00 (K2),
 * XSD NFS-e Nacional v1.02 (K1). Chaves abaixo são SINTETICAS (DV calculado pela regra da A6).
 */

const SINTETICO_CNPJ = '11222333000181';

function key44(model: string, cnpj = SINTETICO_CNPJ): string {
  // cUF 52 · AAMM 2612 · CNPJ (14) · modelo (2) · série 001 · número 000000123 · tpEmis 1 · código 12345678 = 43.
  const base = `522612${cnpj}${model}001000000123112345678`;
  return `${base}${accessKeyCheckDigit(base)}`;
}

describe('F4-D1b catálogo de modelos (fiscal-document-models)', () => {
  it('vocabulário único: 11 modelos com motor e 4 sem motor, na ordem do adendo DEC-69', () => {
    expect(FISCAL_DOCUMENT_MODELS).toEqual([
      'nfe', 'nfce', 'nfse', 'nfse_nacional', 'cte', 'cteos', 'cte_simplificado', 'mdfe', 'dce', 'nfcom', 'nfgas',
      'nf3e', 'nfag', 'bpe', 'gtve',
    ]);
    expect(modelsWithEngine()).toEqual([
      'nfe', 'nfce', 'nfse', 'nfse_nacional', 'cte', 'cteos', 'cte_simplificado', 'mdfe', 'dce', 'nfcom', 'nfgas',
    ]);
  });

  it('a porta usa exatamente os modelos com motor do catálogo (DocumentKind)', () => {
    expect([...DOCUMENT_KINDS]).toEqual(modelsWithEngine());
  });

  it('modelo na chave de acesso de cada documento (posições 21–22)', () => {
    const expected: Record<FiscalDocumentModel, string | null> = {
      nfe: '55', nfce: '65', nfse: null, nfse_nacional: null, cte: '57', cteos: '67', cte_simplificado: '57',
      mdfe: '58', dce: '99', nfcom: '62', nfgas: '76', nf3e: null, nfag: null, bpe: null, gtve: null,
    };
    for (const model of FISCAL_DOCUMENT_MODELS) expect(FISCAL_MODEL_INFO[model].accessKeyModel).toBe(expected[model]);
    expect([...FISCAL_ACCESS_KEY_MODELS].sort()).toEqual(['55', '57', '58', '62', '65', '67', '76', '99']);
  });

  it('prova exigida por modelo: chave 44 + protocolo (15 ou 16 dígitos), chave 50 + dhProc, número + código de verificação', () => {
    const proof = Object.fromEntries(FISCAL_DOCUMENT_MODELS.map((m) => [m, FISCAL_MODEL_INFO[m].proof]));
    expect(proof).toEqual({
      nfe: 'chave44_protocolo15', nfce: 'chave44_protocolo15', cte: 'chave44_protocolo15', cteos: 'chave44_protocolo15',
      cte_simplificado: 'chave44_protocolo15', mdfe: 'chave44_protocolo15',
      // XSD TProt `[0-9]{16}` (tiposGeralNFCom_v1.00, tiposGeralNFGas_v1.00, tiposGeralDCe_v1.00).
      nfcom: 'chave44_protocolo16', nfgas: 'chave44_protocolo16', dce: 'chave44_protocolo16',
      nfse_nacional: 'chave50_dhproc', nfse: 'numero_codigo_verificacao',
      nf3e: 'sem_motor', nfag: 'sem_motor', bpe: 'sem_motor', gtve: 'sem_motor',
    });
    expect(FISCAL_MODEL_INFO.nfe.protocolDigits).toBe(15);
    expect(FISCAL_MODEL_INFO.nfcom.protocolDigits).toBe(16);
    expect(FISCAL_MODEL_INFO.nfse_nacional.protocolDigits).toBeNull();
  });

  it('cStat de autorização conferido no manual de cada modelo (PEND-57)', () => {
    expect(FISCAL_MODEL_INFO.nfe.authorizedStatusCodes).toEqual(['100', '150']);
    expect(FISCAL_MODEL_INFO.nfce.authorizedStatusCodes).toEqual(['100', '150']);
    expect(FISCAL_MODEL_INFO.cte.authorizedStatusCodes).toEqual(['100']);
    expect(FISCAL_MODEL_INFO.cteos.authorizedStatusCodes).toEqual(['100']);
    expect(FISCAL_MODEL_INFO.cte_simplificado.authorizedStatusCodes).toEqual(['100']);
    expect(FISCAL_MODEL_INFO.mdfe.authorizedStatusCodes).toEqual(['100']);
    expect(FISCAL_MODEL_INFO.nfcom.authorizedStatusCodes).toEqual(['100', '150']);
    expect(FISCAL_MODEL_INFO.nfgas.authorizedStatusCodes).toEqual(['100', '150']);
    expect(FISCAL_MODEL_INFO.dce.authorizedStatusCodes).toEqual(['100']);
    expect(FISCAL_MODEL_INFO.nfse.authorizedStatusCodes).toEqual([]);
    expect(FISCAL_MODEL_INFO.nfse_nacional.authorizedStatusCodes).toEqual([]);
  });

  it('catálogo: nf3e, nfag, bpe e gtve têm engine sem_motor e accessKeyModel nulo onde a fonte não foi baixada', () => {
    for (const model of ['nf3e', 'nfag', 'bpe', 'gtve'] as const) {
      const info = FISCAL_MODEL_INFO[model];
      expect(info.engine).toBe('sem_motor');
      expect(info.proof).toBe('sem_motor');
      expect(info.accessKeyModel).toBeNull();
      expect(info.protocolDigits).toBeNull();
      expect(hasEngine(model)).toBe(false);
      expect(info.source.folder).toBe('');
    }
  });

  it('todo modelo com motor é do open_notas_br e aponta a fonte oficial (ato + pasta da K1/K2)', () => {
    for (const model of modelsWithEngine()) {
      const info = FISCAL_MODEL_INFO[model];
      expect(info.engine).toBe('open_notas_br');
      expect(hasEngine(model)).toBe(true);
      expect(info.model).toBe(model);
      expect(info.label.length).toBeGreaterThan(2);
      expect(info.source.act.length).toBeGreaterThan(5);
    }
    // NFS-e municipal: manual de cada município não baixado (ONB-031 [A CONFIRMAR]) — pasta vazia, nunca inventada.
    expect(FISCAL_MODEL_INFO.nfse.source.folder).toBe('');
    for (const model of modelsWithEngine().filter((m) => m !== 'nfse')) {
      expect(FISCAL_MODEL_INFO[model].source.folder).toMatch(/^evidencias\/F04\/K[12]\/fontes\/[a-z0-9.-]+$/u);
    }
  });

  it('o catálogo é congelado (ninguém muda prova ou modelo em tempo de execução)', () => {
    expect(Object.isFrozen(FISCAL_MODEL_INFO)).toBe(true);
    expect(Object.isFrozen(FISCAL_MODEL_INFO.cte)).toBe(true);
    expect(Object.isFrozen(FISCAL_MODEL_INFO.cte.authorizedStatusCodes)).toBe(true);
  });

  it('accessKeyMatchesModel: forma + DV da A6 e o modelo nas posições 21–22', () => {
    expect(accessKeyMatchesModel(key44('57'), 'cte')).toBe(true);
    expect(accessKeyMatchesModel(key44('57'), 'cte_simplificado')).toBe(true);
    expect(accessKeyMatchesModel(key44('67'), 'cteos')).toBe(true);
    expect(accessKeyMatchesModel(key44('58'), 'mdfe')).toBe(true);
    expect(accessKeyMatchesModel(key44('62'), 'nfcom')).toBe(true);
    expect(accessKeyMatchesModel(key44('76'), 'nfgas')).toBe(true);
    expect(accessKeyMatchesModel(key44('99'), 'dce')).toBe(true);
    expect(accessKeyMatchesModel(key44('55'), 'cte')).toBe(false);
    expect(accessKeyMatchesModel(key44('57'), 'cteos')).toBe(false);
    // Modelo sem chave de 44 (NFS-e) ou sem motor: nunca casa.
    expect(accessKeyMatchesModel(key44('55'), 'nfse')).toBe(false);
    expect(accessKeyMatchesModel(key44('55'), 'nf3e')).toBe(false);
    // DV errado.
    const good = key44('58');
    const bad = `${good.slice(0, 43)}${(Number(good[43]) + 1) % 10}`;
    expect(accessKeyMatchesModel(bad, 'mdfe')).toBe(false);
  });

  it('chave com CNPJ alfanumérico e DV válido é aceita', () => {
    const alfa = key44('57', '12ABC34501DE35');
    expect(accessKeyMatchesModel(alfa, 'cte')).toBe(true);
    expect(accessKeyMatchesModel(alfa.toLowerCase(), 'cte')).toBe(false);
  });
});
