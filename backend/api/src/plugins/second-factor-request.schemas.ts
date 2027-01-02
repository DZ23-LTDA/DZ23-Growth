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
  description: 'Aceita a verificação de login em andamento ou o link de recuperação. Não libera a entrada. O pedido vale 7 dias; o que perdeu a conclusão automática não vence. Com o link e a '
    + 'senha atual, `waitUntil` diz quando a própria pessoa pode redefinir a senha por um link novo e ativar a proteção de novo; a pessoa e '
    + 'os donos são avisados, e usar a chave, o aplicativo ou um código cancela o pedido. Sem essa prova ninguém o '
    + 'cancela: trocar a senha, ou pedir para parar, só tira a conclusão automática, e um pedido novo não a devolve. '
    + 'Depois de uma recusa porque quem pediu não era a pessoa da conta, `waitUntil` vem vazio até a prova ou a liberação.',
  body: {
    type: 'object',
    properties: {
      challengeId: { type: 'string', minLength: 1, maxLength: 160 },
      resetToken: { type: 'string', minLength: 24, maxLength: 512 },
      currentPassword: { type: 'string', minLength: 1, maxLength: 256, description: 'Só com `resetToken`.' },
    },
    oneOf: [{ required: ['challengeId'] }, { required: ['resetToken'] }],
  },
  response: {
    200: success({
      type: 'object',
      required: ['accepted', 'waitUntil'],
      properties: { accepted: { type: 'boolean', enum: [true] }, waitUntil: { type: 'string', format: 'date-time', nullable: true } },
    }),
    400: failure('Corpo ou senha inválidos, ou a verificação ou o link não vale mais.'),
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
          waitUntil: { type: 'string', format: 'date-time', description: 'Presente quando a própria pessoa pode concluir depois desta hora.' },
          contestedAt: { type: 'string', format: 'date-time', description: 'Presente quando alguém, sem provar o segundo fator, impediu a conclusão automática.' },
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
            description: 'not_confirmed (padrão): não deu para conferir quem pediu. not_recognized: quem pediu não é a pessoa da conta; não inicia a espera de 24 horas, e os próximos pedidos não concluem sozinhos.',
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

const policy = { type: 'object', required: ['requiredForAll'], properties: { requiredForAll: { type: 'boolean' } } };
const policyFailures = { 401: failure('Sem sessão.'), 503: failure('Indisponível no momento.') };
export const teamSecondFactorPolicySchema = {
  read: {
    tags: ['Access'], security: [{ bearerAuth: [] }], summary: 'Diz se a empresa pede a verificação em duas etapas de todos (exige users.edit)',
    response: { 200: success(policy), ...policyFailures, 403: failure('O perfil não permite.') },
  },
  save: {
    tags: ['Access'], security: [{ bearerAuth: [] }], summary: 'Pede, ou deixa de pedir, a verificação em duas etapas de todos (exige users.edit)',
    description: 'Dono, administrador e quem mexe com dinheiro, contratos, notas, acessos, consulta de crédito ou pedidos de privacidade precisam sempre, com ou sem esta opção.',
    body: policy,
    response: { 200: success(policy), ...policyFailures, 400: failure('Corpo inválido.'), 403: failure('O perfil não permite, ou falta confirmar a identidade (AUTH_STEP_UP_REQUIRED).') },
  },
};

export const ownSecondFactorCancelSchema = {
  tags: ['auth'],
  security: [{ bearerAuth: [] }],
  summary: 'Cancela a recuperação em andamento da própria conta, ou impede que conclua sozinha',
  description: 'Com a sessão provada pelo segundo fator, cancela. Antes disso, o pedido só deixa de concluir depois das 72 horas: continua aberto '
    + 'até o dono da empresa, a administração master ou a prova do segundo fator encerrar. Não muda a senha nem os métodos; a pessoa e os donos são avisados.',
  response: {
    200: success({ type: 'object', required: ['cancelled', 'awaitingDecision'], properties: {
      cancelled: { type: 'boolean', description: 'true: o pedido acabou.' },
      awaitingDecision: { type: 'boolean', description: 'true: o pedido não conclui mais sozinho e espera quem decide.' },
    } }),
    401: failure('Sem sessão.'),
    403: failure('Origem não permitida.'),
    429: failure('Muitos pedidos.'),
    503: failure('Indisponível no momento.'),
  },
};

export const teamSecondFactorPeopleSchema = {
  list: {
    tags: ['Access'], security: [{ bearerAuth: [] }], summary: 'Lista quem da empresa precisa da verificação em duas etapas e ainda não ativou (exige users.edit)',
    response: {
      200: success({
        type: 'object',
        required: ['enforced', 'canSendEmail', 'people'],
        properties: {
          enforced: { type: 'boolean', description: 'false: por enquanto é só recomendado; ninguém é bloqueado.' },
          canSendEmail: { type: 'boolean' },
          people: {
            type: 'array',
            items: {
              type: 'object',
              required: ['userId', 'name', 'email', 'emailProven', 'dueAt'],
              properties: {
                userId: { type: 'string' }, name: { type: 'string' }, email: { type: 'string' },
                emailProven: { type: 'boolean', description: 'false: antes de ativar, a própria pessoa precisa abrir o link enviado ao e-mail dela.' },
                dueAt: { type: 'string', format: 'date-time', nullable: true },
              },
            },
          },
        },
      }),
      ...policyFailures, 403: failure('O perfil não permite.'),
    },
  },
  emailProof: {
    tags: ['Access'], security: [{ bearerAuth: [] }], summary: 'Manda de novo à pessoa o link que comprova o e-mail dela (exige users.edit)',
    description: 'O link vai só para o e-mail da própria pessoa. Quem pede não o vê e não cadastra nada por ela.',
    params: { type: 'object', required: ['userId'], properties: { userId: { type: 'string', format: 'uuid' } } },
    response: {
      200: success({ type: 'object', required: ['requested'], properties: { requested: { type: 'boolean', enum: [true] } } }),
      ...policyFailures, 403: failure('O perfil não permite.'), 409: failure('A pessoa não está esperando a comprovação.'), 429: failure('Muitos pedidos.'),
    },
  },
};
