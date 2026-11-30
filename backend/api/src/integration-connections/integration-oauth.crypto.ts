import { createHash } from "node:crypto";

import type { IntegrationCredentialCrypto } from "./integration-credential.crypto.js";
import type { EncryptedCredentialEnvelope } from "./integration-connection.types.js";
import type {
  IntegrationOAuthGrantRecord,
  IntegrationOAuthProviderId,
  IntegrationOAuthStateRecord,
  IntegrationOAuthTokenSet,
} from "./integration-oauth.types.js";

export class IntegrationOAuthCrypto {
  constructor(private readonly crypto: IntegrationCredentialCrypto) {}

  hashState(state: string): string {
    return createHash("sha256").update(state, "utf8").digest("hex");
  }

  encryptCodeVerifier(
    verifier: string,
    context: Pick<IntegrationOAuthStateRecord, "id" | "tenantId" | "companyId" | "providerId">,
  ): EncryptedCredentialEnvelope {
    return this.crypto.encrypt(verifier, this.context(context, `oauth-state:${context.id}`));
  }

  decryptCodeVerifier(
    envelope: EncryptedCredentialEnvelope,
    context: Pick<IntegrationOAuthStateRecord, "id" | "tenantId" | "companyId" | "providerId">,
  ): string {
    return this.crypto.decrypt(envelope, this.context(context, `oauth-state:${context.id}`));
  }

  encryptTokenSet(
    tokens: IntegrationOAuthTokenSet,
    context: Pick<IntegrationOAuthGrantRecord, "id" | "tenantId" | "companyId" | "providerId">,
  ): EncryptedCredentialEnvelope {
    return this.crypto.encrypt(JSON.stringify(tokens), this.context(context, `oauth-grant:${context.id}`));
  }

  decryptTokenSet(
    envelope: EncryptedCredentialEnvelope,
    context: Pick<IntegrationOAuthGrantRecord, "id" | "tenantId" | "companyId" | "providerId">,
  ): IntegrationOAuthTokenSet {
    const parsed: unknown = JSON.parse(
      this.crypto.decrypt(envelope, this.context(context, `oauth-grant:${context.id}`)),
    );
    if (!isTokenSet(parsed)) throw new Error("INTEGRATION_OAUTH_TOKEN_ENVELOPE_INVALID");
    return parsed;
  }

  private context(
    scope: { tenantId: string; companyId: string; providerId: IntegrationOAuthProviderId },
    connectionId: string,
  ) {
    return {
      tenantId: scope.tenantId,
      companyId: scope.companyId,
      providerId: scope.providerId,
      connectionId,
    };
  }
}

function isTokenSet(value: unknown): value is IntegrationOAuthTokenSet {
  if (!value || typeof value !== "object") return false;
  const candidate = value as Record<string, unknown>;
  return typeof candidate.accessToken === "string"
    && (candidate.refreshToken === undefined || typeof candidate.refreshToken === "string")
    && (candidate.idToken === undefined || typeof candidate.idToken === "string");
}
