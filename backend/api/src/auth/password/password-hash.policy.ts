import { normalizeUserEmail } from '../../users/index.js';

import type {
  PasswordHashPolicyDecision,
  PasswordHashPolicyInput,
} from './password.types.js';

const commonPasswords = new Set([
  'password',
  'password123',
  'password1234',
  '123456',
  '123456789',
  'qwerty123',
  'admin123',
  'letmein123',
]);

export class DefaultPasswordHashPolicy {
  validate(input: PasswordHashPolicyInput): PasswordHashPolicyDecision {
    const password = input.password;
    const normalizedPassword = password.trim().toLowerCase();

    if (!password) {
      return denied('PASSWORD_EMPTY', 'Password is required.');
    }

    if (password.length < 12) {
      return denied('PASSWORD_TOO_SHORT', 'Password must have at least 12 characters.');
    }

    if (commonPasswords.has(normalizedPassword)) {
      return denied('PASSWORD_COMMON', 'Password is too common.');
    }

    if (input.email) {
      const email = normalizeUserEmail(input.email);
      const localPart = email.split('@')[0] ?? email;
      if (email && (normalizedPassword.includes(email) || normalizedPassword.includes(localPart))) {
        return denied('PASSWORD_CONTAINS_EMAIL', 'Password must not contain the user email.');
      }
    }

    if (input.userName) {
      const normalizedName = input.userName.trim().toLowerCase();
      if (normalizedName && normalizedPassword.includes(normalizedName)) {
        return denied('PASSWORD_CONTAINS_NAME', 'Password must not contain the user name.');
      }
    }

    return { allowed: true };
  }
}

function denied(
  code: Exclude<PasswordHashPolicyDecision, { allowed: true }>['code'],
  message: string,
): PasswordHashPolicyDecision {
  return {
    allowed: false,
    code,
    message,
  };
}
