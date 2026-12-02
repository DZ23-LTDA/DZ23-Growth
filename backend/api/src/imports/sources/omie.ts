import { cellText, defineSource, dropAuxiliary, originCode, plain } from './source.js';

import type { RowError } from '../import.types.js';
import type { ImportSourceDefinition, SourceLayout, SourceRow } from './source.js';

/**
 * F2-E2: Omie — planilha modelo de clientes e fornecedores e de produtos.
 *
 * Fonte (ajuda pública, consultada em 01/12/2026):
 *   - clientes e fornecedores: https://ajuda.omie.com.br/pt-BR/articles/6864272. Citados no texto:
 *     "Nome/Razão Social" (obrigatório) e "CNPJ/CPF" (pode ser obrigatório, conforme a configuração);
 *     o modelo é protegido e não aceita mover nem acrescentar colunas.
 *   - produtos: https://ajuda.omie.com.br/pt-BR/articles/6590176. Citados: "Código do Produto",
 *     "Descrição do Produto", "Código NCM", "Unidade", "Local de Estoque", "Tipo do Produto (Bloco K)".
 * Os demais cabeçalhos seguem os rótulos da tela do Omie e não foram conferidos com o arquivo modelo
 * (baixá-lo não foi autorizado nesta tarefa). O modelo pode trazer linhas de título acima do
 * cabeçalho: a importação procura o cabeçalho nas 5 primeiras linhas.
 */
const PARTIES: SourceLayout = {
  fields: {
    name: ['Razão Social', 'Nome/Razão Social', 'Nome / Razão Social', 'Nome'],
    tradeName: ['Nome Fantasia'],
    document: ['CNPJ/CPF', 'CNPJ / CPF', 'CPF/CNPJ'],
    personFlag: ['Pessoa Física'],
    stateRegistration: ['Inscrição Estadual'],
    email: ['E-mail'],
    phone: ['Telefone', 'Telefone 1'],
    mobile: ['Celular', 'Telefone 2'],
    postalCode: ['CEP'],
    street: ['Endereço'],
    number: ['Número', 'Endereço Número'],
    complement: ['Complemento'],
    district: ['Bairro'],
    city: ['Cidade'],
    state: ['Estado', 'UF'],
    notes: ['Observação', 'Observações'],
  },
  ignored: ['Código de Integração', 'Código', 'Inscrição Municipal', 'Inscrição SUFRAMA', 'Optante Simples Nacional', 'Contato', 'Fax',
    'Homepage', 'Características', 'Tags', 'Bloquear Faturamento', 'Inativo', 'Código do País', 'País'],
  signature: ['Código de Integração', 'Nome/Razão Social', 'Nome / Razão Social', 'Pessoa Física', 'Optante Simples Nacional', 'Bloquear Faturamento'],
  auxiliary: [{ field: 'personFlag', label: 'Pessoa física? S/N (Omie)' }],
};

const PRODUCTS: SourceLayout = {
  fields: {
    sku: ['Código do Produto', 'Código'],
    name: ['Descrição do Produto', 'Descrição'],
    ncm: ['Código NCM', 'NCM'],
    unit: ['Unidade'],
    salePrice: ['Valor Unitário', 'Preço de Venda', 'Valor de Venda'],
    costPrice: ['Custo', 'Preço de Custo'],
    gtin: ['Código EAN (GTIN)', 'EAN', 'GTIN'],
    cest: ['CEST', 'Código CEST'],
    origin: ['Origem da Mercadoria', 'Origem'],
    description: ['Descrição Detalhada', 'Observações'],
  },
  ignored: ['Código de Integração', 'Local de Estoque', 'Tipo do Produto (Bloco K)', 'Família de Produto', 'Estoque Mínimo', 'Estoque Inicial',
    'Peso Líquido', 'Peso Bruto', 'Altura', 'Largura', 'Profundidade', 'Marca', 'Modelo', 'Características'],
  signature: ['Código do Produto', 'Descrição do Produto', 'Código NCM', 'Local de Estoque', 'Tipo do Produto (Bloco K)', 'Código de Integração'],
};

export const omieSource: ImportSourceDefinition = defineSource({
  id: 'omie',
  label: 'Omie',
  documentation: [
    'https://ajuda.omie.com.br/pt-BR/articles/6864272',
    'https://ajuda.omie.com.br/pt-BR/articles/6590176',
  ],
  layouts: { clientes: PARTIES, fornecedores: PARTIES, produtos: PRODUCTS },
  transform(input, target) {
    const row: SourceRow = { ...input };
    const errors: RowError[] = [];
    if (target === 'produtos') {
      originCode(row);
      return { row, errors };
    }
    // "Pessoa Física": S/Sim → física; N/Não → jurídica (só quando não veio tipo de outra coluna).
    const flag = cellText(row, 'personFlag');
    if (flag !== undefined && cellText(row, 'kind') === undefined) {
      const value = plain(flag);
      if (value === 's' || value === 'sim') row.kind = { value: 'Física', column: row.personFlag!.column };
      else if (value === 'n' || value === 'nao') row.kind = { value: 'Jurídica', column: row.personFlag!.column };
      else errors.push({ column: row.personFlag!.column, field: 'personFlag', message: `use S ou N ("${flag}" não vale).` });
    }
    dropAuxiliary(row, ['personFlag']);
    return { row, errors };
  },
});
