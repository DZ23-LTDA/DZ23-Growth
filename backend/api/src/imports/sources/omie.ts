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

/**
 * F3-C7: planilha padrão de contas a pagar (Finanças > Contas a Pagar > Importar várias Contas a Pagar
 * (Planilha)). Fonte (ajuda pública, consultada em 03/12/2026):
 * https://ajuda.omie.com.br/pt-BR/articles/6589889. Citados no texto: obrigatórios "Fornecedor" (razão
 * social, nome fantasia, CNPJ ou CPF de quem já está cadastrado), "Categoria" (descrição exata), "Conta
 * Corrente" (nome exato), "Valor da Conta" (valor bruto), "Data de Registro" e "Data de Vencimento";
 * validadores de unicidade: Categoria, "Nota Fiscal", Cliente/Fornecedor, Valor, "Parcela" e Vencimento.
 * A planilha é protegida (não aceita mover nem incluir colunas). A planilha de contas a RECEBER não tem
 * página pública com as colunas: supõe-se o mesmo formato com "Cliente" no lugar de "Fornecedor" (NÃO
 * conferido). Data de pagamento não é citada: o título entra em aberto (a baixa é dada no DZ23). A
 * "Data de Registro" vira a competência; a "Parcela" entra na observação (distingue as parcelas, como no
 * Omie).
 */
const FINANCE_TITLES: SourceLayout = {
  fields: {
    party: ['Fornecedor', 'Cliente', 'Cliente/Fornecedor'],
    category: ['Categoria'],
    account: ['Conta Corrente'],
    amount: ['Valor da Conta'],
    competence: ['Data de Registro'],
    dueDate: ['Data de Vencimento'],
    documentNumber: ['Nota Fiscal', 'Número da Nota Fiscal'],
    installmentLabel: ['Parcela'],
    notes: ['Observação', 'Observações'],
    description: ['Descrição'],
  },
  ignored: ['Código de Integração', 'Departamento', 'Projeto'],
  signature: ['Valor da Conta', 'Conta Corrente', 'Data de Registro'],
  auxiliary: [
    { field: 'installmentLabel', label: 'Parcela (Omie)' },
    { field: 'notes', label: 'Observação (Omie)' },
  ],
};

function transformFinanceTitle(input: SourceRow): { row: SourceRow; errors: RowError[] } {
  const row: SourceRow = { ...input };
  if (cellText(row, 'direction') === undefined && row.party !== undefined) {
    const header = plain(row.party.column);
    if (header === 'fornecedor') row.direction = { value: 'Pagar', column: row.party.column };
    else if (header === 'cliente') row.direction = { value: 'Receber', column: row.party.column };
  }
  const installment = cellText(row, 'installmentLabel');
  if (installment !== undefined) {
    const notes = cellText(row, 'notes');
    row.notes = { value: [notes, `Parcela ${installment}`].filter(Boolean).join(' — '), column: row.notes?.column ?? row.installmentLabel!.column };
  }
  dropAuxiliary(row, ['installmentLabel']);
  return { row, errors: [] };
}

export const omieSource: ImportSourceDefinition = defineSource({
  id: 'omie',
  label: 'Omie',
  documentation: [
    'https://ajuda.omie.com.br/pt-BR/articles/6864272',
    'https://ajuda.omie.com.br/pt-BR/articles/6590176',
    'https://ajuda.omie.com.br/pt-BR/articles/6589889',
  ],
  layouts: { clientes: PARTIES, fornecedores: PARTIES, produtos: PRODUCTS, 'finance-titles': FINANCE_TITLES },
  transform(input, target) {
    if (target === 'finance-titles') return transformFinanceTitle(input);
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
