import { cellText, defineSource, dropAuxiliary, originCode, plain } from './source.js';

import type { RowError } from '../import.types.js';
import type { ImportSourceDefinition, SourceLayout, SourceRow } from './source.js';

/**
 * F2-E2: Tiny (hoje ERP da Olist) — planilha de produtos.
 *
 * Fonte (ajuda pública, consultada em 01/12/2026):
 *   - produtos: https://ajuda.olist.com/produtos/importar-planilha-de-produtos. Citados no texto:
 *     "ID", "Descrição", "Unidade" (sigla da medida tributária), "NCM", a tabela de "Origem" (0 a 8),
 *     colunas de imagem (1 a 6) e de imagem externa (7 a 10), "Categoria" e "Tipo de Produto" (marca
 *     variação e kit; o cabeçalho não pode mudar de nome nem de ordem).
 *   - contatos: https://ajuda.olist.com/cadastro-de-contatos/clientes-e-fornecedores só diz que "a
 *     planilha deve seguir o layout do ERP" e não lista as colunas → BLOCKED: o Tiny NÃO entra como
 *     origem de clientes/fornecedores (a planilha DZ23 e o mapeamento manual continuam valendo).
 *   - F3-C7, contas a pagar e a receber: a ajuda pública (https://ajuda.olist.com/gestao-financeira/contas-a-receber
 *     e a busca por "importar contas a receber planilha", consultadas em 03/12/2026) não traz a planilha de
 *     importação nem as colunas da exportação → BLOCKED: o Tiny NÃO entra como origem de títulos (o modelo
 *     DZ23 e o mapeamento manual continuam valendo).
 * Os demais cabeçalhos de produtos (código, preços, GTIN) seguem os rótulos da tela do Tiny e não
 * foram conferidos com o arquivo modelo (baixá-lo não foi autorizado nesta tarefa).
 * Variação e kit não entram por planilha no DZ23 (regra da E1): a linha é recusada com orientação.
 */
const PRODUCTS: SourceLayout = {
  fields: {
    sku: ['Código (SKU)', 'Código', 'SKU'],
    name: ['Descrição', 'Nome'],
    unit: ['Unidade'],
    ncm: ['NCM', 'Classificação fiscal'],
    origin: ['Origem'],
    salePrice: ['Preço', 'Preço de venda'],
    costPrice: ['Preço de custo'],
    gtin: ['GTIN/EAN', 'GTIN', 'EAN'],
    cest: ['CEST'],
    description: ['Descrição complementar'],
    productKind: ['Tipo de Produto', 'Tipo do produto'],
  },
  ignored: ['ID', 'Categoria', 'Marca', 'Estoque', 'Estoque mínimo', 'Estoque máximo', 'Situação', 'Peso líquido', 'Peso bruto',
    'Preço promocional', 'Código pai', 'Variações', 'Grade', 'Localização', 'Fornecedor', 'Observações'],
  ignoredPatterns: [/^imagem( externa)? \d{1,2}$/u, /^url imagem \d{1,2}$/u],
  signature: ['Tipo de Produto', 'Preço promocional', 'Imagem 1', 'Imagem externa 7'],
  auxiliary: [{ field: 'productKind', label: 'Tipo de produto (Tiny)' }],
};

/** Variação ("V", "Variação") ou kit ("K", "Kit"); simples ("S") e vazio passam. */
function isVariationOrKit(value: string): boolean {
  return /^(v|k|variacao|variacoes|kit|com variacao|com variacoes)$/u.test(plain(value));
}

export const tinySource: ImportSourceDefinition = defineSource({
  id: 'tiny',
  label: 'Tiny (Olist)',
  documentation: ['https://ajuda.olist.com/produtos/importar-planilha-de-produtos'],
  layouts: { produtos: PRODUCTS },
  transform(input) {
    const row: SourceRow = { ...input };
    const errors: RowError[] = [];
    originCode(row);
    const kind = cellText(row, 'productKind');
    if (kind !== undefined && isVariationOrKit(kind)) {
      errors.push({
        column: row.productKind!.column,
        field: 'productKind',
        message: 'variação e kit não entram por planilha. Importe o item simples e cadastre a variação ou o kit na tela do item.',
      });
    }
    dropAuxiliary(row, ['productKind']);
    return { row, errors };
  },
});
