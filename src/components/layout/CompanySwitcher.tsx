import { useId, useState } from "react";
import { useNavigate } from "react-router";
import { Building2, Check, ChevronDown, Plus } from "lucide-react";
import { toast } from "sonner";

import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Popover, PopoverContent, PopoverTrigger } from "@/components/ui/popover";
import { useTenant } from "@/hooks/useTenant";
import { useAuthStore } from "@/stores/authStore";
import { cn } from "@/lib/utils";
import type { Tenant } from "@/types/tenant";

import {
  COMPANY_SEARCH_THRESHOLD,
  NEW_COMPANY_FLOW_AVAILABLE,
  NEW_COMPANY_ONBOARDING_PATH,
  canAddCompany,
  companyBranchLabel,
  filterCompanies,
  membershipRoleLabel,
} from "./company-switcher-model";

/**
 * "unknown" is not a plan, it is the absence of one being read. Rendering it in
 * the same badge a real plan uses put a permanent red-flag phrase — "Plano
 * indisponível" — at the top of every screen, which reads to an owner as "your
 * subscription lapsed". Missing metadata does not deserve an alarm: show nothing.
 */
function planLabel(plan: string): string | null {
  return !plan || plan === "unknown" ? null : plan;
}

function failureReason(error: unknown): string {
  const message = error instanceof Error ? error.message.trim() : "";
  return message || "Tente de novo em instantes.";
}

/**
 * Seletor de empresa do cabeçalho (F1-E2).
 *
 * A troca em si (sessão nova no servidor, cache e stores limpos, painéis fechados, ida para o
 * Início) é do `TenantProvider.switchTenant`; aqui só se escolhe a empresa. Mostra o ramo de
 * cada uma, busca por nome quando há mais de 7 e leva ao cadastro de uma empresa nova (F2-H1: só
 * para dono ou administrador do inquilino; os outros não veem o botão).
 */
export function CompanySwitcher() {
  const { tenant, tenants, switchTenant } = useTenant();
  const navigate = useNavigate();
  const [open, setOpen] = useState(false);
  const [query, setQuery] = useState("");
  const [pendingId, setPendingId] = useState<string | null>(null);
  const titleId = useId();
  const backendRole = useAuthStore((state) => state.user?.backendRole);
  const showAddCompany = NEW_COMPANY_FLOW_AVAILABLE && canAddCompany(backendRole);

  const searchable = tenants.length > COMPANY_SEARCH_THRESHOLD;
  const visible = searchable ? filterCompanies(tenants, query) : tenants;

  const handleOpenChange = (next: boolean) => {
    setOpen(next);
    if (!next) setQuery("");
  };

  const choose = async (target: Tenant) => {
    handleOpenChange(false);
    if (target.company.id === tenant.company.id) return;
    setPendingId(target.company.id);
    try {
      await switchTenant(target.company.id);
      toast.success(`Agora você está em ${target.company.name}.`);
    } catch (error) {
      toast.error("Não foi possível trocar de empresa.", { description: failureReason(error) });
    } finally {
      setPendingId(null);
    }
  };

  const addCompany = () => {
    handleOpenChange(false);
    navigate(NEW_COMPANY_ONBOARDING_PATH);
  };

  return (
    <Popover open={open} onOpenChange={handleOpenChange}>
      <PopoverTrigger asChild>
        <Button
          variant="secondary"
          className="min-w-0 shrink gap-2 px-2 sm:px-4"
          // WCAG 2.5.3: o nome contém tudo o que aparece no botão (empresa e plano).
          aria-label={`Empresa atual: ${tenant.company.name}${planLabel(tenant.company.plan) ? ` ${planLabel(tenant.company.plan)}` : ""}. Trocar de empresa`}
          aria-busy={pendingId !== null}
        >
          <Building2 className="h-4 w-4 shrink-0" aria-hidden="true" />
          <span className="hidden max-w-40 truncate text-sm sm:inline">{tenant.company.name}</span>
          {planLabel(tenant.company.plan) ? " " : null}
          {planLabel(tenant.company.plan) ? (
            <span className="hidden rounded bg-background/60 px-1.5 py-0.5 text-[11px] uppercase tracking-wide text-muted-foreground sm:inline">
              {planLabel(tenant.company.plan)}
            </span>
          ) : null}
          <ChevronDown className="hidden h-3.5 w-3.5 opacity-60 sm:block" aria-hidden="true" />
        </Button>
      </PopoverTrigger>
      <PopoverContent align="start" className="w-72 max-w-[calc(100vw-2rem)] p-2" aria-labelledby={titleId}>
        <p id={titleId} className="px-2 pb-1 pt-0.5 text-xs font-medium text-muted-foreground">
          Empresas
        </p>
        {searchable ? (
          <Input
            type="search"
            aria-label="Buscar empresa"
            placeholder="Buscar empresa"
            value={query}
            onChange={(event) => setQuery(event.target.value)}
            className="mb-2 h-9"
            autoComplete="off"
          />
        ) : null}
        {visible.length === 0 ? (
          <p className="px-2 py-3 text-sm text-muted-foreground">Nenhuma empresa com esse nome.</p>
        ) : (
          <ul aria-label="Suas empresas" className="max-h-72 space-y-0.5 overflow-y-auto">
            {visible.map((item) => {
              const active = item.company.id === tenant.company.id;
              const role = membershipRoleLabel(item.membership.role);
              return (
                <li key={item.company.id}>
                  <button
                    type="button"
                    aria-current={active ? "true" : undefined}
                    disabled={pendingId !== null}
                    onClick={() => void choose(item)}
                    className={cn(
                      "flex min-h-11 w-full items-center justify-between gap-2 rounded-md px-2 py-1.5 text-left",
                      "hover:bg-accent focus-visible:bg-accent focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring",
                      "disabled:cursor-wait disabled:opacity-60",
                      active && "bg-accent/60",
                    )}
                  >
                    <span className="flex min-w-0 flex-col">
                      <span className="truncate text-sm">{item.company.name}</span>
                      <span className="truncate text-xs text-muted-foreground">
                        <span>{companyBranchLabel(item.company.businessBranch)}</span>
                        {role ? <span> · {role}</span> : null}
                      </span>
                    </span>
                    {active ? <Check className="h-4 w-4 shrink-0" aria-hidden="true" /> : null}
                  </button>
                </li>
              );
            })}
          </ul>
        )}
        {showAddCompany ? <div className="mt-2 border-t pt-2">
          <button
            type="button"
            onClick={addCompany}
            className="flex min-h-11 w-full items-center gap-2 rounded-md px-2 py-1.5 text-left text-sm hover:bg-accent focus-visible:bg-accent focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
          >
            <Plus className="h-4 w-4 shrink-0" aria-hidden="true" />
            Adicionar empresa
          </button>
        </div> : null}
      </PopoverContent>
    </Popover>
  );
}
