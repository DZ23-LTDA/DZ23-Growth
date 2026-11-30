import { useState } from "react";
import { Link } from "react-router";
import { toast } from "sonner";

import { SettingsSection } from "@/components/common/SettingsSection";
import { Button } from "@/components/ui/button";
import { useSubscription } from "@/features/billing/useSubscription";

const STATUS_LABELS: Record<string, string> = {
  active: "Ativa",
  trialing: "Período de teste",
  grace_period: "Período de tolerância",
  past_due: "Pagamento pendente",
  pending_downgrade: "Redução agendada",
  suspended: "Suspensa",
  expired: "Expirada",
  canceled: "Cancelada",
  no_license: "Sem licença",
  loading: "Carregando",
};

function BillingTile({ label, value }: { label: string; value: string }) {
  return (
    <div className="rounded-md border border-border bg-secondary/40 p-3">
      <p className="text-xs uppercase tracking-wide text-muted-foreground">{label}</p>
      <p className="mt-1 text-sm font-semibold">{value}</p>
    </div>
  );
}

export function BillingSection() {
  const { subscription, plan, licenseState, licenseError, loading, reconcilePayment } = useSubscription();
  const [refreshing, setRefreshing] = useState(false);
  const cycle = subscription.billingCycle === "yearly" ? "Anual" : "Mensal";

  const handleRefresh = async () => {
    setRefreshing(true);
    try {
      const result = await reconcilePayment();
      if (result.paymentStatus === "paid") {
        toast.success("Pagamento confirmado e licença atualizada.");
      } else if (result.paymentStatus === "pending") {
        toast.info("Pagamento ainda está sendo confirmado pelo Stripe.");
      } else if (result.paymentStatus === "expired") {
        toast.error("A cobrança expirou. Gere uma nova cobrança para continuar.");
      } else {
        toast.success("Licença atualizada com os dados mais recentes.");
      }
    } catch {
      toast.error("Não foi possível atualizar a licença agora. Tente novamente.");
    } finally {
      setRefreshing(false);
    }
  };

  return (
    <SettingsSection
      title="Plano e cobrança"
      description="Licença atual confirmada pelo backend e acesso ao gerenciamento seguro da cobrança."
    >
      <div className="grid gap-3 md:grid-cols-4">
        <BillingTile label="Plano" value={loading ? "Carregando…" : plan.name} />
        <BillingTile label="Licença" value={STATUS_LABELS[licenseState] ?? licenseState} />
        <BillingTile label="Ciclo" value={cycle} />
        <BillingTile label="Usuários contratados" value={String(subscription.seats)} />
      </div>

      {licenseError ? (
        <div className="rounded-md border border-amber-200 bg-amber-50 p-3 text-sm text-amber-900" role="alert">
          Não foi possível confirmar todos os dados da licença. Atualize antes de tomar uma decisão de cobrança.
        </div>
      ) : null}

      <div className="flex flex-wrap gap-2 border-t border-border pt-4">
        <Button variant="outline" disabled={loading || refreshing} onClick={() => void handleRefresh()}>
          {loading || refreshing ? "Atualizando…" : "Atualizar licença"}
        </Button>
        <Button asChild>
          <Link to="/dashboard/planos">Gerenciar plano e cobrança</Link>
        </Button>
      </div>
    </SettingsSection>
  );
}
