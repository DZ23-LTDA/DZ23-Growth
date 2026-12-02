import { describe, expect, it } from 'vitest';

import { UFS, validateStateRegistration, type Uf } from '../shared/src/state-registration.js';

/**
 * Inscrição estadual por UF (F2-A4). Cada exemplo válido vem do roteiro de crítica
 * do SINTEGRA da UF (http://www.sintegra.gov.br/Cad_Estados/cad_<UF>.html, lido em
 * 2026-12-01). O inválido é o mesmo número com o dígito verificador trocado.
 * AM e MS: o roteiro só traz a fórmula; o exemplo foi calculado por ela à mão
 * (conta anotada ao lado) e o caso inválido continua provando a recusa do DV.
 */
const CASES: ReadonlyArray<{ uf: Uf; valid: string; wrongDv: string }> = [
  { uf: 'AC', valid: '01.004.823/001-12', wrongDv: '01.004.823/001-13' },
  { uf: 'AL', valid: '240000048', wrongDv: '240000049' },
  { uf: 'AP', valid: '030123459', wrongDv: '030123450' },
  // AM: 0·9+4·8+1·7+2·6+3·5+4·4+5·3+6·2 = 109; 109 mod 11 = 10; 11 − 10 = 1.
  { uf: 'AM', valid: '04.123.456-1', wrongDv: '04.123.456-2' },
  { uf: 'BA', valid: '123456-63', wrongDv: '123456-64' },
  { uf: 'CE', valid: '06000001-5', wrongDv: '06000001-6' },
  { uf: 'DF', valid: '07.300001.001-09', wrongDv: '07.300001.001-08' },
  { uf: 'ES', valid: '999999990', wrongDv: '999999991' },
  { uf: 'GO', valid: '10.987.654-7', wrongDv: '10.987.654-8' },
  { uf: 'MA', valid: '120000385', wrongDv: '120000386' },
  { uf: 'MT', valid: '0013000001-9', wrongDv: '0013000001-8' },
  // MS: 2·9+8·8+3·7+1·6+2·5+3·4+4·3+5·2 = 153; 153 mod 11 = 10; T = 1.
  { uf: 'MS', valid: '28.312.345-1', wrongDv: '28.312.345-2' },
  { uf: 'MG', valid: '062.307.904/0081', wrongDv: '062.307.904/0082' },
  { uf: 'PA', valid: '15999999-5', wrongDv: '15999999-6' },
  { uf: 'PB', valid: '06000001-5', wrongDv: '06000001-4' },
  { uf: 'PR', valid: '123.45678-50', wrongDv: '123.45678-51' },
  { uf: 'PE', valid: '0321418-40', wrongDv: '0321418-41' },
  { uf: 'PI', valid: '012345679', wrongDv: '012345670' },
  { uf: 'RJ', valid: '99.999.99-3', wrongDv: '99.999.99-4' },
  { uf: 'RN', valid: '20.040.040-1', wrongDv: '20.040.040-2' },
  { uf: 'RS', valid: '224/3658792', wrongDv: '224/3658793' },
  { uf: 'RO', valid: '0000000062521-3', wrongDv: '0000000062521-4' },
  { uf: 'RR', valid: '24006153-6', wrongDv: '24006153-7' },
  { uf: 'SC', valid: '251.040.852', wrongDv: '251.040.853' },
  { uf: 'SP', valid: '110.042.490.114', wrongDv: '110.042.490.115' },
  { uf: 'SE', valid: '27123456-3', wrongDv: '27123456-4' },
  { uf: 'TO', valid: '29 01 022783 6', wrongDv: '29 01 022783 7' },
];

describe('validateStateRegistration — um exemplo do SINTEGRA por UF', () => {
  it('cobre as 27 UFs', () => {
    expect(UFS).toHaveLength(27);
    expect(new Set(CASES.map((item) => item.uf))).toEqual(new Set(UFS));
  });

  it.each(CASES)('$uf aceita $valid', ({ uf, valid }) => {
    const result = validateStateRegistration(uf, valid);
    expect(result).toEqual({ valid: true, normalized: valid.replace(/[.\-/\s]/g, '') });
  });

  it.each(CASES)('$uf recusa $wrongDv (DV trocado)', ({ uf, wrongDv }) => {
    const result = validateStateRegistration(uf, wrongDv);
    expect(result.valid).toBe(false);
    expect(result.reason).toBe('IE_DIGITO');
    expect(result.normalized).toBe(wrongDv.replace(/[.\-/\s]/g, ''));
  });
});

describe('validateStateRegistration — variantes documentadas no SINTEGRA', () => {
  it.each([
    ['BA', '612345-57'], // 8 dígitos, 1º dígito 6/7/9 → módulo 11
    ['BA', '1000003-06'], // 9 dígitos, módulo 10 pelo 2º dígito
    ['PA', '75000002-3'],
    ['PE', '18.1.001.0000004-9'], // inscrição antiga do CACEPE (14 dígitos)
    ['RN', '20.0.040.040-0'], // 10 dígitos
    ['RO', '101.62521-3'], // fórmula anterior a 01/08/2000
    ['SP', 'P-01100424.3/002'], // produtor rural
    ['RR', '24006628-1'],
    ['RR', '24001755-6'],
    ['RR', '24003429-0'],
    ['RR', '24001360-3'],
    ['RR', '24008266-8'],
    ['RR', '24007356-2'],
    ['RR', '24005467-4'],
    ['RR', '24004145-5'],
    ['RR', '24001340-7'],
  ] as const)('%s aceita %s', (uf, ie) => {
    expect(validateStateRegistration(uf, ie).valid).toBe(true);
  });

  it.each([
    ['BA', '612345-58'],
    ['BA', '1000003-07'],
    ['PE', '18.1.001.0000004-8'],
    ['RN', '20.0.040.040-1'],
    ['RO', '101.62521-4'],
    ['SP', 'P-01100424.4/002'],
  ] as const)('%s recusa %s', (uf, ie) => {
    expect(validateStateRegistration(uf, ie)).toMatchObject({ valid: false, reason: 'IE_DIGITO' });
  });

  it('SP produtor rural guarda o P na forma normalizada', () => {
    expect(validateStateRegistration('SP', 'p-01100424.3/002')).toEqual({ valid: true, normalized: 'P011004243002' });
  });

  it('AP usa p = 9, d = 1 na faixa 03017001–03019022', () => {
    // 9 + 0·9+3·8+0·7+1·6+7·5+0·4+0·3+1·2 = 76; 76 mod 11 = 10; 11 − 10 = 1.
    expect(validateStateRegistration('AP', '030170011')).toEqual({ valid: true, normalized: '030170011' });
    expect(validateStateRegistration('AP', '030170012').valid).toBe(false);
  });

  it('AP: quando 11 − resto dá 11, o DV é d (1 nessa faixa)', () => {
    // 9 + 24 + 6 + 35 + 7·2 = 88; 88 mod 11 = 0; 11 − 0 = 11 → d = 1.
    expect(validateStateRegistration('AP', '030170071')).toEqual({ valid: true, normalized: '030170071' });
    expect(validateStateRegistration('AP', '030170070').valid).toBe(false);
  });

  it('TO com 9 dígitos (formato fora do roteiro do SINTEGRA) passa sem verificação de DV', () => {
    expect(validateStateRegistration('TO', '290227836')).toEqual({
      valid: true,
      normalized: '290227836',
      reason: 'IE_NAO_VERIFICADA',
    });
  });
});

describe('validateStateRegistration — ISENTO e formato', () => {
  it.each(['ISENTO', 'isento', ' Isento '])('%j é aceito em qualquer UF', (input) => {
    for (const uf of UFS) {
      expect(validateStateRegistration(uf, input)).toEqual({ valid: true, normalized: 'ISENTO' });
    }
  });

  it('recusa tamanho errado', () => {
    expect(validateStateRegistration('SP', '11004249011')).toMatchObject({ valid: false, reason: 'IE_TAMANHO' });
    expect(validateStateRegistration('RJ', '999999993')).toMatchObject({ valid: false, reason: 'IE_TAMANHO' });
  });

  it('recusa prefixo que o roteiro da UF diz ser fixo', () => {
    // Mesmo DV válido pela conta, mas AC sempre começa com 01.
    expect(validateStateRegistration('AC', '0200482300112')).toMatchObject({ valid: false, reason: 'IE_PREFIXO' });
    expect(validateStateRegistration('GO', '309876547')).toMatchObject({ valid: false, reason: 'IE_PREFIXO' });
    expect(validateStateRegistration('MA', '130000385')).toMatchObject({ valid: false, reason: 'IE_PREFIXO' });
  });

  it('recusa letras e símbolos fora da máscara', () => {
    expect(validateStateRegistration('SP', '11004249011A')).toMatchObject({ valid: false, reason: 'IE_FORMATO' });
    expect(validateStateRegistration('PR', '12345678#50')).toMatchObject({ valid: false, reason: 'IE_FORMATO' });
  });

  it('recusa vazio', () => {
    expect(validateStateRegistration('SP', '  ')).toMatchObject({ valid: false, reason: 'IE_VAZIA', normalized: '' });
  });

  it('recusa UF desconhecida sem lançar', () => {
    expect(validateStateRegistration('XX' as Uf, '110042490114')).toMatchObject({ valid: false, reason: 'UF_INVALIDA' });
  });

  it('recusa entrada que não é texto sem lançar', () => {
    expect(validateStateRegistration('SP', undefined as unknown as string)).toMatchObject({
      valid: false,
      reason: 'IE_VAZIA',
    });
  });
});
