import { describe, expect, it } from "vitest";

import {
  IntegrationConnectionError,
  IntegrationCredentialCrypto,
} from "../api/src/integration-connections/index.js";

const context = {
  tenantId: "tenant-a",
  companyId: "company-a",
  providerId: "evolution" as const,
  connectionId: "connection-a",
};

describe("IntegrationCredentialCrypto", () => {
  it("round-trips with AES-256-GCM and randomized envelopes", () => {
    const crypto = new IntegrationCredentialCrypto({
      secret: "0123456789abcdef0123456789abcdef",
      keyId: "key-1",
    });
    const first = crypto.encrypt("customer-secret", context);
    const second = crypto.encrypt("customer-secret", context);

    expect(crypto.decrypt(first, context)).toBe("customer-secret");
    expect(first.ciphertext).not.toBe(second.ciphertext);
    expect(first.iv).not.toBe(second.iv);
    expect(JSON.stringify(first)).not.toContain("customer-secret");
  });

  it("authenticates tenant, company, provider and connection as AAD", () => {
    const crypto = new IntegrationCredentialCrypto({
      secret: "0123456789abcdef0123456789abcdef",
      keyId: "key-1",
    });
    const envelope = crypto.encrypt("customer-secret", context);

    expect(() =>
      crypto.decrypt(envelope, { ...context, companyId: "company-b" }),
    ).toThrowError(
      expect.objectContaining({
        code: "INTEGRATION_CREDENTIAL_DECRYPTION_FAILED",
      }),
    );
  });

  it("rejects weak secrets and unknown key ids", () => {
    expect(
      () => new IntegrationCredentialCrypto({ secret: "short", keyId: "key-1" }),
    ).toThrowError(IntegrationConnectionError);

    const writer = new IntegrationCredentialCrypto({
      secret: "0123456789abcdef0123456789abcdef",
      keyId: "key-1",
    });
    const reader = new IntegrationCredentialCrypto({
      secret: "0123456789abcdef0123456789abcdef",
      keyId: "key-2",
    });
    expect(() => reader.decrypt(writer.encrypt("secret-value", context), context))
      .toThrowError(
        expect.objectContaining({
          code: "INTEGRATION_CREDENTIAL_KEY_UNAVAILABLE",
        }),
      );
  });

  it("encrypts and authenticates versioned compound credential sets", () => {
    const crypto = new IntegrationCredentialCrypto({
      secret: "0123456789abcdef0123456789abcdef",
      keyId: "key-1",
    });
    const envelope = crypto.encryptCredentialSet(
      {
        authToken: "auth-secret",
        accountSid: "AC123456",
        fromNumber: "+5511999999999",
      },
      context,
    );

    expect(JSON.stringify(envelope)).not.toContain("auth-secret");
    expect(crypto.isCredentialSet(envelope, context)).toBe(true);
    expect(crypto.decryptCredentialSet(envelope, context)).toEqual({
      accountSid: "AC123456",
      authToken: "auth-secret",
      fromNumber: "+5511999999999",
    });
    expect(() =>
      crypto.decryptCredentialSet(envelope, {
        ...context,
        companyId: "company-b",
      }),
    ).toThrowError(IntegrationConnectionError);
  });

  it("rejects malformed compound credential fields before encryption", () => {
    const crypto = new IntegrationCredentialCrypto({
      secret: "0123456789abcdef0123456789abcdef",
      keyId: "key-1",
    });

    expect(() =>
      crypto.encryptCredentialSet(
        { "bad-field!": "secret" },
        context,
      ),
    ).toThrowError(IntegrationConnectionError);
  });
});
