import { describe, expect, it } from "vitest";
import { ApiError } from "@/lib/http/ApiError";
import { friendlyMessage } from "@/lib/http/errorMapper";

describe("friendlyMessage", () => {
  it("maps rate limit responses to an actionable login message", () => {
    const error = new ApiError({
      code: "rate_limited",
      message: "Falha na requisição (HTTP 429).",
      httpStatus: 429,
    });

    expect(friendlyMessage(error)).toBe("Muitas requisições. Aguarde alguns segundos.");
  });
});
