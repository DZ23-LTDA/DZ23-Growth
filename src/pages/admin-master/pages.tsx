/**
 * Admin Master — todas as páginas em um único módulo lazy.
 *
 * O router carrega este arquivo apenas quando a primeira rota /admin-master/*
 * é acessada. Todas as sub-rotas compartilham o mesmo chunk (nenhuma delas
 * pesa no bundle inicial).
 */

import { useState } from "react";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { Link } from "react-router";
import { toast } from "sonner";
import { toastFromApiError } from "@/lib/http/errorMapper";
import {
  Activity, AlertTriangle, BadgeCheck, Bot, Boxes, Building2, Cog, Database,
  ExternalLink, FileWarning, Flag, Gauge, KeyRound, Layers3, Network,
  Puzzle, RefreshCw, ScrollText, ShieldAlert, ShieldCheck, Users2, Wallet, Webhook,
} from "lucide-react";
import { useCompanyZone } from "@/contexts/company-zone";
import { formatInstant, type InstantZone } from "@/lib/instante";
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from "@/components/ui/card";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { Alert, AlertDescription, AlertTitle } from "@/components/ui/alert";
import { Dialog, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle } from "@/components/ui/dialog";
import { Skeleton } from "@/components/ui/skeleton";
import { StatGrid, EnvironmentBadge, SecretField, type StatItem } from "@/components/platform-admin";
import { getPlatformAdminRepository } from "@/features/platform-admin/PlatformAdminRepository";
import {
  PLATFORM_AGGREGATE_LABELS,
  platformAggregateErrorCode,
} from "@/features/platform-admin/platform-aggregate";
import type { PlatformAggregateOrigem } from "@/features/platform-admin/platform-aggregate";
import { usePageTitle } from "@/hooks/usePageTitle";
import { PasskeyApiClient } from "@/services/auth/passkey-api-client";
import type { PlatformEvolutionInstance, PlatformIntegration, PlatformIntegrationId, PlatformIntegrationRequirement, PlatformSecretRotationPlan, PlatformSecretRotationStatus, PlatformSystemHealth } from "@/types/platform-admin";
import { SecondFactorRequests } from "./SecondFactorRequests";
import { UnknownRefunds } from "./UnknownRefunds";
import { UnreleasedPayments } from "./UnreleasedPayments";
import { emptyRotationAttestationForm, parseRotationAttestationForm, type RotationAttestationForm } from "./rotation-attestation-form";

const repo = getPlatformAdminRepository();

type IntegrationCategory =
  | "Pagamentos"
  | "WhatsApp"
  | "Canais"
  | "IA e memoria"
  | "IA e voz"
  | "Automacao"
  | "OAuth"
  | "Storage"
  | "Email"
  | "Observabilidade"
  | "Outras";

const INTEGRATION_CATEGORY_ORDER: IntegrationCategory[] = [
  "Pagamentos",
  "WhatsApp",
  "Canais",
  "IA e memoria",
  "IA e voz",
  "Automacao",
  "OAuth",
  "Storage",
  "Email",
  "Observabilidade",
  "Outras",
];

const INTEGRATION_METADATA: Record<PlatformIntegrationId, {
  category: IntegrationCategory;
  description: string;
}> = {

  stripe: {
    category: "Pagamentos",
    description: "Cartão, checkout, portal, catálogo de Products/Prices e webhook assinado.",
  },
  meta_whatsapp: {
    category: "WhatsApp",
    description: "WhatsApp Cloud API oficial, webhook Meta, app secret e número oficial.",
  },
  evolution: {
    category: "WhatsApp",
    description: "WhatsApp Web por instância, QR Code, webhooks e canais por tenant.",
  },
  deepseek: {
    category: "IA e memoria",
    description: "LLM principal da Sofia (D22); a chave fica sempre mascarada.",
  },
  ollama_cloud: {
    category: "IA e memoria",
    description: "LLM alternativo da Sofia e embeddings da base de conhecimento.",
  },
  qdrant: {
    category: "IA e memoria",
    description: "Memória vetorial/RAG da Sofia com isolamento por tenant.",
  },
  focus_nfe: {
    category: "Outras",
    description: "Emissão fiscal (NF-e, NFC-e, NFS-e); credenciais por empresa.",
  },
  google_workspace: {
    category: "OAuth",
    description: "Login com Google e agenda via OAuth (Google Workspace).",
  },
  minio: {
    category: "Storage",
    description: "Arquivos, mídia de WhatsApp, documentos e URLs assinadas.",
  },
  resend: {
    category: "Email",
    description: "E-mail transacional via Resend com remetente, domínio e webhook auditados.",
  },
  smtp: {
    category: "Email",
    description: "SMTP para onboarding, recuperação, cobranças e notificações.",
  },
  posthog: {
    category: "Observabilidade",
    description: "Product analytics/eventos de uso sem expor project key ou host interno.",
  },
  sentry: {
    category: "Observabilidade",
    description: "Erros frontend/backend com DSN público mascarado e auth token protegido.",
  },
  grafana: {
    category: "Observabilidade",
    description: "Dashboards e alertas operacionais apontando para o stack de observabilidade.",
  },
  web_push: {
    category: "Email",
    description: "Push web/PWA com VAPID.",
  },

};

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------

function Loading({ rows = 4 }: { rows?: number }) {
  return (
    <div className="space-y-2">
      {Array.from({ length: rows }).map((_, i) => (
        <Skeleton key={i} className="h-9 w-full" />
      ))}
    </div>
  );
}

function Empty({ title, description }: { title: string; description?: string }) {
  return (
    <div className="rounded-lg border border-dashed border-border bg-muted/30 p-8 text-center text-sm text-muted-foreground">
      <div className="font-medium text-foreground">{title}</div>
      {description ? <p className="mt-1 text-xs">{description}</p> : null}
    </div>
  );
}

function ErrorBox({ message }: { message: string }) {
  return (
    <div className="rounded-lg border border-destructive/30 bg-destructive/5 p-4 text-sm text-destructive">
      <AlertTriangle className="mr-2 inline h-4 w-4" />
      {message}
    </div>
  );
}

function useAdmin<T>(key: string[], fn: () => Promise<T>) {
  return useQuery({ queryKey: ["admin-master", ...key], queryFn: fn, staleTime: 60_000 });
}

function StatusBadge({ status }: { status: string }) {
  const cls =
    status === "online" || status === "healthy" || status === "connected" || status === "ok" || status === "active"
      ? "bg-emerald-100 text-emerald-800"
      : status === "degraded" || status === "warning" || status === "trial"
      ? "bg-amber-100 text-amber-800"
      : status === "not_configured" || status === "invited"
      ? "bg-muted text-muted-foreground"
      : "bg-destructive/10 text-destructive";
  return <Badge className={cls}>{status}</Badge>;
}

function RequirementBadge({ configured }: { configured: boolean }) {
  return configured
    ? <Badge className="bg-emerald-100 text-emerald-800">configurado</Badge>
    : <Badge className="bg-amber-100 text-amber-800">pendente</Badge>;
}

function IntegrationProgress({ integration }: { integration: PlatformIntegration }) {
  const requirements = integration.requirements ?? [];
  const required = requirements.filter((item) => item.required);
  const configuredRequired = required.filter((item) => item.configured).length;

  if (requirements.length === 0) {
    return (
      <div className="rounded-md border border-dashed bg-muted/20 p-2 text-xs text-muted-foreground">
        Sem contrato operacional publicado para este provider.
      </div>
    );
  }

  return (
    <div className="grid grid-cols-2 gap-2 text-xs">
      <div className="rounded-md bg-muted/40 p-2">
        <div className="font-medium text-foreground">{configuredRequired}/{required.length}</div>
        <div className="text-muted-foreground">obrigatórios</div>
      </div>
      <div className="rounded-md bg-muted/40 p-2">
        <div className="font-medium text-foreground">{requirements.length}</div>
        <div className="text-muted-foreground">campos mapeados</div>
      </div>
    </div>
  );
}

function IntegrationRequirements({ integration }: { integration: PlatformIntegration }) {
  const requirements = integration.requirements ?? [];
  const required = requirements.filter((item) => item.required);
  const missingRequired = required.filter((item) => !item.configured).length;
  const configuredCount = requirements.filter((item) => item.configured).length;

  if (requirements.length === 0) {
    return (
      <div className="rounded-md border border-dashed p-2 text-xs text-muted-foreground">
        Contrato de configuração ainda não definido para este provider.
      </div>
    );
  }

  const grouped = groupRequirements(requirements);

  return (
    <div className="space-y-2 rounded-md border bg-muted/20 p-2">
      <div className="flex items-center justify-between gap-2 text-xs">
        <span className="font-medium text-foreground">Requisitos</span>
        <span className="text-muted-foreground">
          {configuredCount}/{requirements.length} presentes
          {missingRequired > 0 ? ` · ${missingRequired} obrigatórios pendentes` : ""}
        </span>
      </div>
      <div className="space-y-2">
        {grouped.map(([group, items]) => (
          <div key={group} className="space-y-1">
            {group !== "Principal" && (
              <div className="text-[11px] font-medium uppercase text-muted-foreground">{group}</div>
            )}
            {items.map((item) => (
              <div key={item.key} className="flex min-h-7 items-center justify-between gap-2 rounded-sm bg-background px-2 py-1 text-xs">
                <div className="min-w-0">
                  <div className="truncate font-medium">{item.label}</div>
                  <div className="truncate font-mono text-[10px] text-muted-foreground">
                    {item.key}{item.secret ? " · secret mascarado" : ""}
                  </div>
                </div>
                <div className="flex shrink-0 items-center gap-1">
                  {!item.required && <Badge variant="outline" className="text-[10px]">opcional</Badge>}
                  <RequirementBadge configured={item.configured} />
                </div>
              </div>
            ))}
          </div>
        ))}
      </div>
    </div>
  );
}

function groupRequirements(requirements: PlatformIntegrationRequirement[]) {
  const groups = new Map<string, PlatformIntegrationRequirement[]>();
  for (const requirement of requirements) {
    const key = requirement.group ?? "Principal";
    groups.set(key, [...(groups.get(key) ?? []), requirement]);
  }
  return Array.from(groups.entries());
}

function integrationMetadata(integration: PlatformIntegration) {
  return INTEGRATION_METADATA[integration.id] ?? {
    category: "Outras" as IntegrationCategory,
    description: "Provider externo controlado por contrato de backend.",
  };
}

function groupIntegrations(list: PlatformIntegration[]) {
  const groups = new Map<IntegrationCategory, PlatformIntegration[]>();
  for (const integration of list) {
    const category = integrationMetadata(integration).category;
    groups.set(category, [...(groups.get(category) ?? []), integration]);
  }
  return INTEGRATION_CATEGORY_ORDER
    .map((category) => [category, groups.get(category) ?? []] as const)
    .filter(([, items]) => items.length > 0);
}

function integrationCategorySummary(items: PlatformIntegration[]) {
  const connected = items.filter((item) => item.status === "connected").length;
  const degraded = items.filter((item) => item.status === "degraded").length;
  const pending = items.length - connected - degraded;
  return `${connected} conectadas · ${degraded} degradadas · ${pending} pendentes`;
}

// ---------------------------------------------------------------------------
// Pages
// ---------------------------------------------------------------------------

function billingNoticeLabel(type: string): string {
  if (type.startsWith("charge.dispute.")) return "Contestação";
  if (type === "charge.refunded" || type === "refund.failed") return "Estorno";
  if (type.startsWith("invoice.")) return "Fatura";
  return type.startsWith("customer.subscription.") ? "Assinatura" : "Cobrança";
}

export function OverviewPage() {
  const companyZone = useCompanyZone();
  usePageTitle("Admin Master - Visão geral");
  const q = useAdmin(["overview"], () => repo.getOverview());
  if (q.isLoading) return <Loading />;
  // Com a tela já carregada, uma busca que falha não apaga o que ela mostra.
  if (!q.data) return <ErrorBox message="Falha ao carregar visão geral." />;
  const o = q.data;
  const items: StatItem[] = [
    { label: "Organizações ativas", value: o.activeTenants, icon: Boxes },
    { label: "Empresas ativas", value: o.activeCompanies, icon: Building2 },
    { label: "Usuários ativos", value: o.activeUsers, icon: Users2 },
    {
      label: "Receita mensal",
      value: o.monthlyRevenueAvailable ? `R$ ${o.monthlyRevenue.toLocaleString("pt-BR")}` : "Indisponível",
      icon: Wallet,
      tone: o.monthlyRevenueAvailable ? "success" : "default",
    },
    { label: "Erros críticos", value: o.criticalErrors, icon: AlertTriangle, tone: o.criticalErrors ? "danger" : "default" },
    { label: "Avisos automáticos com falha", value: o.webhooksFailing, icon: Webhook, tone: o.webhooksFailing ? "warning" : "default" },
    { label: "Serviços offline", value: o.servicesOffline, icon: Network, tone: o.servicesOffline ? "danger" : "default" },
    { label: "Uso da Sofia (tokens)", value: o.sofiaUsage.toLocaleString("pt-BR"), icon: Bot },
    { label: "Arquivos armazenados (MB)", value: o.storageUsageMb.toLocaleString("pt-BR"), icon: Database },
    { label: "Automações rodadas", value: o.automationsRun.toLocaleString("pt-BR"), icon: Flag },
    { label: "Plano mais usado", value: o.topPlan, icon: BadgeCheck },
    { label: "Eventos recentes", value: o.recentAudit.length, icon: ScrollText },
  ];
  return (
    <div className="space-y-6">
      <header>
        <h1 className="text-2xl font-semibold tracking-tight">Visão geral da plataforma</h1>
        <p className="text-sm text-muted-foreground">Métricas consolidadas do DZ23.</p>
      </header>
      {o.databaseRecovery !== undefined && o.databaseRecovery !== "liberado" && (
        <Alert variant="destructive">
          <ShieldAlert className="h-4 w-4" />
          <AlertTitle>{o.databaseRecovery === null ? "Não foi possível ver se o banco de dados está liberado" : "Crítico: o banco veio de uma cópia e ainda não foi liberado"}</AlertTitle>
          <AlertDescription>
            {o.databaseRecovery === null ? "Atualize a página. Se o aviso continuar, fale com quem cuida do servidor." : "Dados que já tinham sido apagados podem ter voltado. Peça agora a quem cuida do servidor para seguir o guia de recuperação. Este aviso só sai quando o banco for liberado."}
          </AlertDescription>
        </Alert>
      )}
      {o.accessReviewPending === true && (
        <Alert>
          <ShieldAlert className="h-4 w-4" />
          <AlertTitle>Há contas de administração sem conferência</AlertTitle>
          <AlertDescription>
            Peça a quem cuida do servidor para rodar o comando <code>npm run platform:owner:access-review</code> e registrar uma decisão para cada conta.
          </AlertDescription>
        </Alert>
      )}
      {o.accessReviewPending === null && (
        <Alert>
          <ShieldAlert className="h-4 w-4" />
          <AlertTitle>Não foi possível ver se há contas de administração sem conferência</AlertTitle>
          <AlertDescription>Atualize a página. Se o aviso continuar, fale com quem cuida do servidor.</AlertDescription>
        </Alert>
      )}
      {o.pendingBillingNotices === null && (
        <Alert>
          <ShieldAlert className="h-4 w-4" />
          <AlertTitle>Não foi possível ver se há avisos de cobrança pendentes</AlertTitle>
          <AlertDescription>Atualize a página. Se o aviso continuar, fale com quem cuida do servidor.</AlertDescription>
        </Alert>
      )}
      {o.pendingBillingNotices && o.pendingBillingNotices.length > 0 && (
        <Alert>
          <Wallet className="h-4 w-4" />
          <AlertTitle>Avisos de cobrança da Stripe sem conclusão</AlertTitle>
          <AlertDescription className="space-y-2">
            <p>O DZ23 recebeu estes avisos, mas não conseguiu concluir. Procure cada um no painel da Stripe pelo código. Se for de uma assinatura do DZ23, use a opção de reenviar o aviso: concluído, ele sai desta lista. Se for de outro produto, não há o que fazer. Se continuar na lista depois do reenvio, fale com quem cuida do servidor.</p>
            <ul className="space-y-1">
              {o.pendingBillingNotices.map((notice) => (
                <li key={notice.id} className="break-words">
                  <strong className="font-medium">{billingNoticeLabel(notice.type)}</strong>, recebido em {formatInstant(notice.receivedAt, companyZone, "completo")}.{" "}
                  {notice.reason === "STRIPE_PAYMENT_WITHOUT_SUBSCRIPTION" ? "Não foi possível ligar a uma assinatura, e a Stripe não envia de novo sozinha." : "O processamento não terminou."} Código: <code>{notice.id}</code>
                </li>
              ))}
            </ul>
          </AlertDescription>
        </Alert>
      )}
      {o.unreleasedPayments === null && (
        <Alert>
          <ShieldAlert className="h-4 w-4" />
          <AlertTitle>Não foi possível ver se há pagamentos sem acesso liberado</AlertTitle>
          <AlertDescription>Atualize a página. Se o aviso continuar, fale com quem cuida do servidor.</AlertDescription>
        </Alert>
      )}
      {Boolean(o.unreleasedPayments) && <UnreleasedPayments />}
      {o.unknownRefunds === null && (
        <Alert>
          <ShieldAlert className="h-4 w-4" />
          <AlertTitle>Não foi possível ver se há estornos de cobrança desconhecida</AlertTitle>
          <AlertDescription>Atualize a página. Se o aviso continuar, fale com quem cuida do servidor.</AlertDescription>
        </Alert>
      )}
      {Boolean(o.unknownRefunds) && <UnknownRefunds />}
      {o.duplicateSubscriptions === null && (
        <Alert>
          <ShieldAlert className="h-4 w-4" />
          <AlertTitle>Não foi possível ver se há empresas pagando duas assinaturas</AlertTitle>
          <AlertDescription>Atualize a página. Se o aviso continuar, fale com quem cuida do servidor.</AlertDescription>
        </Alert>
      )}
      {o.duplicateSubscriptions && o.duplicateSubscriptions.length > 0 && (
        <Alert>
          <Wallet className="h-4 w-4" />
          <AlertTitle>Empresas com mais de uma assinatura cobrando</AlertTitle>
          <AlertDescription className="space-y-2">
            <p>Combine com o cliente qual fica e cancele a outra no painel da Stripe, devolvendo o que for preciso. O DZ23 não cancela nenhuma sozinho.</p>
            <ul className="space-y-1">
              {o.duplicateSubscriptions.map((item) => (
                <li key={item.companyId} className="break-words">
                  <strong className="font-medium">{item.companyName ?? item.companyId}</strong>: {item.stripeSubscriptionIds.map((id, index) => <span key={id}>{index > 0 && ", "}<code>{id}</code></span>)}
                </li>
              ))}
            </ul>
          </AlertDescription>
        </Alert>
      )}
      {o.paymentCheckDelay === null && (
        <Alert>
          <ShieldAlert className="h-4 w-4" />
          <AlertTitle>Não foi possível ver se a conferência diária dos pagamentos está em dia</AlertTitle>
          <AlertDescription>Atualize a página. Se o aviso continuar, fale com quem cuida do servidor.</AlertDescription>
        </Alert>
      )}
      {o.paymentCheckDelay && o.paymentCheckDelay.companies > 0 && (
        <Alert variant="destructive">
          <ShieldAlert className="h-4 w-4" />
          <AlertTitle>A conferência diária dos pagamentos está parada</AlertTitle>
          <AlertDescription>
            {o.paymentCheckDelay.companies === 1 ? "1 empresa está" : `${o.paymentCheckDelay.companies} empresas estão`} há mais de 2 dias sem conferência{o.paymentCheckDelay.since && <>, a mais antiga desde {formatInstant(o.paymentCheckDelay.since, companyZone, "data-hora")}</>}. Enquanto isso, um pagamento, uma devolução ou uma contestação cujo aviso se perdeu não aparece aqui. Peça a quem cuida do servidor para conferir se a rotina de contratos está rodando e se a Stripe está respondendo.
          </AlertDescription>
        </Alert>
      )}
      {o.paidTimeLeft === null && (
        <Alert>
          <ShieldAlert className="h-4 w-4" />
          <AlertTitle>Não foi possível ver se há empresas com tempo pago e assinatura parada</AlertTitle>
          <AlertDescription>Atualize a página. Se o aviso continuar, fale com quem cuida do servidor.</AlertDescription>
        </Alert>
      )}
      {o.paidTimeLeft && o.paidTimeLeft.length > 0 && (
        <Alert>
          <Wallet className="h-4 w-4" />
          <AlertTitle>Empresas com tempo pago e assinatura parada</AlertTitle>
          <AlertDescription className="space-y-2">
            <p>O dinheiro voltou a valer, por exemplo numa contestação ganha, mas a assinatura terminou ou está em atraso na Stripe. O DZ23 mantém o acesso até a data abaixo, sem cobrar. Combine com o cliente a contratação para depois dela.</p>
            <ul className="space-y-1">
              {o.paidTimeLeft.map((item) => (
                <li key={item.stripeSubscriptionId ?? item.companyId} className="break-words">
                  <strong className="font-medium">{item.companyName ?? item.companyId}</strong>: acesso até {formatInstant(item.paidUntil, companyZone, "data")}{item.stripeSubscriptionId && <> (<code>{item.stripeSubscriptionId}</code>)</>}
                </li>
              ))}
            </ul>
          </AlertDescription>
        </Alert>
      )}
      <StatGrid items={items} />
      <Card>
        <CardHeader><CardTitle className="text-sm">Últimos eventos de auditoria</CardTitle></CardHeader>
        <CardContent>
          <div className="overflow-x-auto"><table className="w-full text-xs">
            <thead className="text-muted-foreground">
              <tr className="border-b"><th className="py-1 text-left">Quando</th><th>Ator</th><th>Ação</th><th>Módulo</th><th>Status</th></tr>
            </thead>
            <tbody>
              {o.recentAudit.map((e) => (
                <tr key={e.id} className="border-b">
                  <td className="py-1">{formatInstant(e.at, companyZone, "completo")}</td>
                  <td className="text-center">{e.actor.name}</td>
                  <td className="text-center">{e.action}</td>
                  <td className="text-center">{e.module}</td>
                  <td className="text-center"><StatusBadge status={e.status} /></td>
                </tr>
              ))}
            </tbody>
          </table></div>
        </CardContent>
      </Card>
    </div>
  );
}

function ProductOriginBadge({ origem, label }: { origem: PlatformAggregateOrigem; label?: string }) {
  return (
    <Badge className="bg-sky-100 text-sky-900" data-testid={`produto-origem-${origem}`} data-origin={origem}>
      {label ?? PLATFORM_AGGREGATE_LABELS[origem]}
    </Badge>
  );
}

function aggregateErrorMessage(error: unknown): string {
  const code = platformAggregateErrorCode(error);
  if (code === "PLATFORM_AGGREGATE_SOURCE_UNAVAILABLE") {
    return "A base do DZ23 não respondeu. As organizações continuam existindo; esta tela volta assim que a fonte responder.";
  }
  if (code === "forbidden") return "Apenas o dono da plataforma pode ver os produtos.";
  return "Falha ao carregar as organizações do DZ23.";
}

export function ProductsPage() {
  usePageTitle("Admin Master - Produtos");
  const q = useAdmin(["aggregate"], () => repo.getAggregate());
  if (q.isLoading) return <Loading rows={3} />;
  if (q.isError) return <ErrorBox message={aggregateErrorMessage(q.error)} />;
  const aggregate = q.data;
  const totalLojas = aggregate?.produtos
    .filter((produto) => produto.availability === "available")
    .reduce((sum, produto) => sum + produto.lojas.length, 0) ?? 0;
  const algumaFonteIndisponivel = aggregate?.produtos.some((produto) => produto.availability !== "available") ?? false;
  if (!aggregate || (totalLojas === 0 && !algumaFonteIndisponivel)) {
    return (
      <div className="space-y-4">
        <h1 className="text-2xl font-semibold">Produtos</h1>
        <Empty
          title="Nenhuma organização encontrada"
          description="Nenhuma organização do DZ23 está visível nesta agregação. Nada é fabricado na tela."
        />
      </div>
    );
  }
  return (
    <div className="space-y-6">
      <header>
        <h1 className="text-2xl font-semibold tracking-tight">Produtos do ecossistema</h1>
        <p className="text-sm text-muted-foreground">
          Lojas por produto, com a origem sempre explícita. Contato sai mascarado; e-mail e CNPJ não são lidos.
        </p>
      </header>

      <div className="grid gap-3 sm:grid-cols-3">
        {aggregate.produtos.map((produto) => (
          <Card key={produto.origem} data-testid={`produto-resumo-${produto.origem}`}>
            <CardContent className="flex items-center justify-between p-4">
              <ProductOriginBadge origem={produto.origem} label={produto.label} />
              <div className="text-right">
                {produto.availability === "available" ? <>
                  <div className="text-2xl font-semibold" data-testid={`produto-total-${produto.origem}`}>
                    {produto.total}
                  </div>
                  <div className="text-xs text-muted-foreground">lojas</div>
                </> : <div className="text-xs text-muted-foreground" data-testid={`produto-indisponivel-${produto.origem}`}>fonte indisponível</div>}
              </div>
            </CardContent>
          </Card>
        ))}
      </div>

      {aggregate.meta.filtros.length > 0 ? (
        <p className="text-xs text-muted-foreground">{aggregate.meta.filtros.join(" · ")}</p>
      ) : null}

      {aggregate.produtos.map((produto) => (
        <Card key={produto.origem}>
          <CardHeader className="flex flex-row items-center justify-between gap-2 space-y-0">
            <CardTitle className="flex items-center gap-2 text-sm">
              <ProductOriginBadge origem={produto.origem} label={produto.label} />
              <span>{produto.availability === "available" ? `${produto.total} lojas` : "fonte indisponível"}</span>
            </CardTitle>
            <CardDescription className="text-xs">origem {produto.origem}</CardDescription>
          </CardHeader>
          <CardContent className="p-0">
            {produto.availability !== "available" ? (
              <p className="px-4 pb-4 text-xs text-muted-foreground">
                A base desta origem não respondeu. Nenhuma contagem é exibida como zero.
              </p>
            ) : produto.lojas.length === 0 ? (
              <p className="px-4 pb-4 text-xs text-muted-foreground">
                Nenhuma loja deste produto na agregação atual.
              </p>
            ) : (
              <div className="overflow-x-auto"><table className="w-full text-sm">
                <thead className="text-xs text-muted-foreground">
                  <tr className="border-b">
                    <th className="py-2 pl-3 text-left">Origem</th>
                    <th className="text-left">Loja</th>
                    <th>Vertical</th>
                    <th>Status</th>
                    <th>Serviços</th>
                    <th>Profissionais</th>
                    <th>Contato</th>
                  </tr>
                </thead>
                <tbody>
                  {produto.lojas.map((loja) => (
                    <tr key={`${loja.origem}:${loja.id}`} data-origin={loja.origem} className="border-b last:border-0">
                      <td className="py-2 pl-3"><ProductOriginBadge origem={loja.origem} /></td>
                      <td>{loja.nome}</td>
                      <td className="text-center">{loja.vertical}</td>
                      <td className="text-center"><StatusBadge status={loja.status} /></td>
                      <td className="text-center" data-testid={`servicos-${loja.origem}-${loja.id}`}>{loja.contagens.servicos}</td>
                      <td className="text-center" data-testid={`profissionais-${loja.origem}-${loja.id}`}>{loja.contagens.profissionais}</td>
                      <td className="text-center">{loja.contato ?? "—"}</td>
                    </tr>
                  ))}
                </tbody>
              </table></div>
            )}
          </CardContent>
        </Card>
      ))}
    </div>
  );
}

export function TenantsPage() {
  usePageTitle("Admin Master - Organizações");
  const q = useAdmin(["tenants"], () => repo.listTenants());
  const [term, setTerm] = useState("");
  if (q.isLoading) return <Loading />;
  if (q.isError) return <ErrorBox message="Falha ao carregar organizações." />;
  const list = (q.data ?? []).filter((t) => t.name.toLowerCase().includes(term.toLowerCase()));
  return (
    <div className="space-y-4">
      <header className="flex flex-wrap items-center justify-between gap-2">
        <h1 className="text-2xl font-semibold">Organizações</h1>
        <Input value={term} onChange={(e) => setTerm(e.target.value)} placeholder="Buscar" className="w-full sm:w-56" />
      </header>
      {list.length === 0 ? (
        <Empty title="Sem organizações" description="Nenhuma organização cadastrada nesta plataforma ainda." />
      ) : (
        <Card><CardContent className="p-0">
          <div className="overflow-x-auto"><table className="w-full text-sm">
            <thead className="text-xs text-muted-foreground">
              <tr className="border-b"><th className="py-2 pl-3 text-left">Organização</th><th>Plano</th><th>Status</th><th>Empresas</th><th>Usuários</th><th>Cobrança</th></tr>
            </thead>
            <tbody>
              {list.map((t) => (
                <tr key={t.id} className="border-b">
                  <td className="py-2 pl-3">{t.name}</td>
                  <td className="text-center"><Badge variant="secondary">{t.plan}</Badge></td>
                  <td className="text-center"><StatusBadge status={t.status} /></td>
                  <td className="text-center">{t.companies}</td>
                  <td className="text-center">{t.users}</td>
                  <td className="text-center"><StatusBadge status={t.billingStatus} /></td>
                </tr>
              ))}
            </tbody>
          </table></div>
        </CardContent></Card>
      )}
    </div>
  );
}

export function CompaniesPage() {
  usePageTitle("Admin Master - Empresas");
  const q = useAdmin(["companies"], () => repo.listCompanies());
  if (q.isLoading) return <Loading />;
  if (q.isError) return <ErrorBox message="Falha ao carregar empresas." />;
  const list = q.data ?? [];
  return (
    <div className="space-y-4">
      <h1 className="text-2xl font-semibold">Empresas</h1>
      {list.length === 0 ? <Empty title="Sem empresas" /> : (
        <Card><CardContent className="p-0">
          <div className="overflow-x-auto"><table className="w-full text-sm">
            <thead className="text-xs text-muted-foreground"><tr className="border-b"><th className="py-2 pl-3 text-left">Empresa</th><th>Organização</th><th>CNPJ</th><th>Status</th><th>Criada em</th></tr></thead>
            <tbody>{list.map((c) => (
              <tr key={c.id} className="border-b"><td className="py-2 pl-3">{c.name}</td><td className="text-center">{c.tenantId}</td><td className="text-center">{c.cnpj ?? "—"}</td><td className="text-center"><StatusBadge status={c.status} /></td><td className="text-center">{c.createdAt}</td></tr>
            ))}</tbody>
          </table></div>
        </CardContent></Card>
      )}
    </div>
  );
}

export function UsersPage() {
  const companyZone = useCompanyZone();
  usePageTitle("Admin Master - Usuários");
  const q = useAdmin(["users"], () => repo.listUsers());
  if (q.isLoading) return <Loading />;
  if (q.isError) return <ErrorBox message="Falha ao carregar usuários." />;
  const list = q.data ?? [];
  return (
    <div className="space-y-4">
      <h1 className="text-2xl font-semibold">Usuários globais</h1>
      <SecondFactorRequests />
      {list.length === 0 ? <Empty title="Sem usuários" /> : (
        <Card><CardContent className="p-0">
          <div className="overflow-x-auto"><table className="w-full text-sm">
            <thead className="text-xs text-muted-foreground"><tr className="border-b"><th className="py-2 pl-3 text-left">Nome</th><th>E-mail</th><th>Organização</th><th>Papel</th><th>Status</th><th>Último acesso</th></tr></thead>
            <tbody>{list.map((u) => (
              <tr key={u.id} className="border-b"><td className="py-2 pl-3">{u.name}</td><td className="text-center">{u.email}</td><td className="text-center">{u.tenantId}</td><td className="text-center">{u.role}</td><td className="text-center"><StatusBadge status={u.status} /></td><td className="text-center">{formatInstant(u.lastActiveAt, companyZone, "completo")}</td></tr>
            ))}</tbody>
          </table></div>
        </CardContent></Card>
      )}
    </div>
  );
}

export function PlansPage() {
  usePageTitle("Admin Master - Planos");
  const b = useAdmin(["billing"], () => repo.getBilling());
  if (b.isLoading) return <Loading />;
  if (b.isError || !b.data) return <ErrorBox message="Falha ao carregar planos e licenças." />;
  const dist = b.data.planDistribution;
  return (
    <div className="space-y-4">
      <h1 className="text-2xl font-semibold">Planos comercializados</h1>
      <div className="grid grid-cols-2 gap-3 md:grid-cols-4">
        {Object.entries(dist).map(([plan, count]) => (
          <Card key={plan}><CardContent className="p-4">
            <div className="text-xs uppercase text-muted-foreground">{plan}</div>
            <div className="mt-1 text-2xl font-semibold">{count}</div>
            <div className="text-xs text-muted-foreground">assinaturas ativas</div>
          </CardContent></Card>
        ))}
      </div>
    </div>
  );
}

export function BillingPage() {
  usePageTitle("Admin Master - Cobrança");
  const q = useAdmin(["billing"], () => repo.getBilling());
  if (q.isLoading) return <Loading />;
  if (q.isError || !q.data) return <ErrorBox message="Falha ao carregar a cobrança global." />;
  const b = q.data;
  if (!b.metricsAvailable) {
    return (
      <div className="space-y-4">
        <h1 className="text-2xl font-semibold">Cobrança global</h1>
        <Alert>
          <AlertTriangle className="h-4 w-4" />
          <AlertTitle>Métricas financeiras indisponíveis</AlertTitle>
          <AlertDescription>
            Ainda não há uma fonte transacional reconciliada para MRR, ARR, churn e faturas. O Admin Master não exibe zeros como se fossem resultados reais.
          </AlertDescription>
        </Alert>
      </div>
    );
  }
  return (
    <div className="space-y-4">
      <h1 className="text-2xl font-semibold">Cobrança global</h1>
      <StatGrid items={[
        { label: "Receita recorrente mensal (MRR)", value: `R$ ${b.mrr.toLocaleString("pt-BR")}`, icon: Wallet, tone: "success" },
        { label: "Receita recorrente anual (ARR)", value: `R$ ${b.arr.toLocaleString("pt-BR")}`, icon: Wallet },
        { label: "Assinaturas ativas", value: b.activeSubscriptions, icon: BadgeCheck },
        { label: "Cancelamento de assinaturas (churn)", value: `${(b.churnRate * 100).toFixed(1)}%`, icon: Gauge, tone: b.churnRate > 0.05 ? "warning" : "default" },
        { label: "Faturas em atraso", value: b.invoicesOverdue, icon: AlertTriangle, tone: b.invoicesOverdue ? "danger" : "default" },
      ]} />
    </div>
  );
}

function IntegrationsBase() {
  const companyZone = useCompanyZone();
  const q = useAdmin(["integrations"], () => repo.listIntegrations());
  const [rotationGuide, setRotationGuide] = useState<PlatformSecretRotationPlan["scopes"][number] | null>(null);
  if (q.isLoading) return <Loading />;
  if (q.isError) return <ErrorBox message="Falha ao carregar integrações." />;
  const list = q.data ?? [];
  const rotate = async (id: PlatformIntegrationId) => {
    const r = await repo.rotateIntegrationSecret(id);
    if (r.ok) {
      toast.success("Rotação iniciada e registrada.");
    } else if (r.manualRotationRequired) {
      if (r.plan) {
        setRotationGuide(r.plan);
      } else {
        toast.message("Instruções de rotação", { description: r.reason });
      }
    } else {
      toast.error("Falha ao rotacionar.");
    }
  };
  const test = async (id: PlatformIntegrationId) => {
    const r = await repo.testIntegration(id);
    if (!r.configurationValid) {
      toast.error("Configuração incompleta ou inválida.");
    } else if (r.egressReachable === false) {
      toast.error("O servidor não alcançou o provedor.");
    } else if (r.credentialVerified) {
      toast.success(`Credencial autenticada (${r.latencyMs}ms).`);
    } else {
      toast.warning(`Conectividade verificada, credencial ainda não autenticada (${r.latencyMs}ms).`, {
        description: "Execute o teste funcional específico do provedor antes de considerar esta integração pronta.",
      });
    }
  };
  if (list.length === 0) return <Empty title="Nenhuma integração configurada" description="As integrações administradas pela plataforma aparecerão aqui." />;
  return (
    <div className="space-y-6">
      {groupIntegrations(list).map(([category, items]) => (
        <section key={category} className="space-y-3">
          <div className="flex flex-wrap items-end justify-between gap-2">
            <div>
              <h2 className="text-base font-semibold">{category}</h2>
              <p className="text-xs text-muted-foreground">{integrationCategorySummary(items)}</p>
            </div>
          </div>
          <div className="grid grid-cols-1 gap-3 md:grid-cols-2 xl:grid-cols-3">
            {items.map((it) => {
              const metadata = integrationMetadata(it);
              return (
                <Card key={it.id}>
                  <CardContent className="space-y-3 p-4">
                    <div className="flex items-start justify-between gap-3">
                      <div className="min-w-0 space-y-1">
                        <div className="flex flex-wrap items-center gap-2">
                          <Puzzle className="h-4 w-4 text-primary" />
                          <div className="font-medium">{it.name}</div>
                          <EnvironmentBadge env={it.env} />
                        </div>
                        <p className="text-xs text-muted-foreground">{metadata.description}</p>
                      </div>
                      <StatusBadge status={it.status} />
                    </div>
                    <div className="text-xs text-muted-foreground">Última atualização: {formatInstant(it.lastUpdatedAt, companyZone, "completo")}</div>
                    <IntegrationProgress integration={it} />
                    <IntegrationRequirements integration={it} />
                    {it.secret ? (
                      <SecretField maskedValue={it.secret.maskedValue} lastRotatedAt={it.secret.lastRotatedAt} onRotate={() => rotate(it.id)} />
                    ) : null}
                    <div className="flex flex-wrap gap-2">
                      <Button size="sm" variant="secondary" className="h-7 text-xs" onClick={() => test(it.id)}>Verificar conexão</Button>
                      {!it.secret ? (
                        <Button size="sm" variant="ghost" className="h-7 text-xs" onClick={() => rotate(it.id)}>Ver instruções</Button>
                      ) : null}
                      {it.docsUrl && (
                        <Button size="sm" variant="ghost" className="h-7 text-xs" asChild>
                          <a href={it.docsUrl} target="_blank" rel="noreferrer"><ExternalLink className="mr-1 h-3 w-3" /> Docs</a>
                        </Button>
                      )}
                    </div>
                  </CardContent>
                </Card>
              );
            })}
          </div>
        </section>
      ))}
      <Dialog open={rotationGuide !== null} onOpenChange={(open) => { if (!open) setRotationGuide(null); }}>
        <DialogContent>
          <DialogHeader>
            <DialogTitle>Rotação segura: {rotationGuide?.scope}</DialogTitle>
            <DialogDescription>
              O DZ23 não cria nem exibe chaves de terceiros. Conclua cada etapa abaixo e só ateste depois de revogar a credencial antiga.
            </DialogDescription>
          </DialogHeader>
          {rotationGuide ? (
            <div className="space-y-3 text-sm">
              <div className="rounded-md border p-3"><strong>1. Criar e trocar no provedor</strong><p className="mt-1 text-muted-foreground">{rotationGuide.rotateIn}</p></div>
              <div className="rounded-md border p-3"><strong>2. Reiniciar com segurança</strong><p className="mt-1 text-muted-foreground">{rotationGuide.restart}</p></div>
              <div className="rounded-md border p-3"><strong>3. Validar antes de revogar</strong><p className="mt-1 text-muted-foreground">{rotationGuide.validation}</p></div>
              <div className="rounded-md border p-3">
                <strong>Credenciais deste grupo</strong>
                <div className="mt-2 flex flex-wrap gap-1">
                  {rotationGuide.env.map((entry) => <Badge key={entry.key} variant="outline">{entry.key}: {entry.present ? "presente" : "ausente"}</Badge>)}
                </div>
              </div>
            </div>
          ) : null}
          <DialogFooter>
            <Button type="button" onClick={() => setRotationGuide(null)}>Entendi</Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>
    </div>
  );
}

function SecretRotationStatus() {
  const q = useAdmin(["security", "secret-rotation"], () => repo.getSecretRotationPlan());
  const [attestingScope, setAttestingScope] = useState<string | null>(null);
  const [submitting, setSubmitting] = useState(false);
  const [form, setForm] = useState<RotationAttestationForm>(() => emptyRotationAttestationForm());
  if (q.isLoading) return <Loading />;
  if (q.isError || !q.data) return <ErrorBox message="Falha ao carregar o controle de rotação de credenciais." />;
  const plan = q.data;
  const attestations = new Map((plan.attestations ?? []).map((entry) => [entry.scope, entry]));
  const closeModal = () => {
    if (submitting) return;
    setAttestingScope(null);
    setForm(emptyRotationAttestationForm());
  };
  const submitAttestation = async () => {
    if (!attestingScope) return;
    const input = parseRotationAttestationForm(form);
    if (!input.ok) {
      toast.error(input.message);
      return;
    }
    setSubmitting(true);
    try {
      await repo.attestSecretRotation(attestingScope, input.value);
      toast.success("Atestação registrada no ledger de segurança.", {
        description: "O registro comprova evidências; ele não rotaciona nem revoga credenciais no provedor.",
      });
      setSubmitting(false);
      setAttestingScope(null);
      setForm(emptyRotationAttestationForm());
      await q.refetch();
    } catch {
      toast.error("Não foi possível registrar a atestação.");
    } finally {
      setSubmitting(false);
    }
  };
  return (
    <>
      <Card>
        <CardHeader>
          <CardTitle className="text-base">Rotação e verificação de credenciais</CardTitle>
          <CardDescription>Ledger sanitizado do servidor. Nenhum segredo ou fingerprint é enviado ao navegador.</CardDescription>
        </CardHeader>
        <CardContent className="space-y-3">
          <Alert variant={plan.rotationGateOk ? "default" : "destructive"}>
            <KeyRound className="h-4 w-4" />
            <AlertTitle>{plan.rotationGateOk ? "Rotações atestadas" : `${plan.summary.missingAttestationScopes} grupos aguardam rotação comprovada`}</AlertTitle>
            <AlertDescription>
              {plan.summary.requiredMissingEnvKeys > 0
                ? `${plan.summary.requiredMissingEnvKeys} credenciais obrigatórias do runtime estão ausentes.`
                : "Todas as credenciais obrigatórias do runtime estão presentes; falta concluir e atestar as rotações indicadas."}
            </AlertDescription>
          </Alert>
          <Alert>
            <AlertTriangle className="h-4 w-4" />
            <AlertTitle>A atestação não rotaciona a credencial</AlertTitle>
            <AlertDescription>Primeiro crie a nova credencial no provedor, atualize o runtime, valide o serviço e revogue o valor anterior. Este painel registra somente as evidências desse processo.</AlertDescription>
          </Alert>
          {!plan.providerVerification.receiptValidationConfigured ? (
            <Alert variant="destructive">
              <AlertTriangle className="h-4 w-4" />
              <AlertTitle>Verificador automático indisponível</AlertTitle>
              <AlertDescription>
                O servidor ainda não possui a chave pública necessária para validar recibos assinados pelo verificador isolado. Atestações manuais permanecem documentais e não liberam o gate de produção.
              </AlertDescription>
            </Alert>
          ) : (
            <Alert>
              <KeyRound className="h-4 w-4" />
              <AlertTitle>Validação criptográfica habilitada</AlertTitle>
              <AlertDescription>{plan.providerVerification.verifiedScopes} grupo(s) verificado(s) no provedor e {plan.providerVerification.operatorAttestedScopes} aguardando verificação automática.</AlertDescription>
            </Alert>
          )}
          <div className="grid gap-2 md:grid-cols-2">
            {plan.scopes.map((scope) => {
              const attestation = attestations.get(scope.scope);
              return (
                <div key={scope.scope} className="rounded-md border p-3 text-sm">
                  <div className="flex items-center justify-between gap-2">
                    <span className="font-medium">{scope.scope}</span>
                    <RotationStatusBadge status={attestation?.status ?? "missing"} />
                  </div>
                  <p className="mt-2 text-xs text-muted-foreground"><strong>Rotacionar em:</strong> {scope.rotateIn}</p>
                  <p className="mt-1 text-xs text-muted-foreground"><strong>Reiniciar:</strong> {scope.restart}</p>
                  <p className="mt-1 text-xs text-muted-foreground"><strong>Validar:</strong> {scope.validation}</p>
                  {attestation ? <RotationAttestationSummary status={attestation} /> : null}
                  <div className="mt-2 flex flex-wrap gap-1">
                    {scope.env.map((entry) => <Badge key={entry.key} variant="outline">{entry.key}: {entry.present ? "presente" : "ausente"}</Badge>)}
                  </div>
                  <Button type="button" size="sm" variant="outline" className="mt-3" onClick={() => {
                    setAttestingScope(scope.scope);
                    setForm(emptyRotationAttestationForm());
                  }}>Registrar atestação</Button>
                </div>
              );
            })}
          </div>
        </CardContent>
      </Card>
      <Dialog open={attestingScope !== null} onOpenChange={(open) => { if (!open) closeModal(); }}>
        <DialogContent className="max-h-[90vh] max-w-2xl overflow-y-auto">
          <DialogHeader>
            <DialogTitle>Atestar rotação: {attestingScope}</DialogTitle>
            <DialogDescription>Registre referências e hashes SHA-256 das evidências. Não cole chaves, tokens, valores secretos ou fingerprints.</DialogDescription>
          </DialogHeader>
          <Alert variant="destructive">
            <AlertTriangle className="h-4 w-4" />
            <AlertTitle>Confirmação documental</AlertTitle>
            <AlertDescription>Esta ação não acessa o provedor, não cria uma nova chave e não revoga a anterior.</AlertDescription>
          </Alert>
          <div className="grid gap-4 sm:grid-cols-2">
            <RotationInput label="Rotacionada em" type="datetime-local" value={form.rotatedAt} onChange={(value) => setForm((current) => ({ ...current, rotatedAt: value }))} />
            <RotationInput label="Evidência válida até" type="datetime-local" value={form.expiresAt} onChange={(value) => setForm((current) => ({ ...current, expiresAt: value }))} />
            <RotationInput label="Referência da troca" value={form.evidenceRef} onChange={(value) => setForm((current) => ({ ...current, evidenceRef: value }))} />
            <RotationInput label="SHA-256 da evidência da troca" value={form.evidenceSha256} onChange={(value) => setForm((current) => ({ ...current, evidenceSha256: value }))} />
            <RotationInput label="Referência da revogação" value={form.revocationEvidenceRef} onChange={(value) => setForm((current) => ({ ...current, revocationEvidenceRef: value }))} />
            <RotationInput label="SHA-256 da evidência da revogação" value={form.revocationEvidenceSha256} onChange={(value) => setForm((current) => ({ ...current, revocationEvidenceSha256: value }))} />
            <div className="rounded-md border p-3 text-sm sm:col-span-2"><strong>Estado inicial:</strong> atestada pelo operador. O estado “verificada no provedor” só pode ser concedido por uma verificação automática do servidor.</div>
            <RotationInput label="Referência da validação" value={form.validationEvidenceRef} onChange={(value) => setForm((current) => ({ ...current, validationEvidenceRef: value }))} />
            <RotationInput label="SHA-256 da evidência da validação" value={form.validationEvidenceSha256} onChange={(value) => setForm((current) => ({ ...current, validationEvidenceSha256: value }))} />
          </div>
          <DialogFooter>
            <Button type="button" variant="outline" disabled={submitting} onClick={closeModal}>Cancelar</Button>
            <Button type="button" disabled={submitting} onClick={() => void submitAttestation()}>{submitting ? "Registrando..." : "Registrar evidências"}</Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>
    </>
  );
}

function RotationInput({ label, value, onChange, type = "text" }: { label: string; value: string; onChange: (value: string) => void; type?: string }) {
  const id = `rotation-${label.toLowerCase().replace(/[^a-z0-9]+/gu, "-")}`;
  return <div className="space-y-2"><Label htmlFor={id}>{label}</Label><Input id={id} type={type} value={value} autoComplete="off" onChange={(event) => onChange(event.target.value)} /></div>;
}

function RotationStatusBadge({ status }: { status: PlatformSecretRotationStatus["status"] }) {
  const labels: Record<PlatformSecretRotationStatus["status"], string> = { missing: "Sem atestação", expired: "Expirada", version_changed: "Versão alterada", operator_attested: "Atestada pelo operador", provider_verified: "Verificada no provedor", valid: "Válida" };
  return <Badge variant={status === "valid" || status === "provider_verified" ? "secondary" : status === "operator_attested" ? "outline" : "destructive"}>{labels[status]}</Badge>;
}

function RotationAttestationSummary({ status }: { status: PlatformSecretRotationStatus }) {
  const companyZone = useCompanyZone();
  return <div className="mt-2 space-y-1 rounded-md bg-muted/50 p-2 text-xs text-muted-foreground">
    <p>Rotacionada: {formatOptionalDate(status.rotatedAt, companyZone)} · Atestada: {formatOptionalDate(status.attestedAt, companyZone)} · Validade: {formatOptionalDate(status.expiresAt, companyZone)}</p>
    <p>Validação: {status.status === "provider_verified" ? "verificada no provedor" : status.status === "operator_attested" ? "atestada pelo operador" : "—"} · Ator: {status.actorId ?? "—"}</p>
    <p className="break-all">Evidência: {status.evidenceRef ?? "—"}</p>
    <p className="break-all">Revogação: {status.revocationEvidenceRef ?? "—"}</p>
    <p className="break-all">Evidência da validação: {status.validationEvidenceRef ?? "—"}</p>
  </div>;
}

function formatOptionalDate(value: string | null, zone: InstantZone): string { return formatInstant(value, zone, "completo"); }

function EvolutionInventory() {
  const q = useAdmin(["integrations", "evolution", "instances"], () => repo.listEvolutionInstances());
  if (q.isLoading) return <Loading />;
  if (q.isError) return <ErrorBox message="Falha ao carregar o inventário administrativo da Evolution." />;
  const instances = q.data ?? [];
  return (
    <Card>
      <CardHeader>
        <CardTitle className="text-base">Instâncias Evolution</CardTitle>
        <CardDescription>Inventário somente leitura. Instâncias sem vínculo nunca são alteradas automaticamente.</CardDescription>
      </CardHeader>
      <CardContent className="space-y-3">
        {instances.length === 0 ? <Empty title="Nenhuma instância encontrada" /> : instances.map((instance: PlatformEvolutionInstance) => (
          <div key={instance.instanceName} className="flex flex-wrap items-center justify-between gap-3 rounded-md border p-3 text-sm">
            <div className="min-w-0">
              <div className="break-all font-mono text-xs">{instance.instanceName}</div>
              <div className="text-xs text-muted-foreground">
                {instance.tenantId && instance.companyId ? `Tenant ${instance.tenantId} · Empresa ${instance.companyId}` : "Sem tenant e empresa vinculados"}
              </div>
            </div>
            <div className="flex items-center gap-2">
              <Badge variant={instance.ownership === "unclaimed" ? "destructive" : "secondary"}>
                {instance.ownership === "unclaimed" ? "Não reivindicada" : "Vinculada"}
              </Badge>
              <Badge variant="outline">{instance.providerState}</Badge>
            </div>
          </div>
        ))}
      </CardContent>
    </Card>
  );
}

export function IntegrationsPage() {
  usePageTitle("Admin Master - Integrações");
  return (
    <div className="space-y-4">
      <header>
        <h1 className="text-2xl font-semibold flex items-center gap-2"><Puzzle className="h-5 w-5" /> Integrações</h1>
        <p className="text-sm text-muted-foreground">Providers conectados ao DZ23, agrupados por função operacional.</p>
      </header>
      <IntegrationsBase />
      <SecretRotationStatus />
      <EvolutionInventory />
    </div>
  );
}

export function ApiKeysPage() {
  usePageTitle("Admin Master - API Keys");
  return (
    <div className="space-y-4">
      <header>
        <h1 className="text-2xl font-semibold flex items-center gap-2"><KeyRound className="h-5 w-5" /> API Keys</h1>
        <p className="text-sm text-muted-foreground">Credenciais operacionais das integrações — valores nunca expostos aqui.</p>
      </header>
      <Alert>
        <KeyRound className="h-4 w-4" />
        <AlertTitle>Dois tipos de chave, dois lugares diferentes</AlertTitle>
        <AlertDescription>
          Esta tela audita credenciais de providers como Stripe, Meta, Evolution, IA, storage e e-mail.
          Chaves geradas para clientes ou sistemas externos ficam em Developers › API Keys.
          <div className="mt-3">
            <Button asChild size="sm" variant="outline">
              <a href="/developers?tab=keys">Abrir API Keys de tenant</a>
            </Button>
          </div>
        </AlertDescription>
      </Alert>
      <IntegrationsBase />
      <SecretRotationStatus />
    </div>
  );
}

export function WebhooksPage() {
  const companyZone = useCompanyZone();
  usePageTitle("Admin Master - Webhooks");
  const q = useAdmin(["webhooks"], () => repo.listWebhooks());
  if (q.isLoading) return <Loading />;
  if (q.isError) return <ErrorBox message="Falha ao carregar webhooks." />;
  const list = q.data ?? [];
  const retry = async (id: string) => {
    const r = await repo.retryWebhook(id) as { ok?: boolean; retried?: boolean; reason?: string };
    if (r.ok || r.retried) {
      toast.success("Reenviado.");
    } else if (r.reason) {
      toast.message("Replay manual necessário.", { description: r.reason });
    } else {
      toast.error("Falha ao reenviar.");
    }
  };
  return (
    <div className="space-y-4">
      <h1 className="text-2xl font-semibold flex items-center gap-2"><Webhook className="h-5 w-5" /> Webhooks</h1>
      <Alert>
        <Webhook className="h-4 w-4" />
        <AlertTitle>Webhooks operacionais e webhooks de tenant</AlertTitle>
        <AlertDescription>
          Esta tela monitora webhooks de plataforma e providers. Endpoints criados por tenants ou sistemas externos
          ficam no painel API & Desenvolvedores.
          <div className="mt-3">
            <Button asChild size="sm" variant="outline">
              <a href="/developers?tab=webhooks">Abrir Webhooks de tenant</a>
            </Button>
          </div>
        </AlertDescription>
      </Alert>
      {list.length === 0 ? <Empty title="Sem webhooks" /> : (
        <Card><CardContent className="p-0">
          <div className="overflow-x-auto"><table className="w-full text-sm">
            <thead className="text-xs text-muted-foreground"><tr className="border-b">
              <th className="py-2 pl-3 text-left">Provider</th><th>Endpoint</th><th>Env</th><th>Status</th><th>Assinatura</th><th>Sucesso</th><th>Último evento</th><th>Falhas</th><th></th>
            </tr></thead>
            <tbody>{list.map((w) => (
              <tr key={w.id} className="border-b">
                <td className="py-2 pl-3">{w.provider}</td>
                <td className="text-center"><code className="text-xs">{w.endpoint}</code></td>
                <td className="text-center"><EnvironmentBadge env={w.env} /></td>
                <td className="text-center"><StatusBadge status={w.status} /></td>
                <td className="text-center">{w.signatureVerified == null ? "—" : w.signatureVerified ? "OK" : "Falhou"}</td>
                <td className="text-center">{w.successRate == null ? "—" : `${Math.round(w.successRate * 100)}%`}</td>
                <td className="text-center">{w.lastEventAt ? formatInstant(w.lastEventAt, companyZone, "completo") : "—"}</td>
                <td className="text-center">{w.recentFailures ?? "—"}</td>
                <td className="pr-3 text-right"><Button size="sm" variant="ghost" className="h-7 text-xs" onClick={() => retry(w.id)}><RefreshCw className="mr-1 h-3 w-3" />Retry</Button></td>
              </tr>
            ))}</tbody>
          </table></div>
        </CardContent></Card>
      )}
    </div>
  );
}

export function ServicesPage() {
  const companyZone = useCompanyZone();
  usePageTitle("Admin Master - Serviços");
  const q = useAdmin(["services"], () => repo.listServices());
  if (q.isLoading) return <Loading />;
  if (q.isError) return <ErrorBox message="Falha ao carregar serviços internos." />;
  const list = q.data ?? [];
  return (
    <div className="space-y-4">
      <h1 className="text-2xl font-semibold flex items-center gap-2"><Network className="h-5 w-5" /> Serviços internos</h1>
      {list.length === 0 ? <Empty title="Sem serviços monitorados" /> : (
        <Card><CardContent className="p-0">
          <div className="overflow-x-auto"><table className="w-full text-sm">
            <thead className="text-xs text-muted-foreground"><tr className="border-b">
              <th className="py-2 pl-3 text-left">Serviço</th><th>Status</th><th>Latência</th><th>Última checagem</th><th>Versão</th><th></th>
            </tr></thead>
            <tbody>{list.map((s) => (
              <tr key={s.id} className="border-b">
                <td className="py-2 pl-3">{s.name} <span className="text-xs text-muted-foreground">({s.category})</span></td>
                <td className="text-center"><StatusBadge status={s.status} /></td>
                <td className="text-center">{s.latencyMs == null ? "—" : `${s.latencyMs}ms`}</td>
                <td className="text-center">{formatInstant(s.lastCheckedAt, companyZone, "completo")}</td>
                <td className="text-center">{s.version ?? "—"}</td>
                <td className="pr-3 text-right">
                  {s.externalPanelUrl && (
                    <Button size="sm" variant="ghost" className="h-7 text-xs" asChild>
                      <a href={s.externalPanelUrl} target="_blank" rel="noreferrer"><ExternalLink className="mr-1 h-3 w-3" />Painel</a>
                    </Button>
                  )}
                </td>
              </tr>
            ))}</tbody>
          </table></div>
        </CardContent></Card>
      )}
    </div>
  );
}

export function AuditPage() {
  const companyZone = useCompanyZone();
  usePageTitle("Admin Master - Auditoria");
  const q = useAdmin(["audit"], () => repo.listAudit());
  const [term, setTerm] = useState("");
  if (q.isLoading) return <Loading />;
  if (q.isError) return <ErrorBox message="Falha ao carregar auditoria." />;
  const list = (q.data ?? []).filter((e) => JSON.stringify(e).toLowerCase().includes(term.toLowerCase()));
  return (
    <div className="space-y-4">
      <header className="flex flex-wrap items-center justify-between gap-2">
        <h1 className="text-2xl font-semibold flex items-center gap-2"><ScrollText className="h-5 w-5" />Auditoria</h1>
        <Input value={term} onChange={(e) => setTerm(e.target.value)} placeholder="Filtrar" className="w-full sm:w-56" />
      </header>
      {list.length === 0 ? <Empty title="Sem eventos de auditoria" /> : (
        <Card><CardContent className="p-0">
          <div className="overflow-x-auto"><table className="w-full text-xs">
            <thead className="text-muted-foreground"><tr className="border-b">
              <th className="py-2 pl-3 text-left">Quando</th><th>Usuário</th><th>Tenant</th><th>Ação</th><th>Módulo</th><th>IP</th><th>RequestId</th><th>Status</th>
            </tr></thead>
            <tbody>{list.map((e) => (
              <tr key={e.id} className="border-b">
                <td className="py-1 pl-3">{formatInstant(e.at, companyZone, "completo")}</td>
                <td className="text-center">{e.actor.name}</td>
                <td className="text-center">{e.tenantId ?? "—"}</td>
                <td className="text-center">{e.action}</td>
                <td className="text-center">{e.module}</td>
                <td className="text-center">{e.ip}</td>
                <td className="text-center font-mono">{e.requestId}</td>
                <td className="text-center"><StatusBadge status={e.status} /></td>
              </tr>
            ))}</tbody>
          </table></div>
        </CardContent></Card>
      )}
    </div>
  );
}

export function LogsPage() {
  const companyZone = useCompanyZone();
  usePageTitle("Admin Master - Logs");
  const q = useAdmin(["logs"], () => repo.listLogs());
  const [level, setLevel] = useState<string>("");
  const [term, setTerm] = useState("");
  if (q.isLoading) return <Loading />;
  if (q.isError) return <ErrorBox message="Falha ao carregar logs." />;
  const list = (q.data ?? [])
    .filter((l) => !level || l.level === level)
    .filter((l) => l.message.toLowerCase().includes(term.toLowerCase()));
  return (
    <div className="space-y-4">
      <header className="flex flex-wrap items-center justify-between gap-2">
        <h1 className="text-2xl font-semibold flex items-center gap-2"><FileWarning className="h-5 w-5" />Logs</h1>
        <div className="flex gap-2">
          <select aria-label="Filtrar por nível do registro" value={level} onChange={(e) => setLevel(e.target.value)} className="h-9 rounded-md border px-2 text-xs">
            <option value="">Todos</option><option value="info">info</option><option value="warn">warn</option><option value="error">error</option>
          </select>
          <Input value={term} onChange={(e) => setTerm(e.target.value)} placeholder="Buscar" className="w-full sm:w-56" />
        </div>
      </header>
      {list.length === 0 ? <Empty title="Sem logs" /> : (
        <Card><CardContent className="p-3">
          <ul className="space-y-1 font-mono text-xs">
            {list.map((l) => (
              <li key={l.id} className="flex gap-3 border-b py-1.5">
                <span className="text-muted-foreground">{formatInstant(l.at, companyZone, "hora-segundos")}</span>
                <Badge variant={l.level === "error" ? "destructive" : l.level === "warn" ? "secondary" : "outline"} className="h-5">{l.level}</Badge>
                <span className="text-muted-foreground">{l.service}</span>
                <span>{l.message}</span>
                {l.requestId && <span className="ml-auto text-muted-foreground">{l.requestId}</span>}
              </li>
            ))}
          </ul>
        </CardContent></Card>
      )}
    </div>
  );
}

export function HealthPage() {
  const companyZone = useCompanyZone();
  usePageTitle("Admin Master - Saúde");
  const services = useAdmin(["services-health"], () => repo.listServices());
  const system = useAdmin(["system-health"], () => repo.getSystemHealth());
  if (services.isLoading || system.isLoading) return <Loading />;
  if (services.isError || system.isError || !services.data || !system.data) return <ErrorBox message="Falha ao carregar saúde do sistema." />;
  const online = services.data.filter((s) => s.status === "online").length;
  const total = services.data.length;
  const health = system.data;
  return (
    <div className="space-y-4">
      <h1 className="text-2xl font-semibold flex items-center gap-2"><Activity className="h-5 w-5" />Saúde do sistema</h1>
      <StatGrid items={[
        { label: "Serviços online", value: `${online}/${total}`, icon: ShieldCheck, tone: online === total ? "success" : "warning" },
        { label: "CPU do sistema", value: `${health.cpu.loadPercent}%`, icon: Gauge },
        { label: "Memória", value: `${health.memory.usedPercent}%`, icon: Database },
        { label: "Disco", value: health.disk.status === "available" ? `${health.disk.usedPercent}%` : "Indisponível", icon: Database, tone: health.disk.status === "available" ? undefined : "warning" },
      ]} />
      <Card>
        <CardHeader><CardTitle className="text-base">Coleta do runtime</CardTitle></CardHeader>
        <CardContent className="grid gap-3 text-sm md:grid-cols-2 lg:grid-cols-4">
          <div><span className="text-muted-foreground">Uptime do host</span><p className="font-medium">{formatDuration(health.uptimeSeconds)}</p></div>
          <div><span className="text-muted-foreground">Processo API</span><p className="font-medium">{formatBytes(health.process.residentMemoryBytes)} RSS · {health.process.cpuPercent}% CPU</p></div>
          <div><span className="text-muted-foreground">Memória usada</span><p className="font-medium">{formatBytes(health.memory.usedBytes)} / {formatBytes(health.memory.totalBytes)}</p></div>
          <div><span className="text-muted-foreground">Coletado em</span><p className="font-medium">{formatInstant(health.collectedAt, companyZone, "completo")}</p></div>
        </CardContent>
      </Card>
      {health.email?.status === "error" && (
        <Alert variant="destructive">
          <AlertTriangle className="h-4 w-4" />
          <AlertTitle>A API não consegue mandar e-mail</AlertTitle>
          <AlertDescription>
            A verificação em duas etapas já é exigida, e quem precisa comprovar o e-mail não recebe o link. Confira no processo da API {health.email.reasonCode === "EMAIL_SENDER_NOT_ALLOWED"
              ? "o remetente (SMTP_FROM) e o domínio dele (EMAIL_SENDER_DOMAIN)" : "a chave do provedor (RESEND_API_KEY)"}: ela e o processo que entrega os e-mails precisam da mesma configuração.
          </AlertDescription>
        </Alert>
      )}
      {health.containers.status === "unavailable" && (
        <Alert><AlertTriangle className="h-4 w-4" /><AlertTitle>Métricas de containers indisponíveis</AlertTitle><AlertDescription>{health.containers.reason}</AlertDescription></Alert>
      )}
      <Card>
        <CardHeader>
          <CardTitle className="text-base">Conectividade externa dos providers</CardTitle>
          <CardDescription>Teste TLS do backend até os domínios oficiais, sem enviar credenciais.</CardDescription>
        </CardHeader>
        <CardContent className="space-y-3">
          {health.providerEgress.probes.length === 0 ? (
            <Alert><AlertTriangle className="h-4 w-4" /><AlertTitle>Diagnóstico indisponível</AlertTitle><AlertDescription>A coleta de egress não foi executada neste ambiente.</AlertDescription></Alert>
          ) : (
            <div className="divide-y rounded-md border">
              {health.providerEgress.probes.map((probe) => (
                <div key={probe.hostname} className="flex flex-wrap items-center justify-between gap-2 px-3 py-2 text-sm">
                  <div>
                    <p className="font-medium">{probe.providerIds.join(", ")}</p>
                    <p className="text-xs text-muted-foreground">{probe.hostname}:443</p>
                  </div>
                  <Badge variant={probe.status === "reachable" ? "secondary" : "destructive"}>
                    {providerEgressLabel(probe.status)} · {probe.latencyMs} ms
                  </Badge>
                </div>
              ))}
            </div>
          )}
        </CardContent>
      </Card>
    </div>
  );
}

function providerEgressLabel(status: PlatformSystemHealth["providerEgress"]["probes"][number]["status"]): string {
  if (status === "reachable") return "Alcançável";
  if (status === "dns_error") return "Falha DNS";
  if (status === "timeout") return "Timeout";
  if (status === "tls_error") return "Falha TLS";
  return "Falha de rede";
}

function formatBytes(value: number): string {
  if (value < 1024) return `${value} B`;
  const units = ["KB", "MB", "GB", "TB"];
  let size = value;
  let unit = -1;
  do { size /= 1024; unit += 1; } while (size >= 1024 && unit < units.length - 1);
  return `${size.toFixed(1)} ${units[unit]}`;
}

function formatDuration(seconds: number): string {
  const days = Math.floor(seconds / 86_400);
  const hours = Math.floor((seconds % 86_400) / 3_600);
  return days > 0 ? `${days}d ${hours}h` : `${hours}h ${Math.floor((seconds % 3_600) / 60)}m`;
}

export function SofiaPage() {
  usePageTitle("Admin Master - Sofia");
  const q = useAdmin(["tenants-sofia"], () => repo.listTenants());
  if (q.isLoading) return <Loading />;
  if (q.isError) return <ErrorBox message="Falha ao carregar uso da Sofia." />;
  const list = q.data ?? [];
  return (
    <div className="space-y-4">
      <h1 className="text-2xl font-semibold flex items-center gap-2"><Bot className="h-5 w-5" />Sofia — uso por organização</h1>
      {list.length === 0 ? <Empty title="Sem uso registrado" /> : (
        <Card><CardContent className="p-0"><div className="overflow-x-auto"><table className="w-full text-sm">
          <thead className="text-xs text-muted-foreground"><tr className="border-b"><th className="py-2 pl-3 text-left">Organização</th><th>Tokens</th><th>Automações</th><th>Arquivos (MB)</th></tr></thead>
          <tbody>{list.map((t) => (
            <tr key={t.id} className="border-b"><td className="py-2 pl-3">{t.name}</td><td className="text-center">{t.usage.sofiaTokens.toLocaleString("pt-BR")}</td><td className="text-center">{t.usage.automationsRun}</td><td className="text-center">{t.usage.storageMb}</td></tr>
          ))}</tbody>
        </table></div></CardContent></Card>
      )}
    </div>
  );
}

export function StoragePage() {
  usePageTitle("Admin Master - Arquivos");
  const q = useAdmin(["tenants-storage"], () => repo.listTenants());
  if (q.isLoading) return <Loading />;
  if (q.isError || !q.data) return <ErrorBox message="Falha ao carregar o uso de arquivos." />;
  const total = q.data.reduce((a, t) => a + t.usage.storageMb, 0);
  return (
    <div className="space-y-4">
      <h1 className="text-2xl font-semibold flex items-center gap-2"><Database className="h-5 w-5" />Uso de arquivos</h1>
      <StatGrid items={[
        { label: "Total (MB)", value: total.toLocaleString("pt-BR"), icon: Database },
        { label: "Organizações monitoradas", value: q.data.length, icon: Boxes },
      ]} />
    </div>
  );
}

export function AiMemoryPage() {
  const companyZone = useCompanyZone();
  usePageTitle("Admin Master - Memória da IA");
  const q = useAdmin(["ai-memory"], () => repo.getAiMemoryStatus());
  if (q.isLoading) return <Loading />;
  if (q.isError || !q.data) return <ErrorBox message="Falha ao carregar a memória da IA." />;
  const data = q.data;
  const memoryOnline = data.health.memory.status === "connected";
  const auditOnline = data.health.audit.status === "connected";
  return (
    <div className="space-y-4">
      <h1 className="text-2xl font-semibold flex items-center gap-2"><Layers3 className="h-5 w-5" />Memória da IA</h1>
      <p className="text-sm text-muted-foreground">Saúde e auditoria da memória vetorial. O painel mostra somente metadados operacionais; conteúdos, consultas e credenciais nunca são exibidos.</p>
      <Alert variant={memoryOnline && auditOnline ? "default" : "destructive"}>
        {memoryOnline && auditOnline ? <ShieldCheck className="h-4 w-4" /> : <AlertTriangle className="h-4 w-4" />}
        <AlertTitle>{memoryOnline && auditOnline ? "Memória e auditoria operacionais" : "Memória da IA requer atenção"}</AlertTitle>
        <AlertDescription>Qdrant: {data.health.memory.status} · Auditoria: {data.health.audit.status}. Coletado em {formatInstant(data.collectedAt, companyZone, "completo")}.</AlertDescription>
      </Alert>
      <StatGrid items={[
        { label: "Documentos indexados", value: data.summary.indexedDocuments, icon: Database },
        { label: "Buscas concluídas", value: data.summary.completedSearches, icon: Network },
        { label: "Resultados retornados", value: data.summary.returnedResults, icon: Layers3 },
        { label: "Organizações", value: data.summary.uniqueTenants, icon: Building2 },
        { label: "Falhas", value: data.summary.failed, icon: AlertTriangle },
        { label: "Negados por política", value: data.summary.denied, icon: ShieldAlert },
      ]} />
      <div className="grid gap-4 lg:grid-cols-2 [&>*]:min-w-0">
        <Card><CardHeader><CardTitle>Uso por módulo</CardTitle><CardDescription>Eventos de indexação e busca, sem conteúdo armazenado.</CardDescription></CardHeader><CardContent className="p-0">{data.modules.length === 0 ? <div className="p-6"><Empty title="Nenhum evento registrado" /></div> : <div className="overflow-x-auto"><table className="w-full text-sm"><thead className="text-xs text-muted-foreground"><tr className="border-b"><th className="py-2 pl-4 text-left">Módulo</th><th>Eventos</th><th>Falhas</th><th>Último uso</th></tr></thead><tbody>{data.modules.map((item) => <tr key={item.module} className="border-b"><td className="py-2 pl-4 font-medium">{item.module}</td><td className="text-center">{item.events}</td><td className="text-center">{item.failed}</td><td className="text-center text-xs">{formatInstant(item.lastEventAt, companyZone, "completo")}</td></tr>)}</tbody></table></div>}</CardContent></Card>
        <Card><CardHeader><CardTitle>Atividade recente</CardTitle><CardDescription>Identificadores operacionais e resultado; sem texto memorizado.</CardDescription></CardHeader><CardContent className="space-y-2">{data.recentEvents.length === 0 ? <Empty title="Nenhuma atividade recente" /> : data.recentEvents.slice(0, 12).map((event) => <div key={event.id} className="flex items-center justify-between gap-3 rounded-md border p-3 text-sm"><div className="min-w-0"><p className="truncate font-medium">{event.action}</p><p className="truncate text-xs text-muted-foreground">{event.module} · organização {event.tenantId.slice(0, 8)}… · {formatInstant(event.occurredAt, companyZone, "completo")}</p></div><Badge variant={event.status === "success" ? "secondary" : "destructive"}>{event.status}</Badge></div>)}</CardContent></Card>
      </div>
    </div>
  );
}

export function AutomationPage() {
  const companyZone = useCompanyZone();
  usePageTitle("Admin Master - Automação");
  const q = useAdmin(["flags"], () => repo.listFeatureFlags());
  if (q.isLoading) return <Loading />;
  if (q.isError) return <ErrorBox message="Falha ao carregar feature flags e automação." />;
  const list = q.data ?? [];
  return (
    <div className="space-y-4">
      <h1 className="text-2xl font-semibold flex items-center gap-2"><Flag className="h-5 w-5" />Feature Flags / Automação</h1>
      {list.length === 0 ? <Empty title="Sem flags configuradas" /> : (
        <Card><CardContent className="p-0"><div className="overflow-x-auto"><table className="w-full text-sm">
          <thead className="text-xs text-muted-foreground"><tr className="border-b"><th className="py-2 pl-3 text-left">Flag</th><th>Tenant</th><th>Ativa</th><th>Origem</th><th>Expira</th><th>Alterada em</th></tr></thead>
          <tbody>{list.map((f) => (
            <tr key={`${f.key}-${f.tenantId}`} className="border-b">
              <td className="py-2 pl-3 font-mono text-xs">{f.key}</td>
              <td className="text-center">{f.tenantId}</td>
              <td className="text-center"><StatusBadge status={f.enabled ? "active" : "off"} /></td>
              <td className="text-center"><Badge variant="outline">{f.source}</Badge></td>
              <td className="text-center">{f.expiresAt ? formatInstant(f.expiresAt, companyZone, "data") : "—"}</td>
              <td className="text-center">{formatInstant(f.lastChangedAt, companyZone, "completo")}</td>
            </tr>
          ))}</tbody>
        </table></div></CardContent></Card>
      )}
    </div>
  );
}

export function SecurityPage() {
  const companyZone = useCompanyZone();
  usePageTitle("Admin Master - Segurança");
  const q = useAdmin(["security"], () => repo.listSecurityAlerts());
  if (q.isLoading) return <Loading />;
  if (q.isError) return <ErrorBox message="Falha ao carregar alertas de segurança." />;
  const list = q.data ?? [];
  return (
    <div className="space-y-4">
      <h1 className="text-2xl font-semibold flex items-center gap-2"><ShieldAlert className="h-5 w-5" />Segurança</h1>
      {list.length === 0 ? <Empty title="Sem alertas" /> : (
        <div className="space-y-2">
          {list.map((a) => (
            <Card key={a.id}><CardContent className="flex items-center justify-between p-3 text-sm">
              <div className="flex items-center gap-2">
                <ShieldAlert className={a.severity === "critical" ? "h-4 w-4 text-destructive" : a.severity === "warning" ? "h-4 w-4 text-amber-600" : "h-4 w-4 text-muted-foreground"} />
                <div>
                  <div className="font-medium">{a.message}</div>
                  <div className="text-xs text-muted-foreground">{a.type} · {formatInstant(a.at, companyZone, "completo")} {a.ip ? `· ${a.ip}` : ""}</div>
                </div>
              </div>
              <StatusBadge status={a.severity} />
            </CardContent></Card>
          ))}
        </div>
      )}
    </div>
  );
}

export function SettingsPage() {
  usePageTitle("Admin Master - Configurações");
  const q = useAdmin(["settings"], () => repo.getSettings());
  if (q.isLoading) return <Loading />;
  if (q.isError || !q.data) return <ErrorBox message="Falha ao carregar configurações da plataforma." />;
  const s = q.data;
  return (
    <div className="space-y-4">
      <h1 className="text-2xl font-semibold flex items-center gap-2"><Cog className="h-5 w-5" />Configurações da plataforma</h1>
      <div className="grid grid-cols-1 gap-3 md:grid-cols-2">
        <Card><CardHeader><CardTitle className="text-sm">Domínios</CardTitle></CardHeader><CardContent className="text-sm">{s.domains.join(", ") || "—"}</CardContent></Card>
        <Card><CardHeader><CardTitle className="text-sm">WhatsApp oficial</CardTitle></CardHeader><CardContent className="text-sm">{s.officialWhatsapp || "—"}</CardContent></Card>
        <Card><CardHeader><CardTitle className="text-sm">E-mails oficiais</CardTitle></CardHeader><CardContent className="text-sm">{s.officialEmails.join(", ") || "—"}</CardContent></Card>
        <Card><CardHeader><CardTitle className="text-sm">Versão do sistema</CardTitle></CardHeader><CardContent className="text-sm">{s.systemVersion}</CardContent></Card>
        <Card><CardHeader><CardTitle className="text-sm">PWA</CardTitle></CardHeader><CardContent><StatusBadge status={s.pwaStatus === "enabled" ? "active" : "off"} /></CardContent></Card>
        <Card><CardHeader><CardTitle className="text-sm">Web Push</CardTitle></CardHeader><CardContent><StatusBadge status={s.webPushStatus === "enabled" ? "active" : "off"} /></CardContent></Card>
      </div>
    </div>
  );
}
