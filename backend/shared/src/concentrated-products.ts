/**
 * Produtos que pagam PIS e Cofins de uma vez só, na fábrica ou na importação (ou por substituição). Quem compra para revender não tem crédito:
 * Lei 10.637/2002 e Lei 10.833/2003, art. 3º, I, "a" e "b", com o art. 2º, §§ 1º e 1º-A. Vale até 28/02/2027, com o PIS e a Cofins.
 *
 * `vedado`: a própria lei nomeia o código. `conferir`: o código (NCM) só às vezes é do produto concentrado (depende do uso, da embalagem ou de uma
 * exceção da TIPI que o NCM não mostra).
 *
 * Fontes, lidas em 02/01/2027:
 * - combustíveis e etanol: art. 2º, § 1º, I, VI e X, e § 1º-A; códigos da tabela 4.3.10 do SPED Contribuições, versão 1.25, de 30/03/2026;
 * - remédios, perfumaria e higiene: Lei 10.147/2000, art. 1º (redação da Lei 12.839/2013);
 * - máquinas e veículos: art. 2º, § 1º, III; os demais códigos da Lei 10.485/2002, art. 1º, ficam em `conferir`;
 * - autopeças: Lei 10.485/2002, Anexos I e II (só quando o item é mesmo autopeça); pneus e câmaras de ar: art. 5º;
 * - bebidas: Lei 13.097/2015, art. 14. O crédito delas tem conta própria (art. 30: o valor da nota ou, do Simples, 0,38 % e 1,60 %) e não existe
 *   para o varejista que vende com alíquota zero (art. 29);
 * - cigarros e cigarrilhas: tabela 4.3.12 do SPED Contribuições (substituição); motocicletas: MP 2.158-35/2001, art. 43.
 */
export type ConcentratedGroup = 'concentrado' | 'bebida';
export interface ConcentratedProduct { group: ConcentratedGroup; certainty: 'vedado' | 'conferir' }

const BARRED: readonly string[] = [
  '27101259', '27101911', '27101921', '27111910', '3826', '220710', '2207201',
  '3001', '3003', '3004', '3002101', '3002102', '3002103', '3002201', '3002202', '30029020', '30029092', '30029099', '30051010', '3006301', '3006302', '30066000',
  '3303', '3304', '3305', '3307', '34012010', '96032100',
  '8429', '84324000', '84328000', '843320', '84333000', '84334000', '84335', '8701', '8702', '8703', '8704', '8705', '8706',
  '4011', '4013', '2402',
];
/** O que a lei tira da lista com todas as letras. */
const NOT_CONCENTRATED: readonly string[] = ['30039056', '30049046', '27101251'];
const TO_CHECK: readonly string[] = [
  '271012', '271112', '271113', '271114', '271119', '22089000',
  // Os códigos da posição 30.02 mudaram depois da lei (vacinas, soros e sangue).
  '3002', '300630', '34011190',
  '7309', '731029', '76129012', '84248', '84306990', '8432', '8433', '8434', '8435', '8436', '8437', '87162000', '8711',
  // Anexo I da Lei 10.485/2002.
  '40161010', '40169990', '6813', '70071100', '70072100', '70091000', '73201000', '83012000', '83023000', '84073390', '84073490', '840820', '840991', '840999', '841330',
  '84139100', '84148021', '84148022', '841520', '84212300', '84213100', '84314100', '84314200', '84818099', '848310', '84832000', '848330', '848340', '848350', '850520',
  '85071000', '8511', '851220', '85123000', '851240', '85129000', '85272', '85365090', '853910', '85443000', '8707', '8708', '90292010', '90299010', '90303921', '90318040',
  '9032892', '91040000', '94012000',
  // Anexo II da Lei 10.485/2002.
  '4009', '8431', '84089090', '84122110', '84122190', '84123110', '84136019', '84148019', '84149039', '84811000', '84812090', '84818092', '8483601', '85011019',
];
const BARRED_DRINKS: readonly string[] = ['220210', '220291', '2203'];
const DRINKS_TO_CHECK: readonly string[] = ['21069010', '2201', '2202'];

/** O código com 8 dígitos; `null` = ausente, incompleto ou zerado. */
export function validNcm(ncm: string | null | undefined): string | null {
  const digits = (ncm ?? '').replace(/[.\s]/gu, '');
  return /^\d{8}$/u.test(digits) && digits !== '00000000' ? digits : null;
}

/** Se o código é de produto com PIS e Cofins concentrados; `null` = produto comum ou código inválido. */
export function concentratedProduct(ncm: string | null | undefined): ConcentratedProduct | null {
  const code = validNcm(ncm);
  if (code === null) return null;
  const inside = (list: readonly string[]) => list.some((prefix) => code.startsWith(prefix));
  if (inside(NOT_CONCENTRATED)) return null;
  if (inside(BARRED_DRINKS)) return { group: 'bebida', certainty: 'vedado' };
  if (inside(DRINKS_TO_CHECK)) return { group: 'bebida', certainty: 'conferir' };
  if (inside(BARRED)) return { group: 'concentrado', certainty: 'vedado' };
  return inside(TO_CHECK) ? { group: 'concentrado', certainty: 'conferir' } : null;
}
