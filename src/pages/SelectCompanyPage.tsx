import { useState } from "react";
import { useNavigate } from "react-router";
import { Building2, Check } from "lucide-react";
import { Button } from "@/components/ui/button";
import { Card } from "@/components/ui/card";
import { companyBranchLabel, membershipRoleLabel } from "@/components/layout/company-switcher-model";
import { useTenant } from "@/hooks/useTenant";
import { usePageTitle } from "@/hooks/usePageTitle";

/**
 * Escolha da empresa (F1-E2). Trocar para outra empresa é a mesma troca do seletor do topo:
 * sessão nova no servidor, nada da empresa anterior na tela e ida para o Início — tudo feito por
 * `switchTenant`. A empresa em uso só abre o Início.
 */
export function SelectCompanyPage() {
  usePageTitle("Selecionar empresa");

  const { tenant, tenants, switchTenant } = useTenant();
  const navigate = useNavigate();
  const [pendingId, setPendingId] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);

  const handleSelect = async (id: string) => {
    if (id === tenant.company.id) {
      navigate("/dashboard");
      return;
    }
    setError(null);
    setPendingId(id);
    try {
      await switchTenant(id);
    } catch (reason) {
      const message = reason instanceof Error && reason.message.trim() ? reason.message : "Tente de novo em instantes.";
      setError(`Não foi possível trocar de empresa. ${message}`);
    } finally {
      setPendingId(null);
    }
  };

  return (
    <div className="flex min-h-screen items-center justify-center bg-muted/30 p-6">
      <div className="w-full max-w-2xl space-y-6">
        <div className="space-y-1 text-center">
          <h1 className="text-2xl font-semibold tracking-tight">Selecionar empresa</h1>
          <p className="text-sm text-muted-foreground">
            Escolha qual empresa deseja acessar. Cada empresa tem seus próprios dados isolados.
          </p>
        </div>

        {error ? (
          <p role="alert" className="rounded-md border border-destructive/40 bg-destructive/10 p-3 text-sm text-destructive">
            {error}
          </p>
        ) : null}

        <div className="grid gap-3">
          {tenants.map((t) => {
            const active = t.company.id === tenant.company.id;
            const role = membershipRoleLabel(t.membership.role);
            return (
              <Card
                key={t.company.id}
                className="flex items-center justify-between gap-4 p-4"
              >
                <div className="flex min-w-0 items-center gap-3">
                  <div className="grid h-10 w-10 shrink-0 place-items-center rounded-lg bg-primary/10 text-primary">
                    <Building2 className="h-5 w-5" aria-hidden="true" />
                  </div>
                  <div className="min-w-0 text-left">
                    <div className="truncate text-sm font-medium">{t.company.name}</div>
                    <div className="text-xs text-muted-foreground">
                      {[companyBranchLabel(t.company.businessBranch), role].filter(Boolean).join(" · ")}
                    </div>
                  </div>
                </div>
                <Button
                  size="sm"
                  variant={active ? "secondary" : "default"}
                  disabled={pendingId !== null}
                  aria-label={active ? `Continuar em ${t.company.name}` : `Acessar ${t.company.name}`}
                  onClick={() => void handleSelect(t.company.id)}
                >
                  {active ? (
                    <>
                      <Check className="mr-1 h-4 w-4" aria-hidden="true" /> Em uso
                    </>
                  ) : pendingId === t.company.id ? (
                    "Trocando…"
                  ) : (
                    "Acessar"
                  )}
                </Button>
              </Card>
            );
          })}
        </div>
      </div>
    </div>
  );
}
