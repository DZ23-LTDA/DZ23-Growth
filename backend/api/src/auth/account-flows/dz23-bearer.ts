import { AccountFlowError } from './account-flow.errors.js';

import type { JwtAuthAdapter, AuthClaims } from '../../security/index.js';

export type Dz23BearerValidationResult =
  | {
      ok: true;
      claims: AuthClaims;
    }
  | {
      ok: false;
      code: 'SOFIA_BEARER_REQUIRED' | 'SOFIA_BEARER_INVALID';
      message: string;
    };

export async function validateDz23Bearer(
  authorization: string | undefined,
  jwt: JwtAuthAdapter,
): Promise<Dz23BearerValidationResult> {
  const token = extractBearerToken(authorization);
  if (!token) {
    return {
      ok: false,
      code: 'SOFIA_BEARER_REQUIRED',
      message: 'Bearer token obrigatorio.',
    };
  }

  const validation = await jwt.validateToken(token);
  if (!validation.valid || !validation.authClaims) {
    return {
      ok: false,
      code: 'SOFIA_BEARER_INVALID',
      message: 'Bearer token invalido.',
    };
  }

  return {
    ok: true,
    claims: validation.authClaims,
  };
}

export async function requireDz23Bearer(
  authorization: string | undefined,
  jwt: JwtAuthAdapter,
): Promise<AuthClaims> {
  const result = await validateDz23Bearer(authorization, jwt);

  if (!result.ok) {
    throw new AccountFlowError(result.code, result.message);
  }

  return result.claims;
}

function extractBearerToken(authorization: string | undefined): string | undefined {
  if (!authorization) {
    return undefined;
  }

  const [scheme, token, ...extra] = authorization.trim().split(/\s+/u);
  if (scheme !== 'Bearer' || !token || extra.length > 0) {
    return undefined;
  }

  return token;
}
