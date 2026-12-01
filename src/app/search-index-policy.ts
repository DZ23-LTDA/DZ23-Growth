const PUBLIC_CANONICALS = new Map<string, string>([
  ["/", "https://www.dz23.com.br/"],
  ["/termos", "https://www.dz23.com.br/termos"],
  ["/privacidade", "https://www.dz23.com.br/privacidade"],
  ["/excluir-conta", "https://www.dz23.com.br/excluir-conta"],
  // F1-B5: preços são página própria e canônica; `/#precos` é só a âncora da landing.
  ["/precos", "https://www.dz23.com.br/precos"],
]);
const PUBLIC_HOSTS = new Set(["www.dz23.com.br", "dz23.com.br"]);
const PRERENDER_HOSTS = new Set(["127.0.0.1", "localhost", "::1"]);

export type SearchIndexPolicy =
  | { indexable: true; canonical: string }
  | { indexable: false };

function normalizedPath(pathname: string): string {
  if (pathname === "/") return pathname;
  return pathname.replace(/\/+$/u, "");
}

/**
 * Keep the search surface explicit. The authenticated host and every route
 * outside the public prerender/sitemap set are private or stateful by default.
 */
export function resolveSearchIndexPolicy(
  hostname: string,
  pathname: string,
  options: { prerenderCapture?: boolean } = {},
): SearchIndexPolicy {
  const normalizedHostname = hostname.toLowerCase().replace(/\.$/u, "");
  const isPublicHost = PUBLIC_HOSTS.has(normalizedHostname);
  const isTrustedPrerender = options.prerenderCapture === true && PRERENDER_HOSTS.has(normalizedHostname);
  if (!isPublicHost && !isTrustedPrerender) {
    return { indexable: false };
  }

  const canonical = PUBLIC_CANONICALS.get(normalizedPath(pathname));
  return canonical ? { indexable: true, canonical } : { indexable: false };
}

export function applySearchIndexPolicy(
  targetDocument: Document,
  hostname: string,
  pathname: string,
  options: { prerenderCapture?: boolean } = {},
): SearchIndexPolicy {
  const policy = resolveSearchIndexPolicy(hostname, pathname, options);
  const canonicals = [...targetDocument.querySelectorAll<HTMLLinkElement>('link[rel~="canonical"]')];
  const robots = [...targetDocument.querySelectorAll<HTMLMetaElement>('meta[name="robots"]')];
  const openGraphUrls = [...targetDocument.querySelectorAll<HTMLMetaElement>('meta[property="og:url"]')];

  if (!policy.indexable) {
    for (const canonical of canonicals) canonical.remove();
    for (const openGraphUrl of openGraphUrls) openGraphUrl.remove();

    const robotsMeta = robots[0] ?? targetDocument.createElement("meta");
    robotsMeta.name = "robots";
    robotsMeta.content = "noindex, nofollow";
    robotsMeta.dataset.dz23SearchPolicy = "runtime";
    if (!robotsMeta.isConnected) targetDocument.head.append(robotsMeta);
    for (const duplicate of robots.slice(1)) duplicate.remove();
    return policy;
  }

  for (const robotsMeta of robots) robotsMeta.remove();
  const canonical = canonicals[0] ?? targetDocument.createElement("link");
  canonical.rel = "canonical";
  canonical.href = policy.canonical;
  canonical.dataset.dz23SearchPolicy = "runtime";
  if (!canonical.isConnected) targetDocument.head.append(canonical);
  for (const duplicate of canonicals.slice(1)) duplicate.remove();

  const openGraphUrl = openGraphUrls[0] ?? targetDocument.createElement("meta");
  openGraphUrl.setAttribute("property", "og:url");
  openGraphUrl.content = policy.canonical;
  openGraphUrl.dataset.dz23SearchPolicy = "runtime";
  if (!openGraphUrl.isConnected) targetDocument.head.append(openGraphUrl);
  for (const duplicate of openGraphUrls.slice(1)) duplicate.remove();
  return policy;
}
