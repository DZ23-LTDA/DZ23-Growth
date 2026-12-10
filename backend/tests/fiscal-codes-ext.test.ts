import { describe, expect, it } from 'vitest';

import {
  cfopDirection,
  cfopScope,
  expectedCfopScope,
  isCsosnShape,
  isCstIbsCbsShape,
  isCstIcmsShape,
  isCstIpiShape,
  isCstPisCofinsShape,
  normalizeCfop,
} from '../shared/src/fiscal-codes-ext.js';

/*
 * F4-A6: FORMA do CFOP e dos CSTs. Se o código existe e vale na data do fato é da tabela oficial (B2), não daqui.
 *
 * Fonte do CFOP: tabela oficial IT 2023.002 v2.10 (Portal Nacional da NF-e, 04/09/2026; Convênio SINIEF s/nº de
 * 15/12/1970, Anexo II), baixada pela F4-K1 em `evidencias/F04/K1/fontes/nfe-tabela-cfop-20260904/`,
 * sha256 577e05eec452294945d0e9df1f9bb9b21a4af115938e75ec74cf6a541ae4dacf. A lista abaixo é a coluna "CFOP" dessa
 * planilha (619 códigos), copiada para conferir que TODO código oficial passa pela forma e cai no sentido e no
 * alcance do 1º dígito (1/5 interna, 2/6 interestadual, 3/7 exterior; 1–3 entrada, 5–7 saída).
 *
 * Tamanho dos CSTs: MOC 7.0 Anexo I (N12 CST ICMS 2 posições; N12a CSOSN 3; O09 CST IPI 2; Q06 CST PIS 2, e o
 * mesmo para COFINS) e NT 2025.002 v1.61 (UB13 CST do IBS/CBS, 3 posições).
 */
const CFOP_OFICIAIS_IT_2023_002_V2_10 = `
  1101 1102 1111 1113 1116 1117 1118 1120 1121 1122 1124 1125 1126 1128 1131 1132
  1135 1151 1152 1153 1154 1159 1201 1202 1203 1204 1205 1206 1207 1208 1209 1212
  1213 1214 1215 1216 1251 1252 1253 1254 1255 1256 1257 1301 1302 1303 1304 1305
  1306 1351 1352 1353 1354 1355 1356 1360 1401 1403 1406 1407 1408 1409 1410 1411
  1414 1415 1451 1452 1453 1454 1455 1456 1501 1503 1504 1505 1506 1551 1552 1553
  1554 1555 1556 1557 1601 1602 1603 1604 1605 1651 1652 1653 1657 1658 1659 1660
  1661 1662 1663 1664 1901 1902 1903 1904 1905 1906 1907 1908 1909 1910 1911 1912
  1913 1914 1915 1916 1917 1918 1919 1920 1921 1922 1923 1924 1925 1926 1931 1932
  1933 1934 1949 2101 2102 2111 2113 2116 2117 2118 2120 2121 2122 2124 2125 2126
  2128 2131 2132 2135 2151 2152 2153 2154 2159 2201 2202 2203 2204 2205 2206 2207
  2208 2209 2212 2213 2214 2215 2216 2251 2252 2253 2254 2255 2256 2257 2301 2302
  2303 2304 2305 2306 2351 2352 2353 2354 2355 2356 2401 2403 2406 2407 2408 2409
  2410 2411 2414 2415 2451 2452 2453 2454 2455 2456 2501 2503 2504 2505 2506 2551
  2552 2553 2554 2555 2556 2557 2603 2651 2652 2653 2657 2658 2659 2660 2661 2662
  2663 2664 2901 2902 2903 2904 2905 2906 2907 2908 2909 2910 2911 2912 2913 2914
  2915 2916 2917 2918 2919 2920 2921 2922 2923 2924 2925 2931 2932 2933 2934 2949
  3101 3102 3126 3127 3128 3129 3201 3202 3205 3206 3207 3211 3212 3251 3301 3351
  3352 3353 3354 3355 3356 3503 3551 3552 3553 3556 3651 3652 3653 3667 3930 3949
  5101 5102 5103 5104 5105 5106 5109 5110 5111 5112 5113 5114 5115 5116 5117 5118
  5119 5120 5122 5123 5124 5125 5129 5131 5132 5151 5152 5153 5155 5156 5159 5160
  5201 5202 5205 5206 5207 5208 5209 5210 5213 5214 5215 5216 5251 5252 5253 5254
  5255 5256 5257 5258 5301 5302 5303 5304 5305 5306 5307 5351 5352 5353 5354 5355
  5356 5357 5359 5360 5401 5402 5403 5405 5408 5409 5410 5411 5412 5413 5414 5415
  5451 5452 5453 5454 5455 5456 5501 5502 5503 5504 5505 5551 5552 5553 5554 5555
  5556 5557 5601 5602 5603 5605 5606 5651 5652 5653 5654 5655 5656 5657 5658 5659
  5660 5661 5662 5663 5664 5665 5666 5667 5901 5902 5903 5904 5905 5906 5907 5908
  5909 5910 5911 5912 5913 5914 5915 5916 5917 5918 5919 5920 5921 5922 5923 5924
  5925 5926 5927 5928 5929 5931 5932 5933 5934 5949 6101 6102 6103 6104 6105 6106
  6107 6108 6109 6110 6111 6112 6113 6114 6115 6116 6117 6118 6119 6120 6122 6123
  6124 6125 6129 6131 6132 6151 6152 6153 6155 6156 6159 6160 6201 6202 6205 6206
  6207 6208 6209 6210 6213 6214 6215 6216 6251 6252 6253 6254 6255 6256 6257 6258
  6301 6302 6303 6304 6305 6306 6307 6351 6352 6353 6354 6355 6356 6357 6359 6360
  6401 6402 6403 6404 6408 6409 6410 6411 6412 6413 6414 6415 6451 6452 6453 6454
  6455 6456 6501 6502 6503 6504 6505 6551 6552 6553 6554 6555 6556 6557 6603 6651
  6652 6653 6654 6655 6656 6657 6658 6659 6660 6661 6662 6663 6664 6665 6666 6667
  6901 6902 6903 6904 6905 6906 6907 6908 6909 6910 6911 6912 6913 6914 6915 6916
  6917 6918 6919 6920 6921 6922 6923 6924 6925 6929 6931 6932 6933 6934 6949 7101
  7102 7105 7106 7127 7129 7201 7202 7205 7206 7207 7210 7211 7212 7251 7301 7358
  7501 7504 7551 7552 7553 7556 7651 7654 7667 7930 7949
`
  .trim()
  .split(/\s+/u);

function codeOf(fn: () => unknown): string | undefined {
  try {
    fn();
  } catch (error) {
    return (error as { code?: string }).code;
  }
  return undefined;
}

describe('normalizeCfop', () => {
  it.each([
    ['5102', '5102'],
    ['5.102', '5102'], // máscara impressa x.xxx
    [' 6108 ', '6108'],
    ['1101', '1101'],
    ['7949', '7949'],
  ])('normalizeCfop(%p) → %p', (raw, expected) => {
    expect(normalizeCfop(raw)).toBe(expected);
  });

  it.each([
    ['4102'], // 1º dígito 4 não existe
    ['0102'],
    ['8102'],
    ['9102'],
    ['510'],
    ['51022'],
    ['51.02'],
    ['5-102'],
    ['5102a'],
    [''],
    ['５１０２'], // dígitos de largura total (não ASCII)
  ])('normalizeCfop(%p) → null', (raw) => {
    expect(normalizeCfop(raw)).toBeNull();
  });

  it('normalizeCfop recusa o que não é texto', () => {
    expect(normalizeCfop(5102 as unknown as string)).toBeNull();
    expect(normalizeCfop(null as unknown as string)).toBeNull();
  });

  it('todo CFOP da tabela oficial IT 2023.002 v2.10 tem a forma certa, com sentido e alcance do 1º dígito', () => {
    expect(CFOP_OFICIAIS_IT_2023_002_V2_10).toHaveLength(619);
    expect(new Set(CFOP_OFICIAIS_IT_2023_002_V2_10).size).toBe(619);
    const direction: Record<string, string> = { '1': 'entrada', '2': 'entrada', '3': 'entrada', '5': 'saida', '6': 'saida', '7': 'saida' };
    const scope: Record<string, string> = {
      '1': 'interna',
      '2': 'interestadual',
      '3': 'exterior',
      '5': 'interna',
      '6': 'interestadual',
      '7': 'exterior',
    };
    for (const cfop of CFOP_OFICIAIS_IT_2023_002_V2_10) {
      expect(normalizeCfop(cfop)).toBe(cfop);
      expect(cfopDirection(cfop)).toBe(direction[cfop[0]!]);
      expect(cfopScope(cfop)).toBe(scope[cfop[0]!]);
    }
  });
});

describe('cfopDirection e cfopScope', () => {
  it.each([
    ['5102', 'saida', 'interna'],
    ['6108', 'saida', 'interestadual'],
    ['7101', 'saida', 'exterior'],
    ['1102', 'entrada', 'interna'],
    ['2102', 'entrada', 'interestadual'],
    ['3101', 'entrada', 'exterior'],
    ['5.405', 'saida', 'interna'],
  ])('%s → %s, %s', (cfop, direction, scope) => {
    expect(cfopDirection(cfop)).toBe(direction);
    expect(cfopScope(cfop)).toBe(scope);
  });

  it.each([['4102'], ['abc'], ['']])('CFOP sem forma (%p) → FISCAL_CFOP_INVALID', (cfop) => {
    expect(codeOf(() => cfopDirection(cfop))).toBe('FISCAL_CFOP_INVALID');
    expect(codeOf(() => cfopScope(cfop))).toBe('FISCAL_CFOP_INVALID');
  });
});

describe('expectedCfopScope', () => {
  it.each([
    ['SP', 'SP', 'interna'],
    ['SP', 'RJ', 'interestadual'],
    ['AC', 'AM', 'interestadual'],
    ['SP', 'EX', 'exterior'],
    ['DF', 'DF', 'interna'],
  ] as const)('%s → %s = %s', (origin, destination, expected) => {
    expect(expectedCfopScope(origin, destination)).toBe(expected);
  });

  it.each([
    ['EX', 'SP'], // origem no exterior não é saída de estabelecimento brasileiro
    ['XX', 'SP'],
    ['sp', 'SP'],
    ['SP', 'XX'],
    ['SP', 'ex'],
    ['', 'SP'],
  ])('UF inválida (%p → %p) → FISCAL_UF_INVALID', (origin, destination) => {
    expect(codeOf(() => expectedCfopScope(origin, destination))).toBe('FISCAL_UF_INVALID');
  });
});

describe('forma dos CSTs e do CSOSN (existência é da tabela da B2)', () => {
  it.each([
    // [função, aceitos, recusados]
    ['CST ICMS (2)', isCstIcmsShape, ['00', '10', '20', '41', '90'], ['0', '000', '1a', ' 00', '']],
    ['CSOSN (3)', isCsosnShape, ['101', '102', '500', '900'], ['10', '1010', 'a01', '']],
    ['CST PIS/COFINS (2)', isCstPisCofinsShape, ['01', '49', '99'], ['1', '001', 'x1', '']],
    ['CST IPI (2)', isCstIpiShape, ['00', '50', '99'], ['5', '500', '']],
    ['CST IBS/CBS (3)', isCstIbsCbsShape, ['000', '200', '410', '900'], ['00', '0000', '2a0', '']],
  ] as const)('%s', (_label, check, accepted, rejected) => {
    for (const value of accepted) expect(check(value)).toBe(true);
    for (const value of rejected) expect(check(value)).toBe(false);
    expect(check(10 as unknown as string)).toBe(false);
    expect(check(null as unknown as string)).toBe(false);
  });
});
