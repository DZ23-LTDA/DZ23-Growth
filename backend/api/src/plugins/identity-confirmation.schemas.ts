/*
 * Contrato das rotas da chave de acesso, da confirmação de identidade e dos códigos de recuperação (forma e documentação
 * OpenAPI). Quem confere de verdade é o zod de cada rota, estrito. Os corpos não declaram `additionalProperties: false`
 * de propósito: com o Ajv padrão do Fastify, campo desconhecido seria apagado em silêncio em vez de virar 400.
 */
const success = (data: object, description = 'Pedido atendido.') => ({
  description,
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
const text = (maxLength: number, minLength = 1) => ({ type: 'string', minLength, maxLength });
const dateTime = { type: 'string', format: 'date-time' };
const nullableDate = { type: 'string', format: 'date-time', nullable: true };
const browserData = (description: string) => success({ type: 'object', additionalProperties: true }, description);
const body = (required: string[], properties: object) => ({ type: 'object', required, properties });
const webauthnResponse = { type: 'object', additionalProperties: true, description: 'Resposta do navegador (WebAuthn, JSON).' };

const methods = { type: 'array', items: { type: 'string', enum: ['passkey', 'totp', 'recovery_code'] }, description: 'O que a pessoa tem para confirmar; vazia: nada ainda.' };
const reauthentication = { type: 'string', enum: ['password', 'recent_login'], description: 'Como provar quem é sem método cadastrado: a senha, ou ter entrado há menos de 5 minutos.' };

/** AUTH_STEP_UP_REQUIRED traz sempre os dois campos em `details`, mesmo com a lista vazia. */
export const stepUpRequiredResponse = {
  description: 'Falta confirmar a identidade (AUTH_STEP_UP_REQUIRED, com `details.methods` e `details.reauthentication`; ou AUTH_REAUTH_REQUIRED, com '
    + '`details.reauthentication`), ou a ação não é permitida.',
  type: 'object',
  additionalProperties: true,
  properties: {
    error: {
      type: 'object',
      additionalProperties: true,
      properties: {
        code: { type: 'string' },
        message: { type: 'string' },
        details: { type: 'object', additionalProperties: true, properties: { methods, reauthentication } },
      },
    },
  },
};

const tags = ['authentication'];
const security = [{ bearerAuth: [] }];
const unavailable = { 503: failure('Indisponível no momento.') };
const publicErrors = { 400: failure('Corpo inválido, ou pedido vencido ou já usado (PASSKEY_CHALLENGE_INVALID).'), 401: failure('Não foi possível entrar.'), 429: failure('Muitas tentativas.'), ...unavailable };
const securedErrors = { 400: failure('Corpo, código ou senha inválidos.'), 401: failure('Sem sessão.'), 403: stepUpRequiredResponse, 409: failure('Estado da conta não permite.'), 429: failure('Muitas tentativas.'), ...unavailable };

const entered = {
  type: 'object',
  additionalProperties: true,
  properties: {
    status: { type: 'string', enum: ['totp_required', 'password_required'], description: 'Presente quando a chave não conferiu a pessoa e falta um segundo passo; ausente quando a sessão foi aberta.' },
    challengeId: { type: 'string' },
    expiresAt: dateTime,
    methods: { type: 'array', items: { type: 'string', enum: ['totp', 'recovery_code', 'password'] } },
  },
};
const confirmation = success({
  type: 'object',
  required: ['accessToken', 'sessionId', 'expiresAt', 'authenticationMethods', 'authenticatedAt'],
  properties: {
    accessToken: { type: 'string', description: 'Troca o token em uso.' },
    sessionId: { type: 'string' },
    expiresAt: dateTime,
    authenticationMethods: { type: 'array', items: { type: 'string' } },
    authenticatedAt: dateTime,
  },
}, 'Identidade confirmada nesta sessão por 5 minutos.');
const passkeyItem = {
  type: 'object',
  required: ['id', 'name', 'deviceType', 'backedUp', 'suspended', 'createdAt'],
  properties: {
    id: { type: 'string', format: 'uuid' },
    name: { type: 'string' },
    deviceType: { type: 'string', description: 'singleDevice: só neste aparelho. multiDevice: sincronizada.' },
    backedUp: { type: 'boolean' },
    suspended: { type: 'boolean', description: 'Espera a pessoa reativar com o aparelho; não entra nem confirma.' },
    createdAt: dateTime,
    lastUsedAt: dateTime,
  },
};
const email = { type: 'string', format: 'email', maxLength: 254 };
const ticket = text(43, 43);
const passkeyId = body(['id'], { id: { type: 'string', format: 'uuid' } });
const reviewErrors = { 410: failure('O bilhete venceu ou já foi usado (PASSKEY_REVIEW_EXPIRED).') };
const scope = { tenantSlug: text(80), companySlug: text(80) };

export const passkeySchemas = {
  registrationOptions: { tags, security, summary: 'Começa a cadastrar uma chave de acesso', response: { 200: browserData('Opções para o navegador.'), ...securedErrors } },
  registrationVerify: {
    tags, security, summary: 'Confere e cadastra a chave de acesso',
    body: body(['name', 'response'], { name: text(80), response: webauthnResponse }),
    description: 'Quem ainda não tem códigos de recuperação recebe 10 em `recoveryCodes`, mostrados só nesta resposta.',
    response: {
      200: success({ ...passkeyItem, properties: { ...passkeyItem.properties, recoveryCodes: { type: 'array', items: { type: 'string' } } } }),
      ...securedErrors,
    },
  },
  loginOptions: {
    tags, summary: 'Começa a entrada com chave de acesso', description: 'A mesma resposta para qualquer e-mail, com a lista de chaves sempre vazia: o aparelho acha a própria chave. O e-mail não é procurado. A chave que o aparelho não acha sozinho usa `password-first`.',
    body: body(['email'], { email }), response: { 200: browserData('Opções para o navegador.'), ...publicErrors },
  },
  loginVerify: {
    tags, summary: 'Entra com chave de acesso',
    description: 'Abre a sessão se a chave conferiu a pessoa (biometria ou PIN). Se não conferiu, pede o segundo fator ou a senha.',
    body: body(['email', 'response'], { email, response: webauthnResponse, ...scope }),
    response: {
      200: success(entered), ...publicErrors,
      403: failure('A chave não conferiu a pessoa e a conta não tem outra prova (PASSKEY_VERIFICATION_REQUIRED).'),
      409: failure('Mais de uma empresa (LOGIN_TENANT_SELECTION_REQUIRED, com `details.tenants`, `details.challengeId` e `details.expiresAt`).'),
    },
  },
  loginTenant: {
    tags, summary: 'Escolhe a empresa na entrada com chave de acesso',
    body: body(['challengeId', 'tenantSlug'], { challengeId: text(160), ...scope }),
    response: { 200: success(entered), ...publicErrors, 403: failure('PASSKEY_VERIFICATION_REQUIRED.') },
  },
  loginPassword: {
    tags, summary: 'Completa com a senha a entrada por uma chave que não conferiu a pessoa',
    body: body(['challengeId', 'password'], { challengeId: text(160), password: text(256) }),
    response: { 200: success(entered), ...publicErrors, 403: failure('Conta desativada.') },
  },
  loginPasswordFirstOptions: {
    tags, summary: 'Entrada com a senha primeiro e a chave de acesso depois',
    description: 'Para a chave que o aparelho não acha sozinho. Confere a senha com as recusas e os limites do login e só então devolve as opções, com as chaves ativas da pessoa. Não abre sessão.',
    body: body(['email', 'password'], { email, password: text(256), ...scope }),
    response: {
      200: success({
        type: 'object', required: ['challengeId', 'expiresAt', 'options'],
        properties: { challengeId: { type: 'string' }, expiresAt: dateTime, options: { type: 'object', additionalProperties: true, description: 'Opções para o navegador.' } },
      }),
      ...publicErrors,
      404: failure('Senha certa, conta sem chave ativa (PASSKEY_NOT_FOUND).'),
      409: failure('Mais de uma empresa (LOGIN_TENANT_SELECTION_REQUIRED, com `details.tenants`).'),
    },
  },
  loginPasswordFirstVerify: {
    tags, summary: 'Completa com a chave de acesso a entrada que começou pela senha',
    body: body(['challengeId', 'response'], { challengeId: text(160), response: webauthnResponse }),
    response: { 200: success(entered), ...publicErrors, 403: failure('Conta desativada.') },
  },
  stepUpOptions: { tags, security, summary: 'Começa a confirmação de identidade com chave de acesso', response: { 200: browserData('Opções para o navegador.'), ...securedErrors } },
  stepUpVerify: {
    tags, security, summary: 'Confirma a identidade com chave de acesso',
    description: 'Só vale a chave que conferiu a pessoa; a que não conferiu recebe 403 PASSKEY_VERIFICATION_REQUIRED.',
    body: body(['response'], { response: webauthnResponse }),
    response: { 200: confirmation, ...securedErrors },
  },
  list: {
    tags, security, summary: 'Lista as chaves de acesso da pessoa',
    response: { 200: success({
      type: 'object',
      required: ['passkeys', 'emailProven', 'canSendEmail'],
      properties: {
        passkeys: { type: 'array', items: passkeyItem },
        emailProven: { type: 'boolean', description: 'O e-mail da própria pessoa já foi comprovado. Informativo: sem isso, o cadastro é recusado (AUTH_EMAIL_PROOF_REQUIRED).' },
        canSendEmail: { type: 'boolean', description: 'false: o link que comprova o e-mail não sairia agora.' },
      },
    }), ...securedErrors },
  },
  remove: {
    tags, security, summary: 'Remove uma chave de acesso e encerra as outras sessões',
    description: 'Recusa a última forma de entrar da conta (AUTH_LAST_SIGN_IN_METHOD). Chave suspensa sai com a senha confirmada há pouco ou, com a verificação em duas etapas ligada, com o código.',
    params: body(['id'], { id: { type: 'string', format: 'uuid' } }),
    response: {
      200: success({
        type: 'object',
        required: ['removed', 'revokedOtherSessions'],
        properties: { removed: { type: 'boolean', enum: [true] }, revokedOtherSessions: { type: 'integer', minimum: 0, description: 'Quantas outras sessões foram encerradas.' } },
      }),
      ...securedErrors,
      404: failure('Chave não encontrada (PASSKEY_NOT_FOUND).'),
    },
  },
  reactivationOptions: {
    tags, security, summary: 'Começa a reativar uma chave suspensa', params: passkeyId,
    response: { 200: browserData('Opções para o navegador, só com a chave escolhida.'), ...securedErrors, 404: failure('Chave não encontrada ou já ativa (PASSKEY_NOT_FOUND).') },
  },
  reactivationVerify: {
    tags, security, summary: 'Reativa a chave com a prova do aparelho', params: passkeyId,
    body: body(['response'], { response: webauthnResponse }), response: { 200: success(passkeyItem), ...securedErrors },
  },
  reviewOptions: {
    tags, summary: 'Começa a reativar uma chave logo depois de redefinir a senha', description: 'Usa o bilhete `passkeyReview.ticket` da resposta da redefinição.',
    body: body(['ticket', 'passkeyId'], { ticket, passkeyId: { type: 'string', format: 'uuid' } }),
    response: { 200: browserData('Opções para o navegador, só com a chave escolhida.'), ...publicErrors, ...reviewErrors, 404: failure('Chave não encontrada ou já ativa (PASSKEY_NOT_FOUND).') },
  },
  reviewVerify: {
    tags, summary: 'Reativa a chave com a prova do aparelho, sem sessão',
    body: body(['ticket', 'passkeyId', 'response'], { ticket, passkeyId: { type: 'string', format: 'uuid' }, response: webauthnResponse }), response: { 200: success(passkeyItem), ...publicErrors, ...reviewErrors },
  },
  reviewFinish: {
    tags, summary: 'Termina a revisão: remove as chaves que a pessoa não reativou',
    body: body(['ticket'], { ticket }),
    response: {
      200: success({
        type: 'object', required: ['removed', 'kept'],
        properties: {
          removed: { type: 'integer', minimum: 0 },
          kept: { type: 'integer', minimum: 0, description: 'Continuam suspensas: são a última proteção de quem precisa dela, e só saem depois de outra prova.' },
        },
      }),
      ...publicErrors, ...reviewErrors,
    },
  },
};

export const identityConfirmationSchemas = {
  status: {
    tags, security, summary: 'Diz se a identidade está confirmada nesta sessão e com o que a pessoa pode confirmar',
    response: {
      200: success({
        type: 'object',
        required: ['confirmed', 'confirmedUntil', 'methods', 'reauthentication'],
        properties: { confirmed: { type: 'boolean' }, confirmedUntil: nullableDate, methods, reauthentication },
      }),
      401: failure('Sem sessão.'), ...unavailable,
    },
  },
  code: {
    tags, security, summary: 'Confirma a identidade com código do aplicativo ou de recuperação',
    body: body(['code'], { code: text(32, 6) }), response: { 200: confirmation, ...securedErrors },
  },
  password: {
    tags, security, summary: 'Confirma a senha para cadastrar o primeiro método', description: 'Não libera as ações sensíveis.',
    body: body(['currentPassword'], { currentPassword: text(256) }), response: { 200: confirmation, ...securedErrors },
  },
  codesStatus: {
    tags, security, summary: 'Quantos códigos de recuperação ainda valem',
    response: {
      200: success({ type: 'object', required: ['remaining', 'generatedAt'], properties: { remaining: { type: 'integer', minimum: 0 }, generatedAt: nullableDate } }),
      401: failure('Sem sessão.'), ...unavailable,
    },
  },
  codesGenerate: {
    tags, security, summary: 'Gera 10 códigos de recuperação e invalida os anteriores', description: 'Os códigos aparecem só nesta resposta.',
    response: { 200: success({ type: 'object', required: ['recoveryCodes'], properties: { recoveryCodes: { type: 'array', items: { type: 'string' } } } }), ...securedErrors },
  },
};
