import { describe, expect, it } from 'vitest';

import { isValidCnpj } from '../shared/src/cnpj.js';
import { accessKeyCheckDigit, isValidAccessKey, parseAccessKey } from '../shared/src/fiscal-keys.js';

/*
 * F4-A6: chave de acesso de 44 posições e o seu dígito verificador (DV).
 *
 * Fontes oficiais (baixadas pela F4-K1, `D:\IA-Workspace\DZ23\evidencias\F04\K1\fontes\`):
 * - MOC 7.0 (NF-e/NFC-e), Visão Geral, §2.2.6.1 (Tabela 2-1, leiaute da chave) e §2.2.6.2 (DV módulo 11, com o
 *   exemplo `5206043300991100250655012000000780026730161` → DV `5`, págs. 19–20). Pasta `nfe-moc-7.0`,
 *   sha256 f664dcf94b77… (fontes.json).
 * - MOC 7.0 §2.2.10.3 (exemplo do hashCSRT): chave `41180678393592000146558900000006041028190697`.
 * - Nota Técnica Conjunta 2025.001 v1.00 (CNPJ alfanumérico nos DF-e), §5: regex da chave
 *   `[0-9]{6}[A-Z0-9]{12}[0-9]{26}` e DV com cada caractere = código ASCII − 48, módulo 11 sobre as 43 posições
 *   (Anexo II, `CalculaDigitoVerificadorChaveAcesso`). Pasta `nfe-ntc-2025-001-cnpj-alfa`, sha256 671d546b24ad….
 */
const MOC_EXEMPLO_43 = '5206043300991100250655012000000780026730161';
const MOC_EXEMPLO_CHAVE = `${MOC_EXEMPLO_43}5`;
const MOC_CSRT_CHAVE = '41180678393592000146558900000006041028190697';

/*
 * SINTETICO: chave com CNPJ alfanumérico montada para teste (não existe emitente). O CNPJ `12ABC34501DE35` tem DV
 * válido pela regra da IN RFB 2.229/2024 (`cnpj.ts`). O DV da chave foi conferido pela regra da NT 2025.001
 * (ASCII − 48; pesos 2..9 da direita; DV = 11 − resto; 10 ou 11 → 0) — ver a conta no teste.
 */
const SINTETICO_CNPJ_ALFA = '12ABC34501DE35';

function codeOf(fn: () => unknown): string | undefined {
  try {
    fn();
  } catch (error) {
    return (error as { code?: string }).code;
  }
  return undefined;
}

/** Conta independente do DV, escrita a partir do texto do MOC (para conferir a função, não para substituí-la). */
function referenceDv(first43: string): string {
  let sum = 0;
  let weight = 2;
  for (let index = first43.length - 1; index >= 0; index -= 1) {
    sum += (first43.charCodeAt(index) - 48) * weight;
    weight = weight === 9 ? 2 : weight + 1;
  }
  const dv = 11 - (sum % 11);
  return String(dv >= 10 ? 0 : dv);
}

describe('accessKeyCheckDigit (módulo 11 do MOC 7.0 §2.2.6.2)', () => {
  it('confere o exemplo do manual oficial: soma 644, resto 6, DV 5', () => {
    expect(accessKeyCheckDigit(MOC_EXEMPLO_43)).toBe('5');
  });

  it('confere a chave do exemplo do hashCSRT (MOC 7.0 §2.2.10.3)', () => {
    expect(accessKeyCheckDigit(MOC_CSRT_CHAVE.slice(0, 43))).toBe(MOC_CSRT_CHAVE.slice(43));
  });

  it('resto 0 ou 1 dá DV 0', () => {
    // Procura bases SINTETICAS cuja soma dê resto 0 e resto 1 variando só o código numérico.
    const found = new Set<string>();
    for (let code = 0; code < 200 && found.size < 2; code += 1) {
      const base = `52060433009911002506550120000007801${String(code).padStart(8, '0')}`;
      let sum = 0;
      let weight = 2;
      for (let index = base.length - 1; index >= 0; index -= 1) {
        sum += (base.charCodeAt(index) - 48) * weight;
        weight = weight === 9 ? 2 : weight + 1;
      }
      const remainder = sum % 11;
      if (remainder === 0 || remainder === 1) {
        found.add(String(remainder));
        expect(accessKeyCheckDigit(base)).toBe('0');
      }
    }
    expect([...found].sort()).toEqual(['0', '1']);
  });

  it('CNPJ alfanumérico (NT 2025.001 §5): letra vale ASCII − 48 (A = 17); soma 835, resto 10, DV 1', () => {
    expect(isValidCnpj(SINTETICO_CNPJ_ALFA)).toBe(true);
    const base = `352612${SINTETICO_CNPJ_ALFA}55001000000123112345678`;
    expect(base).toHaveLength(43);
    expect(accessKeyCheckDigit(base)).toBe('1');
    expect(referenceDv(base)).toBe('1');
    // A mesma base com a letra trocada por outra muda o DV (a letra entra na conta).
    const swapped = base.replace('ABC', 'ABD');
    expect(accessKeyCheckDigit(swapped)).not.toBe(accessKeyCheckDigit(base));
  });

  it.each([
    [''],
    ['520604330099110025065501200000078002673016'], // 42
    ['52060433009911002506550120000007800267301615'], // 44
    ['5206043300991100250655012000000780026730161'.replace('52', 'A2')], // letra fora do CNPJ
    ['520604330099110025065501200000078002673016a'], // minúscula
    ['5206043300991100250655012000000780026730x61'],
  ])('recusa base que não tem a forma oficial (%p)', (base) => {
    expect(codeOf(() => accessKeyCheckDigit(base))).toBe('FISCAL_ACCESS_KEY_INVALID');
  });

  it('recusa o que não é texto', () => {
    expect(codeOf(() => accessKeyCheckDigit(5206 as unknown as string))).toBe('FISCAL_ACCESS_KEY_INVALID');
  });
});

describe('isValidAccessKey', () => {
  it('aceita as chaves dos exemplos do MOC 7.0', () => {
    expect(isValidAccessKey(MOC_EXEMPLO_CHAVE)).toBe(true);
    expect(isValidAccessKey(MOC_CSRT_CHAVE)).toBe(true);
  });

  it('chave com um dígito trocado é inválida', () => {
    for (let index = 0; index < 44; index += 1) {
      const original = MOC_EXEMPLO_CHAVE[index]!;
      const replacement = original === '9' ? '8' : String(Number(original) + 1);
      const tampered = MOC_EXEMPLO_CHAVE.slice(0, index) + replacement + MOC_EXEMPLO_CHAVE.slice(index + 1);
      expect(isValidAccessKey(tampered)).toBe(false);
    }
  });

  it('aceita CNPJ alfanumérico nas posições 7–18 com o DV certo (NT 2025.001 §5) — SINTETICO', () => {
    const base = `352612${SINTETICO_CNPJ_ALFA}55001000000123112345678`;
    expect(base).toHaveLength(43);
    const key = `${base}${referenceDv(base)}`;
    expect(isValidAccessKey(key)).toBe(true);
    expect(isValidAccessKey(`${base}${(Number(referenceDv(base)) + 1) % 10}`)).toBe(false);
  });

  it.each([
    [''],
    ['5206043300991100250655012000000780026730161'], // 43
    [`${MOC_EXEMPLO_CHAVE}0`], // 45
    [` ${MOC_EXEMPLO_CHAVE}`.slice(0, 44)],
    [MOC_EXEMPLO_CHAVE.toLowerCase().replace('5206', 'a206')],
    ['NFe' + MOC_EXEMPLO_CHAVE.slice(3)],
  ])('recusa forma errada (%p)', (key) => {
    expect(isValidAccessKey(key)).toBe(false);
  });

  it('recusa o que não é texto sem lançar', () => {
    expect(isValidAccessKey(null as unknown as string)).toBe(false);
    expect(isValidAccessKey(52 as unknown as string)).toBe(false);
  });
});

describe('parseAccessKey (Tabela 2-1 do MOC 7.0)', () => {
  it('separa os campos da chave do hashCSRT do MOC 7.0', () => {
    expect(parseAccessKey(MOC_CSRT_CHAVE)).toEqual({
      uf: '41',
      yearMonth: '1806',
      emitterCnpj: '78393592000146',
      model: '55',
      series: '890',
      number: '000000604',
      emissionType: '1',
      randomCode: '02819069',
      checkDigit: '7',
    });
  });

  it('separa os campos do exemplo do DV do MOC 7.0', () => {
    expect(parseAccessKey(MOC_EXEMPLO_CHAVE)).toMatchObject({
      uf: '52',
      yearMonth: '0604',
      emitterCnpj: '33009911002506',
      model: '55',
      series: '012',
      number: '000000780',
      checkDigit: '5',
    });
  });

  it('separa o CNPJ alfanumérico — SINTETICO', () => {
    const base = `352612${SINTETICO_CNPJ_ALFA}65001000000123112345678`;
    const parsed = parseAccessKey(`${base}${referenceDv(base)}`);
    expect(parsed.emitterCnpj).toBe(SINTETICO_CNPJ_ALFA);
    expect(parsed.model).toBe('65');
  });

  it('recusa chave com DV errado', () => {
    expect(codeOf(() => parseAccessKey(`${MOC_EXEMPLO_43}6`))).toBe('FISCAL_ACCESS_KEY_INVALID');
  });

  it('recusa modelo que não é 55, 65, 57 nem 58 (chave SINTETICA com DV certo)', () => {
    const base = '4118067839359200014699890000000604102819069'; // modelo 99
    expect(base).toHaveLength(43);
    const key = `${base}${referenceDv(base)}`;
    expect(isValidAccessKey(key)).toBe(true);
    expect(codeOf(() => parseAccessKey(key))).toBe('FISCAL_ACCESS_KEY_MODEL_INVALID');
  });

  it.each([['55'], ['65'], ['57'], ['58']])('aceita o modelo %s (SINTETICO)', (model) => {
    const base = `41180678393592000146${model}890000000604102819069`;
    expect(parseAccessKey(`${base}${referenceDv(base)}`).model).toBe(model);
  });
});
