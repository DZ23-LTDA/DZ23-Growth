import { useEffect, useMemo, useRef, useState } from "react";
import {
  Building2,
  Check,
  ChevronDown,
  KanbanSquare,
  ListChecks,
  LogOut,
  Menu,
  Package,
  Search,
  Settings,
  User,
  Users,
} from "lucide-react";
import { useNavigate } from "react-router";
import { toast } from "sonner";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuLabel,
  DropdownMenuSeparator,
  DropdownMenuTrigger,
} from "@/components/ui/dropdown-menu";
import { useTenant } from "@/hooks/useTenant";
import { useAuth } from "@/hooks/useAuth";
import { useProfileStore } from "@/stores/profileStore";
import { useEffectiveModuleActiveMap } from "@/features/modules/workspaceModulesApi";
import { useTasks } from "@/services/hooks";
import { useContacts } from "@/services/hooks/useContacts";
import { useDeals } from "@/services/hooks/usePipeline";
import { useProducts } from "@/services/hooks/useProducts";
import { cn } from "@/lib/utils";
import { Sidebar } from "@/components/layout/Sidebar";
import { Sheet, SheetContent, SheetDescription, SheetTitle, SheetTrigger } from "@/components/ui/sheet";
import { APP_ROUTES } from "@/config/routes";
import { roleLabel } from "@/lib/role-label";

/**
 * "unknown" is not a plan, it is the absence of one being read. Rendering it in
 * the same badge a real plan uses put a permanent red-flag phrase — "Plano
 * indisponível" — at the top of every screen, which reads to an owner as "your
 * subscription lapsed". Missing metadata does not deserve an alarm: show nothing.
 */
function planLabel(plan: string): string | null {
  return !plan || plan === "unknown" ? null : plan;
}

export function Topbar() {
  const { tenant, tenants, switchTenant } = useTenant();
  const [mobileMenuOpen, setMobileMenuOpen] = useState(false);

  return (
    <header className="sticky top-0 z-20 border-b border-border bg-background/86 backdrop-blur-xl">
      <div className="flex min-h-16 items-center gap-3 px-4 md:px-6">
        <Sheet open={mobileMenuOpen} onOpenChange={setMobileMenuOpen}>
          <SheetTrigger asChild>
            <Button variant="outline" size="icon" className="shrink-0 lg:hidden" aria-label="Abrir menu principal">
              <Menu className="h-5 w-5" />
            </Button>
          </SheetTrigger>
          <SheetContent side="left" className="w-[min(90vw,20rem)] p-0" aria-describedby="mobile-navigation-description">
            <SheetTitle className="sr-only">Menu principal</SheetTitle>
            <SheetDescription id="mobile-navigation-description" className="sr-only">
              Navegação completa do sistema DZ23.
            </SheetDescription>
            <Sidebar mobile onNavigate={() => setMobileMenuOpen(false)} />
          </SheetContent>
        </Sheet>
        <DropdownMenu>
          <DropdownMenuTrigger asChild>
            <Button variant="secondary" className="shrink-0 gap-2 px-2 sm:px-4" aria-label={`Empresa atual: ${tenant.company.name}`}>
              <Building2 className="h-4 w-4" />
              <span className="hidden max-w-[160px] truncate text-sm sm:inline">{tenant.company.name}</span>
              {planLabel(tenant.company.plan) ? (
                <span className="hidden rounded bg-background/60 px-1.5 py-0.5 text-[10px] uppercase tracking-wide text-muted-foreground sm:inline">
                  {planLabel(tenant.company.plan)}
                </span>
              ) : null}
              <ChevronDown className="hidden h-3.5 w-3.5 opacity-60 sm:block" />
            </Button>
          </DropdownMenuTrigger>
          <DropdownMenuContent align="start" className="w-64">
            <DropdownMenuLabel>Empresas</DropdownMenuLabel>
            <DropdownMenuSeparator />
            {tenants.map((t) => (
              <DropdownMenuItem
                key={t.company.id}
                onClick={() => { switchTenant(t.company.id); toast.success(`Alterado para ${t.company.name}`); }}
                className="flex items-center justify-between"
              >
                <span className="flex flex-col">
                  <span className="text-sm">{t.company.name}</span>
                  <span className="text-xs text-muted-foreground">
                    {[roleLabel(t.membership.role), planLabel(t.company.plan)].filter(Boolean).join(" · ")}
                  </span>
                </span>
                {t.company.id === tenant.company.id ? <Check className="h-4 w-4" /> : null}
              </DropdownMenuItem>
            ))}
          </DropdownMenuContent>
        </DropdownMenu>

        <GlobalSearch />

        <div className="ml-auto flex items-center gap-2">
          <UserMenu />
        </div>
      </div>
    </header>
  );
}

/* ---------------- Global Search ---------------- */

interface SearchResult {
  id: string;
  label: string;
  hint: string;
  group: string;
  icon: typeof Users;
  href: string;
}

interface SearchTask {
  id: string;
  title: string;
  owner: string;
}

function GlobalSearch() {
  const [q, setQ] = useState("");
  const [open, setOpen] = useState(false);
  const ref = useRef<HTMLDivElement>(null);
  const navigate = useNavigate();
  const { data: clients = [] } = useContacts();
  const { data: products = [] } = useProducts();
  const { data: tasksData = [] } = useTasks();
  const tasks = tasksData as SearchTask[];
  const { data: columns = [] } = useDeals();
  const activeModules = useEffectiveModuleActiveMap();

  useEffect(() => {
    const onClick = (e: MouseEvent) => {
      if (ref.current && !ref.current.contains(e.target as Node)) setOpen(false);
    };
    document.addEventListener("mousedown", onClick);
    return () => document.removeEventListener("mousedown", onClick);
  }, []);

  const results = useMemo<SearchResult[]>(() => {
    const term = q.trim().toLowerCase();
    if (!term) return [];
    const out: SearchResult[] = [];
    const isActive = (id: string) => !!activeModules[id];
    if (isActive("contacts")) {
      clients
        .filter((c) => c.name.toLowerCase().includes(term) || c.email?.toLowerCase().includes(term))
        .slice(0, 5)
        .forEach((c) => out.push({ id: `c-${c.id}`, label: c.name, hint: c.company ?? c.email ?? "", group: "Contatos", icon: Users, href: "/dashboard/contatos" }));
    }
    if (isActive("products")) {
      products
        .filter((p) => p.name.toLowerCase().includes(term) || p.sku.toLowerCase().includes(term))
        .slice(0, 5)
        .forEach((p) => out.push({ id: `p-${p.id}`, label: p.name, hint: p.sku, group: "Produtos", icon: Package, href: "/dashboard/produtos" }));
    }
    if (isActive("tasks")) {
      tasks
        .filter((t) => t.title.toLowerCase().includes(term))
        .slice(0, 5)
        .forEach((t) => out.push({ id: `t-${t.id}`, label: t.title, hint: t.owner, group: "Tarefas", icon: ListChecks, href: "/dashboard/tarefas" }));
    }
    if (isActive("crm")) {
      columns.forEach((col) =>
        col.deals
          .filter((d) => d.company.toLowerCase().includes(term) || d.contact.toLowerCase().includes(term))
          .slice(0, 5)
          .forEach((d) => out.push({ id: `d-${d.id}`, label: d.company, hint: `${d.contact} · ${col.title}`, group: "Oportunidades", icon: KanbanSquare, href: "/dashboard/vendas" })),
      );
    }
    return out.slice(0, 20);
  }, [q, clients, products, tasks, columns, activeModules]);

  return (
    <div ref={ref} className="relative hidden flex-1 md:block">
      <Search className="pointer-events-none absolute left-3 top-1/2 h-4 w-4 -translate-y-1/2 text-muted-foreground" />
      <Input
        className="h-10 max-w-xl bg-secondary pl-9"
        // "deals" is the database's word, not the owner's; the product says
        // "oportunidades" everywhere else.
        placeholder="Buscar contatos, oportunidades, produtos, tarefas..."
        aria-label="Buscar no sistema"
        value={q}
        onChange={(e) => { setQ(e.target.value); setOpen(true); }}
        onFocus={() => setOpen(true)}
      />
      {open && q.trim() && (
        <div className="absolute left-0 right-0 top-full z-30 mt-2 max-h-96 max-w-xl overflow-y-auto rounded-md border border-border bg-popover shadow-lg">
          {results.length === 0 ? (
            <div className="p-4 text-center text-sm text-muted-foreground">Nada encontrado para "{q}"</div>
          ) : (
            Object.entries(groupBy(results, (r) => r.group)).map(([group, items]) => (
              <div key={group}>
                <p className="border-b border-border bg-secondary/50 px-3 py-1.5 text-[10px] font-semibold uppercase tracking-wide text-muted-foreground">{group}</p>
                {items.map((r) => {
                  const Icon = r.icon;
                  return (
                    <button
                      key={r.id}
                      type="button"
                      onClick={() => { navigate(r.href); setOpen(false); setQ(""); }}
                      className="flex w-full items-center gap-3 px-3 py-2 text-left text-sm hover:bg-secondary"
                    >
                      <Icon className="h-4 w-4 text-muted-foreground" />
                      <span className="font-medium">{r.label}</span>
                      {r.hint ? <span className="ml-auto text-xs text-muted-foreground">{r.hint}</span> : null}
                    </button>
                  );
                })}
              </div>
            ))
          )}
        </div>
      )}
    </div>
  );
}

function groupBy<T>(arr: T[], key: (t: T) => string): Record<string, T[]> {
  return arr.reduce<Record<string, T[]>>((acc, item) => {
    const k = key(item);
    (acc[k] ??= []).push(item);
    return acc;
  }, {});
}

/* ---------------- User menu ---------------- */

function UserMenu() {
  const { tenants, switchTenant, tenant } = useTenant();
  const profile = useProfileStore();
  const { signOut, user } = useAuth();
  const navigate = useNavigate();
  async function handleSignOut() {
    await signOut();
    toast.success("Sessão encerrada");
    navigate("/auth/login", { replace: true });
  }
  const displayName = user?.name ?? profile.name;
  const displayEmail = user?.email ?? profile.email;
  return (
    <DropdownMenu>
      <DropdownMenuTrigger asChild>
        <Button variant="secondary" className="h-10 gap-2 pl-1.5 pr-3" data-testid="user-menu-trigger">
          <span className="flex h-7 w-7 items-center justify-center overflow-hidden rounded-full bg-primary text-xs font-semibold text-primary-foreground">
            {profile.avatarDataUrl ? (
              <img src={profile.avatarDataUrl} alt={displayName} className="h-full w-full object-cover" />
            ) : (
              displayName.slice(0, 1).toUpperCase()
            )}
          </span>
          <span className="hidden text-sm font-medium md:inline">{displayName.split(" ")[0]}</span>
          <ChevronDown className="h-3.5 w-3.5 opacity-60" />
        </Button>
      </DropdownMenuTrigger>
      <DropdownMenuContent align="end" className="w-60">
        <DropdownMenuLabel className="space-y-0.5">
          <p className="text-sm">{displayName}</p>
          <p className="text-xs font-normal text-muted-foreground">{displayEmail}</p>
        </DropdownMenuLabel>
        <DropdownMenuSeparator />
        <DropdownMenuItem onClick={() => navigate(APP_ROUTES.accountSettings)}>
          <User className="h-4 w-4" /> Minha conta
        </DropdownMenuItem>
        <DropdownMenuItem onClick={() => navigate(APP_ROUTES.companySettings)}>
          <Building2 className="h-4 w-4" /> Dados da empresa
        </DropdownMenuItem>
        <DropdownMenuItem onClick={() => navigate(APP_ROUTES.settings)}>
          <Settings className="h-4 w-4" /> Configurações
        </DropdownMenuItem>
        <DropdownMenuSeparator />
        <DropdownMenuLabel className="text-xs text-muted-foreground">Alternar empresa</DropdownMenuLabel>
        {tenants.map((t) => (
          <DropdownMenuItem
            key={t.company.id}
            onClick={() => { switchTenant(t.company.id); toast.success(`Alterado para ${t.company.name}`); }}
            className="flex items-center justify-between"
          >
            <span className="text-sm">{t.company.name}</span>
            {t.company.id === tenant.company.id ? <Check className="h-4 w-4" /> : null}
          </DropdownMenuItem>
        ))}
        <DropdownMenuSeparator />
        <DropdownMenuItem data-testid="logout" onClick={handleSignOut}>
          <LogOut className="h-4 w-4" /> Sair
        </DropdownMenuItem>
      </DropdownMenuContent>
    </DropdownMenu>
  );
}
