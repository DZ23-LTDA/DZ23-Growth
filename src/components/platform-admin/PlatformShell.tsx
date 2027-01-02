import { NavLink, Outlet, useLocation, useNavigate } from "react-router";
import { useMemo, useState } from "react";
import { AlertTriangle, Search, ShieldCheck } from "lucide-react";
import { useQuery } from "@tanstack/react-query";
import {
  Activity, BadgeCheck, Bot, Boxes, Building2, CirclePause, Cog, Database, Flag, FileWarning,
  Gauge, KeyRound, Layers3, Network, Puzzle, ScrollText, ShieldAlert, Store, Users2, Wallet, Webhook,
} from "lucide-react";
import { Input } from "@/components/ui/input";
import { Badge } from "@/components/ui/badge";
import { cn } from "@/lib/utils";
import { getPlatformAdminRepository } from "@/features/platform-admin/PlatformAdminRepository";
import { PlatformGate } from "./PlatformGate";
import { useAuth } from "@/hooks/useAuth";

/** ADM-SEP: o PlatformShell só existe no domínio do Admin Master, onde as telas ficam na raiz. */
const ADMIN_PATH_PREFIX = "";
const NAV = [
  ["visao-geral", "Visão geral", Gauge], ["produtos", "Produtos", Store],
  ["organizacoes", "Organizações", Boxes], ["empresas", "Empresas", Building2],
  ["usuarios", "Usuários", Users2], ["planos", "Planos", BadgeCheck],
  ["cobranca", "Cobrança", Wallet], ["integracoes", "Integrações", Puzzle],
  ["chaves-api", "Chaves de API", KeyRound], ["avisos-automaticos", "Avisos automáticos", Webhook],
  ["o-que-parou", "O que parou", CirclePause], ["servicos", "Serviços", Network], ["auditoria", "Auditoria", ScrollText],
  ["registros", "Registros", FileWarning], ["saude", "Saúde", Activity],
  ["sofia", "Sofia", Bot], ["arquivos", "Arquivos", Database],
  ["memoria-ia", "Memória da IA", Layers3], ["automacao", "Automação", Flag],
  ["seguranca", "Segurança", ShieldAlert], ["configuracoes", "Configurações", Cog],
].map(([path, label, icon]) => ({
  to: `${ADMIN_PATH_PREFIX}/${path}`,
  label: label as string,
  icon: icon as typeof Gauge,
}));

function CriticalAlertsBar() {
  const repo = getPlatformAdminRepository();
  // OverviewPage uses the same query key. React Query can share the in-flight
  // request instead of issuing a second expensive platform overview call.
  const { data: overview } = useQuery({
    queryKey: ["admin-master", "overview"],
    queryFn: () => repo.getOverview(),
    staleTime: 60_000,
    // O estado do banco pode mudar com o painel aberto. Com a janela escondida, só ao voltar.
    refetchInterval: 5 * 60_000,
    refetchOnWindowFocus: true,
  });
  const { data: webhooks } = useQuery({
    queryKey: ["admin-master", "webhooks"],
    queryFn: () => repo.listWebhooks(),
    staleTime: 60_000,
  });
  const { data: services } = useQuery({
    queryKey: ["admin-master", "services"],
    queryFn: () => repo.listServices(),
    staleTime: 60_000,
  });
  const criticalErrors = overview?.criticalErrors ?? 0;
  const webhooksFailing = webhooks?.filter((w) => w.status === "failing").length ?? 0;
  const servicesOffline = services?.filter((s) => s.status !== "online").length ?? 0;
  const databaseWaiting = overview?.databaseRecovery !== undefined && overview.databaseRecovery !== "liberado";
  const anything =
    criticalErrors + webhooksFailing + servicesOffline;
  if (!anything && !databaseWaiting) return null;
  return (
    <div className="flex flex-wrap items-center gap-2 border-b border-amber-200 bg-amber-50 px-4 py-2 text-xs text-amber-900">
      <AlertTriangle className="h-3.5 w-3.5" />
      <span className="font-medium">Atenção:</span>
      {databaseWaiting ? <Badge variant="destructive">{overview.databaseRecovery === null ? "Não foi possível ver se o banco está liberado" : "Banco vindo de uma cópia, ainda não liberado"}</Badge> : null}
      {criticalErrors ? <Badge variant="destructive">{criticalErrors} erros críticos</Badge> : null}
      {webhooksFailing ? <Badge className="bg-amber-200 text-amber-900">{webhooksFailing} webhooks com falha</Badge> : null}
      {servicesOffline ? <Badge variant="destructive">{servicesOffline} serviços offline</Badge> : null}
    </div>
  );
}

function Breadcrumbs() {
  const { pathname } = useLocation();
  const parts = pathname.split("/").filter(Boolean);
  return (
    <nav className="text-xs text-muted-foreground">
      {parts.map((p, i) => (
        <span key={i}>
          <span className="mx-1">/</span>
          <span className={i === parts.length - 1 ? "text-foreground" : ""}>{p}</span>
        </span>
      ))}
    </nav>
  );
}

export function PlatformShell() {
  const [search, setSearch] = useState("");
  const { signOut } = useAuth();
  const navigate = useNavigate();
  const filteredNav = useMemo(() => {
    const term = search.trim().toLowerCase();
    if (!term) return NAV;
    return NAV.filter((item) => item.label.toLowerCase().includes(term) || item.to.toLowerCase().includes(term));
  }, [search]);

  const handleSignOut = async () => {
    await signOut();
    navigate("/auth/login", { replace: true });
  };

  return (
    <PlatformGate>
      <div className="flex min-h-[calc(100vh-4rem)] w-full flex-col">
        <header className="flex items-center justify-between border-b bg-card px-4 py-3">
          <span className="text-sm font-semibold text-foreground">Admin Master</span>
          <button
            type="button"
            onClick={handleSignOut}
            className="rounded-md border border-border px-3 py-1.5 text-xs font-medium text-foreground transition hover:bg-muted focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
          >
            Sair da conta
          </button>
        </header>
        <CriticalAlertsBar />
        <div className="grid flex-1 grid-cols-1 gap-0 lg:grid-cols-[240px_1fr]">
          <aside className="border-r bg-card p-3">
            <div className="mb-3 flex items-center gap-2 rounded-md bg-amber-50 px-2 py-1.5 text-xs text-amber-800">
              <ShieldCheck className="h-3.5 w-3.5" />
              Admin Master — acesso restrito
            </div>
            <div className="relative mb-3">
              <Search className="absolute left-2 top-1/2 h-3.5 w-3.5 -translate-y-1/2 text-muted-foreground" />
              <Input
                value={search}
                onChange={(event) => setSearch(event.target.value)}
                placeholder="Buscar..."
                className="h-8 pl-7 text-xs"
                aria-label="Buscar no Admin Master"
              />
            </div>
            <nav className="space-y-0.5">
              {filteredNav.length === 0 ? (
                <div className="rounded-md border border-dashed border-border px-2 py-3 text-center text-xs text-muted-foreground">
                  Nenhuma área encontrada.
                </div>
              ) : null}
              {filteredNav.map((n) => (
                <NavLink
                  key={n.to}
                  to={n.to}
                  className={({ isActive }) =>
                    cn(
                      "flex items-center gap-2 rounded-md px-2 py-1.5 text-xs transition",
                      // A cor primária é escolhida pela marca do cliente, então
                      // texto dela sobre o próprio tom a 10% pode falhar o contraste
                      // com QUALQUER marca — aqui dava 4,48:1. O destaque vem do tom
                      // e do peso; o texto usa a cor de leitura.
                      isActive
                        ? "bg-primary/10 font-semibold text-foreground"
                        : "text-muted-foreground hover:bg-muted",
                    )
                  }
                >
                  <n.icon className="h-3.5 w-3.5" />
                  {n.label}
                </NavLink>
              ))}
            </nav>
          </aside>

          <div className="min-w-0 p-4">
            <div className="mb-3">
              <Breadcrumbs />
            </div>
            <Outlet />
          </div>
        </div>
      </div>
    </PlatformGate>
  );
}

/** Dedicated Admin Master host (`VITE_ADMIN_HOST`) uses the same shell with root routes. */
// Keep the dedicated Admin Master entrypoint explicit while preserving the
// existing shell export used by the shared platform routes.
export const AdminMasterPlatformShell = PlatformShell;
