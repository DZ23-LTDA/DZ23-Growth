import { Component, useLayoutEffect, type ReactNode } from "react";

import { prepareQuotePublicDocument } from "@/app/quote-public-document";
import { quoteTokenFromPath } from "@/app/quote-public-path";
import { QuotePublicPage } from "@/pages/QuotePublicPage";
import "@/styles.css";

/** O orçamento é um documento: segue o tema do aparelho, não o tema escuro padrão do app. */
function applySystemTheme(target: Document): void {
  const prefersDark = typeof window.matchMedia === "function" && window.matchMedia("(prefers-color-scheme: dark)").matches;
  target.documentElement.classList.toggle("dark", prefersDark);
}

/**
 * Limite de erro próprio: o `AppErrorBoundary` do app oferece "voltar ao início" (/dashboard),
 * "limpar dados locais" e mostra a pilha técnica — nada disso serve ao cliente que abriu o link.
 */
class QuotePublicErrorBoundary extends Component<{ children: ReactNode }, { failed: boolean }> {
  state = { failed: false };

  static getDerivedStateFromError() {
    return { failed: true };
  }

  render() {
    if (!this.state.failed) return this.props.children;
    return (
      <main className="grid min-h-dvh place-items-center bg-muted/50 p-6 text-center text-foreground">
        <div className="max-w-sm">
          <h1 className="text-xl font-semibold">Não foi possível mostrar o orçamento</h1>
          <p className="mt-2 text-sm text-muted-foreground">Atualize a página. Se continuar, peça um link novo para quem enviou o orçamento.</p>
        </div>
      </main>
    );
  }
}

/**
 * F2-G9 — raiz da página pública do orçamento (`/orcamento/<token>`), escolhida no `main.tsx`
 * ANTES do app: sem `AppProviders` (sessão, empresa, assinatura, React Query), sem roteador e sem
 * service worker. Nada aqui chama `/api/auth/me` nem outra rota além das públicas do orçamento.
 */
export default function QuotePublicRoot() {
  const token = quoteTokenFromPath(window.location.pathname) ?? "";
  useLayoutEffect(() => {
    prepareQuotePublicDocument(document);
    applySystemTheme(document);
  }, []);
  return (
    <QuotePublicErrorBoundary>
      <QuotePublicPage token={token} />
    </QuotePublicErrorBoundary>
  );
}
