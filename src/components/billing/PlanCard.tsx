import { Check, Sparkles } from "lucide-react";
import { Button } from "@/components/ui/button";
import { Badge } from "@/components/ui/badge";
import { TRIAL_DAYS } from "@matrix";
import { cn } from "@/lib/utils";
import type { CheckoutAvailability } from "@/features/billing/checkoutEligibility";
import type { BillingCycle, SubscriptionPlan } from "@/types/subscription";

interface Props {
  plan: SubscriptionPlan;
  cycle: BillingCycle;
  isCurrent?: boolean;
  isRecommended?: boolean;
  checkoutState?: CheckoutAvailability;
  unavailableReason?: string;
  /** Texto do botão para quem já assina: troca o plano ou o ciclo da assinatura atual. */
  changeLabel?: string;
  onSelect?: (planId: SubscriptionPlan["id"]) => void;
}

/** Economia em reais; valor inteiro sai sem ",00" ("R$ 1.440"). */
function formatSavings(value: number): string {
  const whole = Math.round(value * 100) % 100 === 0;
  return value.toLocaleString("pt-BR", {
    style: "currency",
    currency: "BRL",
    minimumFractionDigits: whole ? 0 : 2,
    maximumFractionDigits: 2,
  });
}

function formatBRL(value: number | null, checkoutState: CheckoutAvailability): string {
  if (value === null) return checkoutState === "available" ? "Checkout online" : "Preço não definido";
  if (value === 0) return "R$ 0";
  return value.toLocaleString("pt-BR", {
    style: "currency",
    currency: "BRL",
    minimumFractionDigits: 2,
    maximumFractionDigits: 2,
  });
}

export function PlanCard({
  plan,
  cycle,
  isCurrent,
  isRecommended,
  checkoutState = "available",
  unavailableReason,
  changeLabel,
  onSelect,
}: Props) {
  const price = cycle === "yearly"
    ? plan.price.yearlyTotal
    : cycle === "sixMonth"
      ? plan.price.sixMonthTotal
      : plan.price.monthly;
  const periodLabel = cycle === "yearly" ? "/ano" : cycle === "sixMonth" ? "/6 meses" : "/mês";
  const savings = cycle === "yearly" && plan.price.monthly !== null && plan.price.yearlyTotal !== null
    ? plan.price.monthly * 12 - plan.price.yearlyTotal
    : cycle === "sixMonth" && plan.price.monthly !== null && plan.price.sixMonthTotal !== null
      ? plan.price.monthly * 6 - plan.price.sixMonthTotal
      : 0;
  // DEC-67: equivalente mensal do semestral e do anual, e a economia anual.
  const monthlyEquivalent = cycle === "yearly"
    ? plan.price.yearlyMonthly
    : cycle === "sixMonth"
      ? plan.price.sixMonthMonthly
      : null;
  const checkoutAvailable = checkoutState === "available";
  const isStarterPlan = plan.id === "starter";
  const canActivatePlan = checkoutAvailable;
  const isCheckoutPending = checkoutState === "loading";
  const hasCheckoutError = checkoutState === "error";
  const disabled = isCurrent || !canActivatePlan;
  const ctaLabel = isCurrent
    ? "Seu plano atual"
    : changeLabel && canActivatePlan
      ? changeLabel
    : isStarterPlan
      ? plan.cta
      : isCheckoutPending
      ? "Confirmando checkout"
        : hasCheckoutError
          ? "Erro ao confirmar checkout"
        : checkoutAvailable
          ? plan.cta
          : "Pagamento indisponível";

  return (
    <div
      className={cn(
        "relative flex h-full flex-col rounded-2xl border bg-card p-6 shadow-sm transition-all animate-fade-in",
        plan.popular && "border-primary shadow-lg",
        isCurrent && "ring-2 ring-primary",
        isRecommended && !isCurrent && "ring-2 ring-amber-400",
        "hover:-translate-y-1 hover:shadow-xl",
      )}
    >
      {plan.popular && (
        <span className="absolute -top-3 left-1/2 -translate-x-1/2 rounded-full bg-primary px-3 py-1 text-[11px] font-bold uppercase tracking-wider text-primary-foreground">
          Mais popular
        </span>
      )}
      {isRecommended && !isCurrent && (
        <span className="absolute -top-3 right-4 inline-flex items-center gap-1 rounded-full bg-amber-400 px-2.5 py-1 text-[11px] font-bold text-amber-950 shadow">
          <Sparkles className="h-3 w-3" /> Recomendado
        </span>
      )}
      {isCurrent && (
        <Badge className="absolute -top-3 right-4 bg-primary text-primary-foreground">
          Plano atual
        </Badge>
      )}

      <div className="mb-4">
        <div className="text-3xl">{plan.emoji}</div>
        <h3 className="mt-2 text-xl font-bold">{plan.name}</h3>
        {plan.revenueBand ? (
          <p data-plan-revenue-band className="mt-1 text-xs font-medium text-muted-foreground">
            Faturamento {plan.revenueBand}
          </p>
        ) : null}
        <p className="mt-1 min-h-[40px] text-sm text-muted-foreground">{plan.tagline}</p>
      </div>

      <div className="mb-4">
        <div className="flex items-baseline gap-1">
          <span className="text-4xl font-black tracking-tight">{formatBRL(price, checkoutState)}</span>
          {price !== null && price > 0 && (
            <span className="text-sm text-muted-foreground">{periodLabel}</span>
          )}
        </div>
        {monthlyEquivalent !== null && monthlyEquivalent > 0 && (
          <p className="mt-1 text-sm font-medium text-foreground/80">
            equivale a {formatBRL(monthlyEquivalent, checkoutState)}/mês
          </p>
        )}
        {cycle === "sixMonth" && savings > 0 && (
          <p className="mt-1 text-xs text-muted-foreground">
            cobrança semestral · economize{" "}
            <span className="font-semibold text-emerald-600">{formatBRL(savings, checkoutState)}</span>
          </p>
        )}
        {cycle === "yearly" && savings > 0 && (
          <p className="mt-1 text-xs text-muted-foreground">
            cobrança anual ·{" "}
            <span className="font-semibold text-emerald-600">economia de {formatSavings(savings)} por ano</span>
          </p>
        )}
        {isStarterPlan && (
          <p className="mt-1 text-xs font-medium text-primary">{TRIAL_DAYS} dias grátis, sem cartão; cobrança somente após o teste</p>
        )}
      </div>

      <ul className="mb-6 flex-1 space-y-2 text-sm">
        {plan.highlights.map((h) => (
          <li key={h} className="flex items-start gap-2">
            <Check className="mt-0.5 h-4 w-4 shrink-0 text-emerald-600" />
            <span>{h}</span>
          </li>
        ))}
      </ul>

      <Button
        onClick={() => onSelect?.(plan.id)}
        variant={plan.popular ? "default" : "outline"}
        className="w-full"
        disabled={disabled}
      >
        {ctaLabel}
      </Button>
      {!isCurrent && !canActivatePlan ? (
        <p className="mt-2 text-center text-xs text-muted-foreground">
          {isCheckoutPending
            ? "Consultando a API de planos antes de liberar o checkout."
            : hasCheckoutError
              ? "Não foi possível confirmar a disponibilidade do checkout agora."
              : (unavailableReason ?? "Checkout online ainda não configurado para este plano.")}
        </p>
      ) : null}
    </div>
  );
}
