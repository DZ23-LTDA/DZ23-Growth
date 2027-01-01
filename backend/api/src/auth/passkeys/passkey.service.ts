import { randomUUID } from 'node:crypto';
import { and, desc, eq, gt, isNotNull, isNull, lt, lte, or, sql } from 'drizzle-orm';
import {
  generateAuthenticationOptions,
  generateRegistrationOptions,
  verifyAuthenticationResponse,
  verifyRegistrationResponse,
} from '@simplewebauthn/server';

import { passkeyChallenges, userPasskeys } from './passkey.schema.js';

import type { DatabaseService } from '../../database/index.js';
import type { User } from '../../users/index.js';
import type { PasskeyConfig } from './passkey-config.js';
import type { AuthenticationResponseJSON, RegistrationResponseJSON } from '@simplewebauthn/server';

/*
 * O desafio vale uma vez, por 2 minutos, para a finalidade, o endereço e (com a pessoa conhecida) a pessoa e a sessão que o
 * pediu. O da entrada nasce sem pessoa e sem lista de chaves: a resposta é a mesma para todo e-mail, exista a conta ou não.
 * As opções pedem `preferred`: a resposta diz se a chave conferiu a pessoa (biometria ou PIN), e quem chama decide o
 * que isso libera. Sem essa conferência, a chave prova só que a pessoa tem o aparelho.
 */
type Purpose = 'registration' | 'authentication' | 'step_up' | 'reactivation';
type PasskeyRow = typeof userPasskeys.$inferSelect;
export type PasskeyCommit = (save: (database: DatabaseService) => Promise<PasskeyRow>) => Promise<PasskeyRow>;
/** Quem está com a pessoa: a sessão dela ou o bilhete da redefinição de senha. `origin` é um dos endereços da configuração. */
export type PasskeyRequester = { user: User; requestId: string; origin: string };
export type PublicPasskey = ReturnType<typeof publicPasskey>;
export type VerifiedPasskey = { id: string; userVerified: boolean };

type ChallengeOwner = { userId: string; requestId: string };

const CHALLENGE_TTL_MS = 2 * 60_000;

export class PasskeyService {
  constructor(
    private readonly database: DatabaseService,
    private readonly config: PasskeyConfig,
    private readonly now: () => Date = () => new Date(),
  ) {}

  /** O endereço do pedido, se for exatamente um dos configurados. Sem cabeçalho (só fora de produção), o do site. */
  originFor(header: string | undefined, production: boolean): string {
    const { site, admin } = this.config.origins;
    if (!header && !production) return site;
    if (header === site || (admin !== undefined && header === admin)) return header;
    throw new PasskeyError('PASSKEY_ORIGIN_NOT_ALLOWED', 'A chave de acesso não funciona neste endereço.', 403);
  }

  async registrationOptions({ user, requestId, origin }: PasskeyRequester) {
    const passkeys = await this.listRows(user.id);
    const options = await generateRegistrationOptions({
      rpName: this.config.rpName,
      rpID: this.config.rpId,
      userID: Buffer.from(user.id, 'utf8'),
      userName: user.email,
      userDisplayName: user.profile.displayName ?? user.email,
      timeout: 120_000,
      attestationType: 'none',
      excludeCredentials: passkeys.map((passkey) => ({ id: passkey.credentialId, transports: transports(passkey.transports) })),
      // A entrada não diz ao navegador quais chaves procurar: a nova tem de ser das que o aparelho acha sozinho.
      authenticatorSelection: { residentKey: 'required', userVerification: 'preferred' },
    });
    await this.saveChallenge('registration', options.challenge, origin, { userId: user.id, requestId });
    return options;
  }

  /** `commit` escolhe onde a chave é gravada (a rota usa a fila da pessoa); o desafio é gasto antes, mesmo se falhar. Recusa ao gravar desfaz tudo, inclusive o aviso. */
  async verifyRegistration({ user, requestId, origin }: PasskeyRequester, response: RegistrationResponseJSON, name: string, commit: PasskeyCommit = (save) => save(this.database)) {
    const challenge = await this.consumeChallenge('registration', response, origin, { userId: user.id, requestId });
    const verification = await verifyRegistrationResponse({
      response,
      expectedChallenge: challenge,
      expectedOrigin: origin,
      expectedRPID: this.config.rpId,
      requireUserPresence: true,
      requireUserVerification: false,
    }).catch(() => undefined);
    if (!verification?.verified) throw new PasskeyError('PASSKEY_REGISTRATION_INVALID', 'Não foi possível conferir a chave de acesso. Comece de novo.', 400);
    const credential = verification.registrationInfo.credential;
    return publicPasskey(await commit(async (database) => {
      const [saved] = await database.getClient().insert(userPasskeys).values({
        id: randomUUID(), userId: user.id, credentialId: credential.id,
        publicKey: Buffer.from(credential.publicKey).toString('base64url'), counter: credential.counter,
        transports: credential.transports ?? response.response.transports ?? [],
        deviceType: verification.registrationInfo.credentialDeviceType,
        backedUp: verification.registrationInfo.credentialBackedUp,
        name: sanitizeName(name), createdAt: this.now(),
      }).onConflictDoNothing({ target: userPasskeys.credentialId }).returning().execute();
      if (!saved) throw new PasskeyError('PASSKEY_ALREADY_REGISTERED', 'Esta chave de acesso já está cadastrada.', 409);
      return saved;
    }));
  }

  /** Entrada: não recebe o e-mail nem procura a pessoa, e a lista vai sempre vazia. O aparelho acha a própria chave. */
  async loginOptions(origin: string) {
    const options = await generateAuthenticationOptions({ rpID: this.config.rpId, timeout: 120_000, userVerification: 'preferred', allowCredentials: [] });
    await this.saveChallenge('authentication', options.challenge, origin);
    return options;
  }

  /** Entrada de quem já provou a senha: a lista verdadeira, para a chave que o aparelho não acha sozinho. `requestId` é o login em andamento. */
  async loginOptionsAfterPassword(requester: PasskeyRequester) {
    return this.optionsFor('authentication', (await this.listRows(requester.user.id)).filter((passkey) => !passkey.suspendedAt), requester);
  }

  /** Confirmação de quem já está dentro: só com as chaves ativas dela. */
  async stepUpOptions({ user, requestId, origin }: PasskeyRequester) {
    return this.optionsFor('step_up', (await this.listRows(user.id)).filter((passkey) => !passkey.suspendedAt), { user, requestId, origin });
  }

  /** Prova de que a pessoa está com o aparelho de uma chave suspensa. */
  async reactivationOptions(requester: PasskeyRequester, passkeyId: string) {
    const passkey = (await this.listRows(requester.user.id)).find((row) => row.id === passkeyId && row.suspendedAt);
    if (!passkey) throw new PasskeyError('PASSKEY_NOT_FOUND', 'Chave de acesso não encontrada.', 404);
    return this.optionsFor('reactivation', [passkey], requester);
  }

  /** O desafio é gasto primeiro, exista a pessoa ou não: a recusa seguinte é uma só. */
  async verifyLogin(user: User | undefined, response: AuthenticationResponseJSON, origin: string): Promise<VerifiedPasskey> {
    const challenge = await this.consumeChallenge('authentication', response, origin);
    return this.verifyActive(user, response, origin, challenge);
  }

  async verifyLoginAfterPassword({ user, requestId, origin }: PasskeyRequester, response: AuthenticationResponseJSON): Promise<VerifiedPasskey> {
    const challenge = await this.consumeChallenge('authentication', response, origin, { userId: user.id, requestId });
    return this.verifyActive(user, response, origin, challenge);
  }

  async verifyStepUp({ user, requestId, origin }: PasskeyRequester, response: AuthenticationResponseJSON): Promise<VerifiedPasskey> {
    const challenge = await this.consumeChallenge('step_up', response, origin, { userId: user.id, requestId });
    return this.verifyActive(user, response, origin, challenge);
  }

  /** `commit` reativa na fila da pessoa, onde a sessão ou o bilhete é conferido de novo. */
  async verifyReactivation({ user, requestId, origin }: PasskeyRequester, response: AuthenticationResponseJSON, passkeyId: string, commit: PasskeyCommit): Promise<PublicPasskey> {
    const challenge = await this.consumeChallenge('reactivation', response, origin, { userId: user.id, requestId });
    const { passkey, advance } = await this.checkSignature(user, response, origin, challenge);
    if (!passkey.suspendedAt || passkey.id !== passkeyId) throw refused();
    return publicPasskey(await commit(async (database) => {
      const [saved] = await database.getClient().update(userPasskeys).set({ ...advance.values, suspendedAt: null })
        .where(and(eq(userPasskeys.id, passkey.id), eq(userPasskeys.userId, user.id), isNotNull(userPasskeys.suspendedAt), advance.where)).returning().execute();
      if (!saved) throw refused();
      return saved;
    }));
  }

  private async optionsFor(purpose: Purpose, passkeys: PasskeyRow[], { user, requestId, origin }: PasskeyRequester) {
    if (passkeys.length === 0) throw new PasskeyError('PASSKEY_NOT_FOUND', 'Chave de acesso não encontrada.', 404);
    const options = await generateAuthenticationOptions({
      rpID: this.config.rpId, timeout: 120_000, userVerification: 'preferred',
      allowCredentials: passkeys.map((passkey) => ({ id: passkey.credentialId, transports: transports(passkey.transports) })),
    });
    await this.saveChallenge(purpose, options.challenge, origin, { userId: user.id, requestId });
    return options;
  }

  private async verifyActive(user: User | undefined, response: AuthenticationResponseJSON, origin: string, challenge: string): Promise<VerifiedPasskey> {
    if (!user) throw refused();
    const { passkey, userVerified, advance } = await this.checkSignature(user, response, origin, challenge);
    const updated = await this.database.getClient().update(userPasskeys).set(advance.values)
      .where(and(eq(userPasskeys.id, passkey.id), eq(userPasskeys.userId, user.id), isNull(userPasskeys.suspendedAt), advance.where)).returning({ id: userPasskeys.id }).execute();
    if (updated.length === 0) throw refused();
    return { id: passkey.id, userVerified };
  }

  private async checkSignature(user: User, response: AuthenticationResponseJSON, origin: string, challenge: string) {
    if (typeof response.id !== 'string') throw refused();
    // O aparelho diz de quem é a chave; se disser, tem de ser desta pessoa.
    const handle = response.response.userHandle;
    if (handle && handle !== Buffer.from(user.id, 'utf8').toString('base64url')) throw refused();
    const [passkey] = await this.database.getClient().select().from(userPasskeys).where(and(eq(userPasskeys.userId, user.id), eq(userPasskeys.credentialId, response.id))).limit(1).execute();
    if (!passkey) throw refused();
    const verification = await verifyAuthenticationResponse({
      response, expectedChallenge: challenge, expectedOrigin: origin, expectedRPID: this.config.rpId,
      credential: { id: passkey.credentialId, publicKey: Buffer.from(passkey.publicKey, 'base64url'), counter: passkey.counter, transports: transports(passkey.transports) },
      requireUserVerification: false,
    }).catch(() => undefined);
    if (!verification?.verified) throw refused();
    // O contador só anda para a frente, conferido na própria gravação. Chave que não conta fica sempre em zero.
    const { newCounter, userVerified } = verification.authenticationInfo;
    return {
      passkey, userVerified,
      advance: {
        values: { counter: newCounter, lastUsedAt: this.now() },
        where: newCounter === 0 ? eq(userPasskeys.counter, 0) : lt(userPasskeys.counter, newCounter),
      },
    };
  }

  /** Todas, com as suspensas marcadas. */
  async list(userId: string) { return (await this.listRows(userId)).map(publicPasskey); }

  /** As que valem para entrar e confirmar. */
  async listActive(userId: string) { return (await this.list(userId)).filter((passkey) => !passkey.suspended); }

  private listRows(userId: string) { return this.database.getClient().select().from(userPasskeys).where(eq(userPasskeys.userId, userId)).orderBy(desc(userPasskeys.createdAt)).execute(); }

  /** Apaga os vencidos. Com a pessoa conhecida, o pedido novo da mesma sessão (ou bilhete) substitui o anterior. */
  private async saveChallenge(purpose: Purpose, challenge: string, origin: string, owner?: ChallengeOwner) {
    await this.database.getClient().transaction(async (tx) => {
      if (owner) {
        await tx.delete(passkeyChallenges).where(and(eq(passkeyChallenges.userId, owner.userId), or(
          lte(passkeyChallenges.expiresAt, this.now()),
          and(eq(passkeyChallenges.purpose, purpose), eq(passkeyChallenges.sessionId, owner.requestId)),
        )));
      } else {
        // Em porções e sem esperar por quem já está limpando: pedidos simultâneos não formam fila.
        await tx.execute(sql`DELETE FROM ${passkeyChallenges} WHERE id IN (
          SELECT id FROM ${passkeyChallenges} WHERE user_id IS NULL AND expires_at <= ${this.now().toISOString()}::timestamptz ORDER BY expires_at LIMIT 100 FOR UPDATE SKIP LOCKED)`);
      }
      await tx.insert(passkeyChallenges).values({
        id: randomUUID(), userId: owner?.userId ?? null, challenge, purpose, sessionId: owner?.requestId ?? null, origin, attempts: 0,
        expiresAt: new Date(this.now().getTime() + CHALLENGE_TTL_MS), createdAt: this.now(),
      });
    });
  }

  /** Acha o desafio que a chave assinou e o gasta na mesma escrita: a resposta repetida não encontra mais nada. */
  private async consumeChallenge(purpose: Purpose, response: RegistrationResponseJSON | AuthenticationResponseJSON, origin: string, owner?: ChallengeOwner): Promise<string> {
    const signed = signedChallenge(response);
    const rows = signed ? await this.database.getClient().update(passkeyChallenges).set({ consumedAt: this.now(), attempts: 1 }).where(and(
      eq(passkeyChallenges.challenge, signed), eq(passkeyChallenges.purpose, purpose), eq(passkeyChallenges.origin, origin),
      ...(owner ? [eq(passkeyChallenges.userId, owner.userId), eq(passkeyChallenges.sessionId, owner.requestId)] : [isNull(passkeyChallenges.userId), isNull(passkeyChallenges.sessionId)]),
      isNull(passkeyChallenges.consumedAt), gt(passkeyChallenges.expiresAt, this.now()),
    )).returning({ challenge: passkeyChallenges.challenge }).execute() : [];
    if (!rows[0]) throw new PasskeyError('PASSKEY_CHALLENGE_INVALID', 'Este pedido expirou ou já foi usado. Comece de novo.', 400);
    return rows[0].challenge;
  }
}

function signedChallenge(response: RegistrationResponseJSON | AuthenticationResponseJSON): string | undefined {
  try {
    const clientData = JSON.parse(Buffer.from(response.response.clientDataJSON, 'base64url').toString('utf8')) as { challenge?: unknown };
    return typeof clientData.challenge === 'string' ? clientData.challenge : undefined;
  } catch {
    return undefined;
  }
}

function refused(): PasskeyError {
  return new PasskeyError('PASSKEY_AUTHENTICATION_INVALID', 'Não foi possível entrar com esta chave de acesso.', 401);
}

export class PasskeyError extends Error { constructor(readonly code: string, message: string, readonly statusCode: number) { super(message); this.name = 'PasskeyError'; } }
function sanitizeName(value: string): string { return value.replace(/[^\p{L}\p{N}\s._-]/gu, '').trim().slice(0, 80) || 'Minha chave de acesso'; }
function transports(value: unknown): ('ble' | 'cable' | 'hybrid' | 'internal' | 'nfc' | 'smart-card' | 'usb')[] { return Array.isArray(value) ? value.filter((item): item is ReturnType<typeof transports>[number] => typeof item === 'string' && ['ble','cable','hybrid','internal','nfc','smart-card','usb'].includes(item)) : []; }
export function publicPasskey(row: Pick<PasskeyRow, 'id' | 'name' | 'deviceType' | 'backedUp' | 'createdAt' | 'lastUsedAt' | 'suspendedAt'>) {
  return {
    id: row.id, name: row.name, deviceType: row.deviceType, backedUp: row.backedUp, suspended: row.suspendedAt !== null,
    createdAt: row.createdAt.toISOString(), ...(row.lastUsedAt ? { lastUsedAt: row.lastUsedAt.toISOString() } : {}),
  };
}
