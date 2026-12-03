import { cellText, defineSource, dropAuxiliary, originCode, plain } from './source.js';

import type { RowError } from '../import.types.js';
import type { ImportSourceDefinition, SourceLayout, SourceRow, SourceTransformResult } from './source.js';

/**
 * F2-E2: Bling — planilha de contatos (clientes, fornecedores, transportadoras) e de produtos, a
 * mesma da exportação e da "Tabela Modelo".
 *
 * Fonte (ajuda pública, consultada em 01/12/2026):
 *   - contatos: https://ajuda.bling.com.br/hc/pt-br/articles/360036778093 e
 *     https://ajuda.bling.com.br/hc/pt-br/articles/12102632812183. Citados no texto: "Nome" do
 *     contato, "Tipo de pessoa" (Pessoa Física, Pessoa Jurídica ou Estrangeiro) e "Situação" (Ativo,
 *     Inativo ou Excluído); obrigatórios: nome e tipo de pessoa.
 *   - produtos: https://ajuda.bling.com.br/hc/pt-br/articles/360062630653 e
 *     https://ajuda.bling.com.br/hc/pt-br/articles/10807860569495. Citados: SKU (o "Código", até 60
 *     caracteres), "Preço", "Preço de custo", saldo de estoque, fornecedor, tags, grupo e categoria.
 * Os demais cabeçalhos seguem os rótulos da exportação do Bling e não foram conferidos com o arquivo
 * modelo (baixá-lo não foi autorizado nesta tarefa). No Bling, a "Descrição" do produto é o NOME.
 * A coluna "IE / RG" guarda a IE da pessoa jurídica ou o RG da física: na física ela não é usada.
 * Estoque e situação não entram (estoque é da F5; contato inativo entra como ativo — confira).
 */
const CONTACTS: SourceLayout = {
  fields: {
    name: ['Nome'],
    tradeName: ['Fantasia', 'Nome fantasia'],
    kind: ['Tipo pessoa', 'Tipo de pessoa'],
    document: ['CNPJ / CPF', 'CNPJ/CPF', 'CPF/CNPJ'],
    stateRegistration: ['IE / RG', 'IE/RG', 'Inscrição Estadual'],
    street: ['Endereço'],
    number: ['Número'],
    complement: ['Complemento'],
    district: ['Bairro'],
    postalCode: ['CEP'],
    city: ['Cidade', 'Município'],
    state: ['UF', 'Estado'],
    phone: ['Fone', 'Telefone'],
    mobile: ['Celular'],
    email: ['E-mail'],
    notes: ['Observações'],
    birthDate: ['Data nascimento', 'Data de nascimento'],
    creditLimit: ['Limite de crédito'],
  },
  ignored: ['ID', 'Código', 'Situação', 'Fax', 'Web Site', 'Site', 'Contatos', 'Vendedor', 'Tipo contato', 'Tipos de contato', 'Cliente desde',
    'IE isento', 'Contribuinte', 'Inscrição municipal', 'Estado civil', 'Profissão', 'Sexo', 'Naturalidade', 'Nome pai', 'Nome mãe',
    'Condição de pagamento', 'E-mail para envio NFe', 'Código de regime tributário'],
  signature: ['IE / RG', 'IE/RG', 'Tipo pessoa', 'Fantasia', 'Web Site', 'CNPJ / CPF', 'IE isento'],
};

const PRODUCTS: SourceLayout = {
  fields: {
    sku: ['Código', 'SKU'],
    name: ['Descrição', 'Nome'],
    unit: ['Unidade'],
    ncm: ['NCM', 'Classificação fiscal'],
    origin: ['Origem'],
    salePrice: ['Preço', 'Preço de venda'],
    costPrice: ['Preço de custo', 'Preço Custo'],
    gtin: ['GTIN/EAN', 'GTIN', 'EAN'],
    cest: ['CEST'],
    description: ['Descrição complementar'],
  },
  ignored: ['ID', 'Situação', 'Estoque', 'Estoque mínimo', 'Estoque máximo', 'Fornecedor', 'Cód no fornecedor', 'Código no fornecedor',
    'Localização', 'Peso líquido (Kg)', 'Peso bruto (Kg)', 'Largura do produto', 'Altura do Produto', 'Profundidade do produto', 'Data Validade',
    'Itens p/ caixa', 'Marca', 'Grupo de produtos', 'Tags', 'Grupo de Tags/Tags', 'Categoria do produto', 'Unidade de medida', 'Valor IPI fixo',
    'Observações', 'Descrição Curta', 'URL imagens externas', 'Link Externo', 'Meses Garantia no Fornecedor', 'Clonar dados do pai',
    'Condição do produto', 'Frete Grátis', 'Número FCI', 'Vídeo', 'Departamento', 'Preço de compra', 'GTIN/EAN da embalagem',
    'Produto Variação', 'Tipo Produção', 'Classe de enquadramento do IPI', 'Código da lista de serviços', 'Tipo do item', 'Código Pai',
    'Código Integração', 'Descrição do Produto no Fornecedor'],
  signature: ['GTIN/EAN', 'Cód no fornecedor', 'Peso líquido (Kg)', 'Peso bruto (Kg)', 'Valor IPI fixo', 'Descrição Curta', 'Descrição complementar',
    'Itens p/ caixa', 'Clonar dados do pai'],
};

/**
 * F3-C7: planilha modelo "modelo-contas-receber-pagar" (Todas as configurações > Importações de Dados >
 * Importar Contas a Receber/Pagar). Fonte (ajuda pública, consultada em 03/12/2026):
 * https://ajuda.bling.com.br/hc/pt-br/articles/4410469923095. Citados no texto: "ID" (em branco),
 * "Cliente", "Data de Emissão", "Data de Vencimento" (obrigatória), "Data de Liquidação", "Valor do
 * Documento" (obrigatório), "Valor Pago" (o que já foi pago; metade paga = só o recebido), "Situação"
 * (aberto, pago, parcial, devolvido ou cancelada), "Nº Documento", "Nº no Banco", "Categoria",
 * "Histórico", "Portador" (a conta de destino do valor), "Vencimento Original", "Forma de pagamento",
 * "Competência" e "CNPJ" (desempata clientes com o mesmo nome). Receber e pagar vão em planilhas
 * separadas; a ajuda só cita a coluna "Cliente" (contas a receber): a coluna "Fornecedor" das contas a
 * pagar NÃO foi conferida no arquivo modelo (não baixado) — "Cliente" vira a receber e "Fornecedor" a
 * pagar; sem nenhuma das duas, a pessoa escolhe a direção no mapeamento. Linha devolvida ou cancelada
 * não entra (erro na Situação). O "Histórico" vira a descrição; sem ele, "Documento nº".
 */
const FINANCE_TITLES: SourceLayout = {
  fields: {
    party: ['Cliente', 'Fornecedor'],
    partyDocument: ['CNPJ', 'CNPJ/CPF', 'CPF/CNPJ'],
    issueDate: ['Data de Emissão'],
    dueDate: ['Data de Vencimento'],
    paidOn: ['Data de Liquidação'],
    amount: ['Valor do Documento'],
    paidAmount: ['Valor Pago'],
    status: ['Situação'],
    documentNumber: ['Nº Documento', 'Número do documento'],
    category: ['Categoria'],
    description: ['Histórico'],
    account: ['Portador'],
    paymentMethod: ['Forma de pagamento'],
    competence: ['Competência'],
  },
  ignored: ['ID', 'Nº no Banco', 'Vencimento Original'],
  signature: ['Valor do Documento', 'Data de Liquidação', 'Nº no Banco', 'Vencimento Original', 'Portador'],
  auxiliary: [
    { field: 'partyDocument', label: 'CNPJ da pessoa (Bling)' },
    { field: 'issueDate', label: 'Data de emissão (Bling)' },
    { field: 'status', label: 'Situação (Bling)' },
  ],
};

function transformFinanceTitle(input: SourceRow): SourceTransformResult {
  const row: SourceRow = { ...input };
  const errors: RowError[] = [];
  // Direção pela coluna da pessoa: "Cliente" = a receber, "Fornecedor" = a pagar.
  if (cellText(row, 'direction') === undefined && row.party !== undefined) {
    const header = plain(row.party.column);
    if (header === 'cliente') row.direction = { value: 'Receber', column: row.party.column };
    else if (header === 'fornecedor') row.direction = { value: 'Pagar', column: row.party.column };
  }
  const status = cellText(row, 'status');
  if (status !== undefined) {
    const value = plain(status);
    if (value === 'cancelada' || value === 'cancelado' || value === 'devolvido' || value === 'devolvida') {
      errors.push({ column: row.status!.column, field: 'status', message: `conta ${value} no Bling não é importada. Tire a linha da planilha.` });
    } else if ((value === 'pago' || value === 'parcial') && cellText(row, 'paidOn') === undefined) {
      errors.push({ column: row.status!.column, field: 'paidOn', message: `conta ${value} sem Data de Liquidação: informe a data do pagamento.` });
    } else if (value === 'aberto') {
      delete row.paidOn;
      delete row.paidAmount;
    }
  }
  if (cellText(row, 'competence') === undefined && row.issueDate !== undefined) row.competence = { ...row.issueDate };
  if (cellText(row, 'description') === undefined && cellText(row, 'documentNumber') === undefined && row.party !== undefined) {
    row.description = { value: `Conta de ${row.party.value.trim()}`, column: row.party.column };
  }
  dropAuxiliary(row, ['status', 'issueDate']);
  return { row, errors };
}

/** Pessoa física pelo tipo ("F", "Física", "Pessoa Física") ou, sem tipo, pelo documento de 11 dígitos. */
function isPerson(row: SourceRow): boolean {
  const kind = cellText(row, 'kind');
  if (kind !== undefined) return /^(f|fisica|pessoa fisica)$/u.test(plain(kind));
  return (cellText(row, 'document') ?? '').replace(/\D/gu, '').length === 11;
}

export const blingSource: ImportSourceDefinition = defineSource({
  id: 'bling',
  label: 'Bling',
  documentation: [
    'https://ajuda.bling.com.br/hc/pt-br/articles/360036778093',
    'https://ajuda.bling.com.br/hc/pt-br/articles/12102632812183',
    'https://ajuda.bling.com.br/hc/pt-br/articles/360062630653',
    'https://ajuda.bling.com.br/hc/pt-br/articles/10807860569495',
    'https://ajuda.bling.com.br/hc/pt-br/articles/4410469923095',
  ],
  layouts: { clientes: CONTACTS, fornecedores: CONTACTS, produtos: PRODUCTS, 'finance-titles': FINANCE_TITLES },
  transform(input, target) {
    if (target === 'finance-titles') return transformFinanceTitle(input);
    const row: SourceRow = { ...input };
    if (target === 'produtos') {
      originCode(row);
    } else if (row.stateRegistration !== undefined && isPerson(row)) {
      // Na pessoa física a coluna "IE / RG" traz o RG, que o DZ23 não guarda.
      delete row.stateRegistration;
    }
    return { row, errors: [] };
  },
});
