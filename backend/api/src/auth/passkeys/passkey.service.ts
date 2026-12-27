import { randomBytes, randomUUID } from 'node:crypto';
import { and, desc, eq, gt, isNull } from 'drizzle-orm';
import {
  generateAuthenticationOptions,
  generateRegistrationOptions,
  verifyAuthenticationResponse,
  verifyRegistrationResponse,
} from '@simplewebauthn/server';

import { passkeyChallenges, userPasskeys } from './passkey.schema.js';

import type { DatabaseService } from '../../database/index.js';
import type { User } from '../../users/index.js';
import type { AuthenticationResponseJSON, RegistrationResponseJSON } from '@simplewebauthn/server';

type Purpose = 'registration' | 'authentication';
type PasskeyRow = typeof userPasskeys.$inferSelect;
export type PasskeyCommit = (save: (database: DatabaseService) => Promise<PasskeyRow[]>) => Promise<PasskeyRow[]>;
export type PasskeyConfig = { rpName: string; rpId: string; origin: string };

export class PasskeyService {
  constructor(private readonly database: DatabaseService, private readonly config: PasskeyConfig, private readonly now: () => Date = () => new Date()) {}

  async registrationOptions(user: User) {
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
      authenticatorSelection: { residentKey: 'required', userVerification: 'required' },
    });
    await this.replaceChallenge(user.id, 'registration', options.challenge);
    return options;
  }

  /** `commit` escolhe onde a chave é gravada (a rota usa a fila da pessoa); o desafio é gasto antes, mesmo se falhar. */
  async verifyRegistration(user: User, response: RegistrationResponseJSON, name: string, commit: PasskeyCommit = (save) => save(this.database)) {
    const challenge = await this.consumeChallenge(user.id, 'registration');
    const verification = await verifyRegistrationResponse({
      response,
      expectedChallenge: challenge,
      expectedOrigin: this.config.origin,
      expectedRPID: this.config.rpId,
      requireUserPresence: true,
      requireUserVerification: true,
    });
    if (!verification.verified) throw new PasskeyError('PASSKEY_REGISTRATION_INVALID', 'A passkey não pôde ser verificada.', 400);
    const credential = verification.registrationInfo.credential;
    const rows = await commit((database) => database.getClient().insert(userPasskeys).values({
      id: randomUUID(), userId: user.id, credentialId: credential.id,
      publicKey: Buffer.from(credential.publicKey).toString('base64url'), counter: credential.counter,
      transports: credential.transports ?? response.response.transports ?? [],
      deviceType: verification.registrationInfo.credentialDeviceType,
      backedUp: verification.registrationInfo.credentialBackedUp,
      name: sanitizeName(name), createdAt: this.now(),
    }).onConflictDoNothing({ target: userPasskeys.credentialId }).returning().execute());
    if (!rows[0]) throw new PasskeyError('PASSKEY_ALREADY_REGISTERED', 'Esta passkey já está cadastrada.', 409);
    return publicPasskey(rows[0]);
  }

  async authenticationOptions(user?: User) {
    const passkeys = user ? await this.listRows(user.id) : [];
    const allowCredentials = passkeys.length
      ? passkeys.map((passkey) => ({ id: passkey.credentialId, transports: transports(passkey.transports) }))
      : [{ id: randomBytes(32).toString('base64url') }];
    const options = await generateAuthenticationOptions({ rpID: this.config.rpId, timeout: 120_000, userVerification: 'required', allowCredentials });
    if (user && passkeys.length) await this.replaceChallenge(user.id, 'authentication', options.challenge);
    return options;
  }

  async verifyAuthentication(user: User, response: AuthenticationResponseJSON) {
    const rows = await this.database.getClient().select().from(userPasskeys).where(and(eq(userPasskeys.userId, user.id), eq(userPasskeys.credentialId, response.id))).limit(1).execute();
    const passkey = rows[0];
    if (!passkey) throw new PasskeyError('PASSKEY_AUTHENTICATION_INVALID', 'Não foi possível autenticar com esta passkey.', 401);
    const challenge = await this.consumeChallenge(user.id, 'authentication');
    const verification = await verifyAuthenticationResponse({
      response, expectedChallenge: challenge, expectedOrigin: this.config.origin, expectedRPID: this.config.rpId,
      credential: { id: passkey.credentialId, publicKey: Buffer.from(passkey.publicKey, 'base64url'), counter: passkey.counter, transports: transports(passkey.transports) },
      requireUserVerification: true,
    });
    if (!verification.verified || !verification.authenticationInfo.userVerified) throw new PasskeyError('PASSKEY_AUTHENTICATION_INVALID', 'Não foi possível autenticar com esta passkey.', 401);
    await this.database.getClient().update(userPasskeys).set({ counter: verification.authenticationInfo.newCounter, lastUsedAt: this.now() }).where(and(eq(userPasskeys.id, passkey.id), eq(userPasskeys.userId, user.id))).execute();
    return publicPasskey({ ...passkey, lastUsedAt: this.now() });
  }

  async list(userId: string) { return (await this.listRows(userId)).map(publicPasskey); }
  async remove(userId: string, id: string): Promise<boolean> {
    const rows = await this.database.getClient().delete(userPasskeys).where(and(eq(userPasskeys.id, id), eq(userPasskeys.userId, userId))).returning({ id: userPasskeys.id }).execute();
    return rows.length > 0;
  }

  private listRows(userId: string) { return this.database.getClient().select().from(userPasskeys).where(eq(userPasskeys.userId, userId)).orderBy(desc(userPasskeys.createdAt)).execute(); }
  private async replaceChallenge(userId: string, purpose: Purpose, challenge: string) {
    await this.database.getClient().transaction(async (tx) => {
      await tx.update(passkeyChallenges).set({ consumedAt: this.now() }).where(and(eq(passkeyChallenges.userId, userId), eq(passkeyChallenges.purpose, purpose), isNull(passkeyChallenges.consumedAt)));
      await tx.insert(passkeyChallenges).values({ id: randomUUID(), userId, challenge, purpose, attempts: 0, expiresAt: new Date(this.now().getTime() + 2 * 60_000), createdAt: this.now() });
    });
  }
  private async consumeChallenge(userId: string, purpose: Purpose): Promise<string> {
    return this.database.getClient().transaction(async (tx) => {
      const rows = await tx.select().from(passkeyChallenges).where(and(eq(passkeyChallenges.userId, userId), eq(passkeyChallenges.purpose, purpose), isNull(passkeyChallenges.consumedAt), gt(passkeyChallenges.expiresAt, this.now()))).orderBy(desc(passkeyChallenges.createdAt)).limit(1).for('update');
      const challenge = rows[0];
      if (!challenge) throw new PasskeyError('PASSKEY_CHALLENGE_INVALID', 'O desafio expirou. Inicie novamente.', 400);
      await tx.update(passkeyChallenges).set({ consumedAt: this.now(), attempts: challenge.attempts + 1 }).where(and(eq(passkeyChallenges.id, challenge.id), isNull(passkeyChallenges.consumedAt)));
      return challenge.challenge;
    });
  }
}

export class PasskeyError extends Error { constructor(readonly code: string, message: string, readonly statusCode: number) { super(message); this.name = 'PasskeyError'; } }
function sanitizeName(value: string): string { return value.replace(/[^\p{L}\p{N}\s._-]/gu, '').trim().slice(0, 80) || 'Minha passkey'; }
function transports(value: unknown): ('ble' | 'cable' | 'hybrid' | 'internal' | 'nfc' | 'smart-card' | 'usb')[] { return Array.isArray(value) ? value.filter((item): item is ReturnType<typeof transports>[number] => typeof item === 'string' && ['ble','cable','hybrid','internal','nfc','smart-card','usb'].includes(item)) : []; }
function publicPasskey(row: { id: string; name: string; deviceType: string; backedUp: boolean; createdAt: Date; lastUsedAt: Date | null }) { return { id: row.id, name: row.name, deviceType: row.deviceType, backedUp: row.backedUp, createdAt: row.createdAt.toISOString(), ...(row.lastUsedAt ? { lastUsedAt: row.lastUsedAt.toISOString() } : {}) }; }
