import { createRemoteJWKSet, errors, jwtVerify } from 'jose';
import type { JWTVerifyGetKey } from 'jose';

export type VerifiedGoogleIdentity = {
  subject: string;
  email: string;
  name: string;
  picture?: string;
};

export class GoogleIdentityError extends Error {
  constructor(readonly code: string, message: string, readonly statusCode = 401) {
    super(message);
    this.name = 'GoogleIdentityError';
  }
}

const googleJwks = createRemoteJWKSet(new URL('https://www.googleapis.com/oauth2/v3/certs'), {
  timeoutDuration: 5_000,
  cooldownDuration: 30_000,
  cacheMaxAge: 10 * 60 * 1_000,
});

/** Falha ao buscar as chaves do Google (rede, tempo ou resposta estranha): o token não chegou a ser conferido. */
const KEYS_UNAVAILABLE: ReadonlySet<string> = new Set([errors.JWKSTimeout.code, errors.JWKSInvalid.code, errors.JOSEError.code]);

/** Token recusado sai como `GoogleIdentityError`; o que impediu a conferência sobe como veio. */
export async function verifyGoogleIdToken(
  idToken: string,
  clientId: string,
  keySet: JWTVerifyGetKey = googleJwks,
): Promise<VerifiedGoogleIdentity> {
  try {
    const { payload } = await jwtVerify(idToken, keySet, {
      algorithms: ['RS256'],
      audience: clientId,
      issuer: ['https://accounts.google.com', 'accounts.google.com'],
      clockTolerance: 5,
    });
    const subject = typeof payload.sub === 'string' ? payload.sub.trim() : '';
    const email = typeof payload.email === 'string' ? payload.email.trim().toLowerCase() : '';
    const name = typeof payload.name === 'string' ? payload.name.trim() : '';
    if (!subject || !email || payload.email_verified !== true) {
      throw new GoogleIdentityError('GOOGLE_IDENTITY_UNVERIFIED', 'O Google não confirmou este e-mail.');
    }
    return {
      subject,
      email,
      name: name || email.split('@')[0] || 'Usuário',
      ...(typeof payload.picture === 'string' && payload.picture.startsWith('https://')
        ? { picture: payload.picture }
        : {}),
    };
  } catch (error) {
    if (error instanceof GoogleIdentityError || !(error instanceof errors.JOSEError) || KEYS_UNAVAILABLE.has(error.code)) throw error;
    throw new GoogleIdentityError('GOOGLE_TOKEN_INVALID', 'Não foi possível validar a autenticação do Google.');
  }
}
