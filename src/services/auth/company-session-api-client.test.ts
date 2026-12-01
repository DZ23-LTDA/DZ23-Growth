import { beforeEach, describe, expect, it, vi } from "vitest";

const post = vi.fn();
vi.mock("@/lib/api", async (importOriginal) => {
  const original = await importOriginal<typeof import("@/lib/api")>();
  return { ...original, api: { ...original.api, post: (...args: unknown[]) => post(...args) } };
});

import { CompanySessionApiClient } from "./company-session-api-client";

beforeEach(() => {
  post.mockReset();
});

describe("CompanySessionApiClient (F1-E2)", () => {
  it("pede a troca ao servidor com a empresa escolhida e devolve o /me novo", async () => {
    post.mockResolvedValue({ success: true, data: { accessToken: "token-b", sessionId: "sess-b", activeCompanyId: "empresa-b" } });

    const data = await CompanySessionApiClient.switchCompany("empresa-b");

    expect(post).toHaveBeenCalledWith(
      "/api/auth/session/company",
      { companyId: "empresa-b" },
      expect.objectContaining({ skipGlobalErrorHandler: true, retry: false }),
    );
    expect(data).toMatchObject({ accessToken: "token-b", activeCompanyId: "empresa-b" });
  });

  it("resposta sem token novo não conta como troca", async () => {
    post.mockResolvedValue({ success: true, data: { activeCompanyId: "empresa-b" } });
    await expect(CompanySessionApiClient.switchCompany("empresa-b")).rejects.toThrow(/não confirmou a troca/u);
  });

  it("recusa do servidor (403) chega com a mensagem dele", async () => {
    post.mockImplementation(async () => {
      throw new Error("Você não tem acesso ativo a esta empresa.");
    });
    let message = "nenhuma";
    try {
      await CompanySessionApiClient.switchCompany("empresa-x");
    } catch (error) {
      message = (error as Error).message;
    }
    expect(message).toBe("Você não tem acesso ativo a esta empresa.");
  });
});

describe("CompanySessionApiClient (F1-FIX5): a resposta precisa ser da empresa pedida", () => {
  it("token novo de OUTRA empresa: erro, sem trocar", async () => {
    post.mockResolvedValue({ success: true, data: { accessToken: "token-a", sessionId: "sess-a", activeCompanyId: "empresa-a" } });
    await expect(CompanySessionApiClient.switchCompany("empresa-b")).rejects.toThrow(/não confirmou a troca/u);
  });

  it("resposta sem activeCompanyId: erro, sem trocar", async () => {
    post.mockResolvedValue({ success: true, data: { accessToken: "token-b", sessionId: "sess-b" } });
    await expect(CompanySessionApiClient.switchCompany("empresa-b")).rejects.toThrow(/não confirmou a troca/u);
  });
});
