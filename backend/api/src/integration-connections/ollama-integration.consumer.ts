import { lookup } from "node:dns/promises";
import { request as httpsRequest } from "node:https";
import { BlockList, isIP } from "node:net";

import { IntegrationConnectionError } from "./integration-connection.errors.js";
import { isPublicIpAddress } from "../security/ip-address-policy.js";

/** Ollama Cloud public API origin (D22: Sofia uses DeepSeek with Ollama Cloud as fallback). */
export const OLLAMA_CLOUD_BASE_URL = "https://ollama.com";

const DEFAULT_TIMEOUT_MS = 10_000;
const MAX_RESPONSE_BYTES = 4 * 1024 * 1024;
const MAX_REQUEST_BYTES = 2 * 1024 * 1024;
const MODEL_PATTERN = /^[A-Za-z0-9][A-Za-z0-9._:/+-]{0,199}$/;
const ALLOWED_PATHS = new Set(["/api/chat", "/api/tags", "/api/version"]);

const blockedAddresses = new BlockList();
for (const [network, prefix, family] of [
  ["0.0.0.0", 8, "ipv4"],
  ["10.0.0.0", 8, "ipv4"],
  ["100.64.0.0", 10, "ipv4"],
  ["127.0.0.0", 8, "ipv4"],
  ["169.254.0.0", 16, "ipv4"],
  ["172.16.0.0", 12, "ipv4"],
  ["192.0.0.0", 24, "ipv4"],
  ["192.0.2.0", 24, "ipv4"],
  ["192.168.0.0", 16, "ipv4"],
  ["198.18.0.0", 15, "ipv4"],
  ["198.51.100.0", 24, "ipv4"],
  ["203.0.113.0", 24, "ipv4"],
  ["224.0.0.0", 4, "ipv4"],
  ["240.0.0.0", 4, "ipv4"],
  ["::", 128, "ipv6"],
  ["::1", 128, "ipv6"],
  ["64:ff9b::", 96, "ipv6"],
  ["2001::", 32, "ipv6"],
  ["fc00::", 7, "ipv6"],
  ["fe80::", 10, "ipv6"],
  ["ff00::", 8, "ipv6"],
  ["2001:db8::", 32, "ipv6"],
  ["2002::", 16, "ipv6"],
] as const) {
  blockedAddresses.addSubnet(network, prefix, family);
}

type AddressFamily = 4 | 6;

export interface OllamaDnsAddress {
  address: string;
  family: AddressFamily;
}

export type OllamaDnsResolver = (
  hostname: string,
) => Promise<readonly OllamaDnsAddress[]>;

export interface OllamaSafeFetchOptions {
  resolve?: OllamaDnsResolver;
  timeoutMs?: number;
  maxResponseBytes?: number;
}

export interface OllamaValidationOptions extends OllamaSafeFetchOptions {
  signal?: AbortSignal;
  safeFetchFactory?: (baseUrl: string, bearerToken: string) => typeof fetch;
}

export function normalizeOllamaBearerToken(value: string | undefined): string {
  const token = value?.trim() ?? "";
  if (
    token.length < 16
    || token.length > 8192
    || Array.from(token).some((character) => {
      const code = character.codePointAt(0) ?? 0;
      return code < 33 || code === 127;
    })
  ) {
    throw new IntegrationConnectionError(
      "OLLAMA_BEARER_TOKEN_INVALID",
      "Ollama reverse-proxy bearer token is invalid.",
      400,
    );
  }
  return token;
}

export function normalizeOllamaModel(value: string | undefined): string {
  const model = value?.trim() ?? "";
  if (!MODEL_PATTERN.test(model)) {
    throw new IntegrationConnectionError(
      "OLLAMA_MODEL_INVALID",
      "Ollama model name is invalid.",
      400,
    );
  }
  return model;
}

export function assertSafeOllamaBaseUrl(value: string): string {
  let url: URL;
  try {
    url = new URL(value);
  } catch (error) {
    throw new IntegrationConnectionError(
      "OLLAMA_BASE_URL_INVALID",
      "Ollama base URL is invalid.",
      400,
      { cause: error },
    );
  }
  if (
    url.protocol !== "https:"
    || url.username
    || url.password
    || url.search
    || url.hash
    || (url.pathname !== "/" && url.pathname !== "")
    || (url.port !== "" && url.port !== "443")
    || isLocalName(url.hostname)
  ) {
    throw unsafeEndpoint();
  }
  if (isIP(url.hostname.replace(/^\[|\]$/g, "")) !== 0) {
    throw unsafeEndpoint();
  }
  return url.origin;
}

/** F0-B8: compara o nome sem o(s) ponto(s) final(is) — `localhost.` é o mesmo host que `localhost`. */
function isLocalName(hostname: string): boolean {
  const name = hostname.toLowerCase().replace(/\.+$/u, "");
  return name === "localhost"
    || name.endsWith(".localhost")
    || name.endsWith(".local")
    || name.endsWith(".internal");
}

export function createOllamaSafeFetch(
  configuredBaseUrl: string,
  bearerToken: string,
  options: OllamaSafeFetchOptions = {},
): typeof fetch {
  const baseUrl = assertSafeOllamaBaseUrl(configuredBaseUrl);
  const token = normalizeOllamaBearerToken(bearerToken);
  const baseOrigin = new URL(baseUrl).origin;

  return (async (
    input: string | URL | Request,
    init?: RequestInit,
  ): Promise<Response> => {
    const target = requestUrl(input);
    if (
      target.origin !== baseOrigin
      || !ALLOWED_PATHS.has(target.pathname)
      || target.search
      || target.hash
    ) {
      throw unsafeEndpoint();
    }
    if (init?.redirect && init.redirect !== "error") {
      throw unsafeEndpoint();
    }
    const headers = new Headers(init?.headers);
    headers.set("authorization", `Bearer ${token}`);
    const deadline = AbortSignal.timeout(options.timeoutMs ?? DEFAULT_TIMEOUT_MS);
    const signal = init?.signal
      ? AbortSignal.any([init.signal, deadline])
      : deadline;
    try {
      return await pinnedHttpsRequest(
        target,
        { ...init, headers, redirect: "error", signal },
        options,
      );
    } catch (error) {
      if (deadline.aborted) {
        throw new IntegrationConnectionError(
          "OLLAMA_REQUEST_TIMEOUT",
          "Ollama request timed out.",
          504,
          { cause: error },
        );
      }
      throw error;
    }
  }) as typeof fetch;
}

export async function validateOllamaCredentials(
  credentials: Readonly<Record<string, string>>,
  baseUrl: string | undefined,
  options: OllamaValidationOptions = {},
): Promise<{ accountLabel: string }> {
  if (!baseUrl) {
    throw new IntegrationConnectionError(
      "INTEGRATION_BASE_URL_REQUIRED",
      "An Ollama base URL is required.",
      400,
    );
  }
  const normalizedBaseUrl = assertSafeOllamaBaseUrl(baseUrl);
  const model = normalizeOllamaModel(credentials.model);
  const bearerToken = normalizeOllamaBearerToken(credentials.bearerToken);
  const safeFetch = options.safeFetchFactory?.(normalizedBaseUrl, bearerToken)
    ?? createOllamaSafeFetch(normalizedBaseUrl, bearerToken, {
      ...options,
      maxResponseBytes: Math.min(options.maxResponseBytes ?? 512 * 1024, 512 * 1024),
    });
  let response: Response;
  try {
    response = await safeFetch(new URL("/api/tags", `${normalizedBaseUrl}/`), {
      method: "GET",
      headers: { accept: "application/json" },
      redirect: "error",
      ...(options.signal ? { signal: options.signal } : {}),
    });
  } catch (error) {
    if (error instanceof IntegrationConnectionError) throw error;
    throw unreachable(error);
  }
  if (!response.ok) {
    throw new IntegrationConnectionError(
      "OLLAMA_VALIDATION_REJECTED",
      "Ollama rejected the validation request.",
      502,
    );
  }
  const contentType = response.headers.get("content-type")?.toLowerCase() ?? "";
  if (contentType && !contentType.includes("application/json")) {
    throw new IntegrationConnectionError(
      "OLLAMA_RESPONSE_INVALID",
      "Ollama returned an unexpected response type.",
      502,
    );
  }
  const body = await response.json().catch((error: unknown) => {
    throw new IntegrationConnectionError(
      "OLLAMA_RESPONSE_INVALID",
      "Ollama returned malformed JSON.",
      502,
      { cause: error },
    );
  }) as { models?: Array<{ name?: unknown; model?: unknown }> };
  const installed = Array.isArray(body.models)
    && body.models.some((candidate) => {
      if (typeof candidate !== "object" || candidate === null) return false;
      const name = typeof candidate.name === "string"
        ? candidate.name
        : typeof candidate.model === "string"
          ? candidate.model
          : "";
      return name === model;
    });
  if (!installed) {
    throw new IntegrationConnectionError(
      "OLLAMA_MODEL_NOT_FOUND",
      "The selected Ollama model is not installed on this endpoint.",
      400,
    );
  }
  return { accountLabel: new URL(normalizedBaseUrl).hostname };
}

async function pinnedHttpsRequest(
  target: URL,
  init: RequestInit | undefined,
  options: OllamaSafeFetchOptions,
): Promise<Response> {
  if (init?.signal?.aborted) {
    throw new IntegrationConnectionError(
      "OLLAMA_REQUEST_ABORTED",
      "Ollama request was aborted.",
      499,
    );
  }
  const addresses = await resolvePublicAddresses(
    target.hostname,
    options.resolve ?? defaultResolver,
    options.timeoutMs ?? DEFAULT_TIMEOUT_MS,
  );
  if (init?.signal?.aborted) {
    throw new IntegrationConnectionError(
      "OLLAMA_REQUEST_ABORTED",
      "Ollama request was aborted.",
      499,
    );
  }
  const selected = addresses[0];
  if (!selected) throw unsafeEndpoint();

  const body = requestBody(init?.body);
  if (body.byteLength > MAX_REQUEST_BYTES) {
    throw new IntegrationConnectionError(
      "OLLAMA_REQUEST_TOO_LARGE",
      "Ollama request exceeded the allowed size.",
      413,
    );
  }
  const headers = new Headers(init?.headers);
  headers.set("host", target.host);
  headers.set("accept", headers.get("accept") ?? "application/json");
  headers.set("user-agent", "DZ23-Ollama/1.0");
  if (body.byteLength > 0) headers.set("content-length", String(body.byteLength));

  return new Promise<Response>((resolve, reject) => {
    let settled = false;
    const finishReject = (error: unknown): void => {
      if (settled) return;
      settled = true;
      reject(error instanceof IntegrationConnectionError ? error : unreachable(error));
    };
    const request = httpsRequest({
      protocol: "https:",
      hostname: selected.address,
      port: target.port ? Number(target.port) : 443,
      path: target.pathname,
      method: init?.method ?? (body.byteLength ? "POST" : "GET"),
      headers: Object.fromEntries(headers.entries()),
      servername: target.hostname,
      rejectUnauthorized: true,
      minVersion: "TLSv1.2",
      timeout: options.timeoutMs ?? DEFAULT_TIMEOUT_MS,
    }, (response) => {
      const declaredLength = Number(response.headers["content-length"]);
      if (
        Number.isFinite(declaredLength)
        && declaredLength > (options.maxResponseBytes ?? MAX_RESPONSE_BYTES)
      ) {
        response.destroy();
        finishReject(new IntegrationConnectionError(
          "OLLAMA_RESPONSE_TOO_LARGE",
          "Ollama response exceeded the allowed size.",
          502,
        ));
        return;
      }
      const chunks: Buffer[] = [];
      let total = 0;
      response.on("data", (chunk: Buffer | string) => {
        const value = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
        total += value.byteLength;
        if (total > (options.maxResponseBytes ?? MAX_RESPONSE_BYTES)) {
          response.destroy();
          finishReject(new IntegrationConnectionError(
            "OLLAMA_RESPONSE_TOO_LARGE",
            "Ollama response exceeded the allowed size.",
            502,
          ));
          return;
        }
        chunks.push(value);
      });
      response.on("end", () => {
        if (settled) return;
        settled = true;
        const responseHeaders = new Headers();
        for (const [name, value] of Object.entries(response.headers)) {
          if (Array.isArray(value)) {
            for (const item of value) responseHeaders.append(name, item);
          } else if (value !== undefined) {
            responseHeaders.set(name, String(value));
          }
        }
        resolve(new Response(Buffer.concat(chunks), {
          status: response.statusCode ?? 502,
          ...(response.statusMessage ? { statusText: response.statusMessage } : {}),
          headers: responseHeaders,
        }));
      });
      response.on("error", finishReject);
    });
    request.once("timeout", () => {
      request.destroy();
      finishReject(new IntegrationConnectionError(
        "OLLAMA_REQUEST_TIMEOUT",
        "Ollama request timed out.",
        504,
      ));
    });
    request.once("error", finishReject);
    const abort = (): void => {
      request.destroy();
      finishReject(new IntegrationConnectionError(
        "OLLAMA_REQUEST_ABORTED",
        "Ollama request was aborted.",
        499,
      ));
    };
    init?.signal?.addEventListener("abort", abort, { once: true });
    request.once("close", () => init?.signal?.removeEventListener("abort", abort));
    if (body.byteLength) request.write(body);
    request.end();
  });
}

async function resolvePublicAddresses(
  hostname: string,
  resolver: OllamaDnsResolver,
  timeoutMs: number,
): Promise<readonly OllamaDnsAddress[]> {
  let addresses: readonly OllamaDnsAddress[];
  try {
    addresses = await Promise.race([
      resolver(hostname),
      new Promise<never>((_resolve, reject) => {
        const timer = setTimeout(() => reject(new IntegrationConnectionError(
          "OLLAMA_DNS_TIMEOUT",
          "Ollama endpoint DNS resolution timed out.",
          504,
        )), timeoutMs);
        timer.unref();
      }),
    ]);
  } catch (error) {
    if (error instanceof IntegrationConnectionError) throw error;
    throw unreachable(error);
  }
  if (
    addresses.length === 0
    || addresses.some(({ address, family }) =>
      isIP(address) !== family
      || isMappedIpv4(address)
      || blockedAddresses.check(address, family === 4 ? "ipv4" : "ipv6")
      // Regra comum de ip-address-policy.ts (IPv4 embutido em IPv6, ::a.b.c.d, ::ffff:0:a.b.c.d).
      || !isPublicIpAddress(address))
  ) {
    throw unsafeEndpoint();
  }
  return addresses;
}

async function defaultResolver(hostname: string): Promise<readonly OllamaDnsAddress[]> {
  const addresses = await lookup(hostname, { all: true, verbatim: true });
  return addresses.flatMap(({ address, family }) =>
    family === 4 || family === 6 ? [{ address, family }] : []);
}

function requestUrl(input: string | URL | Request): URL {
  return input instanceof Request ? new URL(input.url) : new URL(input);
}

function requestBody(body: RequestInit["body"]): Buffer {
  if (body === null || body === undefined) return Buffer.alloc(0);
  if (typeof body === "string") return Buffer.from(body);
  if (body instanceof URLSearchParams) return Buffer.from(body.toString());
  if (body instanceof ArrayBuffer) return Buffer.from(body);
  if (ArrayBuffer.isView(body)) {
    return Buffer.from(body.buffer, body.byteOffset, body.byteLength);
  }
  throw new IntegrationConnectionError(
    "OLLAMA_REQUEST_BODY_UNSUPPORTED",
    "Ollama request body type is unsupported.",
    400,
  );
}

function isMappedIpv4(address: string): boolean {
  return /^::ffff:/iu.test(address);
}

function unsafeEndpoint(): IntegrationConnectionError {
  return new IntegrationConnectionError(
    "OLLAMA_ENDPOINT_UNSAFE",
    "Ollama endpoint must use HTTPS and resolve exclusively to public network addresses.",
    400,
  );
}

function unreachable(cause?: unknown): IntegrationConnectionError {
  return new IntegrationConnectionError(
    "OLLAMA_UNREACHABLE",
    "Ollama endpoint could not be reached.",
    502,
    cause ? { cause } : undefined,
  );
}
