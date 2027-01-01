import { useMemo, useState } from "react";
import { useNavigate } from "react-router";
import {
  AlertTriangle,
  Check,
  Loader2,
  MessageSquare,
  RefreshCw,
  ShieldCheck,
  Sparkles,
} from "lucide-react";
import { featureDefinition } from "@matrix";
import { runtime } from "@/config/runtime";
import { useCompanyZone } from "@/contexts/company-zone";
import { formatInstant } from "@/lib/instante";
import { usePageTitle } from "@/hooks/usePageTitle";
import { useAuth } from "@/hooks/useAuth";
import { useTenant } from "@/hooks/useTenant";
import { useSubscription } from "@/features/billing/useSubscription";
import { usePlanChange } from "@/features/billing/usePlanChange";
import { hasUsableCurrentLicense } from "@/features/billing/licenseUiState";
import {
  PLANS_CATALOG,
  ALL_PLANS_INCLUDE,
  PLAN_BY_ID,
  recommendPlanBySeats,
} from "@/features/billing/catalog";
import { checkoutHref, getCheckoutAvailability } from "@/features/billing/checkoutEligibility";
import {
  BillingCycleToggle,
  PausedGenerationCard,
  PlanCard,
  PlanChangeDialog,
  PlanChangeNotice,
  PlanComparisonTable,
  RenewalNotice,
  SeatSlider,
  SubscriptionNotices,
} from "@/components/billing";
import { Button } from "@/components/ui/button";
import { ApiError } from "@/lib/http/ApiError";
import { friendlyMessage } from "@/lib/http/errorMapper";
import type { PaymentReconciliationResponse } from "@/services/billing/billing-api-client";
import type { BillingCycle, SubscriptionPlanId } from "@/types/subscription";
import { buildMailtoGeneral, buildWhatsappLink } from "@/config/company";

type PlanLimitMap = Record<string, number | null>;

// As chaves de PlanLimitKey (D18) e as do catálogo da tela.
const LIMIT_LABELS: Record<string, string> = {
  users: "Usuários",
  seats: "Usuários",
  companies: "Empresas",
  whatsappNumbers: "Números de WhatsApp",
  fiscalDocumentsPerMonth: "Notas fiscais por mês",
  sofiaMessagesPerMonth: "Mensagens da Sofia por mês",
  storageGb: "Armazenamento (GB)",
  contacts: "Contatos",
  automations: "Automações",
  apiCallsPerMonth: "Chamadas da API por mês",
};

/** O motivo, quando ele diz mais do que a situação. Código sem texto aqui não aparece para a pessoa. */
const LICENSE_REASONS: Record<string, string> = {
  BILLING_LICENSE_NOT_FOUND: "nenhum plano contratado",
  BILLING_LICENSE_TRIAL_EXPIRED: "o teste grátis terminou",
  BILLING_LICENSE_PAYMENT_REVERSED: "um pagamento foi devolvido ou está em contestação no banco",
  BILLING_PAYMENT_REVERSED: "um pagamento foi devolvido ou está em contestação no banco",
};

const featureLabel = (key: string) => featureDefinition(key)?.label ?? "Outro recurso";

const LICENSE_LABELS: Record<string, string> = {
  loading: "Carregando",
  active: "Ativa",
  trialing: "Teste grátis",
  grace_period: "Prazo extra para pagar",
  past_due: "Pagamento pendente",
  suspended: "Suspensa",
  expired: "Expirada",
  canceled: "Cancelada",
  no_license: "Sem licença",
};

const PAYMENT_CHECK_MESSAGES: Record<PaymentReconciliationResponse["paymentStatus"], string> = {
  paid: "Assinatura em dia e licença atualizada.",
  pending: "O pagamento ainda não foi concluído ou a Stripe ainda não confirmou.",
  expired: "O link de pagamento venceu. Escolha o plano de novo; nada foi cobrado.",
  not_found: "A Stripe não tem pagamento esperando liberação.",
};

function hasLimits(value: PlanLimitMap | null | undefined): value is PlanLimitMap {
  return Boolean(value && Object.keys(value).length > 0);
}

function formatLimitValue(value: number | null): string {
  return value === null ? "Ilimitado" : value.toLocaleString("pt-BR");
}

export function PlansPage() {
  const companyZone = useCompanyZone();
  usePageTitle("Planos e licenças");

  const navigate = useNavigate();
  const { user } = useAuth();
  const { tenant } = useTenant();
  const {
    subscription,
    loading,
    licenseState,
    licenseStatus,
    licenseError,
    features,
    limits,
    billingPlans,
    refresh,
    reconcilePayment,
    createPortalSession,
    billingScope,
  } = useSubscription();
  const [cycle, setCycle] = useState<BillingCycle>("monthly");
  const [seats, setSeats] = useState<number>(subscription.seats || 1);
  const [selected, setSelected] = useState<SubscriptionPlanId | null>(null);
  const [changeMessage, setChangeMessage] = useState<string | null>(null);
  const [portalLoading, setPortalLoading] = useState(false);
  const [portalMessage, setPortalMessage] = useState<string | null>(null);
  const [refreshingLicense, setRefreshingLicense] = useState(false);
  const [refreshMessage, setRefreshMessage] = useState<string | null>(null);

  const recommendedPlanId = useMemo(() => recommendPlanBySeats(seats), [seats]);
  const currentBackendPlan = useMemo(
    () => billingPlans.find((item) => item.code === subscription.planId),
    [billingPlans, subscription.planId],
  );
  const enabledFeatures = useMemo(() => features.filter((item) => item.allowed), [features]);
  const blockedFeatures = useMemo(() => features.filter((item) => !item.allowed), [features]);
  const hasCurrentLicense = hasUsableCurrentLicense(licenseState);
  const canManageBilling = Boolean(user?.canManageBilling || user?.role === "platform_owner" || user?.permissions.includes("platform.admin"));

  const canChangePlan = canManageBilling && runtime.USE_REST_API;
  const planChange = usePlanChange(tenant.company.id, canChangePlan);
  /** Dá para contratar uma assinatura nova: nenhuma vale agora, ou a contestação em aberto deixa só o mensal. */
  const subscribe = planChange.data?.subscribe ?? null;
  const returning = subscribe === "monthly" || Boolean(subscribe && planChange.data?.current);
  const billed = subscribe ? null : planChange.data?.current ?? null;

  /** Quem já assina troca na mesma assinatura; o checkout é só para contratar. */
  async function openChange(planId: SubscriptionPlanId) {
    setChangeMessage(null);
    const status = canChangePlan ? planChange.data ?? (await planChange.refetch()).data : undefined;
    if (canChangePlan && !status) {
      setChangeMessage("Não foi possível conferir a sua assinatura agora. Tente de novo em instantes.");
      return;
    }
    if (status && (!status.subscribe || (status.subscribe === "monthly" && cycle !== "monthly"))) {
      if (status.changeable) setSelected(planId);
      else setChangeMessage(status.message);
      return;
    }
    navigate(checkoutHref(planId, cycle));
  }

  async function openPortal() {
    setPortalLoading(true);
    setPortalMessage(null);
    try {
      const session = await createPortalSession();
      window.location.assign(session.url);
    } catch (error) {
      setPortalMessage(error instanceof ApiError ? friendlyMessage(error) : "Não foi possível abrir o portal de cobrança agora.");
    } finally {
      setPortalLoading(false);
    }
  }

  async function refreshLicense() {
    setRefreshingLicense(true);
    setRefreshMessage(null);
    try {
      // Conferir o pagamento na Stripe é de quem cuida da assinatura; os outros só releem a licença.
      const status = canManageBilling ? (await reconcilePayment()).paymentStatus : await refresh();
      const time = formatInstant(new Date(), companyZone, "hora-segundos");
      setRefreshMessage(status ? `${PAYMENT_CHECK_MESSAGES[status]} Consulta feita às ${time}.` : `Licença atualizada às ${time}.`);
    } catch (error) {
      setRefreshMessage(friendlyMessage(error));
    } finally {
      setRefreshingLicense(false);
    }
  }

  const catalogLimits = PLAN_BY_ID[subscription.planId]?.limits ?? PLAN_BY_ID.starter.limits;
  const effectiveLimits = hasLimits(limits?.limits)
    ? limits.limits
    : hasLimits(currentBackendPlan?.limits)
      ? currentBackendPlan.limits
      : catalogLimits;

  return (
    <div className="mx-auto max-w-7xl space-y-10 pb-16">
      <header className="text-center animate-fade-in">
        <span className="inline-flex items-center gap-1 rounded-full border border-primary/30 bg-primary/5 px-3 py-1 text-xs font-semibold uppercase tracking-wider text-primary">
          <Sparkles className="h-3 w-3" /> Planos DZ23
        </span>
        <h1 className="mt-3 text-3xl font-black tracking-tight sm:text-4xl">
          Cresça com o plano certo para cada estágio.
        </h1>
        <p className="mx-auto mt-3 max-w-2xl text-muted-foreground">
          Do primeiro faturamento à operação de maior porte. Cobrança transparente, sem surpresa. Atualize ou reduza a
          qualquer momento; os dados nunca são apagados.
        </p>
        <div className="mt-6 flex justify-center">
          <BillingCycleToggle value={cycle} onChange={setCycle} />
        </div>
      </header>

      {canManageBilling && <PausedGenerationCard companyId={tenant.company.id} licensed={hasCurrentLicense} />}
      {planChange.data && <SubscriptionNotices notices={planChange.data.notices} />}
      {planChange.data && <RenewalNotice renewal={planChange.data.renewal} scope={billingScope} />}
      {planChange.data && <PlanChangeNotice status={planChange.data} scope={billingScope} />}
      {planChange.isError && (
        <div className="flex flex-wrap items-center justify-between gap-3 rounded-xl border border-border bg-card p-5 text-sm">
          <span role="alert">Não foi possível conferir a sua assinatura. {friendlyMessage(planChange.error)}</span>
          <Button size="sm" variant="outline" onClick={() => void planChange.refetch()}>Tentar de novo</Button>
        </div>
      )}

      <section className="grid gap-4 rounded-xl border border-border bg-card p-5 shadow-sm lg:grid-cols-[1.1fr_1fr]">
        <div className="space-y-4">
          <div className="flex flex-wrap items-start justify-between gap-3">
            <div>
              <p className="text-xs font-semibold uppercase tracking-wide text-muted-foreground">
                Licença atual
              </p>
              <h2 className="text-xl font-bold">
                {PLAN_BY_ID[subscription.planId]?.name ?? currentBackendPlan?.name ?? "Sem plano"}
              </h2>
              <p className="mt-1 text-sm text-muted-foreground">
                Status: <strong>{LICENSE_LABELS[licenseState] ?? licenseState}</strong>
                {licenseStatus && LICENSE_REASONS[licenseStatus.reasonCode] ? ` (${LICENSE_REASONS[licenseStatus.reasonCode]})` : ""}
              </p>
            </div>
            <div className="flex flex-wrap gap-2">
              <Button variant="outline" size="sm" onClick={() => void refreshLicense()} disabled={loading || refreshingLicense}>
                {loading || refreshingLicense ? (
                  <Loader2 className="mr-2 h-4 w-4 animate-spin" />
                ) : (
                  <RefreshCw className="mr-2 h-4 w-4" />
                )}
                {canManageBilling ? "Conferir pagamento" : "Atualizar"}
              </Button>
              {canManageBilling ? (
                <Button size="sm" onClick={() => void openPortal()} disabled={portalLoading}>
                  {portalLoading ? <Loader2 className="mr-2 h-4 w-4 animate-spin" /> : null}
                  Portal de cobrança
                </Button>
              ) : (
                <div className="rounded-md border border-border bg-muted/40 px-3 py-2 text-xs text-muted-foreground">
                  O portal de cobrança é só para quem administra a assinatura.
                </div>
              )}
            </div>
          </div>

          {licenseError && (
            <div className="flex items-start gap-2 rounded-md border border-amber-200 bg-amber-50 p-3 text-sm text-amber-900">
              <AlertTriangle className="mt-0.5 h-4 w-4 shrink-0" />
              <span>{licenseError}</span>
            </div>
          )}
          {portalMessage && (
            <div className="rounded-md border border-border bg-muted/50 p-3 text-sm text-muted-foreground">
              {portalMessage}
            </div>
          )}
          {refreshMessage && (
            <div role="status" className="rounded-md border border-border bg-muted/50 p-3 text-sm text-foreground">
              {refreshMessage}
            </div>
          )}

          <div className="grid grid-cols-2 gap-3 sm:grid-cols-3">
            {Object.entries(effectiveLimits).map(([key, value]) => (
              <div key={key} className="rounded-lg border border-border bg-background p-3">
                <p className="text-[11px] uppercase text-muted-foreground">
                  {LIMIT_LABELS[key] ?? "Outro limite"}
                </p>
                <p className="mt-1 text-lg font-bold">{formatLimitValue(value)}</p>
              </div>
            ))}
          </div>
        </div>

        <div className="grid gap-4 sm:grid-cols-2 lg:grid-cols-1">
          <div className="rounded-lg border border-emerald-200 bg-emerald-50 p-4">
            <h3 className="text-sm font-semibold text-emerald-900">
              Recursos habilitados ({enabledFeatures.length})
            </h3>
            <ul className="mt-2 space-y-1 text-xs text-emerald-900">
              {enabledFeatures.slice(0, 8).map((feature) => (
                <li key={feature.featureKey} className="flex items-center gap-2">
                  <Check className="h-3.5 w-3.5" /> {featureLabel(feature.featureKey)}
                </li>
              ))}
              {enabledFeatures.length === 0 && (
                <li>Nenhum recurso habilitado.</li>
              )}
            </ul>
          </div>
          <div className="rounded-lg border border-amber-200 bg-amber-50 p-4">
            <h3 className="text-sm font-semibold text-amber-900">
              Recursos bloqueados ({blockedFeatures.length})
            </h3>
            <ul className="mt-2 space-y-1 text-xs text-amber-900">
              {blockedFeatures.slice(0, 8).map((feature) => (
                <li key={feature.featureKey} className="flex items-center gap-2">
                  <AlertTriangle className="h-3.5 w-3.5" /> {featureLabel(feature.featureKey)}
                </li>
              ))}
              {blockedFeatures.length === 0 && <li>Nenhum recurso bloqueado.</li>}
            </ul>
          </div>
        </div>
      </section>

      <section>
        <SeatSlider seats={seats} onChange={setSeats} />
      </section>

      {changeMessage && <p role="alert" className="rounded-md border border-border bg-muted/50 p-3 text-sm">{changeMessage}</p>}
      <section className="grid grid-cols-1 gap-6 md:grid-cols-2 xl:grid-cols-4">
        {PLANS_CATALOG.map((p) => (
          <PlanCard
            key={p.id}
            plan={p}
            cycle={cycle}
            isCurrent={billed ? p.id === billed.planCode && cycle === billed.interval : !subscribe && hasCurrentLicense && p.id === subscription.planId}
            changeLabel={billed ? (p.id === billed.planCode ? "Mudar para este ciclo" : "Trocar para este plano") : returning ? "Contratar este plano" : undefined}
            isRecommended={p.id === recommendedPlanId && p.id !== subscription.planId}
            checkoutState={getCheckoutAvailability(
              billingPlans,
              p.id,
              cycle,
              loading && billingPlans.length === 0
                ? "loading"
                : licenseError && billingPlans.length === 0
                  ? "error"
                  : "ready",
            )}
            unavailableReason="Este plano ainda não tem valor interno aprovado para checkout online neste ciclo."
            onSelect={(planId) => void openChange(planId)}
          />
        ))}
      </section>

      <section>
        <div className="mb-4 text-center">
          <h2 className="text-2xl font-bold">Compare os planos</h2>
          <p className="text-sm text-muted-foreground">
            Cada módulo, cada limite, cada nível de acesso, lado a lado.
          </p>
        </div>
        <PlanComparisonTable highlightPlanId={recommendedPlanId} />
      </section>

      <section className="rounded-2xl border border-border bg-gradient-to-br from-primary/5 to-transparent p-8">
        <div className="mb-5 flex items-center gap-2">
          <ShieldCheck className="h-5 w-5 text-primary" />
          <h2 className="text-xl font-bold">Todos os planos incluem</h2>
        </div>
        <ul className="grid grid-cols-2 gap-3 sm:grid-cols-3 lg:grid-cols-4">
          {ALL_PLANS_INCLUDE.map((item) => (
            <li key={item} className="flex items-center gap-2 text-sm">
              <Check className="h-4 w-4 text-emerald-600" />
              {item}
            </li>
          ))}
        </ul>
      </section>

      <section
        id="plans-contact"
        className="rounded-2xl border border-border bg-card p-8 text-center scroll-mt-24"
      >
        <h3 className="text-lg font-bold">Suporte opcional de implantação</h3>
        <p className="mt-1 text-sm text-muted-foreground">
          A contratação principal é automática pelo checkout do plano escolhido. Se precisar de apoio
          técnico na implantação, nosso time acompanha sem substituir o fluxo online.
        </p>
        <div className="mt-4 flex flex-wrap justify-center gap-3">
          <Button asChild>
            <a href={buildMailtoGeneral("Suporte de implantação DZ23")}>Pedir apoio técnico</a>
          </Button>
          <Button asChild variant="outline">
            <a href={buildWhatsappLink("Olá, quero ajuda técnica para implantar meu plano DZ23")} target="_blank" rel="noreferrer">
              <MessageSquare /> WhatsApp de suporte
            </a>
          </Button>
        </div>
      </section>

      {selected && billed && (
        <PlanChangeDialog
          open
          onOpenChange={(open) => { if (!open) setSelected(null); }}
          current={billed}
          target={{ planCode: selected, interval: cycle }}
        />
      )}
    </div>
  );
}
