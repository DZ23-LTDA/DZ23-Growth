import { describe, expect, it } from "vitest";

import { ApiError } from "./ApiError";
import { stepUpChallengeFrom } from "./stepUp";

const refused = (serverCode: string, details: object = {}) => new ApiError({ code: "forbidden", message: "x", httpStatus: 403, details: { serverCode, reauthentication: "password", ...details } });

describe("quando a senha basta para confirmar", () => {
  it.each([
    "/api/auth/passkeys/registration/options", "/api/auth/passkeys/p1", "/api/auth/passkeys/p1/reactivation/options",
    "/api/auth/recovery-codes", "/api/auth/sessions/revoke-others",
  ])("%s abre a janela da senha", (path) => {
    expect(stepUpChallengeFrom(refused("AUTH_REAUTH_REQUIRED"), path)).toEqual({ code: "AUTH_REAUTH_REQUIRED", methods: [], reauthentication: "password" });
  });

  it.each(["/api/auth/passkeys/step-up/verify", "/api/auth/passkeys/review/finish", "/api/developer/api-keys"])("%s não abre", (path) => {
    expect(stepUpChallengeFrom(refused("AUTH_REAUTH_REQUIRED"), path)).toBeUndefined();
  });

  it("com método cadastrado, a troca de senha e a remoção pedem o método", () => {
    for (const path of ["/api/auth/password/change", "/api/auth/passkeys/p1"]) {
      expect(stepUpChallengeFrom(refused("AUTH_STEP_UP_REQUIRED", { methods: ["totp"] }), path)).toMatchObject({ code: "AUTH_STEP_UP_REQUIRED", methods: ["totp"] });
    }
  });
});
