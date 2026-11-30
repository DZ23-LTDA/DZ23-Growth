import { describe, expect, it, vi } from "vitest";

import {
  assertSafeIntegrationBaseUrl,
  IntegrationProviderRegistry,
  integrationProviderIds,
} from "../api/src/integration-connections/index.js";

describe("IntegrationProviderRegistry", () => {
  it("contains the active production provider catalog and excludes retired providers", () => {
    const registry = new IntegrationProviderRegistry();
    const activeIds = registry.list().map((item) => item.id);
    expect(new Set(activeIds)).toEqual(new Set(integrationProviderIds));
    for (const retired of ["telnyx", "traccar"]) {
      expect(activeIds).not.toContain(retired);
      expect(() => registry.get(retired as never)).toThrowError(expect.objectContaining({ code: "INTEGRATION_PROVIDER_UNSUPPORTED" }));
    }
  });

  it.each([
    "http://api.example.com",
    "https://localhost",
    "https://127.0.0.1",
    "https://10.1.2.3",
    "https://172.16.1.2",
    "https://192.168.1.1",
    "https://[::1]",
    (() => {
      const url = new URL("https://example.com");
      url.username = "user";
      url.password = "placeholder";
      return url.toString();
    })(),
  ])("blocks unsafe custom base URL %s", (url) => {
    expect(() => assertSafeIntegrationBaseUrl(url)).toThrowError(
      expect.objectContaining({ code: "INTEGRATION_BASE_URL_UNSAFE" }),
    );
  });

  it("accepts only a normalized public HTTPS base URL", () => {
    expect(assertSafeIntegrationBaseUrl("https://automation.example.com/")).toBe(
      "https://automation.example.com",
    );
  });

  it("requires a custom URL for Evolution and sends its API key in the documented header", async () => {
    const fetcher = vi.fn<typeof fetch>(
      async () => new Response("[]", { status: 200 }),
    );
    const registry = new IntegrationProviderRegistry({ fetch: fetcher });

    expect(registry.get("evolution").requiresCustomBaseUrl).toBe(true);
    await expect(
      registry.get("evolution").validate({
        providerId: "evolution",
        apiKey: "evolution-customer-secret",
        signal: new AbortController().signal,
      }),
    ).rejects.toMatchObject({ code: "INTEGRATION_BASE_URL_REQUIRED" });
    await expect(
      registry.get("evolution").validate({
        providerId: "evolution",
        apiKey: "evolution-customer-secret",
        baseUrl: "https://127.0.0.1",
        signal: new AbortController().signal,
      }),
    ).rejects.toMatchObject({ code: "INTEGRATION_BASE_URL_UNSAFE" });
    expect(fetcher).not.toHaveBeenCalled();

    await registry.get("evolution").validate({
      providerId: "evolution",
      apiKey: "evolution-customer-secret",
      baseUrl: "https://evolution.acme.com.br",
      signal: new AbortController().signal,
    });
    const [url, init] = fetcher.mock.calls[0] ?? [];
    expect(String(url)).toBe(
      "https://evolution.acme.com.br/instance/fetchInstances",
    );
    expect(init?.headers).toMatchObject({
      apikey: "evolution-customer-secret",
    });
    expect(init?.redirect).toBe("error");
  });

  it("maps credential rejection without reflecting provider response or secret", async () => {
    const registry = new IntegrationProviderRegistry({
      fetch: vi.fn(
        async () =>
          new Response('secret-token="should-never-leak"', { status: 401 }),
      ),
    });

    const error = await registry
      .get("deepseek")
      .validate({
        providerId: "deepseek",
        apiKey: "deepseek-customer-secret",
        signal: new AbortController().signal,
      })
      .catch((caught: unknown) => caught);

    expect(error).toMatchObject({ code: "INTEGRATION_CREDENTIAL_REJECTED" });
    expect(JSON.stringify(error)).not.toContain("should-never-leak");
    expect(JSON.stringify(error)).not.toContain("deepseek-customer-secret");
  });

  it("enforces the provider deadline even when the transport ignores AbortSignal", async () => {
    const fetcher = vi.fn<typeof fetch>(() => new Promise<Response>(() => undefined));
    const registry = new IntegrationProviderRegistry({ fetch: fetcher, timeoutMs: 10 });

    await expect(registry.get("deepseek").validate({
      providerId: "deepseek",
      apiKey: "deepseek-customer-secret",
      signal: new AbortController().signal,
    })).rejects.toMatchObject({
      code: "INTEGRATION_VALIDATION_TIMEOUT",
      statusCode: 504,
    });
  });

  it.each([
    [403, "INTEGRATION_PROVIDER_PERMISSION_DENIED", 400],
    [429, "INTEGRATION_PROVIDER_RATE_LIMITED", 429],
    [404, "INTEGRATION_PROVIDER_ENDPOINT_REJECTED", 502],
    [503, "INTEGRATION_PROVIDER_UNAVAILABLE", 502],
    [422, "INTEGRATION_PROVIDER_REQUEST_REJECTED", 400],
  ] as const)("preserves the safe provider failure class for HTTP %s", async (status, code, statusCode) => {
    const registry = new IntegrationProviderRegistry({ fetch: vi.fn(async () => new Response("sensitive provider body", { status })) });
    const error = await registry.get("focus_nfe").validate({
      providerId: "focus_nfe",
      apiKey: "focus-customer-secret",
      signal: new AbortController().signal,
    }).catch((caught: unknown) => caught);

    expect(error).toMatchObject({ code, statusCode });
    expect(JSON.stringify(error)).not.toContain("sensitive provider body");
    expect(JSON.stringify(error)).not.toContain("focus-customer-secret");
  });

  it.each([
    ['ENOTFOUND', 'INTEGRATION_PROVIDER_DNS_FAILED'],
    ['EAI_AGAIN', 'INTEGRATION_PROVIDER_DNS_FAILED'],
    ['CERT_HAS_EXPIRED', 'INTEGRATION_PROVIDER_TLS_FAILED'],
    ['DEPTH_ZERO_SELF_SIGNED_CERT', 'INTEGRATION_PROVIDER_TLS_FAILED'],
    ['ECONNREFUSED', 'INTEGRATION_PROVIDER_UNREACHABLE'],
  ] as const)('classifies transport failure %s without exposing its raw cause', async (transportCode, expectedCode) => {
    const sensitiveCause = Object.assign(new Error('request included customer-secret'), { code: transportCode });
    const registry = new IntegrationProviderRegistry({
      fetch: vi.fn(async () => { throw new TypeError('fetch failed', { cause: sensitiveCause }); }),
    });

    const error = await registry.get('deepseek').validate({
      providerId: 'deepseek', apiKey: 'customer-secret', signal: new AbortController().signal,
    }).catch((caught: unknown) => caught);

    expect(error).toMatchObject({ code: expectedCode, statusCode: 502 });
    expect(error.message).not.toContain('customer-secret');
  });

  it("validates DeepSeek with a bearer token against /models", async () => {
    const fetcher = vi.fn<typeof fetch>(async () => Response.json({ data: [] }));
    const registry = new IntegrationProviderRegistry({ fetch: fetcher });

    await registry.get("deepseek").validate({
      providerId: "deepseek",
      apiKey: "deepseek-customer-secret",
      signal: new AbortController().signal,
    });

    const [url, init] = fetcher.mock.calls[0] ?? [];
    expect(String(url)).toBe("https://api.deepseek.com/models");
    expect(init?.headers).toMatchObject({ authorization: "Bearer deepseek-customer-secret" });
    expect(init?.redirect).toBe("error");
  });

  it("validates Focus NFe with Basic auth without echoing the token", async () => {
    const fetcher = vi.fn<typeof fetch>(async () => Response.json([]));
    const registry = new IntegrationProviderRegistry({ fetch: fetcher });

    await registry.get("focus_nfe").validate({
      providerId: "focus_nfe",
      apiKey: "focus-customer-secret",
      signal: new AbortController().signal,
    });

    const [url, init] = fetcher.mock.calls[0] ?? [];
    expect(String(url)).toBe("https://api.focusnfe.com.br/v2/empresas");
    expect(init?.headers).toMatchObject({
      authorization: `Basic ${Buffer.from("focus-customer-secret:").toString("base64")}`,
    });
  });

  it.each([
    ["stripe", "INTEGRATION_PROVIDER_PLATFORM_MANAGED"],
    ["google_workspace", "INTEGRATION_OAUTH_REQUIRED"],
  ] as const)("never accepts a company API key for %s", async (providerId, code) => {
    const fetcher = vi.fn<typeof fetch>();
    const registry = new IntegrationProviderRegistry({ fetch: fetcher });

    await expect(registry.get(providerId).validate({
      providerId,
      apiKey: "company-provided-secret",
      signal: new AbortController().signal,
    })).rejects.toMatchObject({ code, statusCode: 400 });
    expect(registry.get(providerId).validateCredentialSet).toBeUndefined();
    expect(fetcher).not.toHaveBeenCalled();
  });

  it("uses the Ollama Cloud origin by default and requires model and API key", () => {
    const registry = new IntegrationProviderRegistry();
    const definition = registry.get("ollama_cloud");
    expect(definition.defaultBaseUrl).toBe("https://ollama.com");
    expect(definition.credentialFields).toEqual(["model", "bearerToken"]);
  });

  it("validates a tenant Meta WhatsApp credential set against its phone and WABA", async () => {
    const fetcher = vi.fn<typeof fetch>(async (input) => {
      const url = String(input);
      if (url.includes("/phone-number-company-a")) {
        return Response.json({ id: "phone-number-company-a", verified_name: "Company A" });
      }
      if (url.includes("/waba-company-a/phone_numbers")) {
        return Response.json({ data: [{ id: "phone-number-company-a" }] });
      }
      return new Response("not found", { status: 404 });
    });
    const registry = new IntegrationProviderRegistry({ fetch: fetcher });

    await registry.get("meta_whatsapp").validateCredentialSet?.({
      providerId: "meta_whatsapp",
      credentials: {
        accessToken: "meta-tenant-access-token",
        phoneNumberId: "phone-number-company-a",
        wabaId: "waba-company-a",
        verifyToken: "meta-tenant-verify-token",
        appSecret: "meta-tenant-app-secret",
      },
      signal: new AbortController().signal,
    });

    expect(fetcher).toHaveBeenCalledTimes(2);
    for (const [, init] of fetcher.mock.calls) {
      expect(init?.headers).toMatchObject({ authorization: "Bearer meta-tenant-access-token" });
      expect(init?.redirect).toBe("error");
    }
  });

  it("distinguishes a valid Meta credential without the required permission", async () => {
    const registry = new IntegrationProviderRegistry({ fetch: vi.fn(async () => new Response('{}', { status: 403 })) });
    await expect(registry.get('meta_whatsapp').validateCredentialSet?.({
      providerId: 'meta_whatsapp',
      credentials: {
        accessToken: 'meta-tenant-access-token', phoneNumberId: 'phone-company-a', wabaId: 'waba-company-a',
        verifyToken: 'meta-tenant-verify-token', appSecret: 'meta-tenant-app-secret',
      },
      signal: new AbortController().signal,
    })).rejects.toMatchObject({ code: 'INTEGRATION_PROVIDER_PERMISSION_DENIED', statusCode: 400 });
  });

  it("enforces the configured timeout", async () => {
    const registry = new IntegrationProviderRegistry({
      timeoutMs: 5,
      fetch: vi.fn(
        async (_input, init) =>
          await new Promise<Response>((_resolve, reject) => {
            init?.signal?.addEventListener("abort", () => reject(init.signal?.reason));
          }),
      ),
    });

    await expect(
      registry.get("deepseek").validate({
        providerId: "deepseek",
        apiKey: "deepseek-customer-secret",
        signal: new AbortController().signal,
      }),
    ).rejects.toMatchObject({ code: "INTEGRATION_VALIDATION_TIMEOUT" });
  });
});
