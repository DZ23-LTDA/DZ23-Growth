/* Contrato (forma e OpenAPI) dos estornos de cobrança desconhecida. Quem confere de verdade é o zod da rota, estrito. */
import { failure, success } from './unreleased-payments.schemas.js';

const common = { tags: ['platform'], security: [{ bearerAuth: [] }] };

export const unknownRefundsListSchema = {
  ...common,
  summary: 'Lista os estornos avisados de cobranças que o DZ23 não conhece',
  description: 'Os 20 mais antigos e o total. Sem prazo: só saem da lista encerrados com motivo.',
  response: {
    200: success({
      type: 'object',
      required: ['items', 'total'],
      properties: {
        items: {
          type: 'array',
          items: {
            type: 'object',
            required: ['id', 'provider', 'providerChargeId', 'eventId', 'refundTotalCents', 'receivedAt'],
            properties: {
              id: { type: 'string' }, provider: { type: 'string' }, providerChargeId: { type: 'string', description: 'Código da cobrança no provedor.' }, eventId: { type: 'string' },
              refundTotalCents: { type: 'integer', nullable: true, description: 'Nulo: o aviso não trouxe o valor.' }, receivedAt: { type: 'string', format: 'date-time' },
            },
          },
        },
        total: { type: 'integer' },
      },
    }),
    401: failure('Sem sessão.'),
    403: failure('Só a administração master.'),
    503: failure('Indisponível no momento.'),
  },
};

export const closeUnknownRefundSchema = {
  ...common,
  summary: 'Encerra, com motivo, um estorno de cobrança desconhecida',
  description: 'O motivo e quem encerrou ficam registrados e não mudam. Não devolve nem lança dinheiro.',
  params: { type: 'object', required: ['id'], properties: { id: { type: 'string', description: 'UUID' } } },
  body: { type: 'object', required: ['reason'], properties: { reason: { type: 'string', maxLength: 500, description: 'Motivo escrito, sem e-mail, telefone ou documento.' } } },
  response: {
    200: success({ type: 'object', required: ['id'], properties: { id: { type: 'string' } } }),
    400: failure('Corpo inválido.'),
    401: failure('Sem sessão.'),
    403: failure('Só a administração master.'),
    404: failure('Não existe ou já foi encerrado.'),
    503: failure('Indisponível no momento.'),
  },
};
