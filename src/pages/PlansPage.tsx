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
import { useCompanyZone } from "@/contexts/company-zone";
import { formatInstant } from "@/lib/instante";
import { usePageTitle } from "@/hooks/usePageTitle";
import { useAuth } from "@/hooks/useAuth";
import { useTenant } from "@/hooks/useTenant";
import { useSubscription } from "@/features/billing/useSubscription";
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
  PlanComparisonTable,
  SeatSlider,
} from "@/components/billing";
import { Button } from "@/components/ui/button";
import type { BillingCycle, SubscriptionPlanId } from "@/types/subscription";
import { buildMailtoGeneral, buildWhatsappLink } from "@/config/company";

type PlanLimitMap = Record<string, number | null>;

// As seis chaves de PlanLimitKey (D18).
const LIMIT_LABELS: Record<string, string> = {
  users: "Usuários",
  companies: "Empresas",
  whatsappNumbers: "Números de WhatsApp",
  fiscalDocumentsPerMonth: "Notas fiscais por mês",
  sofiaMessagesPerMonth: "Mensagens da Sofia por mês",
  storageGb: "Armazenamento (GB)",
};

const LICENSE_LABELS: Record<string, string> = {
  loading: "Carregando",
  active: "Ativa",
  trialing: "Trial",
  grace_period: "Grace period",
  past_due: "Pagamento pendente",
  suspended: "Suspensa",
  expired: "Expirada",
  canceled: "Cancelada",
  no_license: "Sem licenca",
};

function hasLimits(value: PlanLimitMap | null | undefined): value is PlanLimitMap {
  return Boolean(value && Object.keys(value).length > 0);
}

function formatLimitValue(value: number | null): string {
  return value === null ? "Ilimitado" : value.toLocaleString("pt-BR");
}

export function PlansPage() {
  const companyZone = useCompanyZone();
  usePageTitle("Planos e Licencas");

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
    reconcilePayment,
    createPortalSession,
  } = useSubscription();
  const [cycle, setCycle] = useState<BillingCycle>("monthly");
  const [seats, setSeats] = useState<number>(subscription.seats || 1);
  const [selected, setSelected] = useState<SubscriptionPlanId | null>(null);
  const [dialogOpen, setDialogOpen] = useState(false);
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
  const canManageBilling = useMemo(() => {
    const permissions = (user?.permissions ?? []) as readonly string[];
    return Boolean(
      user?.role === "platform_owner" ||
      permissions.includes("billing:manage") ||
      permissions.includes("platform.admin"),
    );
  }, [user?.permissions, user?.role]);

  function openChange(planId: SubscriptionPlanId) {
    if (hasCurrentLicense && planId === subscription.planId) {
      setSelected(planId);
      setDialogOpen(true);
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
      const message = error instanceof Error ? error.message : "BILLING_PORTAL_UNAVAILABLE";
      setPortalMessage(
        message.toLowerCase().includes("customer")
          ? "Portal ainda indisponivel porque esta empresa ainda nao possui cliente ativo no provedor de cobranca."
          : "Não foi possível abrir o portal de cobranca agora.",
      );
    } finally {
      setPortalLoading(false);
    }
  }

  async function refreshLicense() {
    setRefreshingLicense(true);
    setRefreshMessage(null);
    try {
      const result = await reconcilePayment();
      const time = formatInstant(new Date(), companyZone, "hora-segundos");
      setRefreshMessage(
        result.paymentStatus === "paid"
          ? `Pagamento confirmado e licença atualizada às ${time}.`
          : result.paymentStatus === "pending"
            ? `Pagamento ainda está sendo confirmado pelo Stripe. Última consulta às ${time}.`
            : result.paymentStatus === "expired"
              ? "A cobrança expirou. Gere uma nova cobrança para continuar."
              : `Licença consultada no servidor às ${time}.`,
      );
    } catch {
      setRefreshMessage("Não foi possível atualizar a licença. Tente novamente em instantes.");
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
          Cresca com o plano certo para cada estagio.
        </h1>
        <p className="mx-auto mt-3 max-w-2xl text-muted-foreground">
          Do primeiro faturamento à operação de maior porte. Cobranca transparente, sem surpresa. Atualize ou reduza a
          qualquer momento; os dados nunca sao apagados.
        </p>
        <div className="mt-6 flex justify-center">
          <BillingCycleToggle value={cycle} onChange={setCycle} />
        </div>
      </header>

      {canManageBilling && <PausedGenerationCard companyId={tenant.company.id} licensed={hasCurrentLicense} />}

      <section className="grid gap-4 rounded-xl border border-border bg-card p-5 shadow-sm lg:grid-cols-[1.1fr_1fr]">
        <div className="space-y-4">
          <div className="flex flex-wrap items-start justify-between gap-3">
            <div>
              <p className="text-xs font-semibold uppercase tracking-wide text-muted-foreground">
                Licenca atual
              </p>
              <h2 className="text-xl font-bold">
                {PLAN_BY_ID[subscription.planId]?.name ?? currentBackendPlan?.name ?? "Sem plano"}
              </h2>
              <p className="mt-1 text-sm text-muted-foreground">
                Status: <strong>{LICENSE_LABELS[licenseState] ?? licenseState}</strong>
                {licenseStatus?.reasonCode ? ` - ${licenseStatus.reasonCode}` : ""}
              </p>
            </div>
            <div className="flex flex-wrap gap-2">
              <Button variant="outline" size="sm" onClick={() => void refreshLicense()} disabled={loading || refreshingLicense}>
                {loading || refreshingLicense ? (
                  <Loader2 className="mr-2 h-4 w-4 animate-spin" />
                ) : (
                  <RefreshCw className="mr-2 h-4 w-4" />
                )}
                Atualizar
              </Button>
              {canManageBilling ? (
                <Button size="sm" onClick={() => void openPortal()} disabled={portalLoading}>
                  {portalLoading ? <Loader2 className="mr-2 h-4 w-4 animate-spin" /> : null}
                  Portal de cobranca
                </Button>
              ) : (
                <div className="rounded-md border border-border bg-muted/40 px-3 py-2 text-xs text-muted-foreground">
                  Portal de cobranca disponivel apenas para administradores de billing.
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
                  {LIMIT_LABELS[key] ?? key}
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
                  <Check className="h-3.5 w-3.5" /> {feature.featureKey}
                </li>
              ))}
              {enabledFeatures.length === 0 && (
                <li>Nenhum recurso habilitado retornado pela API.</li>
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
                  <AlertTriangle className="h-3.5 w-3.5" /> {feature.featureKey}
                </li>
              ))}
              {blockedFeatures.length === 0 && <li>Nenhum bloqueio retornado pela API.</li>}
            </ul>
          </div>
        </div>
      </section>

      <section>
        <SeatSlider seats={seats} onChange={setSeats} />
      </section>

      <section className="grid grid-cols-1 gap-6 md:grid-cols-2 xl:grid-cols-4">
        {PLANS_CATALOG.map((p) => (
          <PlanCard
            key={p.id}
            plan={p}
            cycle={cycle}
            isCurrent={hasCurrentLicense && p.id === subscription.planId}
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
            onSelect={openChange}
          />
        ))}
      </section>

      <section>
        <div className="mb-4 text-center">
          <h2 className="text-2xl font-bold">Compare os planos</h2>
          <p className="text-sm text-muted-foreground">
            Cada modulo, cada limite, cada nivel de acesso, lado a lado.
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
          <a
            href={buildMailtoGeneral("Suporte de implantação DZ23")}
            className="inline-flex items-center gap-2 rounded-md bg-primary px-4 py-2 text-sm font-semibold text-primary-foreground hover:opacity-90"
          >
            Pedir apoio técnico
          </a>
          <a
            href={buildWhatsappLink("Ola, quero ajuda tecnica para implantar meu plano DZ23")}
            target="_blank"
            rel="noreferrer"
            className="inline-flex items-center gap-2 rounded-md border border-border bg-background px-4 py-2 text-sm font-semibold hover:bg-accent"
          >
            <MessageSquare className="h-4 w-4" /> WhatsApp de suporte
          </a>
        </div>
      </section>

      <PlanChangeDialog
        open={dialogOpen}
        onOpenChange={setDialogOpen}
        toPlanId={selected}
        cycle={cycle}
      />
    </div>
  );
}
