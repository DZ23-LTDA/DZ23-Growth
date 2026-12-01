/**
 * Política de cache do service worker do DZ23 (F1-I1).
 *
 * Regra: o service worker só guarda a casca estática (JS/CSS/fontes/imagens
 * do próprio site em `/assets/`) e a tela offline de navegação. Nenhuma
 * resposta de API, de login ou de tela do app entra em cache — dado de empresa
 * vem sempre do servidor (risco 1 do plano F1: nada da empresa anterior pode
 * reaparecer depois de trocar de empresa ou sair).
 *
 * Atenção: o workbox copia cada `urlPattern` para dentro do sw.js com
 * `toString()`. Por isso cada função precisa ser autocontida (sem usar
 * variável ou import de fora). O teste `sw-cache-policy.test.ts` confere isso.
 */

export const APP_OFFLINE_FALLBACK_URL = "/offline.html";

type MatchInput = { url: URL; request: Request; sameOrigin: boolean };

/** Navegação (abrir/recarregar página) de uma rota do app logado. */
export const isAppNavigationRequest = ({ url, request, sameOrigin }: MatchInput): boolean =>
  sameOrigin
  && request.mode === "navigate"
  && (url.pathname === "/dashboard" || url.pathname.startsWith("/dashboard/"));

const isSofiaAsset = ({ url, sameOrigin }: MatchInput): boolean =>
  sameOrigin && url.pathname.startsWith("/assets/sofia/");

// Âncora `^/assets/`: um caminho de API que contenha `/assets/` (por exemplo
// anexo de um registro) nunca pode cair nesta regra.
const isStaticShellAsset = ({ url, sameOrigin, request }: MatchInput): boolean =>
  sameOrigin
  && request.mode !== "navigate"
  && /^\/assets\/[^?#]*\.(?:js|css|woff2|png|svg|webp)$/u.test(url.pathname);

type CacheFirstRule = {
  urlPattern: (input: MatchInput) => boolean;
  handler: "CacheFirst";
  options: { cacheName: string; expiration: { maxEntries: number; maxAgeSeconds: number } };
};

type NetworkOnlyRule = {
  urlPattern: (input: MatchInput) => boolean;
  handler: "NetworkOnly";
  options: { precacheFallback: { fallbackURL: string } };
};

export type SwRuntimeCachingRule = CacheFirstRule | NetworkOnlyRule;

export const SW_RUNTIME_CACHING: SwRuntimeCachingRule[] = [
  {
    // Sem rede numa rota do app: mostra offline.html (pré-cache). Com rede,
    // a página vem sempre do servidor e nada é guardado.
    urlPattern: isAppNavigationRequest,
    handler: "NetworkOnly",
    options: { precacheFallback: { fallbackURL: APP_OFFLINE_FALLBACK_URL } },
  },
  {
    urlPattern: isSofiaAsset,
    handler: "CacheFirst",
    options: {
      cacheName: "dz23-sofia",
      expiration: { maxEntries: 120, maxAgeSeconds: 60 * 60 * 24 * 60 },
    },
  },
  {
    urlPattern: isStaticShellAsset,
    handler: "CacheFirst",
    options: {
      cacheName: "dz23-static",
      expiration: { maxEntries: 200, maxAgeSeconds: 60 * 60 * 24 * 30 },
    },
  },
];
