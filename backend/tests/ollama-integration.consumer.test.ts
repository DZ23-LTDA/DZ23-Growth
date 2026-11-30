import { describe, expect, it, vi } from "vitest";

import {
  assertSafeOllamaBaseUrl,
  createOllamaSafeFetch,
  normalizeOllamaBearerToken,
  normalizeOllamaModel,
  validateOllamaCredentials,
} from "../api/src/integration-connections/ollama-integration.consumer.js";

describe("Ollama self-service integration security", () => {
  it.each([
    "http://ollama.example.com",
    "file:///etc/passwd",
    "https://user:placeholder-password@ollama.example.com",
    "https://ollama.example.com?target=internal",
    "https://ollama.example.com/#fragment",
    "https://localhost",
    "https://node.local",
    "https://node.internal",
    "https://127.0.0.1",
    "https://[::1]",
    "https://ollama.example.com:11434",
    "https://ollama.example.com/path",
  ])("rejects unsafe endpoint %s", (url) => {
    expect(() => assertSafeOllamaBaseUrl(url)).toThrow(/HTTPS|public network/i);
  });

  // F0-B8: nome com ponto final (FQDN absoluto) é o mesmo host; não pode escapar da lista.
  it.each([
    "https://localhost.",
    "https://node.localhost.",
    "https://node.local.",
    "https://node.internal.",
    "https://NODE.LOCAL..",
    "https://127.0.0.1.",
  ])("F0-B8: rejects unsafe endpoint with trailing dot %s", (url) => {
    expect(() => assertSafeOllamaBaseUrl(url)).toThrow(/HTTPS|public network/i);
  });

  it("normalizes only bounded ASCII model names and header-safe bearer tokens", () => {
    expect(normalizeOllamaModel(" llama3.2:latest ")).toBe("llama3.2:latest");
    expect(normalizeOllamaBearerToken("  secure-tenant-token-123  "))
      .toBe("secure-tenant-token-123");
    for (const model of ["", "model with spaces", "modeloç", `model\r\ninjected`, "x".repeat(201)]) {
      expect(() => normalizeOllamaModel(model)).toThrow(/model name/i);
    }
    for (const token of ["short", "valid-token-value\r\nx: injected", "x".repeat(8193)]) {
      expect(() => normalizeOllamaBearerToken(token)).toThrow(/bearer token/i);
    }
  });

  it.each([
    [{ address: "10.0.0.1", family: 4 as const }],
    [{ address: "169.254.169.254", family: 4 as const }],
    [{ address: "100.64.0.1", family: 4 as const }],
    [{ address: "192.168.1.1", family: 4 as const }],
    [{ address: "::1", family: 6 as const }],
    [{ address: "fc00::1", family: 6 as const }],
    [{ address: "fe80::1", family: 6 as const }],
    [{ address: "::ffff:127.0.0.1", family: 6 as const }],
    // F0-B6: mesma regra de ip-address-policy.ts (IPv4 embutido em IPv6).
    [{ address: "::ffff:0:a00:1", family: 6 as const }],
    [{ address: "::a00:1", family: 6 as const }],
    [{ address: "64:ff9b::a00:1", family: 6 as const }],
  ])("blocks a DNS answer containing private/special address %j", async (blocked) => {
    const fetcher = createOllamaSafeFetch(
      "https://ollama.example.com",
      "secure-tenant-token-value",
      { resolve: vi.fn(async () => [blocked]) },
    );
    await expect(fetcher("https://ollama.example.com/api/tags"))
      .rejects.toMatchObject({ code: "OLLAMA_ENDPOINT_UNSAFE" });
  });

  it("rejects mixed public/private DNS answers and never attempts a second origin", async () => {
    const resolve = vi.fn(async () => [
      { address: "93.184.216.34", family: 4 as const },
      { address: "127.0.0.1", family: 4 as const },
    ]);
    const fetcher = createOllamaSafeFetch(
      "https://ollama.example.com",
      "secure-tenant-token-value",
      { resolve },
    );
    await expect(fetcher("https://ollama.example.com/api/tags"))
      .rejects.toMatchObject({ code: "OLLAMA_ENDPOINT_UNSAFE" });
    await expect(fetcher("https://attacker.example/api/tags"))
      .rejects.toMatchObject({ code: "OLLAMA_ENDPOINT_UNSAFE" });
    expect(resolve).toHaveBeenCalledTimes(1);
  });

  it.each([
    ["https://attacker.example/api/tags", undefined],
    ["https://ollama.example.com/api/pull", undefined],
    ["https://ollama.example.com/api/tags?target=internal", undefined],
    ["https://ollama.example.com/api/tags#fragment", undefined],
    ["https://ollama.example.com/api/tags", { redirect: "follow" as const }],
    ["https://ollama.example.com/api/tags", { redirect: "manual" as const }],
  ])("rejects an out-of-contract request before DNS resolution", async (url, init) => {
    const resolve = vi.fn(async () => [
      { address: "93.184.216.34", family: 4 as const },
    ]);
    const fetcher = createOllamaSafeFetch(
      "https://ollama.example.com",
      "secure-tenant-token-value",
      { resolve },
    );

    await expect(fetcher(url, init))
      .rejects.toMatchObject({ code: "OLLAMA_ENDPOINT_UNSAFE" });
    expect(resolve).not.toHaveBeenCalled();
  });

  it.each([
    { answers: [] },
    { answers: [{ address: "not-an-ip", family: 4 as const }] },
    { answers: [{ address: "93.184.216.34", family: 6 as const }] },
  ])("rejects an empty or inconsistent DNS result $answers", async ({ answers }) => {
    const fetcher = createOllamaSafeFetch(
      "https://ollama.example.com",
      "secure-tenant-token-value",
      { resolve: vi.fn(async () => answers) },
    );

    await expect(fetcher("https://ollama.example.com/api/tags"))
      .rejects.toMatchObject({ code: "OLLAMA_ENDPOINT_UNSAFE" });
  });

  it("rejects an oversized request body before opening an HTTPS request", async () => {
    const fetcher = createOllamaSafeFetch(
      "https://ollama.example.com",
      "secure-tenant-token-value",
      {
        resolve: vi.fn(async () => [
          { address: "93.184.216.34", family: 4 as const },
        ]),
      },
    );

    await expect(fetcher("https://ollama.example.com/api/chat", {
      method: "POST",
      body: "x".repeat(2 * 1024 * 1024 + 1),
    })).rejects.toMatchObject({ code: "OLLAMA_REQUEST_TOO_LARGE" });
  });

  it("validates DNS before calling the Ollama tags endpoint", async () => {
    await expect(validateOllamaCredentials(
      {
        model: "llama3.2",
        bearerToken: "secure-tenant-token-value",
      },
      "https://ollama.example.com",
      {
        resolve: vi.fn(async () => [
          { address: "127.0.0.1", family: 4 as const },
        ]),
      },
    )).rejects.toMatchObject({ code: "OLLAMA_ENDPOINT_UNSAFE" });
  });

  it("does not resolve DNS or open a socket when the caller is already aborted", async () => {
    const resolve = vi.fn(async () => [
      { address: "93.184.216.34", family: 4 as const },
    ]);
    const controller = new AbortController();
    controller.abort();
    const fetcher = createOllamaSafeFetch(
      "https://ollama.example.com",
      "secure-tenant-token-value",
      { resolve },
    );
    await expect(fetcher("https://ollama.example.com/api/tags", {
      signal: controller.signal,
    })).rejects.toMatchObject({ code: "OLLAMA_REQUEST_ABORTED" });
    expect(resolve).not.toHaveBeenCalled();
  });

  it("enforces an absolute deadline that includes DNS resolution", async () => {
    const fetcher = createOllamaSafeFetch(
      "https://ollama.example.com",
      "secure-tenant-token-value",
      {
        timeoutMs: 10,
        resolve: vi.fn(() => new Promise(() => undefined)),
      },
    );
    await expect(fetcher("https://ollama.example.com/api/tags"))
      .rejects.toMatchObject({ code: "OLLAMA_REQUEST_TIMEOUT" });
  });

  it("requires an exact installed-model match from the capped tags response", async () => {
    const safeFetchFactory = vi.fn(() =>
      vi.fn<typeof fetch>().mockResolvedValue(new Response(JSON.stringify({
        models: [{ name: "llama3.2:latest" }],
      }), {
        status: 200,
        headers: { "content-type": "application/json" },
      })));
    await expect(validateOllamaCredentials(
      {
        model: "llama3.2",
        bearerToken: "secure-tenant-token-value",
      },
      "https://ollama.example.com",
      { safeFetchFactory },
    )).rejects.toMatchObject({ code: "OLLAMA_MODEL_NOT_FOUND" });
  });
});
