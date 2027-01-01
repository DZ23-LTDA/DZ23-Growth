import { AuthPluginError } from '../../../security/auth/auth-errors.js';
import { hashAuthAttemptValue } from '../../../auth/index.js';
import { internalSuccess } from '../internal-route.helpers.js';
import { internalAuthRefreshSchema } from './internal-auth.schemas.js';

import type { FastifyRequest } from 'fastify';
import type { SuccessResponse } from '../../../core/responses.js';
import type { SessionsService, TokenIssuer, TokenPair } from '../../../auth/index.js';

export type InternalAuthRefreshResult = TokenPair & {
  sessionId: string;
  refreshTokenVersion: number;
};

export type InternalAuthRefreshHandlerDependencies = {
  sessions: SessionsService;
  tokenIssuer: TokenIssuer;
};

export async function handleInternalAuthRefresh(
  request: FastifyRequest,
  dependencies: InternalAuthRefreshHandlerDependencies,
): Promise<SuccessResponse<InternalAuthRefreshResult>> {
  const body = internalAuthRefreshSchema.parse(request.body);
  const validation = await dependencies.sessions.validateSession(body.sessionId);

  if (!validation.valid) {
    throw refreshErrorFromCode(validation.code);
  }

  const device = {
    ipHash: hashAuthAttemptValue(request.ip),
    ...(typeof request.headers['user-agent'] === 'string'
      ? { userAgentHash: hashAuthAttemptValue(request.headers['user-agent']) }
      : {}),
  };
  const tokenResult = await dependencies.tokenIssuer.issueTokenPair({
    session: validation.session,
    allowedRoles: [validation.session.role],
    renewal: { presentedToken: body.refreshToken, ...(body.attemptId ? { attemptId: body.attemptId } : {}), ...device },
  });

  if (!tokenResult.success) {
    throw new AuthPluginError('AUTH_REFRESH_INVALID', 'Refresh token is invalid.');
  }

  const rotation = await dependencies.sessions.rotateRefreshToken({
    sessionId: body.sessionId,
    refreshToken: body.refreshToken,
    newRefreshToken: tokenResult.tokens.refreshToken,
    issuedForSession: dependencies.tokenIssuer.isRefreshTokenOf(body.sessionId, body.refreshToken),
    audit: { requestId: request.id, ...device },
  });

  if (!rotation.success) {
    throw refreshErrorFromCode(rotation.code);
  }

  return internalSuccess(request, {
    accessToken: tokenResult.tokens.accessToken,
    refreshToken: rotation.refreshToken,
    tokenType: tokenResult.tokens.tokenType,
    expiresIn: tokenResult.tokens.expiresIn,
    issued: true,
    sessionId: rotation.session.id,
    refreshTokenVersion: rotation.refreshTokenVersion,
  });
}

function refreshErrorFromCode(code: string): AuthPluginError {
  if (code === 'SESSION_EXPIRED') {
    return new AuthPluginError('AUTH_REFRESH_SESSION_EXPIRED', 'Refresh session expired.');
  }

  if (code === 'SESSION_REVOKED') {
    return new AuthPluginError('AUTH_REFRESH_SESSION_REVOKED', 'Refresh session revoked.');
  }

  if (code === 'REFRESH_TOKEN_REUSED') {
    return new AuthPluginError('AUTH_REFRESH_REUSED', 'Refresh token was reused.');
  }

  return new AuthPluginError('AUTH_REFRESH_INVALID', 'Refresh token is invalid.');
}
