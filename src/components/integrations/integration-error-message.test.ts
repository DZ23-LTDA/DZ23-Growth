import { describe, expect, it } from "vitest";
import { ApiError } from "@/lib/api";
import { integrationConnectionErrorMessage } from "./integration-error-message";

describe("integrationConnectionErrorMessage", () => {
  it.each([
    ["INTEGRATION_CREDENTIAL_REJECTED", 400, "credencial ou uma permissão"],
    ["INTEGRATION_PROVIDER_RATE_LIMITED", 429, "limite de consultas"],
    ["INTEGRATION_PROVIDER_ENDPOINT_REJECTED", 502, "endereço de validação"],
    ["INTEGRATION_PROVIDER_REQUEST_REJECTED", 400, "recusou os dados"],
    ["INTEGRATION_VALIDATION_TIMEOUT", 504, "demorou mais"],
    ["INTEGRATION_PROVIDER_UNREACHABLE", 502, "alcançar o provedor"],
    ["INTEGRATION_PROVIDER_UNAVAILABLE", 502, "indisponível"],
    ["INTEGRATION_PROVIDER_DNS_FAILED", 502, "endereço do serviço não foi encontrado"],
    ["INTEGRATION_PROVIDER_TLS_FAILED", 502, "certificado de segurança"],
    ["INTEGRATION_PROVIDER_PERMISSION_DENIED", 400, "não possui a permissão"],
    ["SLACK_PERMISSION_DENIED", 400, "não possui a permissão"],
    ["STRIPE_CREDENTIAL_REJECTED", 400, "credencial ou uma permissão"],
    ["RESEND_RATE_LIMITED", 429, "limite de consultas"],
    ["INTEGRATION_PROVIDER_TIMEOUT", 504, "demorou mais"],
    ["SMTP_HOST_UNREACHABLE", 502, "alcançar o provedor"],
    ["SHOPIFY_STORE_URL_INVALID", 400, "endereço informado não é válido"],
  ])("maps %s to an actionable safe message", (serverCode, httpStatus, fragment) => {
    const message = integrationConnectionErrorMessage(new ApiError({
      code: httpStatus === 429 ? "rate_limited" : httpStatus >= 500 ? "server" : "validation",
      message: "internal message that must not be shown",
      httpStatus,
      requestId: "request-safe-id",
      details: { serverCode },
    }));

    expect(message).toContain(fragment);
    expect(message).toContain("request-safe-id");
    expect(message).not.toContain("internal message");
  });
});
