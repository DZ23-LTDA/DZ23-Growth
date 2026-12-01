import { describe, expect, it } from "vitest";

import {
  APP_OFFLINE_FALLBACK_URL,
  SW_RUNTIME_CACHING,
  isAppNavigationRequest,
} from "./sw-cache-policy";

/**
 * O service worker só pode guardar a casca estática e a tela offline.
 * Resposta de API autenticada ou dado de empresa nunca entra em cache (risco 1
 * do plano F1: nada da empresa anterior pode reaparecer depois de trocar de
 * empresa ou sair).
 */

const APP_ORIGIN = "https://app.dz23.com.br";

type MatchInput = { url: URL; request: Request; sameOrigin: boolean };
type Matcher = (input: MatchInput) => boolean;

function input(href: string, mode: RequestMode = "cors"): MatchInput {
  const url = new URL(href, APP_ORIGIN);
  const request = { mode, url: url.href, destination: mode === "navigate" ? "document" : "" } as unknown as Request;
  return { url, request, sameOrigin: url.origin === APP_ORIGIN };
}

/**
 * O workbox grava cada `urlPattern` no sw.js com `Function.prototype.toString`.
 * Uma função que dependa de variável de fora quebra dentro do service worker,
 * então a verificação usa a função reconstruída só a partir do próprio texto.
 */
function serialized(matcher: Matcher): Matcher {
  return new Function(`return (${matcher.toString()});`)() as Matcher;
}

const cachingRules = SW_RUNTIME_CACHING.filter((rule) => rule.handler !== "NetworkOnly");
const networkOnlyRules = SW_RUNTIME_CACHING.filter((rule) => rule.handler === "NetworkOnly");

const PRIVATE_REQUESTS = [
  "/api/auth/me",
  "/api/workspace/records?type=customer",
  "/api/workspace/records/123/assets/nota.png",
  "/api/companies/abc/assets/logo.png",
  "https://api.dz23.com.br/api/auth/me",
  "https://api.dz23.com.br/api/workspace/records",
  "https://api.dz23.com.br/assets/relatorio.js",
  "/auth/login",
  "/auth/callback?code=abc",
  "/dashboard",
  "/dashboard/financeiro",
  "/uploads/empresa-a/contrato.png",
];

describe("política de cache do service worker", () => {
  it("só usa cache para arquivos estáticos e nunca para rede de dados", () => {
    expect(cachingRules.length).toBeGreaterThan(0);
    for (const rule of cachingRules) {
      expect(rule.handler).toBe("CacheFirst");
      expect(rule.options.cacheName).toMatch(/^dz23-(?:static|sofia)$/u);
    }
  });

  it.each(PRIVATE_REQUESTS)("não guarda %s em cache", (href) => {
    for (const rule of cachingRules) {
      const matcher = rule.urlPattern as Matcher;
      expect(matcher(input(href))).toBe(false);
      expect(serialized(matcher)(input(href))).toBe(false);
      expect(serialized(matcher)(input(href, "navigate"))).toBe(false);
    }
  });

  it("guarda a casca estática do próprio site", () => {
    const staticAsset = input("/assets/index-abc123.js");
    expect(cachingRules.some((rule) => serialized(rule.urlPattern as Matcher)(staticAsset))).toBe(true);
    const sofia = input("/assets/sofia/webp/sofia-acenando.webp");
    expect(cachingRules.some((rule) => serialized(rule.urlPattern as Matcher)(sofia))).toBe(true);
  });

  it("navegação do app vai sempre à rede e, sem internet, mostra a tela offline", () => {
    expect(networkOnlyRules).toHaveLength(1);
    const [rule] = networkOnlyRules;
    expect(rule.options.precacheFallback.fallbackURL).toBe(APP_OFFLINE_FALLBACK_URL);
    expect(APP_OFFLINE_FALLBACK_URL).toBe("/offline.html");
    expect("cacheName" in rule.options).toBe(false);
    expect("expiration" in rule.options).toBe(false);

    const matcher = serialized(rule.urlPattern as Matcher);
    expect(matcher(input("/dashboard", "navigate"))).toBe(true);
    expect(matcher(input("/dashboard/caixa?origem=pwa", "navigate"))).toBe(true);
  });

  it("a tela offline vale só para rotas do app", () => {
    expect(isAppNavigationRequest(input("/dashboard/financeiro", "navigate"))).toBe(true);
    expect(isAppNavigationRequest(input("/dashboard/financeiro"))).toBe(false);
    expect(isAppNavigationRequest(input("/dashboardx", "navigate"))).toBe(false);
    expect(isAppNavigationRequest(input("/", "navigate"))).toBe(false);
    expect(isAppNavigationRequest(input("/auth/login", "navigate"))).toBe(false);
    expect(isAppNavigationRequest(input("/api/auth/me", "navigate"))).toBe(false);
    expect(isAppNavigationRequest(input("https://api.dz23.com.br/dashboard", "navigate"))).toBe(false);
  });
});
