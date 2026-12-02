import { cellText, defineSource, dropAuxiliary, originCode, plain } from './source.js';

import type { RowError } from '../import.types.js';
import type { ImportSourceDefinition, SourceLayout, SourceRow, SourceTransformResult } from './source.js';

/**
 * F2-E2: Conta Azul — planilha modelo de clientes, fornecedores e produtos.
 *
 * Fonte (ajuda pública, consultada em 01/12/2026):
 *   - clientes: https://ajuda.contaazul.com/hc/pt-br/articles/45670410949901 (como preencher) e
 *     https://ajuda.contaazul.com/hc/pt-br/articles/115007919268 (importar). Citados no texto: "Nome do
 *     cliente" (único obrigatório), "Razão Social", "CNPJ", "CPF", "RG", "Optante pelo SIMPLES",
 *     "Inscrição Estadual", "Indicador de inscrição estadual" (Contribuinte | Não contribuinte |
 *     Contribuinte isento), "Inscrição Suframa", "Inscrição Municipal", "Celular", "Data de nascimento /
 *     Fundação", "Código do cliente", CEP e telefone.
 *   - fornecedores: https://ajuda.contaazul.com/hc/pt-br/articles/115007928328 (mesmo formato).
 *   - produtos: https://ajuda.contaazul.com/hc/pt-br/articles/25210437597965 e
 *     https://ajuda.contaazul.com/hc/pt-br/articles/45670706289677. Citados: "Nome do produto" (único
 *     obrigatório), código, "Unidade", "Origem" (só o número), quantidade (saldo inicial), pesos,
 *     dimensões e dados fiscais.
 * Os demais cabeçalhos (endereço, e-mail, preços) seguem os rótulos da tela da Conta Azul e não
 * foram conferidos com o arquivo modelo (baixá-lo não foi autorizado nesta tarefa): cabeçalho que
 * não bater fica sem campo e a tela pede o mapeamento.
 * PF e PJ ficam no mesmo arquivo: CPF e CNPJ vêm em colunas separadas e viram um documento só.
 * Quantidade/estoque não entra (estoque é da F5).
 */
const PARTY_COMMON: Readonly<Record<string, readonly string[]>> = {
  legalName: ['Razão Social'],
  document: ['CPF'],
  cnpj: ['CNPJ'],
  stateRegistration: ['Inscrição Estadual'],
  ieIndicator: ['Indicador de inscrição estadual', 'Indicador de IE'],
  email: ['E-mail', 'Email'],
  phone: ['Telefone', 'Telefone comercial'],
  mobile: ['Celular'],
  birthDate: ['Data de nascimento / Fundação', 'Data de nascimento/Fundação', 'Data de nascimento', 'Data de fundação'],
  postalCode: ['CEP'],
  street: ['Endereço', 'Logradouro'],
  number: ['Número'],
  complement: ['Complemento'],
  district: ['Bairro'],
  city: ['Cidade', 'Município'],
  state: ['Estado', 'UF'],
  notes: ['Observações', 'Observação'],
};

const PARTY_AUXILIARY = [
  { field: 'legalName', label: 'Razão social (Conta Azul)' },
  { field: 'cnpj', label: 'CNPJ (Conta Azul)' },
  { field: 'ieIndicator', label: 'Indicador de inscrição estadual (Conta Azul)' },
] as const;

const PARTY_IGNORED = ['RG', 'Optante pelo SIMPLES', 'Inscrição Suframa', 'Inscrição Municipal', 'Código do cliente', 'Código do fornecedor', 'Código do cadastro'];
const PARTY_SIGNATURE = ['Nome do cliente', 'Nome do fornecedor', 'Optante pelo SIMPLES', 'Indicador de inscrição estadual', 'Inscrição Suframa', 'Código do cliente', 'Código do fornecedor'];

function partyLayout(nameHeaders: readonly string[]): SourceLayout {
  return {
    fields: { name: nameHeaders, ...PARTY_COMMON },
    ignored: PARTY_IGNORED,
    signature: PARTY_SIGNATURE,
    auxiliary: PARTY_AUXILIARY,
  };
}

const PRODUCTS: SourceLayout = {
  fields: {
    name: ['Nome do produto', 'Nome'],
    sku: ['Código', 'Código do produto', 'Código (SKU)', 'SKU'],
    unit: ['Unidade', 'Unidade de medida'],
    salePrice: ['Valor de venda', 'Preço de venda', 'Preço'],
    costPrice: ['Custo', 'Valor de custo', 'Preço de custo', 'Custo médio'],
    gtin: ['Código de barras', 'EAN', 'GTIN'],
    ncm: ['NCM'],
    cest: ['CEST'],
    origin: ['Origem'],
    description: ['Descrição', 'Observações'],
  },
  ignored: ['Quantidade', 'Estoque', 'Estoque inicial', 'Estoque mínimo', 'Estoque máximo', 'Peso líquido', 'Peso bruto', 'Altura', 'Largura',
    'Comprimento', 'Profundidade', 'Categoria', 'Marca', 'Tipo de produto'],
  signature: ['Nome do produto'],
};

const PARTY_TARGETS = new Set(['clientes', 'fornecedores']);

function transformParty(input: SourceRow): SourceTransformResult {
  const row: SourceRow = { ...input };
  const errors: RowError[] = [];
  const cpf = cellText(row, 'document');
  const cnpj = cellText(row, 'cnpj');
  if (cpf !== undefined && cnpj !== undefined) {
    errors.push({ column: row.document!.column, field: 'document', message: 'preencha só o CPF (pessoa física) ou só o CNPJ (pessoa jurídica), não os dois.' });
  } else if (cnpj !== undefined) {
    row.document = row.cnpj!;
    if (cellText(row, 'kind') === undefined) row.kind = { value: 'Jurídica', column: row.cnpj!.column };
  }

  // "Nome do cliente" é o nome do dia a dia; na pessoa jurídica a razão social vira o nome.
  const legalName = cellText(row, 'legalName');
  if (legalName !== undefined) {
    const display = cellText(row, 'name');
    if (display !== undefined && display !== legalName && cellText(row, 'tradeName') === undefined) row.tradeName = { ...row.name! };
    row.name = row.legalName!;
  }

  // "Contribuinte isento" sem número de IE → ISENTO (precisa da UF, como na tela de pessoas).
  const indicator = cellText(row, 'ieIndicator');
  if (indicator !== undefined && plain(indicator) === 'contribuinte isento' && cellText(row, 'stateRegistration') === undefined) {
    row.stateRegistration = { value: 'ISENTO', column: row.ieIndicator!.column };
  }
  dropAuxiliary(row, ['cnpj', 'legalName', 'ieIndicator']);
  return { row, errors };
}

export const contaAzulSource: ImportSourceDefinition = defineSource({
  id: 'conta_azul',
  label: 'Conta Azul',
  documentation: [
    'https://ajuda.contaazul.com/hc/pt-br/articles/45670410949901',
    'https://ajuda.contaazul.com/hc/pt-br/articles/115007919268',
    'https://ajuda.contaazul.com/hc/pt-br/articles/115007928328',
    'https://ajuda.contaazul.com/hc/pt-br/articles/25210437597965',
    'https://ajuda.contaazul.com/hc/pt-br/articles/45670706289677',
  ],
  layouts: {
    clientes: partyLayout(['Nome do cliente', 'Nome do fornecedor', 'Nome']),
    fornecedores: partyLayout(['Nome do fornecedor', 'Nome do cliente', 'Nome']),
    produtos: PRODUCTS,
  },
  transform(input, target) {
    if (PARTY_TARGETS.has(target)) return transformParty(input);
    const row: SourceRow = { ...input };
    originCode(row);
    return { row, errors: [] };
  },
});
