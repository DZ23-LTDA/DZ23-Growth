import { useEffect, useRef, useState } from "react";
import { Check } from "lucide-react";
import { PLANS_CATALOG } from "@/features/billing/catalog";
import { TRIAL_DAYS } from "@matrix";
import { checkoutHref, getCheckoutAvailability } from "@/features/billing/checkoutEligibility";
import { BillingCycleToggle } from "@/components/billing/BillingCycleToggle";
import type { BillingCycle, SubscriptionPlan } from "@/types/subscription";
import type { BillingPlanDto } from "@/services/billing/billing-api-client";
import { formatBrlCents, monthlyEquivalentCents, planCtaAccessibleLabel, publicPlanHighlights } from "@/pages/landing-pricing";
import { buildWhatsappLink } from "@/config/company";
import { BillingUnavailableNotice } from "@/features/billing/BillingUnavailableNotice";
import { isBillingUnavailableError } from "@/features/billing/billing-unavailable";

/**
 * Tabela de planos do site público (F1-B5). Uma só implementação, usada pela
 * seção `#precos` da landing e pela página própria `/precos` — o canônico de
 * preços. Extraída da landing para as duas não divergirem.
 *
 * Fonte única de preço (A01): os valores vêm de GET /api/billing/plans; sem
 * resposta da API não aparece valor nenhum. Durante a captura do pré-render a
 * API não é chamada e os quatro planos ficam no estado neutro "Carregando
 * planos" (contrato em `scripts/prerender-billing-contract.mjs`).
 */

function cycleCents(backendPlan: BillingPlanDto | undefined, cycle: BillingCycle): number | null {
  const prices = backendPlan?.prices;
  if (!prices) return null;
  const value = cycle === "yearly" ? prices.yearly : cycle === "sixMonth" ? prices.sixMonth : prices.monthly;
  return Number.isFinite(value) && value > 0 ? value : null;
}

function formatCents(cents: number): string {
  return (cents / 100).toLocaleString("pt-BR", {
    style: "currency",
    currency: "BRL",
    minimumFractionDigits: 2,
    maximumFractionDigits: 2,
  });
}

/**
 * O preço exibido é sempre o que GET /api/billing/plans publicou (A01). Sem
 * resposta da API não há valor nenhum na tela: nada de preço antigo de catálogo.
 */
function formatPlanPrice(
  backendPlan: BillingPlanDto | undefined,
  cycle: BillingCycle,
  status: "loading" | "ready" | "error",
): { text: string; isValue: boolean } {
  if (status === "loading") return { text: "—", isValue: false };
  if (status === "error") return { text: "Preços indisponíveis no momento", isValue: false };
  const cents = cycleCents(backendPlan, cycle);
  return cents === null ? { text: "Preço indisponível", isValue: false } : { text: formatCents(cents), isValue: true };
}

function planCtaHref(planId: SubscriptionPlan["id"], cycle: BillingCycle): string {
  return checkoutHref(planId, cycle);
}

function planCtaLabel(planId: SubscriptionPlan["id"]): string {
  if (planId === "starter") return `Testar grátis por ${TRIAL_DAYS} dias`;
  return "Assinar plano";
}

function isPrerenderCapture(): boolean {
  return typeof window !== "undefined"
    && (window as Window & { __DZ23_PRERENDER_CAPTURE__?: boolean }).__DZ23_PRERENDER_CAPTURE__ === true;
}

export function PricingSection() {
  const pricingSectionRef = useRef<HTMLElement | null>(null);
  const [cycle, setCycle] = useState<BillingCycle>("monthly");
  const [billingPlans, setBillingPlans] = useState<BillingPlanDto[] | null>(null);
  const [shouldLoadBillingPlans, setShouldLoadBillingPlans] = useState(false);
  const [billingPlansStatus, setBillingPlansStatus] = useState<"loading" | "ready" | "error" | "unavailable">(
    "loading",
  );
  const [billingPlansAttempt, setBillingPlansAttempt] = useState(0);

  useEffect(() => {
    const section = pricingSectionRef.current;
    if (!section || typeof IntersectionObserver === "undefined") {
      setShouldLoadBillingPlans(true);
      return;
    }

    const observer = new IntersectionObserver(
      ([entry]) => {
        if (!entry?.isIntersecting) return;
        window.clearTimeout(fallbackTimer);
        setShouldLoadBillingPlans(true);
        observer.disconnect();
      },
      { rootMargin: "700px 0px" },
    );

    // Keep billing outside the critical rendering path without leaving a
    // visitor permanently blocked when the browser does not dispatch an
    // intersection event (background tabs, reduced rendering and webviews).
    const fallbackTimer = window.setTimeout(() => {
      setShouldLoadBillingPlans(true);
      observer.disconnect();
    }, 1_500);

    observer.observe(section);
    return () => {
      window.clearTimeout(fallbackTimer);
      observer.disconnect();
    };
  }, []);

  useEffect(() => {
    // O navegador efêmero do build precisa capturar um placeholder neutro e
    // determinístico. A marca existe só naquele contexto e não é serializada
    // no HTML; na hidratação real este efeito consulta a API normalmente.
    if (!shouldLoadBillingPlans || isPrerenderCapture()) return;

    let mounted = true;

    import("@/services/billing/billing-api-client")
      .then(({ BillingApiClient }) => BillingApiClient.listPlans())
      .then((plans) => {
        if (!mounted) return;
        setBillingPlans(plans);
        setBillingPlansStatus("ready");
      })
      .catch((error: unknown) => {
        if (!mounted) return;
        setBillingPlans([]);
        setBillingPlansStatus(isBillingUnavailableError(error) ? "unavailable" : "error");
      });

    return () => {
      mounted = false;
    };
  }, [shouldLoadBillingPlans, billingPlansAttempt]);

  function retryBillingPlans() {
    setBillingPlansStatus("loading");
    setBillingPlansAttempt((attempt) => attempt + 1);
  }

  return (
    <section ref={pricingSectionRef} id="precos" className="marketing-deferred-section mx-auto max-w-7xl scroll-mt-24 px-6 py-24">
      <div className="flex flex-col items-start justify-between gap-6 md:flex-row md:items-end">
        <div className="max-w-2xl">
          <h2 className="text-4xl font-semibold tracking-[-0.035em] sm:text-5xl">Comece grátis. Evolua quando precisar.</h2>
          <p className="mt-3 text-bolten-ink/70">
            Planos self-service para empresas que querem autonomia e controle. A cobrança semestral oferece 15% e a anual 30% de desconto.
            A faixa de faturamento de cada plano é só uma recomendação: você escolhe o plano que preferir.
          </p>
        </div>
        <BillingCycleToggle value={cycle} onChange={setCycle} />
      </div>
      {billingPlansStatus === "unavailable" ? (
        <div className="mt-10">
          <BillingUnavailableNotice onRetry={retryBillingPlans} />
        </div>
      ) : (
      <div className="mt-10 grid gap-4 md:grid-cols-2 lg:grid-cols-4">
        {PLANS_CATALOG.map((p) => {
          const backendPlan = billingPlans?.find((item) => item.code === p.id);
          const highlight = p.popular;
          const checkoutState = getCheckoutAvailability(
            billingPlans,
            p.id,
            cycle,
            billingPlansStatus,
          );
          const checkoutAvailable = checkoutState === "available";
          const price = formatPlanPrice(backendPlan, cycle, billingPlansStatus);
          const monthlyCents = cycleCents(backendPlan, "monthly");
          const cycleTotalCents = cycleCents(backendPlan, cycle);
          const savings =
            monthlyCents !== null && cycleTotalCents !== null && cycle !== "monthly"
              ? monthlyCents * (cycle === "yearly" ? 12 : 6) - cycleTotalCents
              : 0;
          // DEC-67: equivalente mensal do semestral e do anual, calculado sobre o
          // total que a API publicou (A01) — nunca sobre um valor de catálogo.
          const monthlyEquivalent =
            cycle !== "monthly" && cycleTotalCents !== null && price.isValue
              ? monthlyEquivalentCents(cycleTotalCents, cycle)
              : null;
          const periodLabel = cycle === "yearly" ? "/ano" : cycle === "sixMonth" ? "/6 meses" : "/mês";
          return (
            <div
              key={p.id}
              className={
                "relative flex flex-col rounded-2xl border p-6 " +
                (highlight
                  ? "border-2 border-dz23-blue bg-white shadow-[0_30px_60px_-35px_rgba(30,111,224,0.45)]"
                  : "border-black/5 bg-white")
              }
            >
              <h3 className="text-lg font-semibold">
                <span className="mr-1">{p.emoji}</span> {p.name}
              </h3>
              <div className="mt-2 flex items-baseline gap-1">
                {price.isValue ? (
                  <span className="text-4xl font-semibold tracking-tight">{price.text}</span>
                ) : (
                  <span className="text-base font-semibold text-bolten-ink/70">{price.text}</span>
                )}
                {price.isValue && (
                  <span
                    className="text-sm text-bolten-ink/60"
                  >
                    {periodLabel}
                  </span>
                )}
              </div>
              {monthlyEquivalent !== null && (
                <p className="mt-1 text-sm font-medium text-bolten-ink/80">
                  equivale a {formatCents(monthlyEquivalent)}/mês
                </p>
              )}
              {cycle === "sixMonth" && savings > 0 && (
                <p
                  className="mt-1 text-xs text-bolten-ink/60"
                >
                  cobrança semestral · economize{" "}
                  <span className="font-semibold text-bolten-green-hover">
                    {formatCents(savings)}
                  </span>
                </p>
              )}
              {cycle === "yearly" && savings > 0 && (
                <p className="mt-1 text-xs text-bolten-ink/60">
                  cobrança anual ·{" "}
                  <span className="font-semibold text-bolten-green-hover">
                    economia de {formatBrlCents(savings)} por ano
                  </span>
                </p>
              )}
              {p.revenueBand ? (
                <p data-plan-revenue-band className="mt-2 text-xs font-medium text-bolten-ink/70">
                  Faturamento {p.revenueBand}
                </p>
              ) : null}
              <p className="mt-2 text-sm text-bolten-ink/60">
                {p.tagline}
              </p>
              <ul className="mt-5 flex-1 space-y-2 text-sm">
                {publicPlanHighlights(p, backendPlan).map((f) => (
                  <li key={f} className="flex items-start gap-2">
                    <Check
                      className={
                        "mt-0.5 h-4 w-4 shrink-0 " +
                        "text-bolten-green-hover"
                      }
                    />
                    <span>{f}</span>
                  </li>
                ))}
              </ul>
              {checkoutAvailable ? (
                <a
                  href={planCtaHref(p.id, cycle)}
                  aria-label={planCtaAccessibleLabel(p)}
                  className={
                    "mt-6 inline-flex items-center justify-center rounded-full px-5 py-2.5 text-sm font-semibold transition " +
                    (highlight
                      ? "bg-dz23-blue text-white hover:bg-dz23-blue-deep"
                      : "bg-bolten-ink text-white hover:bg-bolten-ink/90")
                  }
                >
                  {p.id === "enterprise" ? p.cta : planCtaLabel(p.id)}
                </a>
              ) : p.id === "enterprise" && checkoutState !== "loading" ? (
                <a
                  href={buildWhatsappLink(`Olá, quero uma demonstração e uma proposta do plano ${p.name} do DZ23.`)}
                  target="_blank"
                  rel="noreferrer"
                  className="mt-6 inline-flex items-center justify-center rounded-full bg-bolten-ink px-5 py-2.5 text-sm font-semibold text-white transition hover:bg-bolten-ink/90"
                >
                  Agendar demonstração
                </a>
              ) : (
                <div
                  aria-disabled="true"
                  className={
                    "mt-6 inline-flex cursor-not-allowed items-center justify-center rounded-full px-5 py-2.5 text-sm font-semibold opacity-70 " +
                    "bg-bolten-ink/10 text-bolten-ink"
                  }
                >
                  {checkoutState === "loading" ? "Carregando planos" : "Pagamento indisponível"}
                </div>
              )}
              {!checkoutAvailable ? (
                <p
                  className={
                    "mt-2 text-center text-xs " +
                    "text-bolten-ink/70"
                  }
                >
                  {p.id === "enterprise" && checkoutState !== "loading"
                    ? "Implantação, limites e SLA definidos com sua empresa antes da contratação."
                    : checkoutState === "loading"
                    ? "Consultando disponibilidade dos planos."
                    : checkoutState === "error"
                      ? "Não foi possível confirmar o checkout online agora."
                      : "Checkout automático aguardando valor interno aprovado para este ciclo."}
                </p>
              ) : null}
            </div>
          );
        })}
      </div>
      )}
      <p className="mt-6 text-center text-xs text-bolten-ink/70">
        Todos os planos começam com {TRIAL_DAYS} dias grátis, sem cartão. Depois, vale o valor do ciclo escolhido acima, e você pode
        cancelar quando quiser.
      </p>
    </section>
  );
}
