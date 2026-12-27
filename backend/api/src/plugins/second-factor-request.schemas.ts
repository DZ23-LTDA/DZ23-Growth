/*
 * Contrato das rotas do pedido de revisão do segundo fator (validação de forma e documentação OpenAPI). Quem
 * confere de verdade é o zod de cada rota, estrito. Os corpos não declaram `additionalProperties: false` de
 * propósito: com o Ajv padrão do Fastify, campo desconhecido seria apagado em silêncio em vez de virar 400.
 */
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
const reason = { type: 'string', minLength: 10, maxLength: 500, description: 'Motivo escrito, sem e-mail, telefone, documento ou código.' };

export const secondFactorRequestSchema = {
  tags: ['auth'],
  summary: 'Pede a revisão do segundo fator que a pessoa não reconhece',
  description: 'Aceita a verificação de login em andamento ou o link de recuperação. Não libera a entrada. O pedido vale 7 dias.',
  body: {
    type: 'object',
    properties: {
      challengeId: { type: 'string', minLength: 1, maxLength: 160 },
      resetToken: { type: 'string', minLength: 24, maxLength: 512 },
    },
    oneOf: [{ required: ['challengeId'] }, { required: ['resetToken'] }],
  },
  response: {
    200: success({ type: 'object', required: ['accepted'], properties: { accepted: { type: 'boolean', enum: [true] } } }),
    400: failure('Corpo inválido, ou a verificação ou o link não vale mais.'),
    429: failure('Muitos pedidos, ou o último foi recusado há menos de 24 horas.'),
    503: failure('Indisponível no momento.'),
  },
};

export const secondFactorRequestListSchema = {
  tags: ['platform'],
  security: [{ bearerAuth: [] }],
  summary: 'Lista os pedidos de revisão do segundo fator que ainda valem',
  description: 'Do mais antigo para o mais novo. `meta.hasMore` diz se há outra página.',
  querystring: {
    type: 'object',
    properties: {
      page: { type: 'integer', minimum: 1, maximum: 10_000, default: 1 },
      pageSize: { type: 'integer', minimum: 1, maximum: 100, default: 50 },
    },
  },
  response: {
    200: success({
      type: 'array',
      items: {
        type: 'object',
        required: ['id', 'userId', 'origin', 'createdAt', 'email', 'phone', 'name', 'emailVerified', 'companies'],
        properties: {
          id: { type: 'string' },
          userId: { type: 'string' },
          origin: { type: 'string', enum: ['login', 'google', 'password_reset'], description: 'login: só a senha. google: conta Google. password_reset: link do e-mail.' },
          createdAt: { type: 'string', format: 'date-time' },
          email: { type: 'string' },
          phone: { type: 'string' },
          name: { type: 'string' },
          emailVerified: { type: 'boolean' },
          companies: { type: 'array', nullable: true, items: { type: 'string' }, description: 'null: não foi possível consultar agora.' },
        },
      },
    }),
    400: failure('Página inválida.'),
    401: failure('Sem sessão.'),
    403: failure('Só a administração master.'),
    503: failure('Indisponível no momento.'),
  },
};

export const secondFactorResolveSchema = {
  tags: ['platform'],
  security: [{ bearerAuth: [] }],
  summary: 'Recusa ou libera um pedido de revisão do segundo fator',
  description: 'Liberar desliga o segundo fator e aposenta a senha, as chaves de acesso, as chaves de API e as sessões da pessoa.',
  params: { type: 'object', required: ['id'], properties: { id: { type: 'string', format: 'uuid' } } },
  body: {
    type: 'object',
    required: ['decision', 'reason'],
    oneOf: [
      {
        type: 'object',
        required: ['decision', 'reason', 'identityCheck'],
        properties: {
          decision: { type: 'string', enum: ['release'] },
          reason,
          identityCheck: { type: 'string', enum: ['phone_call', 'video_call', 'in_person'], description: 'Como quem pediu foi conferido.' },
        },
      },
      {
        type: 'object',
        required: ['decision', 'reason'],
        properties: {
          decision: { type: 'string', enum: ['refuse'] },
          reason,
          refusal: {
            type: 'string',
            enum: ['not_confirmed', 'not_recognized'],
            description: 'not_confirmed (padrão): não deu para conferir quem pediu. not_recognized: quem pediu não é a pessoa da conta; não inicia a espera de 24 horas.',
          },
        },
      },
    ],
  },
  response: {
    200: success({ type: 'object', required: ['resolved'], properties: { resolved: { type: 'boolean', enum: [true] } } }),
    400: failure('Decisão, motivo ou conferência ausente ou inválida.'),
    401: failure('Sem sessão.'),
    403: failure('Só a administração master, e nunca sobre o próprio pedido.'),
    409: failure('Pedido já resolvido, cancelado, vencido, ou anterior à verificação atual.'),
    429: failure('Muitos pedidos.'),
    503: failure('Indisponível no momento.'),
  },
};