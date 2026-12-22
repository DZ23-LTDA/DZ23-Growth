/**
 * F5-C3: erros da entrada por XML — `{ code, message }` estáveis, mensagem em português com a próxima ação. O
 * `errorHandler` usa `statusCode`, `code`, `message` e `details`. (Os erros do recebimento — depósito, pedido, lote,
 * divergência — continuam com os códigos da C2, `PURCHASE_RECEIPT_*`/`PURCHASE_DIVERGENCE_NOT_ACCEPTED`.)
 */
export type PurchaseXmlErrorCode =
  | 'PURCHASE_XML_DOCUMENT_NOT_FOUND'
  | 'PURCHASE_XML_REQUEST_INVALID'
  | 'PURCHASE_XML_HOMOLOGATION'
  | 'PURCHASE_XML_NOT_ENTERABLE'
  | 'PURCHASE_XML_ALREADY_ENTERED'
  | 'PURCHASE_XML_UNAVAILABLE'
  | 'PURCHASE_XML_INVALID'
  | 'PURCHASE_XML_SUPPLIER_MISMATCH'
  | 'PURCHASE_XML_SUPPLIER_NOT_FOUND'
  | 'PURCHASE_XML_ITEM_UNMATCHED'
  | 'PURCHASE_XML_CHOICE_INVALID'
  | 'PURCHASE_XML_PREVIEW_STALE'
  | 'PURCHASE_XML_IDEMPOTENCY_CONFLICT'
  | 'PURCHASE_XML_CONCURRENT_UPDATE'
  | 'PURCHASE_XML_REVIEW_REQUIRED'
  | 'PURCHASE_XML_OPEN_MANUAL_RECEIPT';

export const PURCHASE_XML_ERRORS: Readonly<Record<PurchaseXmlErrorCode, { status: number; message: string }>> = {
  PURCHASE_XML_DOCUMENT_NOT_FOUND: { status: 404, message: 'Nota recebida não encontrada nesta empresa. Confira a lista de notas recebidas.' },
  PURCHASE_XML_REQUEST_INVALID: { status: 422, message: 'Pedido de entrada por XML fora do formato: confira a nota, o depósito, o pedido e as escolhas dos itens.' },
  PURCHASE_XML_HOMOLOGATION: {
    status: 409,
    message: 'Nota de homologação (teste junto à SEFAZ, sem valor fiscal) não entra no estoque. Dê entrada pela nota de produção ou por um recebimento manual.',
  },
  PURCHASE_XML_NOT_ENTERABLE: {
    status: 409,
    message: 'Esta nota não pode entrar no estoque: só NF-e autorizada e não recusada pelo destinatário (cancelada, denegada, desconhecida ou "operação não realizada" não entram).',
  },
  PURCHASE_XML_ALREADY_ENTERED: {
    status: 409,
    message: 'Esta nota já deu entrada no estoque nesta empresa (uma entrada por nota). Confira o recebimento ligado a ela; para corrigir, faça a devolução de compra.',
  },
  PURCHASE_XML_UNAVAILABLE: {
    status: 409,
    message: 'O XML completo desta nota ainda não foi guardado (ou não pôde ser lido do armazenamento). Manifeste a ciência, aguarde a próxima captura e tente de novo.',
  },
  PURCHASE_XML_INVALID: {
    status: 422,
    message: 'O XML guardado desta nota está fora do formato esperado da NF-e (ou não confere com a nota recebida). Nada entrou; dê entrada por um recebimento manual.',
  },
  PURCHASE_XML_SUPPLIER_MISMATCH: {
    status: 422,
    message: 'O emitente da nota é diferente do fornecedor do pedido de compra. Escolha o pedido desse fornecedor ou dê entrada sem pedido.',
  },
  PURCHASE_XML_SUPPLIER_NOT_FOUND: {
    status: 422,
    message: 'O emitente da nota não está cadastrado como fornecedor ativo desta empresa. Cadastre o fornecedor com o CNPJ da nota e tente de novo.',
  },
  PURCHASE_XML_ITEM_UNMATCHED: {
    status: 422,
    message: 'Há item da nota sem produto escolhido. Na conferência, vincule cada item a um produto do catálogo (ou cadastre o produto) antes de confirmar.',
  },
  PURCHASE_XML_CHOICE_INVALID: {
    status: 422,
    message: 'Escolha inválida para um item da nota: confira o produto, a linha do pedido, o fator de conversão e o lote do item.',
  },
  PURCHASE_XML_PREVIEW_STALE: {
    status: 409,
    message: 'A nota, o pedido ou as escolhas mudaram depois da prévia que você viu. Abra a prévia de novo, confira e confirme.',
  },
  PURCHASE_XML_IDEMPOTENCY_CONFLICT: {
    status: 409,
    message: 'Você já usou esta chave de envio com outro conteúdo. Gere uma chave nova e envie de novo.',
  },
  PURCHASE_XML_CONCURRENT_UPDATE: {
    status: 409,
    message: 'A nota ou o estoque mudou ao mesmo tempo por outra operação. Abra a prévia de novo e confirme.',
  },
  // FIX-CUSTO-2027: dúvida de imposto ou soma que não fecha na nota de 2027 em diante (details.reviews). Nada é estimado nem ajustado.
  PURCHASE_XML_REVIEW_REQUIRED: {
    status: 409,
    message: 'Esta nota tem pontos de imposto que precisam da sua conferência antes de entrar no estoque. Veja cada um na prévia, confira com o fornecedor ou o contador e marque como conferido.',
  },
  // FIX-O10B (M-03): a mercadoria deste fornecedor já entrou por um recebimento manual sem nota; entrar pela nota dobraria o estoque e a conta.
  PURCHASE_XML_OPEN_MANUAL_RECEIPT: {
    status: 409,
    message: 'Este fornecedor tem recebimento manual confirmado sem nota ligada: a mercadoria desta nota pode já ter entrado no estoque. Ligue a nota ao recebimento (não entra de novo no estoque nem cria outra conta) ou, se for outra compra, peça a quem aprova compras para registrar isso.',
  },
};

export class PurchaseXmlError extends Error {
  readonly expose = true;
  readonly statusCode: number;

  constructor(readonly code: PurchaseXmlErrorCode, message?: string, readonly details?: Record<string, unknown>) {
    super(message ?? PURCHASE_XML_ERRORS[code].message);
    this.name = 'PurchaseXmlError';
    this.statusCode = PURCHASE_XML_ERRORS[code].status;
  }
}

export const PURCHASE_XML_ERROR_CODES = Object.keys(PURCHASE_XML_ERRORS) as PurchaseXmlErrorCode[];
