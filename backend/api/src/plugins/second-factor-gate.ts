import { SecondFactorPolicy, secondFactorAllowsUse } from '../auth/second-factor-policy/second-factor-policy.service.js';
import { ACCESS_CHECK_UNAVAILABLE_MESSAGE, authTemporarilyUnavailableError } from '../routes/auth/public-auth.errors.js';
import { AuthPluginError } from '../security/auth/auth-errors.js';
import { matchedRoutePath } from '../security/routes/matched-route.js';

import type { SecondFactorState, SecondFactorStatus } from '../auth/second-factor-policy/second-factor-policy.service.js';
import type { ConfigService } from '../config/config.service.js';
import type { FastifyInstance, FastifyRequest } from 'fastify';

declare module 'fastify' {
  interface FastifyInstance {
    secondFactorPolicy: SecondFactorPolicy;
  }
}

/** Sempre: saber quem é, o que falta e sair. */
const ALWAYS = [
  'GET /api/auth/me', 'POST /api/auth/logout', 'POST /api/auth/second-factor-requests', 'POST /api/auth/second-factor-requests/cancel',
  'GET /api/auth/step-up', 'GET /api/auth/passkeys', 'GET /api/auth/totp/status', 'GET /api/auth/recovery-codes', 'POST /api/auth/step-up/code',
];
/** Chave suspensa volta com a senha e a prova do aparelho. */
const REACTIVATE = [
  'POST /api/auth/step-up/password', 'POST /api/auth/passkeys/:id/reactivation/options', 'POST /api/auth/passkeys/:id/reactivation/verify',
];
/** O que cada situação travada ainda faz. Remover chave, desligar o aplicativo e gerar códigos nunca entram aqui. */
const ALLOWED: Readonly<Record<'setup' | 'confirm' | 'review', ReadonlySet<string>>> = {
  setup: new Set([
    ...ALWAYS, ...REACTIVATE,
    'POST /api/auth/passkeys/registration/options', 'POST /api/auth/passkeys/registration/verify',
    'POST /api/auth/totp/setup', 'POST /api/auth/totp/confirm',
  ]),
  confirm: new Set([...ALWAYS, 'POST /api/auth/passkeys/step-up/options', 'POST /api/auth/passkeys/step-up/verify']),
  review: new Set([...ALWAYS, ...REACTIVATE]),
};
const alwaysAllowed = new Set(ALWAYS);

const MESSAGES: Readonly<Record<'setup' | 'confirm' | 'review', string>> = {
  setup: 'Você já teve o prazo; ative agora a chave de acesso ou o aplicativo autenticador para continuar.',
  confirm: 'Confirme que é você com a chave de acesso, o aplicativo autenticador ou um código de recuperação para continuar.',
  review: 'A sua senha foi redefinida. Reative a sua chave de acesso ou use um código de recuperação para continuar.',
};

/**
 * Um ponto só, no servidor, para "esta pessoa já protegeu a conta?". Vale para toda rota com sessão de pessoa: telas, aplicativo
 * instalado, aparelho com sessão antiga, assistentes de IA e qualquer empresa dela. O que o navegador diz não conta. Roda logo depois da
 * sessão (plugins/auth.ts). Chave de integração não tem sessão: a conferência dela é na própria chave.
 * Sem conseguir ler a situação: 503, e nada passa.
 */
export async function registerSecondFactorGatePlugin(app: FastifyInstance, config: ConfigService): Promise<void> {
  app.decorate('secondFactorPolicy', new SecondFactorPolicy(app.database, config.get('NODE_ENV') === 'production', config, app.log));
  app.developerApiKeys.setCreatorCheck(async (userId) => !(await app.secondFactorPolicy.keyStopOf(userId, true)).stopped);
  // Se já é exigido e este processo não manda e-mail, o erro sai no registro agora, e não no primeiro convidado que ficar sem o link.
  app.addHook('onReady', async () => {
    await app.secondFactorPolicy.enforced().catch((error: unknown) => {
      app.log.warn({ event: 'second_factor_state_failed', err: error }, 'situação do segundo fator não foi lida ao iniciar');
    });
  });
  app.addHook('onRequest', async (request) => {
    if (!request.authenticated || !request.actor) return;
    const path = matchedRoutePath(request);
    if (!path || alwaysAllowed.has(`${request.method} ${path}`)) return; // sem rota: 404
    const { status, dueAt } = await secondFactorStateOf(app, request);
    if (secondFactorAllowsUse(status)) return;
    const blocked = status as keyof typeof ALLOWED;
    if (ALLOWED[blocked].has(`${request.method} ${path}`)) return;
    throw new AuthPluginError(
      blocked === 'setup' ? 'SECOND_FACTOR_SETUP_REQUIRED' : 'SECOND_FACTOR_CONFIRMATION_REQUIRED', MESSAGES[blocked], 403,
      { status: status satisfies SecondFactorStatus, dueAt },
    );
  });
}

/** A situação de quem faz o pedido, nesta sessão. */
export async function secondFactorStateOf(app: FastifyInstance, request: FastifyRequest): Promise<SecondFactorState> {
  return app.secondFactorPolicy.stateOf(request.actor?.id ?? '', request.authContext?.sessionId).catch((error: unknown) => {
    request.log.error({ event: 'second_factor_state_failed', err: error }, 'situação do segundo fator não foi lida');
    throw authTemporarilyUnavailableError(ACCESS_CHECK_UNAVAILABLE_MESSAGE);
  });
}
