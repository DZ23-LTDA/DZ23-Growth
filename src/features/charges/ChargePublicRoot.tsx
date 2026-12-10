import { Component, useLayoutEffect, type ReactNode } from "react";

import { ChargePublicPage } from "@/pages/ChargePublicPage";
import "@/styles.css";

import { chargeTokenFromPath } from "./public-path";

/** A cobrança é um documento do cliente: segue o tema do aparelho, não o tema escuro padrão do app. */
function applySystemTheme(target: Document): void {
  const prefersDark = typeof window.matchMedia === "function" && window.matchMedia("(prefers-color-scheme: dark)").matches;
  target.documentElement.classList.toggle("dark", prefersDark);
}

/**
 * Limite de erro próprio: o `AppErrorBoundary` do app oferece "voltar ao início" (/dashboard), "limpar dados
 * locais" e mostra a pilha técnica — nada disso serve ao cliente que abriu o link.
 */
class ChargePublicErrorBoundary extends Component<{ children: ReactNode }, { failed: boolean }> {
  state = { failed: false };

  static getDerivedStateFromError() {
    return { failed: true };
  }

  render() {
    if (!this.state.failed) return this.props.children;
    return (
      <main className="grid min-h-dvh place-items-center bg-muted/50 p-6 text-center text-foreground">
        <div className="max-w-sm">
          <h1 className="text-xl font-semibold">Não foi possível mostrar a cobrança</h1>
          <p className="mt-2 text-sm text-muted-foreground">Atualize a página. Se continuar, peça um link novo para quem enviou a cobrança.</p>
        </div>
      </main>
    );
  }
}

/**
 * F3-I4 — raiz da página pública de pagamento (`/cobranca/<token>`), escolhida no `main.tsx` ANTES do app:
 * sem `AppProviders` (sessão, empresa, assinatura, React Query), sem roteador e sem service worker. Nada aqui
 * chama `/api/auth/me` nem outra rota além da pública da cobrança.
 */
export default function ChargePublicRoot() {
  const token = chargeTokenFromPath(window.location.pathname) ?? "";
  useLayoutEffect(() => {
    applySystemTheme(document);
  }, []);
  return (
    <ChargePublicErrorBoundary>
      <ChargePublicPage token={token} />
    </ChargePublicErrorBoundary>
  );
}
