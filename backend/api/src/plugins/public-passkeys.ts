import { z } from 'zod';

import { AccountChangeRejected, accountChangesFor, PasskeyError, PasskeyService, resolvePasskeyConfig } from '../auth/index.js';
import { totpServiceWithin } from '../auth/totp/index.js';
import { successResponse } from '../core/responses.js';
import {
  PublicAuthError,
  assertEmailProven,
  authTemporarilyUnavailableError,
  confirmIdentity,
  enrollCredential,
  handlePasskeyLogin,
  handlePasskeyLoginPassword,
  handlePasskeyLoginTenant,
  handlePasskeyAfterPassword,
  handlePasskeyPasswordFirst,
  isEmailProven,
  lastSignInMethod,
  markEnrolledSession,
  passkeyOriginOf,
  passkeyRefused,
  passkeyVerificationRequired,
  publicTotpError,
  requestAuditMetadata,
  requestDevice,
  requireMethodChangeConfirmation,
  requireSuspendedPasskeyConfirmation,
  withLoginAvailable,
} from '../routes/auth/index.js';
import { assertAllowedAuthOrigin, requireAuthentication } from '../security/index.js';
import { passkeySchemas } from './identity-confirmation.schemas.js';

import type { ConfigService } from '../config/config.service.js';
import type { FastifyInstance, FastifyRequest } from 'fastify';
import type { AuthSessionAuditRecordInput, PasskeyRequester } from '../auth/index.js';
import type { AuthenticationResponseJSON, RegistrationResponseJSON } from '@simplewebauthn/server';

const emailSchema = z.object({ email: z.string().trim().email().transform((value) => value.toLowerCase()) }).strict();
const registrationVerifySchema = z.object({ name: z.string().trim().min(1).max(80), response: z.unknown() }).strict();
const stepUpVerifySchema = z.object({ response: z.unknown() }).strict();
const idSchema = z.object({ id: z.string().uuid() }).strict();
const ticketSchema = z.string().regex(/^[A-Za-z0-9_-]{43}$/u);
const reviewOptionsSchema = z.object({ ticket: ticketSchema, passkeyId: z.string().uuid() }).strict();
const reviewVerifySchema = z.object({ ticket: ticketSchema, passkeyId: z.string().uuid(), response: z.unknown() }).strict();
const reviewFinishSchema = z.object({ ticket: ticketSchema }).strict();

declare module 'fastify' { interface FastifyInstance { passkeys: PasskeyService } }

export async function registerPublicPasskeyRoutes(app: FastifyInstance, config: ConfigService): Promise<void> {
  app.decorate('passkeys', new PasskeyService(app.database, resolvePasskeyConfig(config)));
  const limited = { config: { rateLimit: { max: Math.min(config.get('RATE_LIMIT_MAX'), 10), timeWindow: config.get('RATE_LIMIT_WINDOW') } } };

  app.post('/api/auth/passkeys/registration/options', { ...limited, schema: passkeySchemas.registrationOptions }, async (request) => {
    assertAllowedAuthOrigin(request, config);
    const requester = await currentPerson(app, request);
    await assertEmailProven(app, requester.user.id);
    await requireMethodChangeConfirmation(app, request);
    return successResponse(await app.passkeys.registrationOptions(requester), request.id);
  });
  // O desafio só existe para a sessão que passou pela confirmação acima, por 2 minutos.
  app.post('/api/auth/passkeys/registration/verify', { ...limited, schema: passkeySchemas.registrationVerify }, async (request) => {
    assertAllowedAuthOrigin(request, config);
    const requester = await currentPerson(app, request);
    const body = registrationVerifySchema.parse(request.body);
    await assertEmailProven(app, requester.user.id);
    // Quem ainda não tem códigos de recuperação recebe os seus junto com a chave, uma vez, na mesma transação.
    let recoveryCodes: string[] | undefined;
    const passkey = await app.passkeys.verifyRegistration(requester, body.response as RegistrationResponseJSON, body.name, (save) => enrollCredential(request, app, 'passkey_added', async (database) => {
      const saved = await save(database ?? app.database);
      const codes = totpServiceWithin(app, database);
      if ((await codes.recoveryCodes(requester.user.id)).remaining === 0) {
        ({ recoveryCodes } = await codes.generateAccountCodes(requester.user.id));
      }
      return saved;
    })).catch((error: unknown) => { throw publicTotpError(error); });
    await markEnrolledSession(request, app);
    await recordPasskeyEvent(app, request, { action: 'passkey_registered', status: 'success' });
    return successResponse({ ...passkey, ...(recoveryCodes ? { recoveryCodes } : {}) }, request.id);
  });

  app.post('/api/auth/passkeys/authentication/options', { ...limited, schema: passkeySchemas.loginOptions }, async (request) => {
    // O e-mail só tem o formato conferido: nada é procurado, e a resposta é a mesma para todos.
    emailSchema.parse(request.body);
    const options = await app.passkeys.loginOptions(passkeyOriginOf(app, request)).catch((error: unknown) => {
      request.log.error({ event: 'auth_passkey_options_failed', err: error }, 'pedido de entrada com chave de acesso não foi gravado');
      throw authTemporarilyUnavailableError();
    });
    return successResponse(options, request.id);
  });
  app.post('/api/auth/passkeys/authentication/verify', { ...limited, schema: passkeySchemas.loginVerify }, async (request, reply) => withLoginAvailable(app, () => handlePasskeyLogin(request, app, reply)));
  app.post('/api/auth/passkeys/authentication/tenant', { ...limited, schema: passkeySchemas.loginTenant }, async (request, reply) => withLoginAvailable(app, () => handlePasskeyLoginTenant(request, app, reply)));
  app.post('/api/auth/passkeys/authentication/password', { ...limited, schema: passkeySchemas.loginPassword }, async (request, reply) => withLoginAvailable(app, () => handlePasskeyLoginPassword(request, app, reply)));
  // Chave que o aparelho não acha sozinho: a senha vem primeiro, e só então sai a lista de chaves da pessoa.
  app.post('/api/auth/passkeys/authentication/password-first/options', { ...limited, schema: passkeySchemas.loginPasswordFirstOptions }, async (request) => withLoginAvailable(app, () => handlePasskeyPasswordFirst(request, app)));
  app.post('/api/auth/passkeys/authentication/password-first/verify', { ...limited, schema: passkeySchemas.loginPasswordFirstVerify }, async (request, reply) => withLoginAvailable(app, () => handlePasskeyAfterPassword(request, app, reply)));

  app.post('/api/auth/passkeys/step-up/options', { ...limited, schema: passkeySchemas.stepUpOptions }, async (request) => {
    return successResponse(await app.passkeys.stepUpOptions(await currentPerson(app, request)), request.id);
  });
  app.post('/api/auth/passkeys/step-up/verify', { ...limited, schema: passkeySchemas.stepUpVerify }, async (request) => {
    assertAllowedAuthOrigin(request, config);
    const requester = await currentPerson(app, request);
    const body = stepUpVerifySchema.parse(request.body);
    try {
      const { userVerified } = await app.passkeys.verifyStepUp(requester, body.response as AuthenticationResponseJSON);
      if (!userVerified) throw passkeyVerificationRequired();
    } catch (error) {
      await recordPasskeyEvent(app, request, { action: 'passkey_authentication_failed', status: 'denied', reasonCode: 'PASSKEY_STEP_UP_INVALID' });
      throw error;
    }
    return successResponse(await confirmIdentity(request, app, 'webauthn'), request.id);
  });

  app.get('/api/auth/passkeys', { schema: passkeySchemas.list }, async (request) => {
    const actor = requireAuthentication(request);
    // `emailProven` só explica a tela; quem protege é a recusa no cadastro.
    const [passkeys, emailProven] = await Promise.all([app.passkeys.list(actor.id), isEmailProven(app, actor.id)]);
    return successResponse({ passkeys, emailProven, canSendEmail: app.secondFactorPolicy.emailProblem() === undefined }, request.id);
  });
  app.delete('/api/auth/passkeys/:id', { ...limited, schema: passkeySchemas.remove }, async (request) => {
    assertAllowedAuthOrigin(request, config);
    const { user, requestId: sessionId } = await currentPerson(app, request);
    const { id } = idSchema.parse(request.params);
    const suspended = (await app.passkeys.list(user.id)).some((passkey) => passkey.id === id && passkey.suspended);
    await (suspended ? requireSuspendedPasskeyConfirmation : requireMethodChangeConfirmation)(app, request);
    try {
      const { revokedCount } = await accountChangesFor(app).removePasskey({ userId: user.id, passkeyId: id, sessionId, ...requestDevice(request) });
      await recordPasskeyEvent(app, request, { action: 'passkey_removed', status: 'success' });
      return successResponse({ removed: true, revokedOtherSessions: revokedCount }, request.id);
    } catch (error) {
      if (!(error instanceof AccountChangeRejected)) throw error;
      const refusal = removalRefused(error);
      await recordPasskeyEvent(app, request, { action: 'passkey_removed', status: 'failed', reasonCode: refusal.code });
      throw refusal;
    }
  });

  // Chave suspensa pela redefinição de senha: volta só com a prova do aparelho, pela sessão ou pelo bilhete da redefinição.
  app.post('/api/auth/passkeys/:id/reactivation/options', { ...limited, schema: passkeySchemas.reactivationOptions }, async (request) => {
    assertAllowedAuthOrigin(request, config);
    const requester = await currentPerson(app, request);
    const { id } = idSchema.parse(request.params);
    // A própria chave vai provar o aparelho: antes dela basta a senha, ou o código de quem tem o aplicativo.
    await requireSuspendedPasskeyConfirmation(app, request);
    return successResponse(await app.passkeys.reactivationOptions(requester, id), request.id);
  });
  app.post('/api/auth/passkeys/:id/reactivation/verify', { ...limited, schema: passkeySchemas.reactivationVerify }, async (request) => {
    assertAllowedAuthOrigin(request, config);
    const requester = await currentPerson(app, request);
    const { id } = idSchema.parse(request.params);
    const body = stepUpVerifySchema.parse(request.body);
    return successResponse(await reactivate(app, request, requester, { sessionId: requester.requestId }, id, body.response), request.id);
  });
  app.post('/api/auth/passkeys/review/options', { ...limited, schema: passkeySchemas.reviewOptions }, async (request) => {
    assertAllowedAuthOrigin(request, config);
    const body = reviewOptionsSchema.parse(request.body);
    return successResponse(await app.passkeys.reactivationOptions(await reviewer(app, request, body.ticket), body.passkeyId), request.id);
  });
  app.post('/api/auth/passkeys/review/verify', { ...limited, schema: passkeySchemas.reviewVerify }, async (request) => {
    assertAllowedAuthOrigin(request, config);
    const body = reviewVerifySchema.parse(request.body);
    const requester = await reviewer(app, request, body.ticket);
    return successResponse(await reactivate(app, request, requester, { ticketId: requester.requestId }, body.passkeyId, body.response), request.id);
  });
  app.post('/api/auth/passkeys/review/finish', { ...limited, schema: passkeySchemas.reviewFinish }, async (request) => {
    assertAllowedAuthOrigin(request, config);
    const body = reviewFinishSchema.parse(request.body);
    const { user, requestId: ticketId } = await reviewer(app, request, body.ticket);
    return successResponse(await accountChangesFor(app).finishPasskeyReview({ userId: user.id, ticketId, ...requestDevice(request) }).catch(reviewRefused), request.id);
  });
}

async function reactivate(
  app: FastifyInstance, request: FastifyRequest, requester: PasskeyRequester, proof: { sessionId: string } | { ticketId: string }, passkeyId: string, response: unknown,
) {
  return app.passkeys.verifyReactivation(requester, response as AuthenticationResponseJSON, passkeyId, (save) => (
    accountChangesFor(app).reactivatePasskey({ userId: requester.user.id, ...proof, ...requestDevice(request) }, (database) => save(database ?? app.database)).catch(reviewRefused)
  ));
}

/** Quem redefiniu a senha há pouco, pelo bilhete que recebeu na resposta. */
async function reviewer(app: FastifyInstance, request: FastifyRequest, ticket: string): Promise<PasskeyRequester> {
  const owner = await accountChangesFor(app).passkeyReviewOwner(ticket);
  if (!owner) throw reviewExpired();
  return { user: owner.user, requestId: owner.ticketId, origin: passkeyOriginOf(app, request) };
}

function reviewExpired(): PasskeyError {
  return new PasskeyError('PASSKEY_REVIEW_EXPIRED', 'O tempo desta revisão acabou. Entre na conta e reveja as chaves em Configurações > Segurança.', 410);
}

function reviewRefused(error: unknown): never {
  if (!(error instanceof AccountChangeRejected)) throw error;
  if (error.reason === 'review_unavailable') throw reviewExpired();
  throw new PublicAuthError('AUTH_SESSION_NOT_FOUND', 'Authenticated session was not found.');
}

/** Pessoa ativa e a sessão dela: cadastro, confirmação e remoção são presos à sessão. */
async function currentPerson(app: FastifyInstance, request: FastifyRequest): Promise<PasskeyRequester> {
  const actor = requireAuthentication(request);
  const sessionId = request.authContext?.sessionId;
  if (!sessionId) throw new PasskeyError('PASSKEY_SESSION_REQUIRED', 'Entre de novo para continuar.', 409);
  const user = await app.users.getUserById(actor.id);
  if (!user || user.status !== 'active') throw passkeyRefused();
  return { user, requestId: sessionId, origin: passkeyOriginOf(app, request) };
}

function removalRefused(error: AccountChangeRejected): PasskeyError | PublicAuthError {
  if (error.reason === 'passkey_not_found') return new PasskeyError('PASSKEY_NOT_FOUND', 'Chave de acesso não encontrada.', 404);
  if (error.reason === 'last_sign_in_method') {
    return lastSignInMethod('Esta é a única forma de entrar na sua conta. Cadastre outra chave de acesso ou crie uma senha antes de remover esta.');
  }
  return new PublicAuthError('AUTH_SESSION_NOT_FOUND', 'Authenticated session was not found.');
}

async function recordPasskeyEvent(app: FastifyInstance, request: FastifyRequest, event: Pick<AuthSessionAuditRecordInput, 'action' | 'status' | 'reasonCode'>): Promise<void> {
  const actor = requireAuthentication(request);
  await app.authSessionAudit.record({
    ...event,
    userId: actor.id,
    ...(actor.tenantId ? { tenantId: actor.tenantId } : {}),
    ...(actor.companyId ? { companyId: actor.companyId } : {}),
    ...(request.authContext?.sessionId ? { sessionId: request.authContext.sessionId } : {}),
    requestId: request.id,
    ...requestAuditMetadata(request),
  });
}
