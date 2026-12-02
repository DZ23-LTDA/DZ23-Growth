import { StrictMode, type ComponentType } from "react";
import { createRoot } from "react-dom/client";
import { installGlobalErrorLogging } from "@/lib/logger";
import { scheduleServiceWorkerRegistration } from "@/pwa/scheduleServiceWorkerRegistration";
import { applySearchIndexPolicy } from "@/app/search-index-policy";
import { isAdminMasterHost } from "@/config/runtime";
import { quoteTokenFromPath } from "@/app/quote-public-path";
import "@/marketing.css";

// F2-G9: o orçamento por link (/orcamento/<token>) tem raiz própria, sem o app autenticado
// (nenhuma sessão, nenhum /api/auth/me) e sem instalar o service worker no aparelho do cliente.
const isQuotePublicPage = quoteTokenFromPath(window.location.pathname) !== null;

installGlobalErrorLogging();
if (!isQuotePublicPage) scheduleServiceWorkerRegistration();
const isPrerenderCapture =
  (window as Window & { __DZ23_PRERENDER_CAPTURE__?: boolean }).__DZ23_PRERENDER_CAPTURE__ === true;
applySearchIndexPolicy(document, window.location.hostname, window.location.pathname, {
  prerenderCapture: isPrerenderCapture,
});

const root = createRoot(document.getElementById("root")!);
const isMarketingHome = window.location.pathname === "/";
const isAdminMaster = isAdminMasterHost(window.location.hostname);

void (isAdminMaster
  ? import("./AdminMasterRoot")
  : isQuotePublicPage ? import("./QuotePublicRoot")
  : isMarketingHome ? import("./MarketingRoot") : import("./ApplicationRoot"))
  .then((module: { default: ComponentType }) => {
    const Root = module.default;
    root.render(<StrictMode><Root /></StrictMode>);
  })
  .catch((error: unknown) => {
    console.error("APP_BOOTSTRAP_FAILED", error);
    root.render(<main className="grid min-h-screen place-items-center p-6"><p>Não foi possível carregar o DZ23. Atualize a página para tentar novamente.</p></main>);
  });
