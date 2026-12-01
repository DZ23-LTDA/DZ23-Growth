import { Link } from "react-router";
import { ArrowLeft } from "lucide-react";
import { TRIAL_DAYS } from "@matrix";
import { PricingSection } from "@/components/marketing/PricingSection";
import { PUBLIC_MAIN_CONTENT_ID, PublicSkipLink } from "@/components/marketing/PublicSkipLink";
import { usePageTitle } from "@/hooks/usePageTitle";

/**
 * Página própria de preços (F1-B5, A22): `/precos` é o canônico de preços,
 * pré-renderizado e indexável. A tabela é a mesma da landing (`PricingSection`),
 * com a mesma fonte de valores — GET /api/billing/plans —, sem cópia do
 * conteúdo. `/#precos` continua existindo só para rolar dentro da landing.
 */
export function PricingPage() {
  usePageTitle("Planos e preços");

  return (
    <div className="min-h-screen overflow-x-hidden bg-white text-bolten-ink antialiased">
      <PublicSkipLink />
      <header className="border-b border-black/5 bg-white">
        <div className="mx-auto flex h-20 max-w-7xl items-center justify-between gap-4 px-6">
          <Link to="/" className="inline-flex min-h-11 items-center gap-3">
            <img
              src="/assets/logo/logo-icon-128.webp"
              alt=""
              width={32}
              height={32}
              className="rounded-lg object-contain"
              decoding="async"
            />
            <span className="text-base font-bold tracking-tight text-dz23-blue">DZ23</span>
          </Link>
          <nav aria-label="Navegação do site" className="flex items-center gap-2 text-sm font-semibold">
            <Link
              to="/"
              className="hidden min-h-11 items-center gap-2 rounded-full px-4 text-bolten-ink/80 hover:text-bolten-ink sm:inline-flex"
            >
              <ArrowLeft aria-hidden="true" className="h-4 w-4" />
              Voltar ao início
            </Link>
            <a
              href="/auth/login"
              className="inline-flex min-h-11 items-center rounded-lg px-4 text-bolten-ink/80 hover:text-bolten-ink"
            >
              Entrar
            </a>
          </nav>
        </div>
      </header>

      <main id={PUBLIC_MAIN_CONTENT_ID} tabIndex={-1} className="focus:outline-none">
        <div className="mx-auto max-w-7xl px-6 pt-14">
          <h1 className="text-4xl font-semibold tracking-[-0.035em] sm:text-5xl">Planos e preços</h1>
          <p className="mt-3 max-w-2xl text-bolten-ink/70">
            Compare os planos do DZ23 e escolha o ciclo de cobrança. Todos começam com {TRIAL_DAYS} dias grátis, sem
            cartão.
          </p>
        </div>
        <PricingSection />
      </main>

      <footer className="border-t border-black/5 px-6 py-6 text-center text-xs text-bolten-ink/70">
        <nav aria-label="Documentos legais" className="flex flex-wrap justify-center gap-4">
          <Link className="inline-flex min-h-[24px] items-center hover:text-bolten-ink" to="/termos">
            Termos de Uso
          </Link>
          <Link className="inline-flex min-h-[24px] items-center hover:text-bolten-ink" to="/privacidade">
            Política de Privacidade
          </Link>
        </nav>
      </footer>
    </div>
  );
}
