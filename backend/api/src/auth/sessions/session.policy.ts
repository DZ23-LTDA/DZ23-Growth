import { hashAuthAttemptValue } from '../attempts/index.js';

import type { AuthSessionMetadata } from './session.types.js';

export type SessionPolicyOptions = {
  accessTokenTtlSeconds?: number;
  refreshTokenTtlSeconds?: number;
};

export type SessionPolicyConfig = {
  accessTokenTtlSeconds: number;
  refreshTokenTtlSeconds: number;
  refreshRotationRequired: true;
};

export class SessionPolicy {
  readonly config: SessionPolicyConfig;

  constructor(options: SessionPolicyOptions = {}) {
    this.config = {
      accessTokenTtlSeconds: options.accessTokenTtlSeconds ?? 15 * 60,
      refreshTokenTtlSeconds: options.refreshTokenTtlSeconds ?? 30 * 24 * 60 * 60,
      refreshRotationRequired: true,
    };
  }

  sanitizeMetadata(input: {
    deviceId?: string;
    deviceName?: string;
    ip?: string;
    userAgent?: string;
  } = {}): AuthSessionMetadata {
    return {
      ...(input.deviceId?.trim() ? { deviceId: input.deviceId.trim().slice(0, 120) } : {}),
      ...(input.deviceName?.trim() ? { deviceName: input.deviceName.trim().slice(0, 120) } : {}),
      ...(input.ip?.trim() ? { ipHash: hashAuthAttemptValue(input.ip) } : {}),
      ...(input.userAgent?.trim() ? { userAgentHash: hashAuthAttemptValue(input.userAgent) } : {}),
    };
  }

  accessTokenExpiresAt(now = new Date()): Date {
    return new Date(now.getTime() + this.config.accessTokenTtlSeconds * 1000);
  }

  refreshTokenExpiresAt(now = new Date()): Date {
    return new Date(now.getTime() + this.config.refreshTokenTtlSeconds * 1000);
  }
}
