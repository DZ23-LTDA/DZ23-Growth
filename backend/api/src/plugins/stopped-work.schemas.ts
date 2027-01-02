import { STOPPED_QUEUE_NAMES } from '../routes/platform/stopped-work.service.js';

/* Contrato do lugar único do que parou (forma e documentação OpenAPI). Quem confere de verdade é o zod de cada rota. */
const success = (data: object) => ({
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
const failure = (description: string) => ({ description, type: 'object', additionalProperties: true });
const queue = { type: 'string', enum: [...STOPPED_QUEUE_NAMES] };
const platform = { tags: ['platform'], security: [{ bearerAuth: [] }] };

export const stoppedWorkListSchema = {
  ...platform,
  summary: 'Lista o que parou em cada fila do sistema',
  description: 'Só códigos, datas e a empresa; nenhum dado de cliente. Do mais antigo para o mais novo. `total` é da fila inteira.',
  querystring: {
    type: 'object',
    properties: {
      queue,
      page: { type: 'integer', minimum: 1, maximum: 10_000, default: 1 },
      pageSize: { type: 'integer', minimum: 1, maximum: 100, default: 20 },
    },
  },
  response: {
    200: success({
      type: 'array',
      items: {
        type: 'object',
        required: ['queue', 'retryable', 'total', 'items'],
        properties: {
          queue,
          retryable: { type: 'boolean', description: 'Repetir nesta fila é seguro.' },
          total: { type: 'integer' },
          items: {
            type: 'array',
            items: {
              type: 'object',
              required: ['queue', 'id', 'companyId', 'reason', 'attempts', 'stoppedAt', 'waiting', 'lastRetry'],
              properties: {
                queue,
                id: { type: 'string' },
                companyId: { type: 'string', nullable: true },
                reason: { type: 'string', nullable: true },
                attempts: { type: 'integer', nullable: true },
                stoppedAt: { type: 'string', format: 'date-time' },
                waiting: { type: 'boolean', description: 'Já está na vez de tentar de novo.' },
                lastRetry: {
                  type: 'object',
                  nullable: true,
                  required: ['at', 'outcome'],
                  properties: { at: { type: 'string', format: 'date-time' }, outcome: { type: 'string' } },
                },
              },
            },
          },
        },
      },
    }),
    400: failure('Fila ou página inválida.'),
    401: failure('Sem sessão.'),
    403: failure('Só a administração master.'),
    503: failure('Indisponível no momento.'),
  },
};

const retryResponses = {
  200: success({
    type: 'object',
    required: ['id', 'ok', 'retried', 'status', 'reason'],
    properties: {
      id: { type: 'string' },
      ok: { type: 'boolean' },
      retried: { type: 'boolean', enum: [true] },
      status: { type: 'string', enum: ['requeued', 'processed', 'kept'], description: 'requeued: voltou à fila. processed: terminou agora. kept: tentou e continua parado.' },
      reason: { type: 'string', nullable: true },
    },
  }),
  401: failure('Sem sessão.'),
  403: failure('Só a administração master.'),
  404: failure('O item não está mais parado, não existe ou a fila não repete.'),
  409: failure('Já está sendo processado, ou o provedor não tem mais o aviso.'),
  503: failure('Indisponível no momento.'),
};
const id = { type: 'string', minLength: 1, maxLength: 255 };

export const stoppedWorkRetrySchema = {
  ...platform,
  summary: 'Repete um item parado, uma vez, com a mesma chave',
  description: 'Devolve o mesmo item à fila dele, ou lê o mesmo aviso no provedor. Fica registrado quem pediu e o que deu.',
  params: { type: 'object', required: ['queue', 'id'], properties: { queue, id } },
  response: retryResponses,
};
