import { writeFileSync } from 'node:fs';

import { buildXlsx } from '../../helpers/xlsx-builder.js';

/*
 * F2-E1: gera as planilhas binárias de teste desta pasta (dados SINTÉTICOS). Rode de novo só se
 * mudar o formato: `npx tsx tests/fixtures/imports/gerar-fixtures.ts` (a partir de backend/).
 *   - produtos-dz23.xlsx: modelo DZ23 de produtos, textos em sharedStrings, 2 linhas boas e 1 com
 *     fórmula (=1+1) no preço;
 *   - bomba.xlsx: XML da planilha que descompacta para 60 MB (teto da importação: 50 MB).
 */
const dir = new URL('./', import.meta.url);

writeFileSync(new URL('produtos-dz23.xlsx', dir), buildXlsx([
  ['Nome', 'Código (SKU)', 'Unidade', 'Preço de venda', 'Preço de custo', 'Código de barras (GTIN)', 'NCM', 'CEST', 'Origem', 'Descrição'],
  ['Shampoo Sintético 300 ml', 'SHAMP-300', 'UN', '39,90', '18,50', null, '3305.10.00', null, '0', 'Frasco de teste'],
  ['Pomada Modeladora Sintética', 'POM-01', 'UN', 45.5, 20, null, '33059000', null, 0, null],
  ['Kit com fórmula', 'KIT-F', 'UN', { formula: '1+1', cached: '2' }, null, null, null, null, null, null],
], { sharedStrings: true }));

writeFileSync(new URL('bomba.xlsx', dir), buildXlsx([
  ['Nome', 'Código (SKU)'],
  ['Item', 'SKU-1'],
], { sheetPaddingBytes: 60 * 1024 * 1024 }));
