import { readFileSync } from 'node:fs';

import { describe, expect, it } from 'vitest';

import { DOCUMENT_KINDS } from '../api/src/fiscal/providers/index.js';
import {
  CCE_CONDITION_OF_USE,
  CCE_FORBIDDEN,
  CCE_MAX_SEQUENCE,
  CCE_MAX_TEXT,
  CCE_MIN_TEXT,
  blockedFieldCount,
  cceAvailability,
  checkCorrectionText,
  checkCteChanges,
  conditionOfUseFor,
  correctionRequestHash,
  correctionTextWarnings,
  isCteFieldBlocked,
  providerEventData,
} from '../api/src/fiscal/events/correction-letter-rules.js';

/*
 * F4-E2: regras OFICIAIS da CC-e (funções puras). Fontes: Ajuste SINIEF 07/05 cl. 14-A e MOC 7.0 §5.10 (NF-e: xCorrecao 15–1000,
 * nSeqEvento 1–20, xCondUso literal); Convênio SINIEF 06/89 art. 58-B e MOC CT-e 4.00 §6.4 e item 13 (CT-e 57 e CT-e OS 67).
 * Dados SINTETICOS.
 */
describe('F4-E2: limites e modelos', () => {
  it('limites do ato: texto 15–1000 e sequência 1–20', () => {
    expect([CCE_MIN_TEXT, CCE_MAX_TEXT, CCE_MAX_SEQUENCE]).toEqual([15, 1000, 20]);
  });

  it('só NF-e, CT-e e CT-e OS têm o evento 110110; os outros 8 modelos recusam com a orientação e a fonte', () => {
    const available = DOCUMENT_KINDS.filter((type) => cceAvailability(type).available);
    expect(available).toEqual(['nfe', 'cte', 'cteos']);
    for (const type of DOCUMENT_KINDS.filter((kind) => !available.includes(kind))) {
      const result = cceAvailability(type);
      expect(result.available, type).toBe(false);
      if (!result.available) {
        expect(result.orientation.length, type).toBeGreaterThan(30);
        expect(result.source.length, type).toBeGreaterThan(20);
      }
    }
    const nfce = cceAvailability('nfce');
    expect(nfce.available === false && nfce.source).toMatch(/784/u);
  });
});

describe('F4-E2: texto livre (xCorrecao)', () => {
  it('apara e confere 15–1000 caracteres, sem controle', () => {
    expect(checkCorrectionText('  ' + 'a'.repeat(15) + '  ')).toEqual({ ok: true, text: 'a'.repeat(15) });
    expect(checkCorrectionText('a'.repeat(1000)).ok).toBe(true);
    for (const value of ['a'.repeat(14), 'a'.repeat(1001), '           ', 'texto com\nquebra de linha aqui', 'texto com\u0007controle aqui', 42, undefined, null]) {
      expect(checkCorrectionText(value).ok, String(value).slice(0, 20)).toBe(false);
    }
    const tooShort = checkCorrectionText('curto');
    expect(!tooShort.ok && tooShort.reason).toMatch(/de 15 a 1000 caracteres \(tem 5\)/u);
  });
});

describe('F4-E2: condição de uso (xCondUso) copiada do MOC', () => {
  it('NF-e: literal do MOC 7.0 §5.10.1 com acentuação', () => {
    const { text, source } = CCE_CONDITION_OF_USE.nfe;
    expect(text.startsWith('A Carta de Correção é disciplinada pelo § 1º-A do art. 7º do Convênio S/N, de 15 de dezembro de 1970 e pode ser utilizada')).toBe(true);
    expect(text).toContain('I - as variáveis que determinam o valor do imposto tais como: base de cálculo, alíquota, diferença de preço, quantidade, valor da operação ou da prestação;');
    expect(text).toContain('II - a correção de dados cadastrais que implique mudança do remetente ou do destinatário;');
    expect(text.endsWith('III - a data de emissão ou de saída.')).toBe(true);
    expect(source).toMatch(/MOC 7\.0/u);
  });

  it('CT-e e CT-e OS: literal do MOC CT-e 4.00 §6.4 (art. 58-B do Convênio SINIEF 06/89)', () => {
    const { text, source } = CCE_CONDITION_OF_USE.cte;
    expect(text.startsWith('A Carta de Correção é disciplinada pelo Art. 58-B do CONVÊNIO/SINIEF 06/89: Fica permitida a utilização de carta de correção')).toBe(true);
    expect(text).toContain('relativos à prestação de serviço de transporte');
    expect(text).toContain('valor da prestação;II - a correção de dados cadastrais que implique mudança do emitente, tomador, remetente ou do destinatário;III - a data de emissão ou de saída.');
    expect(source).toMatch(/MOC CT-e 4\.00/u);
    expect(conditionOfUseFor('nfe')).toBe(CCE_CONDITION_OF_USE.nfe);
    expect(conditionOfUseFor('cte')).toBe(CCE_CONDITION_OF_USE.cte);
    expect(conditionOfUseFor('cteos')).toBe(CCE_CONDITION_OF_USE.cte);
  });

  it('confere com o texto extraído da fonte oficial (cópia versionada em fixtures)', () => {
    const file = new URL('./fixtures/cce-fontes-condicao-de-uso.txt', import.meta.url);
    const normalized = (value: string) => value.replace(/\s+/gu, ' ').trim();
    const source = readFileSync(file, 'utf8').replace(/\r\n/gu, '\n');
    const nfe = /\[NFE\]\n([\s\S]*?)\n\[\/NFE\]/u.exec(source)?.[1];
    const cte = /\[CTE\]\n([\s\S]*?)\n\[\/CTE\]/u.exec(source)?.[1];
    expect(nfe).toBeDefined();
    expect(cte).toBeDefined();
    expect(normalized(CCE_CONDITION_OF_USE.nfe.text)).toBe(normalized(nfe!));
    expect(normalized(CCE_CONDITION_OF_USE.cte.text)).toBe(normalized(cte!));
  });

  it('o que a carta não corrige: 5 itens da NF-e (cl. 14-A, I a V) e 4 do CT-e (art. 58-B e item 13)', () => {
    expect(CCE_FORBIDDEN.nfe.map((item) => item.id)).toEqual(['valores', 'cadastro', 'datas', 'exportacao', 'parcelas']);
    expect(CCE_FORBIDDEN.cte.map((item) => item.id)).toEqual(['valores', 'cadastro', 'datas', 'campos']);
    for (const item of [...CCE_FORBIDDEN.nfe, ...CCE_FORBIDDEN.cte]) expect(item.source.length).toBeGreaterThan(10);
  });
});

describe('F4-E2: CT-e — campos impedidos (MOC CT-e 4.00, item 13)', () => {
  it('a lista tem as 57 linhas do 13.1 (CT-e 57) e as 39 do 13.2 (CT-e OS 67)', () => {
    expect(blockedFieldCount('cte')).toBe(57);
    expect(blockedFieldCount('cteos')).toBe(39);
  });

  it('campos impedidos recusam; os demais passam; a comparação não depende de caixa', () => {
    for (const [group, field] of [['vPrest', 'vTPrest'], ['ide', 'dhEmi'], ['ide', 'nCT'], ['emit', 'CNPJ'], ['rem', 'IE'], ['dest', 'CPF'], ['toma4', 'CNPJ'], ['infNFe', 'chave'], ['ICMS00', 'vICMS'], ['ICMS60', 'vCred'], ['ICMSSN', 'indSN'], ['infCte', 'Versão'], ['vprest', 'vtprest']] as const) {
      expect(isCteFieldBlocked('cte', group, field), `${group}/${field}`).toBe(true);
    }
    for (const [group, field] of [['infCarga', 'proPred'], ['infCarga', 'xOutCat'], ['compl', 'xObs'], ['ide', 'natOp'], ['rem', 'xNome'], ['dest', 'xNome']] as const) {
      expect(isCteFieldBlocked('cte', group, field), `${group}/${field}`).toBe(false);
    }
    // 13.2: o tomador do CT-e OS é `toma`; `rem`, `dest` e `toma3`/`toma4` não existem lá.
    expect(isCteFieldBlocked('cteos', 'toma', 'CNPJ')).toBe(true);
    expect(isCteFieldBlocked('cteos', 'rem', 'CNPJ')).toBe(false);
    expect(isCteFieldBlocked('cteos', 'ICMS20', 'vICMS')).toBe(false);
    expect(isCteFieldBlocked('cte', 'ICMS20', 'vICMS')).toBe(true);
  });

  it('checkCteChanges: 1–20 alterações, grupo/campo 1–20, valor 1–500, item 1–99, sem campo impedido', () => {
    const ok = checkCteChanges('cte', [{ group: ' infCarga ', field: 'proPred', value: ' Produto SINTETICO ', itemNumber: 3 }]);
    expect(ok).toEqual({ ok: true, changes: [{ group: 'infCarga', field: 'proPred', value: 'Produto SINTETICO', itemNumber: 3 }] });
    const invalid = (value: unknown) => {
      const result = checkCteChanges('cte', value);
      return result.ok ? null : result.code;
    };
    expect(invalid(undefined)).toBe('FISCAL_CCE_CHANGES_INVALID');
    expect(invalid([])).toBe('FISCAL_CCE_CHANGES_INVALID');
    expect(invalid(Array.from({ length: 21 }, () => ({ group: 'infCarga', field: 'proPred', value: 'x' })))).toBe('FISCAL_CCE_CHANGES_INVALID');
    expect(invalid([{ group: 'infCarga', field: 'campo-com-hifen', value: 'x' }])).toBe('FISCAL_CCE_CHANGES_INVALID');
    expect(invalid([{ group: 'g'.repeat(21), field: 'proPred', value: 'x' }])).toBe('FISCAL_CCE_CHANGES_INVALID');
    expect(invalid([{ group: 'infCarga', field: 'proPred', value: '' }])).toBe('FISCAL_CCE_CHANGES_INVALID');
    expect(invalid([{ group: 'infCarga', field: 'proPred', value: 'v'.repeat(501) }])).toBe('FISCAL_CCE_CHANGES_INVALID');
    expect(invalid([{ group: 'infCarga', field: 'proPred', value: 'x', itemNumber: 0 }])).toBe('FISCAL_CCE_CHANGES_INVALID');
    expect(invalid([{ group: 'infCarga', field: 'proPred', value: 'x', itemNumber: 100 }])).toBe('FISCAL_CCE_CHANGES_INVALID');
    expect(invalid([{ group: 'infCarga', field: 'proPred', value: 'x', itemNumber: 1.5 }])).toBe('FISCAL_CCE_CHANGES_INVALID');
    expect(invalid([{ group: 'vPrest', field: 'vTPrest', value: '1.00' }])).toBe('FISCAL_CCE_FIELD_NOT_ALLOWED');
  });
});

describe('F4-E2: heurística de aviso (não bloqueia)', () => {
  it('avisa valor/imposto, cadastro e data; texto neutro não avisa', () => {
    const kinds = (text: string) => correctionTextWarnings(text).map((warning) => warning.kind);
    expect(kinds('Corrigir o valor unitário do item 2')).toContain('valor_imposto');
    expect(kinds('Valor total de R$ 10,00')).toContain('valor_imposto');
    expect(kinds('A base de cálculo do ICMS estava errada')).toContain('valor_imposto');
    expect(kinds('Corrigir a quantidade de volumes')).toContain('valor_imposto');
    expect(kinds('Trocar o CNPJ do destinatário')).toContain('cadastro');
    expect(kinds('A razão social do tomador está errada')).toContain('cadastro');
    expect(kinds('Corrigir a data de emissão da nota')).toContain('data');
    expect(kinds('Corrigir a data de saída')).toContain('data');
    expect(kinds('Corrigir o endereço de entrega: Rua SINTETICA, 100')).toEqual([]);
    expect(kinds('Corrigir a placa do veículo para ABC1D23 no campo de transporte')).toEqual([]);
    for (const warning of correctionTextWarnings('Valor de R$ 10,00 e CNPJ novo')) expect(warning.message.length).toBeGreaterThan(40);
  });
});

describe('F4-E2: hash do pedido e dados do provedor', () => {
  it('hash do pedido: a nota, o texto e as correções; independe da ordem das chaves e do caso da nota', () => {
    const id = 'AAAAAAAA-AAAA-4AAA-8AAA-AAAAAAAAAAAA';
    const a = correctionRequestHash(id, 'texto SINTETICO da correção', null);
    expect(a).toMatch(/^[0-9a-f]{64}$/u);
    expect(correctionRequestHash(id.toLowerCase(), 'texto SINTETICO da correção', null)).toBe(a);
    expect(correctionRequestHash(id, 'texto SINTETICO da correção!', null)).not.toBe(a);
    expect(correctionRequestHash('bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb', 'texto SINTETICO da correção', null)).not.toBe(a);
    const one = correctionRequestHash(id, 't', [{ group: 'g', field: 'f', value: 'v' }]);
    const reordered = correctionRequestHash(id, 't', [{ value: 'v', field: 'f', group: 'g' }]);
    expect(reordered).toBe(one);
    expect(one).not.toBe(correctionRequestHash(id, 't', [{ group: 'g', field: 'f', value: 'v', itemNumber: 1 }]));
  });

  it('dados do evento: NF-e só xCorrecao; CT-e leva infCorrecao (grupoAlterado, campoAlterado, valorAlterado, nroItemAlterado)', () => {
    expect(providerEventData('nfe', 'texto SINTETICO da correção', null)).toEqual({ xCorrecao: 'texto SINTETICO da correção' });
    expect(providerEventData('cte', 'texto SINTETICO da correção', [{ group: 'infCarga', field: 'proPred', value: 'x' }, { group: 'infCarga', field: 'xOutCat', value: 'y', itemNumber: 2 }])).toEqual({
      xCorrecao: 'texto SINTETICO da correção',
      infCorrecao: [{ grupoAlterado: 'infCarga', campoAlterado: 'proPred', valorAlterado: 'x' }, { grupoAlterado: 'infCarga', campoAlterado: 'xOutCat', valorAlterado: 'y', nroItemAlterado: 2 }],
    });
  });
});
