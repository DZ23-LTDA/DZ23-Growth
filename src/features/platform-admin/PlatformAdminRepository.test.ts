import { beforeEach, describe, expect, it, vi } from "vitest";

import { RestPlatformAdminRepository, unwrapPlatformAdminPayload } from "./PlatformAdminRepository";
import { api } from "@/lib/api";

vi.mock("@/lib/api", () => ({
  api: {
    get: vi.fn(),
    post: vi.fn(),
  },
}));

describe("PlatformAdminRepository payload handling", () => {
  it("unwraps canonical API envelope data", () => {
    expect(unwrapPlatformAdminPayload({ data: { activeUsers: 3 } }, {}, false)).toEqual({
      activeUsers: 3,
    });
  });

  it("allows local fallback only when explicitly permitted", () => {
    expect(unwrapPlatformAdminPayload({ data: null }, { activeUsers: 0 }, true)).toEqual({
      activeUsers: 0,
    });
  });

  it("throws on empty production responses instead of hiding backend failures", () => {
    expect(() => unwrapPlatformAdminPayload({ data: null }, { activeUsers: 0 }, false)).toThrow(
      "PLATFORM_ADMIN_EMPTY_RESPONSE",
    );
    expect(() => unwrapPlatformAdminPayload(undefined, { activeUsers: 0 }, false)).toThrow(
      "PLATFORM_ADMIN_EMPTY_RESPONSE",
    );
  });
});

describe("RestPlatformAdminRepository fail-closed behavior", () => {
  beforeEach(() => {
    vi.mocked(api.get).mockReset();
    vi.mocked(api.post).mockReset();
  });

  it("propagates API failures instead of returning local fallback data", async () => {
    vi.mocked(api.get).mockRejectedValueOnce(new Error("API_DOWN"));

    await expect(new RestPlatformAdminRepository().listTenants()).rejects.toThrow("API_DOWN");
    expect(api.get).toHaveBeenCalledWith("/api/platform/tenants", {
      skipGlobalErrorHandler: true,
    });
  });

  it("loads sanitized system health from the protected backend contract", async () => {
    const health = { collectedAt: "2026-07-25T19:00:00.000Z", uptimeSeconds: 10 };
    vi.mocked(api.get).mockResolvedValueOnce({ data: health });

    await expect(new RestPlatformAdminRepository().getSystemHealth()).resolves.toEqual(health);
    expect(api.get).toHaveBeenCalledWith("/api/platform/health", {
      skipGlobalErrorHandler: true,
    });
  });

  it("loads the protected Evolution inventory without local fallback", async () => {
    const inventory = [{
      instanceName: "opaque-instance",
      providerState: "connecting",
      ownership: "unclaimed",
      tenantId: null,
      companyId: null,
      lifecycleStatus: null,
      updatedAt: null,
      observedAt: "2026-07-26T09:00:00.000Z",
    }];
    vi.mocked(api.get).mockResolvedValueOnce({ data: inventory });

    await expect(new RestPlatformAdminRepository().listEvolutionInstances()).resolves.toEqual(inventory);
    expect(api.get).toHaveBeenCalledWith("/api/platform/integrations/evolution/instances", {
      skipGlobalErrorHandler: true,
    });
  });

  it("loads the sanitized secret rotation plan from the protected backend", async () => {
    const plan = { rotationGateOk: false, scopes: [], summary: { missingAttestationScopes: 2 } };
    vi.mocked(api.get).mockResolvedValueOnce({ data: plan });

    await expect(new RestPlatformAdminRepository().getSecretRotationPlan()).resolves.toEqual(plan);
    expect(api.get).toHaveBeenCalledWith("/api/platform/security/secret-rotation", {
      skipGlobalErrorHandler: true,
    });
  });

  it("posts documentary rotation evidence to the scoped ledger endpoint", async () => {
    const input = {
      rotatedAt: "2026-08-03T10:00:00.000Z",
      expiresAt: "2026-11-03T10:00:00.000Z",
      evidenceRef: "audit://rotation/deepseek",
      evidenceSha256: "a".repeat(64),
      revocationEvidenceRef: "audit://revocation/deepseek",
      revocationEvidenceSha256: "b".repeat(64),
      validationState: "operator_attested" as const,
      validationEvidenceRef: "audit://validation/deepseek",
      validationEvidenceSha256: "c".repeat(64),
    };
    const status = { scope: "ai-providers", status: "operator_attested", validationState: "operator_attested", actorId: "11111111-1111-4111-8111-111111111111", rotatedAt: input.rotatedAt, attestedAt: input.rotatedAt, expiresAt: input.expiresAt, evidenceRef: input.evidenceRef, revocationEvidenceRef: input.revocationEvidenceRef, validationEvidenceRef: input.validationEvidenceRef };
    vi.mocked(api.post).mockResolvedValueOnce({ data: status });

    await expect(new RestPlatformAdminRepository().attestSecretRotation("ai-providers", input)).resolves.toEqual(status);
    expect(api.post).toHaveBeenCalledWith(
      "/api/platform/security/secret-rotation/ai-providers/attest",
      input,
      { skipGlobalErrorHandler: true },
    );
  });

  it.each([
    { scope: "wrong", status: "operator_attested", validationState: "operator_attested" },
    { scope: "ai-providers", status: "provider_verified", validationState: "provider_verified" },
    {},
  ])("fails closed for an invalid rotation attestation response", async (status) => {
    vi.mocked(api.post).mockResolvedValueOnce({ data: status });
    await expect(new RestPlatformAdminRepository().attestSecretRotation("ai-providers", {
      rotatedAt: "2026-08-03T10:00:00.000Z", expiresAt: "2026-10-03T10:00:00.000Z",
      evidenceRef: "audit://rotation/deepseek", evidenceSha256: "a".repeat(64),
      revocationEvidenceRef: "audit://revocation/deepseek", revocationEvidenceSha256: "b".repeat(64),
      validationState: "operator_attested", validationEvidenceRef: "audit://validation/deepseek", validationEvidenceSha256: "c".repeat(64),
    })).rejects.toThrow("PLATFORM_SECRET_ROTATION_ATTESTATION_INVALID_RESPONSE");
  });

  it("does not fabricate mutation success when the backend returns an empty response", async () => {
    vi.mocked(api.post).mockResolvedValueOnce({ data: null });

    await expect(new RestPlatformAdminRepository().retryStoppedWork("avisos_da_stripe", "evt_1")).rejects.toThrow(
      "PLATFORM_ADMIN_EMPTY_RESPONSE",
    );
    expect(api.post).toHaveBeenCalledWith(
      "/api/platform/stopped/avisos_da_stripe/evt_1/retry",
      {},
      { skipGlobalErrorHandler: true },
    );
  });

});
