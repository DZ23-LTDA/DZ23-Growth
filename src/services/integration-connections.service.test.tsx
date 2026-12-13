import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { renderHook } from "@testing-library/react";
import { describe, expect, it, vi } from "vitest";

import { api } from "@/lib/api";
import { isSelfServiceProvider, useIntegrationConnectionMutations } from "@/services/integration-connections.service";

vi.mock("@/lib/api", () => ({
  api: {
    put: vi.fn(),
    post: vi.fn(),
    delete: vi.fn(),
  },
}));

const mockedApi = vi.mocked(api);

function wrapper({ children }: { children: React.ReactNode }) {
  return (
    <QueryClientProvider client={new QueryClient({
      defaultOptions: { queries: { retry: false }, mutations: { retry: false } },
    })}>
      {children}
    </QueryClientProvider>
  );
}

describe("integration connection mutations", () => {
  it("does not accept company credentials for providers managed by DZ23 or connected through OAuth", () => {
    for (const providerId of ["meta_whatsapp", "stripe", "google_workspace"]) {
      expect(isSelfServiceProvider(providerId)).toBe(false);
    }
    // Id fora do catálogo também não aceita credencial da empresa.
    expect(isSelfServiceProvider("provedor_desconhecido")).toBe(false);
    for (const providerId of ["evolution", "focus_nfe", "resend", "smtp", "deepseek", "ollama_cloud"]) {
      expect(isSelfServiceProvider(providerId)).toBe(true);
    }
  });

  it("sends the Evolution server URL and key to the generic encrypted endpoint", async () => {
    mockedApi.put.mockResolvedValueOnce({ data: { id: "evolution-connection", providerId: "evolution", status: "connected", baseUrl: "https://evolution.example.com", lastTestedAt: "2026-07-25T12:00:00.000Z" } });
    const hook = renderHook(() => useIntegrationConnectionMutations("evolution"), { wrapper });
    const input = { apiKey: "evolution-global-key-secure", baseUrl: "https://evolution.example.com" };

    await hook.result.current.connect.mutateAsync(input);

    expect(mockedApi.put).toHaveBeenCalledWith(
      "/api/integration-connections/evolution",
      input,
      expect.objectContaining({ retry: false, skipGlobalErrorHandler: true }),
    );
  });

  it("F4-J2: envia só a chave do emissor fiscal (open_notas_br) ao endpoint cifrado, sem URL (a URL é do servidor)", async () => {
    mockedApi.put.mockResolvedValueOnce({ data: { id: "connection-open-notas", providerId: "open_notas_br", status: "connected", lastTestedAt: "2026-12-12T12:00:00.000Z" } });
    const hook = renderHook(() => useIntegrationConnectionMutations("open_notas_br"), { wrapper });
    const input = { apiKey: "onb-SINTETICO-chave-do-teste-0001" };

    await hook.result.current.connect.mutateAsync(input);

    expect(mockedApi.put).toHaveBeenCalledWith(
      "/api/integration-connections/open_notas_br",
      input,
      expect.objectContaining({ retry: false, skipGlobalErrorHandler: true }),
    );
  });

  it("sends the Focus NFe token to its tenant credential endpoint", async () => {
    mockedApi.put.mockResolvedValueOnce({
      data: {
        id: "connection-focus-nfe",
        providerId: "focus_nfe",
        status: "connected",
        lastTestedAt: "2026-07-25T12:00:00.000Z",
      },
    });
    const hook = renderHook(
      () => useIntegrationConnectionMutations("focus_nfe"),
      { wrapper },
    );
    const input = { apiKey: "focus-nfe-token-secure-1234567890" };

    await hook.result.current.connect.mutateAsync(input);

    expect(mockedApi.put).toHaveBeenCalledWith(
      "/api/integration-connections/focus_nfe",
      input,
      expect.objectContaining({
        retry: false,
        skipGlobalErrorHandler: true,
      }),
    );
  });

  it("envia token e RNTRC da Focus NFe ao endpoint de conjunto cifrado", async () => {
    mockedApi.put.mockResolvedValueOnce({
      data: { id: "connection-focus-nfe", providerId: "focus_nfe", status: "connected", lastTestedAt: "2026-12-10T12:00:00.000Z" },
    });
    const hook = renderHook(() => useIntegrationConnectionMutations("focus_nfe"), { wrapper });
    const input = { credentials: { apiKey: "focus-nfe-token-secure-1234567890", rntrc: "12345678" } };

    await hook.result.current.connect.mutateAsync(input);

    expect(mockedApi.put).toHaveBeenCalledWith(
      "/api/integration-connections/focus_nfe/credentials",
      input,
      expect.objectContaining({ retry: false, skipGlobalErrorHandler: true }),
    );
  });

  it("sends the Ollama Cloud model and key only to its secure tenant endpoint", async () => {
    mockedApi.put.mockResolvedValueOnce({
      data: {
        id: "connection-ollama-cloud",
        providerId: "ollama_cloud",
        status: "connected",
        baseUrl: "https://ollama.com",
        lastTestedAt: "2026-07-25T12:00:00.000Z",
      },
    });
    const hook = renderHook(
      () => useIntegrationConnectionMutations("ollama_cloud"),
      { wrapper },
    );
    const input = {
      credentials: {
        model: "gpt-oss:120b",
        bearerToken: "tenant-ollama-token-secure",
      },
    };

    await hook.result.current.connect.mutateAsync(input);

    expect(mockedApi.put).toHaveBeenCalledWith(
      "/api/integration-connections/ollama_cloud/credentials",
      input,
      expect.objectContaining({
        retry: false,
        skipGlobalErrorHandler: true,
      }),
    );
  });

  it.each(["resend", "smtp"] as const)(
    "keeps %s compound credentials on its dedicated backend contract",
    async (providerId) => {
      mockedApi.put.mockResolvedValueOnce({
        data: {
          id: "connection-email",
          providerId,
          status: "connected",
          lastTestedAt: "2026-07-25T12:00:00.000Z",
        },
      });
      const hook = renderHook(
        () => useIntegrationConnectionMutations(providerId),
        { wrapper },
      );
      const input = providerId === "resend"
        ? {
            credentials: {
              apiKey: "re_secret",
              fromEmail: "contato@example.com",
            },
          }
        : {
            credentials: {
              host: "smtp.example.com",
              port: 587,
              secure: false,
              username: "mailer@example.com",
              password: "secret",
              fromEmail: "contato@example.com",
            },
          };

      await hook.result.current.connect.mutateAsync(input);

      expect(mockedApi.put).toHaveBeenCalledWith(
        `/api/integration-connections/${providerId}/credentials`,
        input,
        expect.objectContaining({
          retry: false,
          skipGlobalErrorHandler: true,
        }),
      );
    },
  );

  it("sends a real email through the selected provider endpoint", async () => {
    mockedApi.post.mockResolvedValueOnce({
      data: {
        id: "email-1",
        accepted: true,
        provider: "resend",
      },
    });
    const hook = renderHook(
      () => useIntegrationConnectionMutations("resend"),
      { wrapper },
    );
    const input = {
      to: "cliente@example.com",
      subject: "Olá",
      text: "Mensagem real",
    };

    await hook.result.current.sendEmail.mutateAsync(input);

    expect(mockedApi.post).toHaveBeenCalledWith(
      "/api/integration-connections/resend/emails",
      input,
      expect.objectContaining({
        retry: false,
        skipGlobalErrorHandler: true,
      }),
    );
  });

  it("connects DeepSeek through its tenant-safe backend contract", async () => {
    mockedApi.put.mockResolvedValueOnce({ data: { id: "deepseek-connection", providerId: "deepseek", status: "connected", lastTestedAt: "2026-07-29T12:00:00.000Z" } });
    const hook = renderHook(() => useIntegrationConnectionMutations("deepseek"), { wrapper });
    const input = { apiKey: "deepseek-token-secure" };

    await hook.result.current.connect.mutateAsync(input);

    expect(mockedApi.put).toHaveBeenCalledWith(
      "/api/integration-connections/deepseek",
      input,
      expect.objectContaining({ retry: false, skipGlobalErrorHandler: true }),
    );
  });
});
