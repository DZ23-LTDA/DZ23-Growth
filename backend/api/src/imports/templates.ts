import type { ColumnMapEntry, ImportTarget } from './import.types.js';

/**
 * F2-E1: modelo DZ23 de cada destino (colunas, rótulo, apelidos aceitos) e o mapeamento automático
 * das colunas da planilha. O rótulo é o cabeçalho do modelo para baixar; os apelidos cobrem o que
 * as planilhas costumam trazer ("CPF", "Razão social", "EAN"...). Comparação sem acento, sem
 * caixa e sem pontuação.
 */
export interface TemplateColumn {
  field: string;
  label: string;
  aliases: readonly string[];
  required?: boolean;
  /** Destinos em que a coluna existe (padrão: todos do grupo). */
  only?: readonly ImportTarget[];
}

const PARTY_COLUMNS: readonly TemplateColumn[] = [
  { field: 'name', label: 'Nome', aliases: ['razao social', 'nome razao social', 'nome completo', 'cliente', 'fornecedor', 'nome do cliente', 'nome do fornecedor'], required: true },
  { field: 'kind', label: 'Tipo de pessoa', aliases: ['tipo', 'tipo pessoa', 'pessoa', 'fisica juridica'] },
  { field: 'document', label: 'CPF/CNPJ', aliases: ['cpf', 'cnpj', 'cpf cnpj', 'cnpj cpf', 'documento', 'cpf ou cnpj'] },
  { field: 'tradeName', label: 'Nome fantasia', aliases: ['fantasia', 'apelido comercial'] },
  { field: 'stateRegistration', label: 'Inscrição estadual', aliases: ['ie', 'insc estadual', 'inscricao'] },
  { field: 'email', label: 'E-mail', aliases: ['email', 'e mail', 'correio eletronico'] },
  { field: 'phone', label: 'Telefone', aliases: ['fone', 'telefone fixo', 'tel'] },
  { field: 'mobile', label: 'Celular', aliases: ['whatsapp', 'telefone celular', 'cel'] },
  { field: 'birthDate', label: 'Data de nascimento', aliases: ['nascimento', 'aniversario', 'data nascimento'] },
  { field: 'postalCode', label: 'CEP', aliases: ['codigo postal'] },
  { field: 'street', label: 'Endereço', aliases: ['logradouro', 'rua', 'endereco'] },
  { field: 'number', label: 'Número', aliases: ['numero', 'no', 'n', 'nro'] },
  { field: 'complement', label: 'Complemento', aliases: [] },
  { field: 'district', label: 'Bairro', aliases: [] },
  { field: 'city', label: 'Cidade', aliases: ['municipio'] },
  { field: 'state', label: 'UF', aliases: ['estado'] },
  { field: 'notes', label: 'Observações', aliases: ['observacao', 'obs', 'anotacoes'] },
  { field: 'tags', label: 'Etiquetas', aliases: ['tags', 'marcadores'] },
  { field: 'creditLimit', label: 'Limite de crédito', aliases: ['limite', 'limite credito'] },
  { field: 'paymentTermsDays', label: 'Prazo de pagamento (dias)', aliases: ['prazo', 'prazo de pagamento', 'prazo pagamento'] },
];

const ITEM_COLUMNS: readonly TemplateColumn[] = [
  { field: 'name', label: 'Nome', aliases: ['produto', 'servico', 'nome do produto', 'nome do servico', 'descricao do produto'], required: true },
  { field: 'sku', label: 'Código (SKU)', aliases: ['codigo', 'sku', 'cod', 'referencia', 'codigo do produto', 'codigo interno'], required: true },
  { field: 'unit', label: 'Unidade', aliases: ['un', 'und', 'unid', 'unidade de medida'] },
  { field: 'salePrice', label: 'Preço de venda', aliases: ['preco', 'valor', 'valor de venda', 'preco venda', 'valor unitario'] },
  { field: 'costPrice', label: 'Preço de custo', aliases: ['custo', 'valor de custo', 'preco custo'] },
  { field: 'gtin', label: 'Código de barras (GTIN)', aliases: ['gtin', 'ean', 'codigo de barras', 'gtin ean'], only: ['produtos'] },
  { field: 'ncm', label: 'NCM', aliases: [], only: ['produtos'] },
  { field: 'cest', label: 'CEST', aliases: [], only: ['produtos'] },
  { field: 'origin', label: 'Origem', aliases: ['origem da mercadoria'], only: ['produtos'] },
  { field: 'serviceCodeLc116', label: 'Código do serviço (LC 116)', aliases: ['codigo do servico', 'lc 116', 'lc116', 'item lc 116', 'item da lista de servicos'], only: ['servicos'] },
  { field: 'nbs', label: 'NBS', aliases: [], only: ['servicos'] },
  { field: 'description', label: 'Descrição', aliases: ['descricao', 'observacoes', 'detalhes'] },
];

/**
 * F3-C7: contas a pagar e a receber de outro ERP — uma linha por parcela (como a Conta Azul e o Bling
 * pedem). A pessoa é o nome ou o CPF/CNPJ de quem já está cadastrado; categoria, centro de custo e conta
 * pelo nome do cadastro do financeiro. Com valor pago e data, a linha entra com a baixa.
 */
const FINANCE_TITLE_COLUMNS: readonly TemplateColumn[] = [
  { field: 'direction', label: 'Direção', aliases: ['direcao', 'tipo', 'tipo de conta', 'receber pagar', 'natureza', 'entrada saida'] },
  { field: 'party', label: 'Pessoa', aliases: ['cliente', 'fornecedor', 'cliente fornecedor', 'cpf cnpj', 'cnpj cpf', 'favorecido', 'nome'] },
  { field: 'description', label: 'Descrição', aliases: ['descricao', 'historico', 'titulo'] },
  { field: 'category', label: 'Categoria', aliases: ['categoria financeira', 'plano de contas'], required: true },
  { field: 'costCenter', label: 'Centro de custo', aliases: ['centro de custos', 'centro custo'] },
  { field: 'competence', label: 'Competência', aliases: ['competencia', 'data de competencia', 'mes de competencia'] },
  { field: 'dueDate', label: 'Vencimento', aliases: ['data de vencimento', 'vencimento', 'data vencimento'], required: true },
  { field: 'amount', label: 'Valor', aliases: ['valor', 'valor do documento', 'valor da parcela', 'valor original'], required: true },
  { field: 'paidAmount', label: 'Valor pago', aliases: ['valor recebido', 'valor pago recebido', 'valor baixado'] },
  { field: 'paidOn', label: 'Data do pagamento', aliases: ['data de pagamento', 'data do recebimento', 'data de liquidacao', 'data da baixa', 'pagamento'] },
  { field: 'account', label: 'Conta', aliases: ['conta bancaria', 'conta corrente', 'conta financeira', 'banco', 'portador'] },
  { field: 'paymentMethod', label: 'Forma de pagamento', aliases: ['forma de recebimento', 'meio de pagamento', 'forma pagamento'] },
  { field: 'documentNumber', label: 'Documento', aliases: ['numero do documento', 'no documento', 'nota fiscal', 'documento'] },
];

/** F3-C7: saldo inicial de cada conta na data de corte (a conta precisa estar sem movimento). */
const BANK_BALANCE_COLUMNS: readonly TemplateColumn[] = [
  { field: 'account', label: 'Conta', aliases: ['conta bancaria', 'conta corrente', 'conta financeira', 'banco', 'nome da conta'], required: true },
  { field: 'date', label: 'Data', aliases: ['data do saldo', 'data de abertura', 'data de corte', 'abertura'], required: true },
  { field: 'balance', label: 'Saldo', aliases: ['saldo inicial', 'saldo de abertura', 'valor'], required: true },
];

export function templateColumns(target: ImportTarget): TemplateColumn[] {
  if (target === 'finance-titles') return [...FINANCE_TITLE_COLUMNS];
  if (target === 'bank-opening-balances') return [...BANK_BALANCE_COLUMNS];
  const group = target === 'clientes' || target === 'fornecedores' ? PARTY_COLUMNS : ITEM_COLUMNS;
  return group.filter((column) => !column.only || column.only.includes(target));
}

export function fieldLabel(target: ImportTarget, field: string): string {
  return templateColumns(target).find((column) => column.field === field)?.label ?? field;
}

/** "Inscrição Estadual:" → "inscricao estadual". */
export function normalizeHeader(value: string): string {
  return value
    .normalize('NFD')
    .replace(/[̀-ͯ]/gu, '')
    .toLowerCase()
    .replace(/[º°ª]/gu, 'o')
    .replace(/[^a-z0-9]+/gu, ' ')
    .trim();
}

/** Uma coluna para cada campo: a primeira que bater (rótulo antes de apelido). */
export function autoColumnMap(target: ImportTarget, header: readonly string[]): ColumnMapEntry[] {
  const columns = templateColumns(target);
  const used = new Set<string>();
  const byLabel = new Map(columns.map((column) => [normalizeHeader(column.label), column.field]));
  const byAlias = new Map<string, string>();
  for (const column of columns) for (const alias of column.aliases) byAlias.set(normalizeHeader(alias), column.field);
  return header.map((text, column) => {
    const key = normalizeHeader(text);
    const candidate = key === '' ? undefined : byLabel.get(key) ?? byAlias.get(key);
    const field = candidate !== undefined && !used.has(candidate) ? candidate : null;
    if (field) used.add(field);
    return { column, header: text, field };
  });
}

/** Marca de ordem de bytes: o Excel só abre o CSV em UTF-8 (acentos certos) com ela no começo. */
export const UTF8_BOM = String.fromCharCode(0xfeff);

/** Modelo para baixar: cabeçalho DZ23 em CSV com `;` (Excel brasileiro), UTF-8 com BOM. */
export function templateCsv(target: ImportTarget): string {
  return `${UTF8_BOM}${templateColumns(target).map((column) => column.label).join(';')}\r\n`;
}
