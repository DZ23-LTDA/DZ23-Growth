import { useNavigate } from "react-router";
import { Building2, Check } from "lucide-react";
import { Button } from "@/components/ui/button";
import { Card } from "@/components/ui/card";
import { useTenant } from "@/hooks/useTenant";
import { usePageTitle } from "@/hooks/usePageTitle";

export function SelectCompanyPage() {
  usePageTitle("Selecionar empresa");

  const { tenant, tenants, switchTenant } = useTenant();
  const navigate = useNavigate();

  const handleSelect = async (id: string) => {
    await switchTenant(id);
    navigate("/dashboard");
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

        <div className="grid gap-3">
          {tenants.map((t) => {
            const active = t.company.id === tenant.company.id;
            return (
              <Card
                key={t.company.id}
                className="flex items-center justify-between gap-4 p-4"
              >
                <div className="flex items-center gap-3">
                  <div className="grid h-10 w-10 place-items-center rounded-lg bg-primary/10 text-primary">
                    <Building2 className="h-5 w-5" />
                  </div>
                  <div className="text-left">
                    <div className="text-sm font-medium">{t.company.name}</div>
                    <div className="text-xs text-muted-foreground">
                      Plano {t.company.plan} · {t.membership.role}
                    </div>
                  </div>
                </div>
                <Button
                  size="sm"
                  variant={active ? "secondary" : "default"}
                  onClick={() => handleSelect(t.company.id)}
                >
                  {active ? (
                    <>
                      <Check className="mr-1 h-4 w-4" /> Em uso
                    </>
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
