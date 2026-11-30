import { describe, expect, it } from "vitest";

import { ApiError } from "@/lib/api";

import { selectableTenantsFromError } from "./tenantSelection";

const tenants = [
  { id: "tenant_1", slug: "loja-centro", name: "Loja Centro" },
  { id: "tenant_2", slug: "loja-norte", name: "Loja Norte" },
];

describe("selectableTenantsFromError", () => {
  it("recognises the company question the API asks after a correct password", () => {
    expect(selectableTenantsFromError(conflict({ tenants }))).toEqual(tenants);
  });

  it("ignores a wrong password so the normal message still shows", () => {
    const error = new ApiError({
      code: "unauthorized",
      message: "Invalid login credentials.",
      httpStatus: 401,
      details: { serverCode: "LOGIN_PASSWORD_INVALID" },
    });

    expect(selectableTenantsFromError(error)).toBeUndefined();
  });

  it("ignores a different 409 from the same endpoint", () => {
    const error = new ApiError({
      code: "conflict",
      message: "E-mail já cadastrado.",
      httpStatus: 409,
      details: { serverCode: "AUTH_EMAIL_ALREADY_REGISTERED" },
    });

    expect(selectableTenantsFromError(error)).toBeUndefined();
  });

  it("refuses a payload that does not carry a real choice", () => {
    expect(selectableTenantsFromError(conflict({ tenants: [tenants[0]] }))).toBeUndefined();
    expect(selectableTenantsFromError(conflict({ tenants: [] }))).toBeUndefined();
    expect(selectableTenantsFromError(conflict({}))).toBeUndefined();
  });

  it("drops malformed entries instead of rendering a broken option", () => {
    const mixed = conflict({ tenants: [tenants[0], { id: "tenant_3" }, tenants[1]] });

    expect(selectableTenantsFromError(mixed)).toEqual(tenants);
  });

  it("survives a non-API error", () => {
    expect(selectableTenantsFromError(new Error("boom"))).toBeUndefined();
    expect(selectableTenantsFromError(undefined)).toBeUndefined();
  });
});

function conflict(details: Record<string, unknown>): ApiError {
  return new ApiError({
    code: "conflict",
    message: "Selecione a empresa para continuar.",
    httpStatus: 409,
    details: { serverCode: "LOGIN_TENANT_SELECTION_REQUIRED", ...details },
  });
}
