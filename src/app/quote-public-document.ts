/**
 * F2-G9 — cabeçalho do documento da página pública do orçamento: `referrer=no-referrer` (o token
 * está na URL; nenhum pedido feito daqui leva o endereço), `robots=noindex` e sem canônico nem
 * `og:url` herdados do `index.html`.
 */
export function prepareQuotePublicDocument(target: Document): void {
  const ensureMeta = (name: string, content: string) => {
    const existing = target.head.querySelector<HTMLMetaElement>(`meta[name="${name}"]`);
    const meta = existing ?? target.createElement("meta");
    meta.name = name;
    meta.content = content;
    if (!existing) target.head.prepend(meta);
  };
  ensureMeta("referrer", "no-referrer");
  ensureMeta("robots", "noindex, nofollow, noarchive");
  for (const node of target.head.querySelectorAll('link[rel~="canonical"], meta[property="og:url"]')) node.remove();
  target.title = "Orçamento";
}
