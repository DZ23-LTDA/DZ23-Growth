import type { LoginPolicyDecision } from '../login/index.js';

export type LoginPolicyOptions = {
  maxRecentFailures?: number;
};

export class DefaultLoginPolicy {
  private readonly maxRecentFailures: number;

  constructor(options: LoginPolicyOptions = {}) {
    this.maxRecentFailures = options.maxRecentFailures ?? 5;
  }

  evaluate(input: {
    email: string;
    password: string;
    recentFailures: number;
    user?: { status: string };
  }): LoginPolicyDecision {
    if (!input.email.trim()) {
      return denied('LOGIN_INVALID_INPUT', 'Email is required.');
    }

    if (input.email !== input.email.trim().toLowerCase()) {
      return denied('LOGIN_INVALID_INPUT', 'Email must be normalized.');
    }

    if (!input.password) {
      return denied('LOGIN_INVALID_INPUT', 'Password is required.');
    }

    if (input.recentFailures >= this.maxRecentFailures) {
      return denied('LOGIN_BRUTE_FORCE_BLOCKED', 'Too many recent login failures.');
    }

    if (input.user && input.user.status !== 'active') {
      return denied('LOGIN_USER_INACTIVE', 'User is not active.');
    }

    return { allowed: true };
  }
}

function denied(
  code: Exclude<LoginPolicyDecision, { allowed: true }>['code'],
  message: string,
): LoginPolicyDecision {
  return {
    allowed: false,
    code,
    message,
  };
}

