import argon2 from 'argon2';

import type {
  PasswordHash,
  PasswordVerifier,
  PasswordVerificationInput,
  PasswordVerificationResult,
} from './password.types.js';

export type Argon2PasswordVerifierOptions = {
  memoryCost?: number;
  timeCost?: number;
  parallelism?: number;
};

const defaultOptions = {
  memoryCost: 19_456,
  timeCost: 2,
  parallelism: 1,
} satisfies Required<Argon2PasswordVerifierOptions>;

export class Argon2PasswordVerifier implements PasswordVerifier {
  private readonly options: Required<Argon2PasswordVerifierOptions>;

  constructor(options: Argon2PasswordVerifierOptions = {}) {
    this.options = { ...defaultOptions, ...options };
  }

  async hashPassword(password: string): Promise<PasswordHash> {
    const hash = await argon2.hash(password, {
      type: argon2.argon2id,
      memoryCost: this.options.memoryCost,
      timeCost: this.options.timeCost,
      parallelism: this.options.parallelism,
    });

    return hash as PasswordHash;
  }

  async verifyPassword(input: PasswordVerificationInput): Promise<PasswordVerificationResult> {
    try {
      const valid = await argon2.verify(input.passwordHash, input.password);

      if (!valid) {
        return {
          valid: false,
          code: 'PASSWORD_INVALID',
          message: 'Password is invalid.',
        };
      }

      return {
        valid: true,
        needsRehash: this.needsRehash(input.passwordHash),
      };
    } catch {
      return {
        valid: false,
        code: 'PASSWORD_HASH_INVALID',
        message: 'Password hash is invalid.',
      };
    }
  }

  needsRehash(passwordHash: PasswordHash): boolean {
    try {
      return argon2.needsRehash(passwordHash, {
        memoryCost: this.options.memoryCost,
        timeCost: this.options.timeCost,
        parallelism: this.options.parallelism,
      });
    } catch {
      return true;
    }
  }
}
