import { useEffect, useState } from "react";
import { Link } from "react-router";
import { ArrowRight, Building2, MessageSquare, ShieldCheck } from "lucide-react";
import { Button } from "@/components/ui/button";
import { PLAN_DISPLAY_NAMES, PLAN_REVENUE_BANDS, TRIAL_DAYS } from "@matrix";
import { buildMailtoGeneral, buildWhatsappLink } from "@/config/company";
import { getCheckoutAvailability } from "@/features/billing/checkoutEligibility";
import { usePageTitle } from "@/hooks/usePageTitle";
import { AuthShell } from "@/pages/auth/LoginPage";
import { BillingApiClient, type BillingPlanDto } from "@/services/billing/billing-api-client";
import type { SubscriptionPlanId } from "@/types/subscription";

const selfServicePlans: ReadonlyArray<{
  id: SubscriptionPlanId;
  name: string;
  description: string;
  href: string;
}> = [
  {
    id: "starter",
    name: PLAN_DISPLAY_NAMES.starter,
    description: `${TRIAL_DAYS} dias grátis, sem cartão; depois, o preço do ciclo escolhido, cobrado pelo Stripe. Faturamento ${PLAN_REVENUE_BANDS.starter.label}.`,
    href: "/checkout?plan=starter&cycle=monthly",
  },
  {
    id: "professional",
    name: PLAN_DISPLAY_NAMES.professional,
    description: `${TRIAL_DAYS} dias grátis, sem cartão. Faturamento ${PLAN_REVENUE_BANDS.professional.label}.`,
    href: "/checkout?plan=professional&cycle=monthly",
  },
  {
    id: "business",
    name: PLAN_DISPLAY_NAMES.business,
    description: `${TRIAL_DAYS} dias grátis, sem cartão. Faturamento ${PLAN_REVENUE_BANDS.business.label}.`,
    href: "/checkout?plan=business&cycle=monthly",
  },
  {
    id: "enterprise",
    name: PLAN_DISPLAY_NAMES.enterprise,
    description: `${TRIAL_DAYS} dias grátis, sem cartão. Faturamento ${PLAN_REVENUE_BANDS.enterprise.label} e suporte prioritário.`,
    href: "/checkout?plan=enterprise&cycle=monthly",
  },
] as const;

export function RegisterPage() {
  usePageTitle("Criar workspace");
  const [billingPlans, setBillingPlans] = useState<BillingPlanDto[] | null>(null);
  const [billingPlansStatus, setBillingPlansStatus] = useState<"loading" | "ready" | "error">(
    "loading",
  );

  useEffect(() => {
    let mounted = true;

    BillingApiClient.listPlans()
      .then((plans) => {
        if (!mounted) return;
        setBillingPlans(plans);
        setBillingPlansStatus("ready");
      })
      .catch(() => {
        if (!mounted) return;
        setBillingPlans([]);
        setBillingPlansStatus("error");
      });

    return () => {
      mounted = false;
    };
  }, []);

  return (
    <AuthShell
      title="Criar workspace DZ23"
      subtitle={`Teste qualquer plano por ${TRIAL_DAYS} dias grátis, sem cartão.`}
    >
      <div className="min-w-0 space-y-5">
        <div className="rounded-lg border border-border bg-muted/40 p-3 text-sm text-muted-foreground">
          <div className="flex gap-2">
            <ShieldCheck className="mt-0.5 h-4 w-4 shrink-0 text-primary" />
            <p>
              Escolha seu plano e crie a conta. São {TRIAL_DAYS} dias grátis, sem cartão; depois, você decide se assina. Em seguida, você recebe por e-mail o link de primeiro acesso.
            </p>
          </div>
        </div>

        <div className="grid min-w-0 gap-3">
          {selfServicePlans.map((plan) => {
            const checkoutState = getCheckoutAvailability(
              billingPlans,
              plan.id,
              "monthly",
              billingPlansStatus,
            );
            const available = checkoutState === "available";

            return (
              <Button
                key={plan.name}
                asChild={available}
                disabled={!available}
                variant="outline"
                className="h-auto min-w-0 w-full justify-between gap-3 overflow-hidden whitespace-normal p-4 text-left"
              >
                {available ? (
                  <Link to={plan.href}>
                    <span className="flex min-w-0 flex-1 items-start gap-3">
                      <Building2 className="mt-0.5 h-4 w-4 shrink-0 text-primary" />
                      <span className="min-w-0">
                        <span className="block font-semibold text-foreground">{plan.name}</span>
                        <span className="mt-1 block break-words text-xs font-normal leading-relaxed text-muted-foreground">
                          {plan.description}
                        </span>
                      </span>
                    </span>
                    <ArrowRight className="h-4 w-4 shrink-0" />
                  </Link>
                ) : (
                  <>
                    <span className="flex min-w-0 flex-1 items-start gap-3">
                      <Building2 className="mt-0.5 h-4 w-4 shrink-0 text-muted-foreground" />
                      <span className="min-w-0">
                        <span className="block font-semibold text-foreground">{plan.name}</span>
                        <span className="mt-1 block break-words text-xs font-normal leading-relaxed text-muted-foreground">
                          {checkoutState === "loading"
                            ? "Confirmando checkout online com a API."
                            : checkoutState === "error"
                              ? "Não foi possível confirmar este checkout agora."
                              : "Checkout automático aguardando valor interno aprovado para este ciclo."}
                        </span>
                      </span>
                    </span>
                  </>
                )}
              </Button>
            );
          })}
        </div>

        <div className="grid gap-2">
          <Button asChild>
            <Link to="/#precos">Comparar todos os planos</Link>
          </Button>
          <Button asChild variant="outline">
            <a href={buildWhatsappLink()} target="_blank" rel="noreferrer">
              <MessageSquare className="mr-2 h-4 w-4" /> Suporte opcional pelo WhatsApp
            </a>
          </Button>
        </div>

        <div className="flex flex-col items-center gap-2 border-t border-border pt-4 text-center text-xs text-muted-foreground">
          <a
            href={buildMailtoGeneral("Preciso de suporte DZ23")}
            className="font-medium text-foreground hover:underline"
          >
            Precisa de ajuda? Acione o suporte DZ23
          </a>
          <p>
            Já tem uma conta?{" "}
            <Link to="/auth/login" className="font-medium text-foreground hover:underline">
              Entrar
            </Link>
          </p>
        </div>
      </div>
    </AuthShell>
  );
}
