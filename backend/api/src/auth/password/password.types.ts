export type PasswordHash = string & { readonly __brand: 'PasswordHash' };

export type PasswordVerificationInput = {
  password: string;
  passwordHash: PasswordHash;
};

export type PasswordVerificationResult =
  | {
      valid: true;
      needsRehash: boolean;
    }
  | {
      valid: false;
      code: 'PASSWORD_INVALID' | 'PASSWORD_HASH_INVALID';
      message: string;
    };

export type PasswordVerifier = {
  hashPassword(password: string): Promise<PasswordHash>;
  verifyPassword(input: PasswordVerificationInput): Promise<PasswordVerificationResult>;
  needsRehash(passwordHash: PasswordHash): boolean;
};

export type PasswordHashPolicyDecision =
  | { allowed: true }
  | {
      allowed: false;
      code:
        | 'PASSWORD_EMPTY'
        | 'PASSWORD_TOO_SHORT'
        | 'PASSWORD_COMMON'
        | 'PASSWORD_BREACHED'
        | 'PASSWORD_CONTAINS_EMAIL'
        | 'PASSWORD_CONTAINS_NAME';
      message: string;
    };

export type PasswordHashPolicyInput = {
  password: string;
  email?: string;
  userName?: string;
};

export type PasswordHashPolicy = {
  validate(input: PasswordHashPolicyInput): PasswordHashPolicyDecision;
};

