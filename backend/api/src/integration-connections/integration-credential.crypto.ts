import {
  createCipheriv,
  createDecipheriv,
  hkdfSync,
  randomBytes,
} from "node:crypto";

import { IntegrationConnectionError } from "./integration-connection.errors.js";
import type {
  EncryptedCredentialEnvelope,
  IntegrationCredentialSet,
  IntegrationScope,
} from "./integration-connection.types.js";

export interface IntegrationCredentialCryptoOptions {
  secret: string;
  keyId: string;
}

export interface CredentialEncryptionContext extends IntegrationScope {
  connectionId: string;
  providerId: string;
}

const credentialSetPrefix = "dz23:integration-credential-set:v1:";
const credentialFieldPattern = /^[A-Za-z][A-Za-z0-9_]{0,63}$/;
const maxCredentialFields = 32;
const maxCredentialValueBytes = 16_384;

function aad(context: CredentialEncryptionContext): Buffer {
  return Buffer.from(
    [
      "dz23-integration-credential-v1",
      context.tenantId,
      context.companyId,
      context.providerId,
      context.connectionId,
    ].join("\u0000"),
    "utf8",
  );
}

export class IntegrationCredentialCrypto {
  private readonly secret: Buffer;
  private readonly keyId: string;

  constructor(options: IntegrationCredentialCryptoOptions) {
    if (Buffer.byteLength(options.secret, "utf8") < 32) {
      throw new IntegrationConnectionError(
        "INTEGRATION_ENCRYPTION_SECRET_WEAK",
        "Integration encryption secret must contain at least 32 bytes.",
        500,
      );
    }
    if (!options.keyId.trim()) {
      throw new IntegrationConnectionError(
        "INTEGRATION_ENCRYPTION_KEY_ID_REQUIRED",
        "Integration encryption key id is required.",
        500,
      );
    }
    this.secret = Buffer.from(options.secret, "utf8");
    this.keyId = options.keyId;
  }

  encrypt(apiKey: string, context: CredentialEncryptionContext): EncryptedCredentialEnvelope {
    const salt = randomBytes(32);
    const iv = randomBytes(12);
    const key = this.deriveKey(salt);
    const cipher = createCipheriv("aes-256-gcm", key, iv);
    cipher.setAAD(aad(context));
    const ciphertext = Buffer.concat([
      cipher.update(apiKey, "utf8"),
      cipher.final(),
    ]);

    return {
      version: 1,
      algorithm: "AES-256-GCM",
      keyId: this.keyId,
      salt: salt.toString("base64"),
      iv: iv.toString("base64"),
      ciphertext: ciphertext.toString("base64"),
      authTag: cipher.getAuthTag().toString("base64"),
    };
  }

  encryptCredentialSet(
    credentials: IntegrationCredentialSet,
    context: CredentialEncryptionContext,
  ): EncryptedCredentialEnvelope {
    const normalized = normalizeIntegrationCredentialSet(credentials);
    return this.encrypt(
      `${credentialSetPrefix}${JSON.stringify(normalized)}`,
      context,
    );
  }

  decrypt(
    envelope: EncryptedCredentialEnvelope,
    context: CredentialEncryptionContext,
  ): string {
    if (
      envelope.version !== 1 ||
      envelope.algorithm !== "AES-256-GCM" ||
      envelope.keyId !== this.keyId
    ) {
      throw new IntegrationConnectionError(
        "INTEGRATION_CREDENTIAL_KEY_UNAVAILABLE",
        "Credential encryption key is unavailable.",
        500,
      );
    }

    try {
      const salt = Buffer.from(envelope.salt, "base64");
      const decipher = createDecipheriv(
        "aes-256-gcm",
        this.deriveKey(salt),
        Buffer.from(envelope.iv, "base64"),
      );
      decipher.setAAD(aad(context));
      decipher.setAuthTag(Buffer.from(envelope.authTag, "base64"));
      return Buffer.concat([
        decipher.update(Buffer.from(envelope.ciphertext, "base64")),
        decipher.final(),
      ]).toString("utf8");
    } catch (error) {
      throw new IntegrationConnectionError(
        "INTEGRATION_CREDENTIAL_DECRYPTION_FAILED",
        "Credential could not be decrypted.",
        500,
        { cause: error },
      );
    }
  }

  decryptCredentialSet(
    envelope: EncryptedCredentialEnvelope,
    context: CredentialEncryptionContext,
  ): IntegrationCredentialSet {
    const plaintext = this.decrypt(envelope, context);
    if (!plaintext.startsWith(credentialSetPrefix)) {
      throw new IntegrationConnectionError(
        "INTEGRATION_CREDENTIAL_FORMAT_MISMATCH",
        "Credential format does not match the requested operation.",
        500,
      );
    }

    try {
      const parsed = JSON.parse(plaintext.slice(credentialSetPrefix.length)) as unknown;
      if (!isStringRecord(parsed)) {
        throw new Error("Credential set payload is invalid.");
      }
      return normalizeIntegrationCredentialSet(parsed);
    } catch (error) {
      if (error instanceof IntegrationConnectionError) throw error;
      throw new IntegrationConnectionError(
        "INTEGRATION_CREDENTIAL_DECRYPTION_FAILED",
        "Credential could not be decrypted.",
        500,
        { cause: error },
      );
    }
  }

  isCredentialSet(
    envelope: EncryptedCredentialEnvelope,
    context: CredentialEncryptionContext,
  ): boolean {
    const plaintext = this.decrypt(envelope, context);
    if (!plaintext.startsWith(credentialSetPrefix)) return false;
    try {
      const parsed = JSON.parse(plaintext.slice(credentialSetPrefix.length)) as unknown;
      return isStringRecord(parsed) && Object.keys(parsed).length > 0;
    } catch {
      return false;
    }
  }

  private deriveKey(salt: Buffer): Buffer {
    return Buffer.from(
      hkdfSync(
        "sha256",
        this.secret,
        salt,
        Buffer.from("dz23/integration-connections/aes-256-gcm/v1", "utf8"),
        32,
      ),
    );
  }
}

function isStringRecord(value: unknown): value is Record<string, string> {
  if (!value || typeof value !== "object" || Array.isArray(value)) return false;
  return Object.entries(value).every(
    ([key, item]) => credentialFieldPattern.test(key) && typeof item === "string",
  );
}

export function normalizeIntegrationCredentialSet(
  credentials: IntegrationCredentialSet,
): IntegrationCredentialSet {
  const entries = Object.entries(credentials);
  if (entries.length === 0 || entries.length > maxCredentialFields) {
    throw new IntegrationConnectionError(
      "INTEGRATION_CREDENTIAL_SET_INVALID",
      "Integration credential set is invalid.",
      400,
    );
  }

  const normalized: Record<string, string> = {};
  for (const [key, rawValue] of entries.sort(([left], [right]) =>
    left.localeCompare(right),
  )) {
    const value = rawValue.trim();
    if (
      !credentialFieldPattern.test(key) ||
      value.length === 0 ||
      Buffer.byteLength(value, "utf8") > maxCredentialValueBytes
    ) {
      throw new IntegrationConnectionError(
        "INTEGRATION_CREDENTIAL_SET_INVALID",
        "Integration credential set is invalid.",
        400,
      );
    }
    normalized[key] = value;
  }
  return Object.freeze(normalized);
}
