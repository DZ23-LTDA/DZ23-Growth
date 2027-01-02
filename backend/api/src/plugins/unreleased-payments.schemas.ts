/* Contrato (forma e OpenAPI) das rotas do pagamento sem acesso. Quem confere de verdade é o zod da rota, estrito. */
export const success = (data: object) => ({
  description: 'Pedido atendido.',
  type: 'object',
  required: ['success', 'data', 'error', 'meta', 'requestId', 'timestamp'],
  additionalProperties: false,
  properties: {
    success: { type: 'boolean', enum: [true] },
    data,
    error: { type: 'null' },
    meta: { type: 'object', additionalProperties: true },
    requestId: { type: 'string' },
    timestamp: { type: 'string', format: 'date-time' },
  },
});
export const failure = (description: string) => ({ description, type: 'object', additionalProperties: true });
const outcome = { type: 'string', enum: ['refunded', 'closed'], description: 'refunded: o dinheiro foi devolvido (a Stripe confirma). closed: outro motivo.' };

export const unreleasedPaymentsListSchema = {
  tags: ['platform'],
  security: [{ bearerAuth: [] }],
  summary: 'Lista os pagamentos da assinatura cujo acesso não foi liberado',
  description: 'Do mais antigo para o mais novo, sem prazo: o pagamento só sai da lista liberado ou encerrado com motivo.',
  querystring: {
    type: 'object',
    properties: {
      page: { type: 'integer', minimum: 1, maximum: 10_000, default: 1 },
      pageSize: { type: 'integer', minimum: 1, maximum: 100, default: 20 },
    },
  },
  response: {
    200: success({
      type: 'object',
      required: ['items', 'total', 'page', 'pageSize'],
      properties: {
        items: {
          type: 'array',
          items: {
            type: 'object',
            required: ['id', 'reason', 'receivedAt'],
            properties: { id: { type: 'string' }, reason: { type: 'string', nullable: true }, receivedAt: { type: 'string', format: 'date-time' } },
          },
        },
        total: { type: 'integer' },
        page: { type: 'integer' },
        pageSize: { type: 'integer' },
      },
    }),
    400: failure('Página inválida.'),
    401: failure('Sem sessão.'),
    403: failure('Só a administração master.'),
    503: failure('Indisponível no momento.'),
  },
};

export const closeUnreleasedPaymentSchema = {
  tags: ['platform'],
  security: [{ bearerAuth: [] }],
  summary: 'Encerra, com motivo, um pagamento cujo acesso não vai ser liberado',
  description: 'Só depois que a assinatura deixou de cobrar na Stripe. O motivo e quem encerrou ficam registrados.',
  params: { type: 'object', required: ['id'], properties: { id: { type: 'string' } } },
  body: {
    type: 'object',
    required: ['outcome', 'reason'],
    properties: { outcome, reason: { type: 'string', maxLength: 500, description: 'Motivo escrito, sem e-mail, telefone ou documento.' } },
  },
  response: {
    200: success({ type: 'object', required: ['id', 'outcome'], properties: { id: { type: 'string' }, outcome } }),
    400: failure('Corpo inválido.'),
    401: failure('Sem sessão.'),
    403: failure('Só a administração master.'),
    404: failure('Pagamento sem acesso não encontrado.'),
    409: failure('A assinatura ainda cobra, a devolução não foi confirmada ou o caso já foi encerrado.'),
    503: failure('A Stripe não respondeu.'),
  },
};
