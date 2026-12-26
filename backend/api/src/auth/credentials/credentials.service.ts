import type {
  CredentialHealthStatus,
  CredentialRepositoryFactory,
} from './credential.factory.js';
import type {
  CredentialRepository,
  CredentialStatus,
  CredentialValidationResult,
  MarkCredentialVerifiedInput,
  RotatePasswordHashInput,
  SavePasswordHashInput,
  UserCredential,
  VerifyCredentialPasswordInput,
} from './credential.types.js';

export class CredentialsService {
  private resolvedRepository?: CredentialRepository;

  constructor(private readonly source: CredentialRepository | CredentialRepositoryFactory) {}

  async getByUserId(userId: string): Promise<UserCredential | undefined> {
    return (await this.repository()).getByUserId(userId);
  }

  async savePasswordHash(input: SavePasswordHashInput): Promise<UserCredential> {
    return (await this.repository()).savePasswordHash(input);
  }

  async createPasswordHash(input: SavePasswordHashInput): Promise<UserCredential | undefined> {
    return (await this.repository()).createPasswordHash(input);
  }

  async retirePassword(userId: string): Promise<void> {
    return (await this.repository()).retirePassword(userId);
  }

  async markVerified(input: MarkCredentialVerifiedInput): Promise<UserCredential | undefined> {
    return (await this.repository()).markVerified(input);
  }

  async rotatePasswordHash(input: RotatePasswordHashInput): Promise<UserCredential> {
    return (await this.repository()).rotatePasswordHash(input);
  }

  async verifyPassword(input: VerifyCredentialPasswordInput): Promise<CredentialValidationResult> {
    let credential: UserCredential | undefined;
    try {
      credential = await (await this.repository()).getByUserId(input.userId);
    } catch {
      return denied('CREDENTIALS_UNAVAILABLE', 'Credentials are unavailable.');
    }

    if (!credential) {
      return denied('CREDENTIAL_NOT_FOUND', 'Credential was not found.');
    }

    const statusDecision = validateCredentialStatus(credential.status);
    if (statusDecision) {
      return statusDecision;
    }

    const verification = await input.passwordVerifier.verifyPassword({
      password: input.password,
      passwordHash: credential.passwordHash,
    });
    if (!verification.valid) {
      return denied(verification.code, 'Password is invalid.');
    }

    try {
      await (await this.repository()).markVerified({ userId: input.userId });
    } catch {
      return denied('CREDENTIALS_UNAVAILABLE', 'Credentials are unavailable.');
    }

    return {
      valid: true,
      credential: publicCredential(credential),
      needsRehash: verification.needsRehash,
    };
  }

  async health(): Promise<CredentialHealthStatus> {
    if ('health' in this.source) {
      return this.source.health();
    }

    return {
      status: 'fallback',
      repository: 'in-memory',
      databaseStatus: 'disconnected',
      checkedAt: new Date().toISOString(),
    };
  }

  async shutdown(): Promise<void> {
    return Promise.resolve();
  }

  private async repository(): Promise<CredentialRepository> {
    if (this.resolvedRepository) {
      return this.resolvedRepository;
    }

    if ('create' in this.source) {
      // Success only: caching an "unavailable" repository would keep login
      // broken long after the database came back. See sessions.service.ts.
      const created = await this.source.create();
      if (created.health.status === 'unavailable') {
        return created.repository;
      }
      this.resolvedRepository = created.repository;

      return this.resolvedRepository;
    }

    this.resolvedRepository = this.source;

    return this.source;
  }
}

function validateCredentialStatus(
  status: CredentialStatus,
): Exclude<CredentialValidationResult, { valid: true }> | undefined {
  if (status === 'active') {
    return undefined;
  }

  if (status === 'revoked') {
    return denied('CREDENTIAL_REVOKED', 'Credential is revoked.');
  }

  if (status === 'rotating') {
    return denied('CREDENTIAL_ROTATING', 'Credential is rotating.');
  }

  return denied('CREDENTIAL_INACTIVE', 'Credential is inactive.');
}

function publicCredential(credential: UserCredential): Omit<UserCredential, 'passwordHash'> {
  const { passwordHash: _passwordHash, ...safeCredential } = credential;

  return safeCredential;
}

function denied(
  code: Exclude<CredentialValidationResult, { valid: true }>['code'],
  message: string,
): Exclude<CredentialValidationResult, { valid: true }> {
  return {
    valid: false,
    code,
    message,
  };
}
