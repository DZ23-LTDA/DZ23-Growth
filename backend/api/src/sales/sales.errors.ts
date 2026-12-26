export type SalesErrorCode =
  | 'SALES_INVALID'
  | 'SALES_DATE_INVALID'
  | 'SALES_ITEMS_REQUIRED'
  | 'SALES_TOO_MANY_ITEMS'
  | 'SALES_QUANTITY_INVALID'
  | 'SALES_AMOUNT_INVALID'
  | 'SALES_LINE_NEGATIVE'
  | 'SALES_DISCOUNT_INVALID'
  | 'SALES_INSTALLMENTS_INVALID'
  | 'SALES_INSTALLMENTS_MISMATCH'
  | 'SALES_TRANSITION_INVALID'
  | 'SALE_LOCKED'
  | 'SALES_DOCUMENT_NOT_FOUND'
  | 'SALES_ID_DUPLICATE'
  | 'SALES_NUMBER_DUPLICATE'
  | 'SALES_SOURCE_ALREADY_CONVERTED'
  | 'SALES_SOURCE_NOT_FOUND'
  | 'SALES_PARTY_NOT_FOUND'
  | 'SALES_ITEM_NOT_FOUND'
  | 'SALES_SALESPERSON_NOT_FOUND'
  | 'SALES_PRICE_LIST_NOT_FOUND'
  | 'SALES_TOTALS_MISMATCH'
  | 'SALES_SETTINGS_INVALID'
  // F5-E4: a OS já tem uma venda viva.
  | 'SALES_SERVICE_ORDER_ALREADY_BILLED';

const messages: Record<SalesErrorCode, string> = {
  SALES_INVALID: 'Documento de venda inválido: confira cliente, número, estado, origem e o tamanho dos textos.',
  SALES_DATE_INVALID: 'Data inválida. Use AAAA-MM-DD com um dia que exista; a validade não pode vir antes da emissão.',
  SALES_ITEMS_REQUIRED: 'Inclua pelo menos um item no documento.',
  SALES_TOO_MANY_ITEMS: 'O documento aceita até 1.000 itens. Divida em mais de um documento.',
  SALES_QUANTITY_INVALID: 'Quantidade inválida: use um número maior que zero com até 4 casas decimais.',
  SALES_AMOUNT_INVALID: 'Valor inválido: use centavos inteiros, sem valor negativo.',
  SALES_LINE_NEGATIVE: 'O desconto da linha é maior que quantidade × preço. Diminua o desconto da linha.',
  SALES_DISCOUNT_INVALID: 'O desconto não pode passar do valor dos itens (nem de 100 %). Diminua o desconto.',
  SALES_INSTALLMENTS_INVALID: 'Parcelas inválidas: numere de 1 em diante, sem repetir, com valor não negativo e forma de pagamento da lista (até 120).',
  SALES_INSTALLMENTS_MISMATCH: 'A soma das parcelas não bate com o total do documento. Ajuste os valores das parcelas.',
  SALES_TRANSITION_INVALID: 'Essa mudança de situação não é permitida para este documento. Atualize a tela e veja as ações disponíveis.',
  SALE_LOCKED: 'Este documento não pode mais ser alterado (na venda confirmada, só as observações). Cancele e faça outro, se precisar.',
  SALES_DOCUMENT_NOT_FOUND: 'Documento de venda não encontrado. Atualize a lista e tente de novo.',
  SALES_ID_DUPLICATE: 'Já existe um documento com esse identificador. Gere outro.',
  SALES_NUMBER_DUPLICATE: 'Esse número já foi usado neste tipo de documento. Tente salvar de novo para pegar o próximo número.',
  SALES_SOURCE_ALREADY_CONVERTED: 'Esse documento já foi convertido. Abra o documento gerado em vez de converter de novo.',
  SALES_SOURCE_NOT_FOUND: 'O documento de origem não existe nesta empresa. Atualize a tela e tente de novo.',
  SALES_PARTY_NOT_FOUND: 'Cliente não encontrado nesta empresa. Escolha um cliente da lista.',
  SALES_ITEM_NOT_FOUND: 'Produto, serviço ou variação não encontrado nesta empresa. Escolha um item do catálogo.',
  SALES_SALESPERSON_NOT_FOUND: 'Vendedor não encontrado nesta empresa. Escolha um vendedor da lista.',
  SALES_PRICE_LIST_NOT_FOUND: 'Tabela de preço não encontrada nesta empresa. Escolha uma tabela da lista.',
  SALES_TOTALS_MISMATCH: 'Os valores do documento não fecham (itens, desconto, frete e parcelas). Revise e salve de novo.',
  SALES_SERVICE_ORDER_ALREADY_BILLED: 'Esta ordem de serviço já foi faturada: abra a venda dela em vez de faturar de novo.',
  SALES_SETTINGS_INVALID: 'Configuração de venda inválida: desconto máximo de 0 % a 100 %, validade de 1 a 3.650 dias, de 1 a 120 parcelas, intervalo de 0 a 365 dias e rodapé de até 2.000 caracteres.',
};

/** Erro de domínio das vendas: `{ code, message }` com próxima ação, para a rota (C4) responder 404/409/422. */
export class SalesError extends Error {
  constructor(readonly code: SalesErrorCode, readonly details: Record<string, unknown> = {}, values?: string) {
    super(values ? `${messages[code]} ${values}` : messages[code]);
    this.name = 'SalesError';
  }
}
