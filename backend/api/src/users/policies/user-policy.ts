import type {
  User,
  UserContext,
  UserValidationCode,
  UserValidationResult,
} from '../context/index.js';

export type UserPolicyInput = {
  user: User | undefined;
  tokenUserId?: string;
};

export class UserPolicy {
  validateActive(input: UserPolicyInput): UserValidationResult {
    if (!input.user) {
      return invalid('USER_NOT_FOUND', 'User was not found.');
    }

    if (!input.user.email.trim()) {
      return invalid('USER_EMAIL_REQUIRED', 'User email is required.');
    }

    if (input.user.email !== normalizeUserEmail(input.user.email)) {
      return invalid('USER_EMAIL_NOT_NORMALIZED', 'User email must be normalized.');
    }

    if (input.tokenUserId && input.user.id !== input.tokenUserId) {
      return invalid('USER_ID_MISMATCH', 'Token user does not match resolved user.');
    }

    if (input.user.status === 'suspended') {
      return invalid('USER_SUSPENDED', 'Suspended users cannot authenticate.');
    }

    if (input.user.status === 'blocked') {
      return invalid('USER_BLOCKED', 'Blocked users cannot authenticate.');
    }

    if (input.user.status === 'pending') {
      return invalid('USER_PENDING', 'Pending users cannot authenticate.');
    }

    if (input.user.status !== 'active') {
      return invalid('USER_INACTIVE', 'Inactive users cannot authenticate.');
    }

    return {
      valid: true,
      context: buildSafeUserContext(input.user),
    };
  }
}

export function normalizeUserEmail(email: string): string {
  return email.trim().toLowerCase();
}

export function buildSafeUserContext(user: User): UserContext {
  const safeUser: User = {
    id: user.id,
    email: normalizeUserEmail(user.email),
    status: user.status,
    profile: { ...user.profile },
    createdAt: user.createdAt,
    updatedAt: user.updatedAt,
    ...(user.lastLoginAt ? { lastLoginAt: user.lastLoginAt } : {}),
  };

  return {
    userId: safeUser.id,
    email: safeUser.email,
    status: safeUser.status,
    profile: { ...safeUser.profile },
    user: safeUser,
  };
}

function invalid(code: UserValidationCode, message: string): UserValidationResult {
  return {
    valid: false,
    code,
    message,
  };
}
