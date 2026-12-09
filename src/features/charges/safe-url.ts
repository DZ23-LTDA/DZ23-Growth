const LOCAL_HOSTS = new Set(["localhost", "127.0.0.1", "[::1]"]);

/**
 * Link de pagamento (cartão) que veio do servidor: só `https:` vira `href`; `http:` só em localhost (desenvolvimento).
 * Qualquer outra coisa (`javascript:`, `data:`, `//…`, texto solto) devolve `null` e a tela esconde o botão.
 */
export function safeCheckoutUrl(url: string | null | undefined): string | null {
  if (!url) return null;
  try {
    const parsed = new URL(url);
    const ok = parsed.protocol === "https:" || (parsed.protocol === "http:" && LOCAL_HOSTS.has(parsed.hostname));
    return ok ? url : null;
  } catch {
    return null;
  }
}
