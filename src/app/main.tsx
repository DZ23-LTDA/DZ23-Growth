import { StrictMode, type ComponentType } from "react";
import { createRoot } from "react-dom/client";
import { installGlobalErrorLogging } from "@/lib/logger";
import { scheduleServiceWorkerRegistration } from "@/pwa/scheduleServiceWorkerRegistration";
import { applySearchIndexPolicy } from "@/app/search-index-policy";
import { isAdminMasterHost } from "@/config/runtime";
import { quoteTokenFromPath } from "@/app/quote-public-path";
import { chargeTokenFromPath } from "@/features/charges/public-path";
import "@/marketing.css";

// F2-G9: o orçamento por link (/orcamento/<token>) tem raiz própria, sem o app autenticado
// (nenhuma sessão, nenhum /api/auth/me) e sem instalar o service worker no aparelho do cliente.
const isQuotePublicPage = quoteTokenFromPath(window.location.pathname) !== null;
// F3-I4: a cobrança por link (/cobranca/<token>) também tem raiz própria, sem o app autenticado.
const isChargePublicPage = chargeTokenFromPath(window.location.pathname) !== null;

installGlobalErrorLogging();
if (!isQuotePublicPage && !isChargePublicPage) scheduleServiceWorkerRegistration();
const isPrerenderCapture =
  (window as Window & { __DZ23_PRERENDER_CAPTURE__?: boolean }).__DZ23_PRERENDER_CAPTURE__ === true;
applySearchIndexPolicy(document, window.location.hostname, window.location.pathname, {
  prerenderCapture: isPrerenderCapture,
});

const root = createRoot(document.getElementById("root")!);
const isMarketingHome = window.location.pathname === "/";
// ADM-SEP: o Admin Master tem build e domínio próprios (admin.html → admin-main.tsx, `vite build
// --mode admin-master`, Dockerfile.admin). O build comum só abre a raiz dele no servidor de
// desenvolvimento local (adm.dz23.localhost); no build de produção este ramo é descartado.
const isAdminMaster = import.meta.env.DEV && isAdminMasterHost(window.location.hostname);

void (isAdminMaster
  ? import("./AdminMasterRoot")
  : isQuotePublicPage ? import("./QuotePublicRoot")
  : isChargePublicPage ? import("@/features/charges/ChargePublicRoot")
  : isMarketingHome ? import("./MarketingRoot") : import("./ApplicationRoot"))
  .then((module: { default: ComponentType }) => {
    const Root = module.default;
    root.render(<StrictMode><Root /></StrictMode>);
  })
  .catch((error: unknown) => {
    console.error("APP_BOOTSTRAP_FAILED", error);
    root.render(<main className="grid min-h-screen place-items-center p-6"><p>Não foi possível carregar o DZ23. Atualize a página para tentar novamente.</p></main>);
  });
