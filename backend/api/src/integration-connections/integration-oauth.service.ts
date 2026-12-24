import { createHash, randomBytes, randomUUID } from "node:crypto";

import { IntegrationConnectionError } from "./integration-connection.errors.js";
import type {
  IntegrationOAuthGrantRepository,
  IntegrationOAuthStateRepository,
} from "./integration-oauth.repository.js";
import type { IntegrationOAuthCrypto } from "./integration-oauth.crypto.js";
import type {
  IntegrationOAuthActorScope,
  IntegrationOAuthAuditOperation,
  IntegrationOAuthAuditRecorder,
  IntegrationOAuthGrantRecord,
  IntegrationOAuthGrantView,
  IntegrationOAuthProviderId,
  IntegrationOAuthStateRecord,
  IntegrationOAuthTokenSet,
} from "./integration-oauth.types.js";
import type { IntegrationScope } from "./integration-connection.types.js";

interface IntegrationOAuthPersistenceServiceOptions {
  states: IntegrationOAuthStateRepository;
  grants: IntegrationOAuthGrantRepository;
  audit: IntegrationOAuthAuditRecorder;
  crypto: IntegrationOAuthCrypto;
  now?: () => Date;
  stateTtlMs?: number;
}

interface CreateAuthorizationStateInput {
  providerId: IntegrationOAuthProviderId;
  redirectUri: string;
  scopes: string[];
}

interface SaveGrantInput {
  providerId: IntegrationOAuthProviderId;
  tokens: IntegrationOAuthTokenSet;
  scopes: string[];
  tokenType: string;
  expiresAt?: Date;
  refreshExpiresAt?: Date;
  externalAccountId?: string;
  externalAccountLabel?: string;
  operation?: Extract<IntegrationOAuthAuditOperation, "authorize_exchange" | "refresh">;
  /** Renovação: a conta lida ANTES de falar com o provedor. Se ela mudou no caminho, nada é gravado. */
  refreshOf?: IntegrationOAuthGrantRecord;
}

export class IntegrationOAuthPersistenceService {
  private readonly now: () => Date;
  private readonly stateTtlMs: number;

  constructor(private readonly options: IntegrationOAuthPersistenceServiceOptions) {
    this.now = options.now ?? (() => new Date());
    this.stateTtlMs = options.stateTtlMs ?? 10 * 60 * 1000;
    if (this.stateTtlMs < 60_000 || this.stateTtlMs > 15 * 60 * 1000) {
      throw new Error("INTEGRATION_OAUTH_STATE_TTL_INVALID");
    }
  }

  async createAuthorizationState(
    scope: IntegrationOAuthActorScope,
    input: CreateAuthorizationStateInput,
  ): Promise<{ state: string; codeChallenge: string; codeChallengeMethod: "S256"; expiresAt: string }> {
    const now = this.now();
    const state = randomBytes(32).toString("base64url");
    const codeVerifier = randomBytes(64).toString("base64url");
    const id = randomUUID();
    const scopes = normalizeScopes(input.scopes);
    assertProvider(input.providerId);
    assertRedirectUri(input.redirectUri);

    const record: IntegrationOAuthStateRecord = {
      id,
      ...scope,
      providerId: input.providerId,
      stateHash: this.options.crypto.hashState(state),
      codeVerifierEnvelope: this.options.crypto.encryptCodeVerifier(codeVerifier, {
        id,
        ...scope,
        providerId: input.providerId,
      }),
      redirectUri: input.redirectUri,
      scopes,
      expiresAt: new Date(now.getTime() + this.stateTtlMs),
      createdAt: now,
    };

    try {
      await this.options.states.create(record);
      await this.audit(scope, input.providerId, "authorize_start", "success");
    } catch (error) {
      await this.audit(scope, input.providerId, "authorize_start", "failure", undefined, errorCode(error));
      throw error;
    }

    return {
      state,
      codeChallenge: createHash("sha256").update(codeVerifier, "ascii").digest("base64url"),
      codeChallengeMethod: "S256",
      expiresAt: record.expiresAt.toISOString(),
    };
  }

  async consumeAuthorizationState(
    scope: IntegrationOAuthActorScope,
    providerId: IntegrationOAuthProviderId,
    state: string,
  ): Promise<{ codeVerifier: string; redirectUri: string; scopes: string[] }> {
    assertProvider(providerId);
    if (!/^[A-Za-z0-9_-]{40,128}$/u.test(state)) {
      throw oauthError("INTEGRATION_OAUTH_STATE_INVALID", 400);
    }
    const record = await this.options.states.consume(
      scope,
      providerId,
      this.options.crypto.hashState(state),
      this.now(),
    );
    if (!record) throw oauthError("INTEGRATION_OAUTH_STATE_INVALID_OR_EXPIRED", 400);
    return {
      codeVerifier: this.options.crypto.decryptCodeVerifier(record.codeVerifierEnvelope, record),
      redirectUri: record.redirectUri,
      scopes: [...record.scopes],
    };
  }

  async saveGrant(
    scope: IntegrationOAuthActorScope,
    input: SaveGrantInput,
  ): Promise<IntegrationOAuthGrantView> {
    assertProvider(input.providerId);
    assertTokens(input.tokens);
    const now = this.now();
    const operation = input.operation ?? "authorize_exchange";
    const existing = (operation === "refresh" ? input.refreshOf : undefined) ?? await this.options.grants.find(scope, input.providerId);
    const id = existing?.id ?? randomUUID();
    const tokens = operation === "refresh" && existing
      ? mergeRefreshTokens(
        this.options.crypto.decryptTokenSet(existing.tokenEnvelope, existing),
        input.tokens,
      )
      : input.tokens;
    const record: IntegrationOAuthGrantRecord = {
      id,
      tenantId: scope.tenantId,
      companyId: scope.companyId,
      providerId: input.providerId,
      tokenEnvelope: this.options.crypto.encryptTokenSet(tokens, {
        id,
        ...scope,
        providerId: input.providerId,
      }),
      scopes: normalizeScopes(input.scopes),
      tokenType: input.tokenType.trim() || "Bearer",
      ...(input.externalAccountId
        ? { externalAccountId: input.externalAccountId }
        : existing?.externalAccountId
          ? { externalAccountId: existing.externalAccountId }
          : {}),
      ...(input.externalAccountLabel
        ? { externalAccountLabel: input.externalAccountLabel }
        : existing?.externalAccountLabel
          ? { externalAccountLabel: existing.externalAccountLabel }
          : {}),
      status: "active",
      ...(input.expiresAt ? { expiresAt: input.expiresAt } : {}),
      ...(input.refreshExpiresAt ? { refreshExpiresAt: input.refreshExpiresAt } : {}),
      version: (existing?.version ?? 0) + 1,
      createdAt: existing?.createdAt ?? now,
      updatedAt: now,
    };
    try {
      // Só ligar a conta (a pessoa, na tela) ativa. Renovar atualiza a que está ativa, ou não grava nada.
      const saved = operation === "refresh" ? await this.refreshed(scope, record, existing) : await this.options.grants.upsert(record);
      await this.audit(scope, input.providerId, operation, "success", saved.id);
      return grantView(saved);
    } catch (error) {
      await this.audit(scope, input.providerId, operation, "failure", id, errorCode(error));
      throw error;
    }
  }

  private async refreshed(scope: IntegrationScope, record: IntegrationOAuthGrantRecord, from: IntegrationOAuthGrantRecord | null): Promise<IntegrationOAuthGrantRecord> {
    const saved = from?.status === "active" ? await this.options.grants.refresh(record, from.version) : null;
    if (saved) return saved;
    const current = await this.options.grants.find(scope, record.providerId);
    throw oauthError(current?.status === "active" ? "INTEGRATION_OAUTH_GRANT_CHANGED" : "INTEGRATION_OAUTH_GRANT_NOT_ACTIVE", 409);
  }

  async getGrant(
    scope: IntegrationScope,
    providerId: IntegrationOAuthProviderId,
  ): Promise<IntegrationOAuthGrantView | null> {
    const record = await this.options.grants.find(scope, providerId);
    return record ? grantView(record) : null;
  }

  async getRuntimeTokens(
    scope: IntegrationScope,
    providerId: IntegrationOAuthProviderId,
  ): Promise<{ grant: IntegrationOAuthGrantRecord; tokens: IntegrationOAuthTokenSet }> {
    const grant = await this.options.grants.find(scope, providerId);
    if (!grant || grant.status !== "active") {
      throw oauthError("INTEGRATION_OAUTH_GRANT_NOT_ACTIVE", 409);
    }
    return {
      grant,
      tokens: this.options.crypto.decryptTokenSet(grant.tokenEnvelope, grant),
    };
  }

  async revoke(
    scope: IntegrationOAuthActorScope,
    providerId: IntegrationOAuthProviderId,
  ): Promise<boolean> {
    const now = this.now();
    try {
      const grant = await this.options.grants.revoke(scope, providerId, now);
      await this.audit(scope, providerId, "revoke", "success", grant?.id);
      return grant !== null;
    } catch (error) {
      await this.audit(scope, providerId, "revoke", "failure", undefined, errorCode(error));
      throw error;
    }
  }

  async recordRuntimeOperation(
    scope: IntegrationOAuthActorScope,
    providerId: IntegrationOAuthProviderId,
    operation: Exclude<
      IntegrationOAuthAuditOperation,
      "authorize_start" | "authorize_exchange" | "refresh" | "revoke"
    >,
    outcome: "success" | "failure",
    errorCode?: string,
  ): Promise<void> {
    const grant = await this.options.grants.find(scope, providerId);
    await this.audit(
      scope,
      providerId,
      operation,
      outcome,
      grant?.id,
      errorCode,
    );
  }

  private async audit(
    scope: IntegrationOAuthActorScope,
    providerId: string,
    operation: IntegrationOAuthAuditOperation,
    outcome: "success" | "failure",
    grantId?: string,
    code?: string,
  ): Promise<void> {
    await this.options.audit.record({
      ...scope,
      providerId,
      operation,
      outcome,
      ...(grantId ? { grantId } : {}),
      ...(code ? { errorCode: code } : {}),
      occurredAt: this.now(),
    });
  }
}

function normalizeScopes(scopes: string[]): string[] {
  const normalized = [...new Set(scopes.map((scope) => scope.trim()).filter(Boolean))].sort();
  if (normalized.length === 0 || normalized.some((scope) => scope.length > 500)) {
    throw oauthError("INTEGRATION_OAUTH_SCOPES_INVALID", 400);
  }
  return normalized;
}

function assertProvider(providerId: string): void {
  if (!/^[a-z][a-z0-9_]{1,63}$/u.test(providerId)) {
    throw oauthError("INTEGRATION_OAUTH_PROVIDER_INVALID", 400);
  }
}

function assertRedirectUri(value: string): void {
  let url: URL;
  try {
    url = new URL(value);
  } catch {
    throw oauthError("INTEGRATION_OAUTH_REDIRECT_URI_INVALID", 400);
  }
  if (url.username || url.password || url.hash || (url.protocol !== "https:" && url.hostname !== "localhost")) {
    throw oauthError("INTEGRATION_OAUTH_REDIRECT_URI_INVALID", 400);
  }
}

function assertTokens(tokens: IntegrationOAuthTokenSet): void {
  if (!tokens.accessToken.trim() || tokens.accessToken.length > 32_768) {
    throw oauthError("INTEGRATION_OAUTH_TOKEN_SET_INVALID", 400);
  }
  for (const optional of [tokens.refreshToken, tokens.idToken]) {
    if (optional !== undefined && (!optional.trim() || optional.length > 32_768)) {
      throw oauthError("INTEGRATION_OAUTH_TOKEN_SET_INVALID", 400);
    }
  }
}

function mergeRefreshTokens(
  current: IntegrationOAuthTokenSet,
  next: IntegrationOAuthTokenSet,
): IntegrationOAuthTokenSet {
  return {
    accessToken: next.accessToken,
    ...(next.refreshToken ?? current.refreshToken
      ? { refreshToken: next.refreshToken ?? current.refreshToken }
      : {}),
    ...(next.idToken ?? current.idToken ? { idToken: next.idToken ?? current.idToken } : {}),
  };
}

function grantView(record: IntegrationOAuthGrantRecord): IntegrationOAuthGrantView {
  return {
    id: record.id,
    tenantId: record.tenantId,
    companyId: record.companyId,
    providerId: record.providerId,
    scopes: [...record.scopes],
    tokenType: record.tokenType,
    ...(record.externalAccountId ? { externalAccountId: record.externalAccountId } : {}),
    ...(record.externalAccountLabel ? { externalAccountLabel: record.externalAccountLabel } : {}),
    status: record.status,
    ...(record.expiresAt ? { expiresAt: record.expiresAt.toISOString() } : {}),
    ...(record.refreshExpiresAt ? { refreshExpiresAt: record.refreshExpiresAt.toISOString() } : {}),
    ...(record.lastErrorCode ? { lastErrorCode: record.lastErrorCode } : {}),
    version: record.version,
    createdAt: record.createdAt.toISOString(),
    updatedAt: record.updatedAt.toISOString(),
    ...(record.revokedAt ? { revokedAt: record.revokedAt.toISOString() } : {}),
  };
}

function oauthError(code: string, statusCode: number): IntegrationConnectionError {
  return new IntegrationConnectionError(code, code, statusCode);
}

function errorCode(error: unknown): string {
  return error instanceof IntegrationConnectionError ? error.code : "INTEGRATION_OAUTH_PERSISTENCE_FAILED";
}
