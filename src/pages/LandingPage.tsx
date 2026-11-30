import React, { useEffect, useRef, useState } from "react";
import {
  ArrowRight,
  Facebook,
  Instagram,
  Check,
  MessageCircle,
  Shield,
  Users,
  MessageSquare,
  Calendar,
  Wallet,
  ShoppingCart,
  Package,
  Workflow,
  Sparkles,
  Store,
  MousePointerClick,
  Rocket,
  Search,
  Filter,
  Plus,
  Gauge,
  KanbanSquare,
  CalendarDays,
  ListChecks,
  ScanLine,
  Boxes,
  CreditCard,
  Receipt,
  FileSignature,
  Bot,
  BarChart3,
  Settings,
  Plug,
} from "lucide-react";
import { SofiaMascot } from "@/components/sofia/SofiaMascot";
import { SofiaSalesAssistant } from "@/components/marketing/SofiaSalesAssistant";
import { usePageTitle } from "@/hooks/usePageTitle";

type DemoView = {
  key: string;
  label: string;
  icon: typeof Users;
  url: string;
  title: string;
  meta: string;
  render: () => React.ReactElement;
};

function Card({ children, className = "" }: { children: React.ReactNode; className?: string }) {
  return (
    <div className={"rounded-lg border border-black/5 bg-white p-2.5 shadow-sm " + className}>
      {children}
    </div>
  );
}

function Bar({ w, c = "bg-dz23-blue" }: { w: string; c?: string }) {
  return <div className={"h-2 rounded-full " + c} style={{ width: w }} />;
}

const DEMO_VIEWS: DemoView[] = [
  {
    key: "funil",
    label: "Funil de vendas",
    icon: Workflow,
    url: "app.dz23.com.br/dashboard/vendas",
    title: "CRM Kanban",
    meta: "12 oportunidades · R$ 38.420",
    render: () => (
      <div className="grid grid-cols-2 gap-3 md:grid-cols-4">
        {[
          {
            name: "Novo contato",
            count: 4,
            color: "text-dz23-blue-deep",
            cards: [
              { n: "Carlos Lima", v: "R$ 359", p: "Média" },
              { n: "Ana Souza", v: "R$ 120", p: "Baixa" },
            ],
          },
          {
            name: "Em contato",
            count: 3,
            color: "text-bolten-ink/70",
            cards: [{ n: "Bruno Reis", v: "R$ 540", p: "Alta" }],
          },
          {
            name: "Apresentação",
            count: 2,
            color: "text-bolten-ink/70",
            cards: [{ n: "Henrique P.", v: "R$ 0", p: "Baixa" }],
          },
          {
            name: "Negociação",
            count: 3,
            color: "text-bolten-green-hover",
            cards: [{ n: "Renan Pinheiro", v: "R$ 89,90", p: "Média" }],
          },
        ].map((col) => (
          <div key={col.name} className="rounded-xl bg-bolten-bg/60 p-3">
            <div
              className={
                "mb-2 flex items-center justify-between text-xs font-semibold " + col.color
              }
            >
              <span>{col.name}</span>
              <span className="rounded bg-white px-1.5 py-0.5 text-[10px] text-bolten-ink/60">
                {col.count}
              </span>
            </div>
            <div className="space-y-2">
              {col.cards.map((c) => (
                <Card key={c.n}>
                  <div className="text-xs font-semibold text-bolten-ink">{c.n}</div>
                  <div className="mt-0.5 text-[10px] text-bolten-ink/70">Prioridade {c.p}</div>
                  <div className="mt-1.5 text-xs font-semibold text-bolten-green-hover">{c.v}</div>
                </Card>
              ))}
              <div className="rounded-lg border border-dashed border-black/10 py-2 text-center text-[10px] text-bolten-ink/70">
                + Adicionar
              </div>
            </div>
          </div>
        ))}
      </div>
    ),
  },
  {
    key: "whatsapp",
    label: "WhatsApp",
    icon: MessageSquare,
    url: "app.dz23.com.br/dashboard/mensagens",
    title: "Inbox",
    meta: "8 conversas abertas · 2 sem resposta",
    render: () => (
      <div className="grid grid-cols-1 gap-3 md:grid-cols-[260px_1fr]">
        <div className="space-y-2">
          {[
            { n: "Carlos Lima", m: "Bom dia! Tudo certo com o pedido?", t: "agora", unread: true },
            { n: "Ana Souza", m: "Quero saber dos planos", t: "5min" },
            { n: "Bruno Reis", m: "Pode me ligar mais tarde?", t: "12min", unread: true },
            { n: "Renan P.", m: "Obrigado! 👍", t: "1h" },
          ].map((c) => (
            <Card key={c.n} className={c.unread ? "border-dz23-blue/30" : ""}>
              <div className="flex items-center justify-between">
                <span className="text-xs font-semibold text-bolten-ink">{c.n}</span>
                <span className="text-[10px] text-bolten-ink/70">{c.t}</span>
              </div>
              <div className="mt-1 truncate text-[11px] text-bolten-ink/60">{c.m}</div>
              {c.unread && (
                <span className="mt-1 inline-block h-1.5 w-1.5 rounded-full bg-dz23-blue" />
              )}
            </Card>
          ))}
        </div>
        <Card className="space-y-2 bg-bolten-bg/40 p-4">
          <div className="text-[11px] font-semibold text-bolten-ink/70">Carlos Lima · agora</div>
          <div className="max-w-[75%] rounded-2xl rounded-tl-sm bg-white p-2.5 text-xs shadow-sm">
            Bom dia! Tudo certo com o pedido?
          </div>
          <div className="ml-auto max-w-[75%] rounded-2xl rounded-tr-sm bg-bolten-green p-2.5 text-xs text-white shadow-sm">
            Bom dia, Carlos! Já saiu para entrega 🚚
          </div>
          <div className="max-w-[75%] rounded-2xl rounded-tl-sm bg-white p-2.5 text-xs shadow-sm">
            Perfeito, obrigado!
          </div>
          <div className="mt-2 flex items-center gap-2 rounded-full border border-black/10 bg-white px-3 py-2 text-xs text-bolten-ink/70">
            Escreva uma mensagem...
          </div>
        </Card>
      </div>
    ),
  },
  {
    key: "agenda",
    label: "Agenda",
    icon: Calendar,
    url: "app.dz23.com.br/dashboard/agenda",
    title: "Agenda da semana",
    meta: "14 compromissos · 3 hoje",
    render: () => (
      <div className="grid grid-cols-5 gap-2 text-xs">
        {["Seg", "Ter", "Qua", "Qui", "Sex"].map((d, i) => (
          <div key={d} className="rounded-xl bg-bolten-bg/60 p-2">
            <div className="mb-2 flex items-center justify-between">
              <span className="font-semibold text-bolten-ink/70">{d}</span>
              <span className="text-[10px] text-bolten-ink/70">{10 + i}</span>
            </div>
            <div className="space-y-1.5">
              {(i === 2
                ? [
                    { t: "09:00", n: "Reunião comercial", c: "bg-dz23-blue/10 text-dz23-blue" },
                    { t: "14:00", n: "Demo cliente", c: "bg-bolten-green/15 text-bolten-green" },
                  ]
                : i === 0
                  ? [{ t: "10:30", n: "Onboarding", c: "bg-dz23-blue/10 text-dz23-blue" }]
                  : i === 4
                    ? [{ t: "16:00", n: "Pós-venda", c: "bg-bolten-green/15 text-bolten-green" }]
                    : []
              ).map((ev) => (
                <div key={ev.t} className={"rounded-md px-2 py-1 text-[10px] font-medium " + ev.c}>
                  <div>{ev.t}</div>
                  <div className="truncate">{ev.n}</div>
                </div>
              ))}
            </div>
          </div>
        ))}
      </div>
    ),
  },
  {
    key: "financeiro",
    label: "Financeiro",
    icon: Wallet,
    url: "app.dz23.com.br/dashboard/financeiro",
    title: "Resumo do mês",
    meta: "Outubro · Atualizado agora",
    render: () => (
      <div className="space-y-4">
        <div className="grid grid-cols-3 gap-3">
          {[
            { l: "Receitas", v: "R$ 42.380", c: "text-bolten-green" },
            { l: "Despesas", v: "R$ 18.120", c: "text-[#dc2626]" },
            { l: "Saldo", v: "R$ 24.260", c: "text-dz23-blue" },
          ].map((k) => (
            <Card key={k.l}>
              <div className="text-[10px] uppercase tracking-wider text-bolten-ink/70">{k.l}</div>
              <div className={"mt-1 text-lg font-semibold " + k.c}>{k.v}</div>
            </Card>
          ))}
        </div>
        <Card>
          <div className="mb-3 text-xs font-semibold text-bolten-ink/70">Últimos lançamentos</div>
          <div className="space-y-2 text-xs">
            {[
              { n: "Venda #1284 · Carlos Lima", v: "+ R$ 359,00", c: "text-bolten-green" },
              { n: "Aluguel", v: "- R$ 2.400,00", c: "text-[#dc2626]" },
              { n: "Venda #1285 · Ana Souza", v: "+ R$ 120,00", c: "text-bolten-green" },
              { n: "Energia elétrica", v: "- R$ 480,00", c: "text-[#dc2626]" },
            ].map((r) => (
              <div
                key={r.n}
                className="flex items-center justify-between border-b border-black/5 pb-2 last:border-0 last:pb-0"
              >
                <span className="text-bolten-ink/70">{r.n}</span>
                <span className={"font-semibold " + r.c}>{r.v}</span>
              </div>
            ))}
          </div>
        </Card>
      </div>
    ),
  },
  {
    key: "sofia",
    label: "Sofia IA",
    icon: Sparkles,
    url: "app.dz23.com.br/dashboard/sofia",
    title: "Sofia Chat",
    meta: "Insights em tempo real",
    render: () => (
      <div className="grid grid-cols-1 gap-3 md:grid-cols-2">
        <Card className="bg-gradient-to-br from-dz23-blue/5 to-transparent">
          <div className="flex items-center gap-2 text-xs font-semibold text-dz23-blue">
            <Sparkles className="h-3.5 w-3.5" /> Sofia sugere
          </div>
          <div className="mt-2 text-xs text-bolten-ink/75">
            Carlos Lima respondeu há 2 dias. Probabilidade alta de fechamento — envie uma proposta
            personalizada agora.
          </div>
          <div className="mt-3 inline-flex items-center gap-1 rounded-full bg-dz23-blue px-3 py-1 text-[11px] font-semibold text-white">
            Gerar proposta
          </div>
        </Card>
        <Card>
          <div className="text-xs font-semibold text-bolten-ink/70">Performance do funil</div>
          <div className="mt-3 space-y-2.5 text-[11px]">
            {[
              { l: "Taxa de conversão", w: "68%" },
              { l: "Tempo médio de fechamento", w: "42%", c: "bg-bolten-green" },
              { l: "Leads engajados", w: "84%" },
            ].map((m) => (
              <div key={m.l}>
                <div className="mb-1 flex justify-between text-bolten-ink/60">
                  <span>{m.l}</span>
                  <span className="font-semibold text-bolten-ink">{m.w}</span>
                </div>
                <div className="h-2 rounded-full bg-bolten-bg">
                  <Bar w={m.w} c={m.c} />
                </div>
              </div>
            ))}
          </div>
        </Card>
        <Card className="md:col-span-2">
          <div className="flex items-center gap-2 text-xs font-semibold text-bolten-ink/70">
            <Sparkles className="h-3.5 w-3.5 text-dz23-blue" /> 3 ações recomendadas para hoje
          </div>
          <ul className="mt-2 space-y-1 text-[11px] text-bolten-ink/70">
            <li>• Reativar 7 leads parados há mais de 5 dias</li>
            <li>• Enviar follow-up para 3 propostas em negociação</li>
            <li>• Confirmar 2 agendamentos de amanhã</li>
          </ul>
        </Card>
      </div>
    ),
  },
];

interface DemoMenuItem {
  label: string;
  icon: typeof Gauge;
  demoKey?: DemoView["key"];
  badge?: string;
}
interface DemoMenuGroup {
  label: string;
  items: DemoMenuItem[];
}

const DEMO_MENU: DemoMenuGroup[] = [
  {
    label: "Principal",
    items: [
      { label: "Início", icon: Gauge },
      { label: "Tarefas", icon: ListChecks },
      { label: "Inbox", icon: MessageSquare, demoKey: "whatsapp" },
    ],
  },
  {
    label: "Atendimento",
    items: [
      { label: "WhatsApp", icon: MessageCircle },
    ],
  },
  {
    label: "Operação",
    items: [
      { label: "Contatos / Clientes", icon: Users },
      { label: "CRM Kanban", icon: KanbanSquare, demoKey: "funil" },
      { label: "Catálogo", icon: Package },
      { label: "Agendamentos", icon: CalendarDays, demoKey: "agenda" },
      { label: "Estoque", icon: Boxes },
      { label: "PDV / Caixa", icon: ScanLine },
      { label: "Compras", icon: ShoppingCart },
      { label: "Financeiro", icon: CreditCard, demoKey: "financeiro" },
      { label: "Notas Fiscais", icon: Receipt },
      { label: "Documentos", icon: FileSignature },
      { label: "Contratos", icon: FileSignature },
    ],
  },
  {
    label: "Automação & IA",
    items: [
      { label: "Sofia Chat", icon: Sparkles, demoKey: "sofia" },
      { label: "Próxima melhor ação", icon: Sparkles, badge: "novo" },
      { label: "Aprovações da Sofia", icon: Shield, badge: "novo" },
      { label: "Assistente IA", icon: Bot, badge: "beta" },
      { label: "Fluxos e gatilhos", icon: Workflow },
      { label: "Relatórios / BI", icon: BarChart3 },
    ],
  },
  {
    label: "Sistema",
    items: [
      { label: "Integrador", icon: Plug },
      { label: "Configurações", icon: Settings },
    ],
  },
];

function ProductDemo() {
  const [idx, setIdx] = useState(0);
  const [paused, setPaused] = useState(false);

  useEffect(() => {
    if (paused) return;
    const t = setInterval(() => setIdx((i) => (i + 1) % DEMO_VIEWS.length), 4000);
    return () => clearInterval(t);
  }, [paused]);

  const view = DEMO_VIEWS[idx];

  return (
    <div
      className="w-full min-w-0 max-w-full overflow-hidden rounded-3xl border border-black/5 bg-white shadow-[0_40px_80px_-40px_rgba(15,17,21,0.35)]"
      onMouseEnter={() => setPaused(true)}
      onMouseLeave={() => setPaused(false)}
    >
      {/* Browser chrome */}
      <div className="flex items-center justify-between border-b border-black/5 bg-bolten-bg/70 px-5 py-3">
        <div className="flex items-center gap-1.5">
          <span className="h-2.5 w-2.5 rounded-full bg-[#ff5f57]" />
          <span className="h-2.5 w-2.5 rounded-full bg-[#febc2e]" />
          <span className="h-2.5 w-2.5 rounded-full bg-[#28c840]" />
        </div>
        <div className="hidden rounded-md bg-white px-3 py-1 text-xs text-bolten-ink/70 shadow-sm sm:block">
          {view.url}
        </div>
        <span className="w-12" />
      </div>

      <div className="grid min-h-[520px] grid-cols-1 sm:grid-cols-[220px_minmax(0,1fr)]">
        {/* Sidebar — reflete o menu real do DZ23 */}
        <aside className="hidden overflow-hidden border-r border-black/5 bg-bolten-bg/50 sm:block">
          <div className="flex items-center gap-2 border-b border-black/5 px-4 py-3">
            <MarketingLogo size={22} />
            <span className="text-sm font-bold text-dz23-blue">DZ23</span>
          </div>
          <nav className="max-h-[470px] overflow-y-auto px-2 py-3 text-[13px]">
            {DEMO_MENU.map((group) => (
              <div key={group.label} className="mb-3">
                <div className="px-2 pb-1 text-[9px] font-semibold uppercase tracking-wider text-bolten-ink/70">
                  {group.label}
                </div>
                <div className="space-y-0.5">
                  {group.items.map((it) => {
                    const Icon = it.icon;
                    const active = it.demoKey === view.key;
                    const clickable = !!it.demoKey;
                    return (
                      <button
                        key={it.label}
                        type="button"
                        onClick={() => {
                          if (!clickable) return;
                          const nextIdx = DEMO_VIEWS.findIndex((v) => v.key === it.demoKey);
                          if (nextIdx >= 0) {
                            setIdx(nextIdx);
                            setPaused(true);
                          }
                        }}
                        className={
                          "flex w-full items-center gap-2 rounded-md px-2 py-1.5 text-left transition " +
                          (active
                            ? "bg-dz23-blue/10 font-semibold text-dz23-blue-deep"
                            : clickable
                              ? "text-bolten-ink/75 hover:bg-black/[0.03]"
                              : "cursor-default text-bolten-ink/70")
                        }
                      >
                        <Icon className="h-3.5 w-3.5 shrink-0" />
                        <span className="truncate">{it.label}</span>
                        {it.badge && (
                          <span className="ml-auto rounded-full bg-dz23-blue/10 px-1.5 py-0.5 text-[9px] font-semibold uppercase tracking-wide text-dz23-blue-deep">
                            {it.badge}
                          </span>
                        )}
                      </button>
                    );
                  })}
                </div>
              </div>
            ))}
          </nav>
        </aside>

        {/* Content */}
        <div key={view.key} className="min-w-0 overflow-hidden p-5 motion-safe:animate-[demoFade_.45s_ease-out]">
          <div className="mb-3 text-[10px] font-semibold uppercase tracking-wider text-bolten-ink/70">
            Prévia ilustrativa · navegação atual do DZ23
          </div>
          <div className="mb-4 flex items-center justify-between">
            <div className="flex items-center gap-2">
              <span className="rounded-md bg-dz23-blue/10 px-2 py-1 text-xs font-semibold text-dz23-blue-deep">
                {view.title}
              </span>
              <span className="hidden text-xs text-bolten-ink/70 sm:inline">{view.meta}</span>
            </div>
            <div className="flex items-center gap-2">
              <span className="hidden items-center gap-1 rounded-md border border-black/10 px-2 py-1 text-xs text-bolten-ink/60 sm:inline-flex">
                <Search className="h-3 w-3" /> Buscar
              </span>
              <span className="hidden items-center gap-1 rounded-md border border-black/10 px-2 py-1 text-xs text-bolten-ink/60 sm:inline-flex">
                <Filter className="h-3 w-3" /> Filtro
              </span>
              <span className="inline-flex items-center gap-1 rounded-md bg-bolten-ink px-2 py-1 text-xs font-semibold text-white">
                <Plus className="h-3 w-3" /> Novo
              </span>
            </div>
          </div>
          <div className="relative">
            <div className="absolute -right-2 -top-2 z-10 hidden items-center gap-2 rounded-2xl border border-black/5 bg-white px-3 py-2 text-[11px] font-semibold text-bolten-ink shadow-lg md:flex">
              <SofiaMascot variant="icon" state="thinking" size="sm" animated />
              <span>Sofia analisando {view.title.toLowerCase()}</span>
            </div>
            {view.render()}
          </div>
        </div>
      </div>

      {/* Progress dots */}
      <div className="flex items-center justify-center gap-2 border-t border-black/5 bg-bolten-bg/40 py-3">
        {DEMO_VIEWS.map((v, i) => (
          <button
            key={v.key}
            type="button"
            onClick={() => {
              setIdx(i);
              setPaused(true);
            }}
            aria-label={v.label}
            className="group flex min-h-11 min-w-11 items-center justify-center rounded-full"
          ><span aria-hidden="true" className={"h-1.5 rounded-full transition-all " + (i === idx ? "w-8 bg-dz23-blue" : "w-1.5 bg-bolten-ink/25 group-hover:bg-bolten-ink/40")} /></button>
        ))}
      </div>

      <style>{`
        @keyframes demoFade {
          from { opacity: 0; transform: translateY(6px); }
          to { opacity: 1; transform: translateY(0); }
        }
      `}</style>
    </div>
  );
}

import { PLANS_CATALOG } from "@/features/billing/catalog";
import { TRIAL_DAYS } from "@matrix";
import {
  checkoutHref,
  getCheckoutAvailability,
  type CheckoutAvailability,
} from "@/features/billing/checkoutEligibility";
import { BillingCycleToggle } from "@/components/billing/BillingCycleToggle";
import type { BillingCycle, SubscriptionPlan } from "@/types/subscription";
import type { BillingPlanDto } from "@/services/billing/billing-api-client";
import { planCtaAccessibleLabel, publicPlanHighlights } from "./landing-pricing";
import {
  COMPANY_EMAIL_GENERAL,
  COMPANY_FACEBOOK_URL,
  COMPANY_INSTAGRAM_URL,
  COMPANY_LEGAL_NAME,
  COMPANY_LOCATION,
  COMPANY_POSTAL_CODE,
  COMPANY_TAX_ID,
  COMPANY_WHATSAPP_DISPLAY,
  buildMailtoGeneral,
  buildWhatsappLink,
} from "@/config/company";
import { PERGUNTAS_FREQUENTES } from "@/config/faq";
import { BillingUnavailableNotice } from "@/features/billing/BillingUnavailableNotice";
import { isBillingUnavailableError } from "@/features/billing/billing-unavailable";

function cycleCents(backendPlan: BillingPlanDto | undefined, cycle: BillingCycle): number | null {
  const prices = backendPlan?.prices;
  if (!prices) return null;
  const value = cycle === "yearly" ? prices.yearly : cycle === "sixMonth" ? prices.sixMonth : prices.monthly;
  return Number.isFinite(value) && value > 0 ? value : null;
}

function formatCents(cents: number): string {
  return (cents / 100).toLocaleString("pt-BR", {
    style: "currency",
    currency: "BRL",
    minimumFractionDigits: 2,
    maximumFractionDigits: 2,
  });
}

/**
 * O preço exibido é sempre o que GET /api/billing/plans publicou (A01). Sem
 * resposta da API não há valor nenhum na tela: nada de preço antigo de catálogo.
 */
function formatPlanPrice(
  backendPlan: BillingPlanDto | undefined,
  cycle: BillingCycle,
  status: "loading" | "ready" | "error",
): { text: string; isValue: boolean } {
  if (status === "loading") return { text: "—", isValue: false };
  if (status === "error") return { text: "Preços indisponíveis no momento", isValue: false };
  const cents = cycleCents(backendPlan, cycle);
  return cents === null ? { text: "Preço indisponível", isValue: false } : { text: formatCents(cents), isValue: true };
}

function planCtaHref(planId: SubscriptionPlan["id"], cycle: BillingCycle): string {
  return checkoutHref(planId, cycle);
}

function planCtaLabel(planId: SubscriptionPlan["id"]): string {
  if (planId === "starter") return `Testar grátis por ${TRIAL_DAYS} dias`;
  return "Assinar plano";
}

function isPrerenderCapture(): boolean {
  return typeof window !== "undefined"
    && (window as Window & { __DZ23_PRERENDER_CAPTURE__?: boolean }).__DZ23_PRERENDER_CAPTURE__ === true;
}

function PricingSection() {
  const pricingSectionRef = useRef<HTMLElement | null>(null);
  const [cycle, setCycle] = useState<BillingCycle>("monthly");
  const [billingPlans, setBillingPlans] = useState<BillingPlanDto[] | null>(null);
  const [shouldLoadBillingPlans, setShouldLoadBillingPlans] = useState(false);
  const [billingPlansStatus, setBillingPlansStatus] = useState<"loading" | "ready" | "error" | "unavailable">(
    "loading",
  );
  const [billingPlansAttempt, setBillingPlansAttempt] = useState(0);

  useEffect(() => {
    const section = pricingSectionRef.current;
    if (!section || typeof IntersectionObserver === "undefined") {
      setShouldLoadBillingPlans(true);
      return;
    }

    const observer = new IntersectionObserver(
      ([entry]) => {
        if (!entry?.isIntersecting) return;
        window.clearTimeout(fallbackTimer);
        setShouldLoadBillingPlans(true);
        observer.disconnect();
      },
      { rootMargin: "700px 0px" },
    );

    // Keep billing outside the critical rendering path without leaving a
    // visitor permanently blocked when the browser does not dispatch an
    // intersection event (background tabs, reduced rendering and webviews).
    const fallbackTimer = window.setTimeout(() => {
      setShouldLoadBillingPlans(true);
      observer.disconnect();
    }, 1_500);

    observer.observe(section);
    return () => {
      window.clearTimeout(fallbackTimer);
      observer.disconnect();
    };
  }, []);

  useEffect(() => {
    // O navegador efêmero do build precisa capturar um placeholder neutro e
    // determinístico. A marca existe só naquele contexto e não é serializada
    // no HTML; na hidratação real este efeito consulta a API normalmente.
    if (!shouldLoadBillingPlans || isPrerenderCapture()) return;

    let mounted = true;

    import("@/services/billing/billing-api-client")
      .then(({ BillingApiClient }) => BillingApiClient.listPlans())
      .then((plans) => {
        if (!mounted) return;
        setBillingPlans(plans);
        setBillingPlansStatus("ready");
      })
      .catch((error: unknown) => {
        if (!mounted) return;
        setBillingPlans([]);
        setBillingPlansStatus(isBillingUnavailableError(error) ? "unavailable" : "error");
      });

    return () => {
      mounted = false;
    };
  }, [shouldLoadBillingPlans, billingPlansAttempt]);

  function retryBillingPlans() {
    setBillingPlansStatus("loading");
    setBillingPlansAttempt((attempt) => attempt + 1);
  }

  return (
    <section ref={pricingSectionRef} id="precos" className="marketing-deferred-section mx-auto max-w-7xl scroll-mt-24 px-6 py-24">
      <div className="flex flex-col items-start justify-between gap-6 md:flex-row md:items-end">
        <div className="max-w-2xl">
          <h2 className="text-4xl font-semibold tracking-[-0.035em] sm:text-5xl">Comece grátis. Evolua quando precisar.</h2>
          <p className="mt-3 text-bolten-ink/70">
            Planos self-service para empresas que querem autonomia e controle. A cobrança semestral oferece 15% e a anual 30% de desconto.
          </p>
        </div>
        <BillingCycleToggle value={cycle} onChange={setCycle} />
      </div>
      {billingPlansStatus === "unavailable" ? (
        <div className="mt-10">
          <BillingUnavailableNotice onRetry={retryBillingPlans} />
        </div>
      ) : (
      <div className="mt-10 grid gap-4 md:grid-cols-2 lg:grid-cols-4">
        {PLANS_CATALOG.map((p) => {
          const backendPlan = billingPlans?.find((item) => item.code === p.id);
          const highlight = p.popular;
          const checkoutState = getCheckoutAvailability(
            billingPlans,
            p.id,
            cycle,
            billingPlansStatus,
          );
          const checkoutAvailable = checkoutState === "available";
          const price = formatPlanPrice(backendPlan, cycle, billingPlansStatus);
          const monthlyCents = cycleCents(backendPlan, "monthly");
          const cycleTotalCents = cycleCents(backendPlan, cycle);
          const savings =
            monthlyCents !== null && cycleTotalCents !== null && cycle !== "monthly"
              ? monthlyCents * (cycle === "yearly" ? 12 : 6) - cycleTotalCents
              : 0;
          const periodLabel = cycle === "yearly" ? "/ano" : cycle === "sixMonth" ? "/6 meses" : "/mês";
          return (
            <div
              key={p.id}
              className={
                "relative flex flex-col rounded-2xl border p-6 " +
                (highlight
                  ? "border-2 border-dz23-blue bg-white shadow-[0_30px_60px_-35px_rgba(30,111,224,0.45)]"
                  : "border-black/5 bg-white")
              }
            >
              <h3 className="text-lg font-semibold">
                <span className="mr-1">{p.emoji}</span> {p.name}
              </h3>
              <div className="mt-2 flex items-baseline gap-1">
                {price.isValue ? (
                  <span className="text-4xl font-semibold tracking-tight">{price.text}</span>
                ) : (
                  <span className="text-base font-semibold text-bolten-ink/70">{price.text}</span>
                )}
                {price.isValue && (
                  <span
                    className="text-sm text-bolten-ink/60"
                  >
                    {periodLabel}
                  </span>
                )}
              </div>
              {cycle !== "monthly" && savings > 0 && (
                <p
                  className="mt-1 text-xs text-bolten-ink/60"
                >
                  {cycle === "yearly" ? "cobrança anual" : "cobrança semestral"} · economize{" "}
                  <span className="font-semibold text-bolten-green-hover">
                    {formatCents(savings)}
                  </span>
                </p>
              )}
              <p className="mt-2 text-sm text-bolten-ink/60">
                {p.tagline}
              </p>
              <ul className="mt-5 flex-1 space-y-2 text-sm">
                {publicPlanHighlights(p, backendPlan).map((f) => (
                  <li key={f} className="flex items-start gap-2">
                    <Check
                      className={
                        "mt-0.5 h-4 w-4 shrink-0 " +
                        "text-bolten-green-hover"
                      }
                    />
                    <span>{f}</span>
                  </li>
                ))}
              </ul>
              {checkoutAvailable ? (
                <a
                  href={planCtaHref(p.id, cycle)}
                  aria-label={planCtaAccessibleLabel(p)}
                  className={
                    "mt-6 inline-flex items-center justify-center rounded-full px-5 py-2.5 text-sm font-semibold transition " +
                    (highlight
                      ? "bg-dz23-blue text-white hover:bg-dz23-blue-deep"
                      : "bg-bolten-ink text-white hover:bg-bolten-ink/90")
                  }
                >
                  {p.id === "enterprise" ? "Assinar Enterprise" : planCtaLabel(p.id)}
                </a>
              ) : p.id === "enterprise" && checkoutState !== "loading" ? (
                <a
                  href={buildWhatsappLink("Olá, quero uma demonstração e uma proposta do plano Enterprise do DZ23.")}
                  target="_blank"
                  rel="noreferrer"
                  className="mt-6 inline-flex items-center justify-center rounded-full bg-bolten-ink px-5 py-2.5 text-sm font-semibold text-white transition hover:bg-bolten-ink/90"
                >
                  Agendar demonstração
                </a>
              ) : (
                <div
                  aria-disabled="true"
                  className={
                    "mt-6 inline-flex cursor-not-allowed items-center justify-center rounded-full px-5 py-2.5 text-sm font-semibold opacity-70 " +
                    "bg-bolten-ink/10 text-bolten-ink"
                  }
                >
                  {checkoutState === "loading" ? "Carregando planos" : "Pagamento indisponível"}
                </div>
              )}
              {!checkoutAvailable ? (
                <p
                  className={
                    "mt-2 text-center text-xs " +
                    "text-bolten-ink/70"
                  }
                >
                  {p.id === "enterprise" && checkoutState !== "loading"
                    ? "Implantação, limites e SLA definidos com sua empresa antes da contratação."
                    : checkoutState === "loading"
                    ? "Consultando disponibilidade dos planos."
                    : checkoutState === "error"
                      ? "Não foi possível confirmar o checkout online agora."
                      : "Checkout automático aguardando valor interno aprovado para este ciclo."}
                </p>
              ) : null}
            </div>
          );
        })}
      </div>
      )}
      <p className="mt-6 text-center text-xs text-bolten-ink/70">
        Todos os planos começam com {TRIAL_DAYS} dias grátis, sem cartão. Depois, vale o valor do ciclo escolhido acima, e você pode
        cancelar quando quiser.
      </p>
    </section>
  );
}

export function LandingPage() {
  usePageTitle("DZ23 — Growth Command Center");
  const [menuOpen, setMenuOpen] = useState(false);

  return (
    <div className="min-h-screen overflow-x-hidden bg-white text-bolten-ink antialiased">
      <header className="sticky top-0 z-40 border-b border-black/5 bg-white/95 backdrop-blur">
        <div className="mx-auto flex h-20 max-w-7xl items-center justify-between px-6">
          <a href="/" className="flex items-center gap-3">
            <MarketingLogo size={32} />
            <div className="leading-tight">
              <div className="text-base font-bold tracking-tight text-dz23-blue">DZ23</div>
              <div className="text-[10px] font-medium uppercase tracking-wider text-bolten-ink/70">
                Growth Command Center
              </div>
            </div>
          </a>

          <nav className="hidden items-center gap-7 text-sm font-medium text-bolten-ink/75 lg:flex [&>a]:inline-flex [&>a]:min-h-[24px] [&>a]:items-center">
            <a href="#como-funciona" className="hover:text-bolten-ink">
              Como funciona
            </a>
            <a href="#recursos" className="hover:text-bolten-ink">
              Recursos
            </a>
            <a href="#solucoes" className="hover:text-bolten-ink">
              Soluções
            </a>
            <a href="#precos" className="hover:text-bolten-ink">
              Preços
            </a>
          </nav>

          <div className="flex items-center gap-2">
            <a
              href="/auth/login"
              className="hidden rounded-full px-4 py-2 text-sm font-semibold text-bolten-ink/80 hover:text-bolten-ink sm:inline-flex"
            >
              Entrar
            </a>
            <a
              href="/checkout?plan=starter&cycle=monthly"
              className="inline-flex min-h-11 items-center gap-2 rounded-lg bg-dz23-blue px-5 py-2.5 text-sm font-semibold text-white transition hover:bg-dz23-blue-deep"
            >
              <span className="sm:hidden">Começar</span><span className="hidden sm:inline">Começar agora</span>
            </a>
            <button
              type="button"
              onClick={() => setMenuOpen((v) => !v)}
              className="ml-1 rounded-full border border-black/10 p-2 lg:hidden"
              aria-label={menuOpen ? "Fechar menu" : "Abrir menu"}
              aria-expanded={menuOpen}
              aria-controls="landing-mobile-menu"
            >
              <span className="block h-0.5 w-5 bg-bolten-ink" />
              <span className="mt-1 block h-0.5 w-5 bg-bolten-ink" />
              <span className="mt-1 block h-0.5 w-5 bg-bolten-ink" />
            </button>
          </div>
        </div>
        {menuOpen && (
          <div id="landing-mobile-menu" className="mx-auto max-w-7xl border-t border-black/5 bg-white px-6 py-4 shadow-lg lg:hidden">
            <nav aria-label="Navegação móvel" className="flex flex-col gap-3 text-sm font-medium text-bolten-ink/80">
              <a href="#recursos" onClick={() => setMenuOpen(false)}>
                Recursos
              </a>
              <a href="#como-funciona" onClick={() => setMenuOpen(false)}>
                Como funciona
              </a>
              <a href="#solucoes" onClick={() => setMenuOpen(false)}>
                Soluções
              </a>
              <a href="#precos" onClick={() => setMenuOpen(false)}>
                Preços
              </a>
              <a href="#sobre" onClick={() => setMenuOpen(false)}>
                Sobre
              </a>
              <a href="#contato" onClick={() => setMenuOpen(false)}>
                Suporte
              </a>
              <a href="/auth/login" onClick={() => setMenuOpen(false)}>
                Entrar
              </a>
            </nav>
          </div>
        )}
      </header>

      <main>
      <section className="overflow-hidden">
        <div className="mx-auto grid max-w-[1500px] items-center gap-12 px-6 pb-20 pt-16 lg:grid-cols-[0.72fr_1.28fr] lg:gap-10 lg:pb-24 lg:pt-20">
          <div>
            <h1 className="text-4xl font-semibold leading-[1.05] tracking-[-0.045em] text-bolten-ink sm:text-6xl xl:text-7xl">
              Atenda, venda e cobre sem esforço.
            </h1>

            <p className="mt-7 max-w-xl text-lg leading-8 text-bolten-ink/65 sm:text-xl">
              Uma plataforma para CRM, WhatsApp, PDV e financeiro — com a Sofia
              coordenando sua operação.
            </p>

            <div className="mt-9 flex flex-wrap items-center gap-3">
              <a
                href="/checkout?plan=starter&cycle=monthly"
                className="inline-flex min-h-12 items-center gap-2 rounded-lg bg-dz23-blue px-6 py-3 text-sm font-semibold text-white shadow-[0_16px_32px_-18px_rgba(30,111,224,0.8)] transition hover:bg-dz23-blue-deep"
              >
                Começar grátis
                <ArrowRight className="h-4 w-4" />
              </a>
              <a
                href="#como-funciona"
                className="inline-flex min-h-12 items-center gap-2 rounded-lg border border-dz23-blue/35 bg-white px-6 py-3 text-sm font-semibold text-dz23-blue transition hover:border-dz23-blue hover:bg-dz23-blue/5"
              >
                Ver como funciona
              </a>
            </div>
          </div>

          <div className="min-w-0 lg:origin-left lg:scale-[0.82] xl:scale-[0.9] 2xl:scale-100">
            <ProductDemo />
          </div>
        </div>

        <div className="border-y border-black/5 bg-[#f7faff]">
          <div className="mx-auto grid max-w-7xl grid-cols-2 gap-x-6 gap-y-7 px-6 py-10 md:grid-cols-4 lg:grid-cols-8">
            {[
              [MessageSquare, "Atendimento"], [Users, "CRM"], [ShoppingCart, "Vendas e PDV"],
              [Wallet, "Financeiro"], [Workflow, "Automações"], [FileSignature, "Documentos"],
              [BarChart3, "Relatórios"], [Sparkles, "Sofia IA"],
            ].map(([Icon, label]) => {
              const FeatureIcon = Icon as typeof Users;
              return <div key={label as string} className="flex flex-col items-center gap-2 text-center"><span className="inline-flex h-10 w-10 items-center justify-center rounded-xl bg-white text-dz23-blue shadow-sm"><FeatureIcon className="h-5 w-5" /></span><span className="text-xs font-semibold text-bolten-ink/75">{label as string}</span></div>;
            })}
          </div>
        </div>
      </section>

      <section id="como-funciona" className="marketing-deferred-section scroll-mt-24 bg-[#f7faff] py-24">
        <div className="mx-auto max-w-7xl px-6">
          <div className="mx-auto max-w-4xl text-center">
            <h2 className="text-4xl font-semibold tracking-[-0.035em] sm:text-5xl">
              Da primeira conversa ao pagamento, tudo conectado.
            </h2>
            <p className="mt-4 text-lg text-bolten-ink/65">
              A Sofia recomenda e executa as ações aprovadas pela sua equipe para que nada se perca no caminho.
            </p>
          </div>
          <div className="mt-12 grid grid-cols-2 gap-6 md:grid-cols-5">
            {[
              { icon: MessageCircle, title: "Cliente chama" },
              { icon: Sparkles, title: "Sofia entende" },
              { icon: Users, title: "Equipe aprova" },
              { icon: ShoppingCart, title: "Venda fecha" },
              { icon: Check, title: "Pagamento confirmado" },
            ].map((s) => (
              <div key={s.title} className="relative flex flex-col items-center text-center after:absolute after:left-[calc(50%+2rem)] after:top-6 after:hidden after:h-px after:w-[calc(100%-4rem)] after:bg-dz23-blue/20 md:after:block last:after:hidden">
                <span className="relative z-10 inline-flex h-12 w-12 items-center justify-center rounded-full bg-white text-dz23-blue shadow-sm"><s.icon className="h-5 w-5" /></span>
                <h3 className="mt-4 text-sm font-semibold">{s.title}</h3>
              </div>
            ))}
          </div>
          <div className="mx-auto mt-14 grid max-w-5xl overflow-hidden rounded-2xl border border-black/5 bg-white shadow-[0_30px_70px_-45px_rgba(15,23,42,0.45)] lg:grid-cols-[1.2fr_0.8fr]">
            <div className="p-7 sm:p-9"><p className="text-sm font-semibold text-dz23-blue">Exemplo da Sofia</p><h3 className="mt-2 text-2xl font-semibold">Próxima melhor ação pronta para revisar</h3><p className="mt-3 text-sm leading-6 text-bolten-ink/60">A conversa, o histórico do cliente e a situação financeira chegam juntos. A equipe decide com contexto e sem trocar de tela.</p><div className="mt-7 space-y-3">{["Criar proposta comercial", "Aplicar desconto dentro da política", "Gerar cobrança por Pix"].map((item) => <div key={item} className="flex items-center justify-between border-b border-black/5 pb-3 text-sm"><span>{item}</span><span className="font-semibold text-dz23-blue">Revisar</span></div>)}</div></div>
            <div className="border-t border-black/5 bg-[#f9fbff] p-7 sm:p-9 lg:border-l lg:border-t-0"><p className="text-sm font-semibold">Prévia de uma aprovação</p><p className="mt-3 text-sm leading-6 text-bolten-ink/70">Aplicar desconto de 10% e enviar a proposta ao cliente.</p><div aria-label="Exemplo visual dos controles de aprovação" className="mt-8 flex gap-3"><span className="inline-flex min-h-11 flex-1 items-center justify-center rounded-lg border border-black/10 text-sm font-semibold text-bolten-ink/70">Editar</span><span className="inline-flex min-h-11 flex-1 items-center justify-center rounded-lg bg-dz23-blue text-sm font-semibold text-white">Aprovar</span></div><p className="mt-5 text-xs text-bolten-ink/70">Exemplo visual. No painel autenticado, a decisão real fica registrada na trilha de auditoria.</p></div>
          </div>
        </div>
      </section>

      {/* Recursos */}
      <section id="recursos" className="marketing-deferred-section mx-auto max-w-7xl scroll-mt-24 px-6 py-24">
        <div className="max-w-2xl">
          <h2 className="text-4xl font-semibold tracking-[-0.035em] sm:text-5xl">
            Um sistema. Toda a operação.
          </h2>
          <p className="mt-3 text-bolten-ink/70">
            Módulos completos e integrados para sua empresa vender, entregar e crescer com eficiência e segurança.
          </p>
        </div>
        <div className="mt-12 grid gap-x-12 gap-y-0 border-y border-black/5 md:grid-cols-2 lg:grid-cols-3">
          {[
            {
              icon: Users,
              title: "CRM e Funil",
              desc: "Pipeline visual, leads e oportunidades em um só lugar.",
            },
            {
              icon: MessageSquare,
              title: "WhatsApp",
              desc: "Conexão por QR, fila de atendimento e respostas rápidas.",
            },
            {
              icon: Calendar,
              title: "Agenda",
              desc: "Compromissos, lembretes e bloqueios por equipe.",
            },
            {
              icon: Wallet,
              title: "Financeiro",
              desc: "Contas a pagar e receber com conciliação simples.",
            },
            {
              icon: ShoppingCart,
              title: "PDV",
              desc: "Caixa, vendas, sangria, fechamento cego e auditoria.",
            },
            {
              icon: Package,
              title: "Estoque",
              desc: "Entradas, saídas, reservas e múltiplos depósitos.",
            },
            { icon: Workflow, title: "Automações", desc: "Gatilhos, ações e fluxos sem código." },
            {
              icon: Sparkles,
              title: "Sofia IA",
              desc: "Insights, sugestões e atendimento assistido.",
            },
            { icon: Store, title: "Módulos", desc: "Ative só os módulos de que a empresa precisa." },
          ].map((f) => (
            <div
              key={f.title}
              className="flex gap-4 border-b border-black/5 py-7"
            >
              <div className="inline-flex h-10 w-10 shrink-0 items-center justify-center rounded-xl bg-dz23-blue/10 text-dz23-blue">
                <f.icon className="h-5 w-5" />
              </div>
              <div><h3 className="text-base font-semibold">{f.title}</h3><p className="mt-1.5 text-sm leading-6 text-bolten-ink/60">{f.desc}</p></div>
            </div>
          ))}
        </div>
      </section>

      {/* Soluções */}
      <section id="solucoes" className="marketing-deferred-section scroll-mt-24 bg-bolten-bg/60 py-24">
        <div className="mx-auto max-w-7xl px-6">
          <div className="max-w-2xl">
            <span className="text-sm font-semibold uppercase tracking-wider text-dz23-blue-deep">
              Soluções
            </span>
            <h2 className="mt-3 text-4xl font-semibold tracking-tight">
              ERP para empresas de serviços e comércio
            </h2>
            <p className="mt-3 text-bolten-ink/70">
              Um só sistema para quem presta serviços, vende produtos ou faz as duas coisas.
            </p>
          </div>
          <div className="mt-12 grid gap-3 sm:grid-cols-3">
            {[
              { name: "Serviços", desc: "Agenda, clientes, contratos, cobrança e nota de serviço." },
              { name: "Comércio", desc: "Catálogo, estoque, compras, PDV e nota fiscal." },
              { name: "Serviços e comércio", desc: "Produtos e serviços no mesmo catálogo, caixa e financeiro." },
            ].map((s) => (
              <div key={s.name} className="rounded-2xl border border-black/5 bg-white p-5">
                <h3 className="font-semibold">{s.name}</h3>
                <p className="mt-1 text-sm text-bolten-ink/60">{s.desc}</p>
              </div>
            ))}
          </div>
        </div>
      </section>

      {/* Preços */}
      <PricingSection />

      <section id="sobre" className="marketing-deferred-section scroll-mt-24 bg-[#f7faff] py-24">
        <div className="mx-auto grid max-w-7xl gap-14 px-6 lg:grid-cols-[0.8fr_1.2fr] lg:items-center">
          <div className="flex min-h-[360px] items-center justify-center rounded-[2rem] border border-dz23-blue/10 bg-white">
            <div className="relative flex h-52 w-52 items-center justify-center rounded-[3rem] border-2 border-bolten-green/50 text-dz23-blue"><Shield className="h-24 w-24 stroke-[1.25]" /><span className="absolute -left-10 top-5 h-12 w-12 rounded-xl border border-black/5 bg-white shadow-sm" /><span className="absolute -right-8 bottom-8 h-12 w-12 rounded-xl border border-black/5 bg-white shadow-sm" /></div>
          </div>
          <div>
            <h2 className="text-4xl font-semibold tracking-[-0.035em] sm:text-5xl">Automação com controle humano.</h2>
            <div className="mt-8 space-y-6">
              {[
                ["Login com passkeys", "Acesso resistente a phishing, usando biometria ou PIN do dispositivo."],
                ["Dados da sua empresa isolados", "Cada organização opera em seu próprio contexto, com permissões e proteção de dados."],
                ["Trilhas de auditoria completas", "Ações da Sofia e dos usuários ficam registradas para transparência e conformidade."],
                ["Controles alinhados à LGPD", "Exportação, retenção e descarte são controlados dentro do painel."],
                ["Aprovação antes de ações sensíveis", "A Sofia pede autorização antes de executar operações de maior impacto."],
              ].map(([title, description]) => <div key={title} className="grid grid-cols-[18px_1fr] gap-3"><Check className="mt-1 h-4 w-4 text-bolten-green-hover" /><div><h3 className="font-semibold">{title}</h3><p className="mt-1 text-sm leading-6 text-bolten-ink/70">{description}</p></div></div>)}
            </div>
          </div>
        </div>
        <div id="duvidas" className="mx-auto mt-24 max-w-4xl scroll-mt-24 px-6">
          <h2 className="text-center text-3xl font-semibold tracking-tight">Dúvidas frequentes</h2>
          <div className="mt-8 border-y border-black/10">
            {PERGUNTAS_FREQUENTES.map(({ pergunta: question, resposta: answer }) => <details key={question} className="group border-b border-black/10 last:border-b-0"><summary className="flex min-h-12 cursor-pointer items-center justify-between py-4 font-medium marker:content-none">{question}<span aria-hidden="true" className="text-xl text-dz23-blue group-open:rotate-45">+</span></summary><p className="pb-4 text-sm leading-6 text-bolten-ink/65">{answer}</p></details>)}
          </div>
        </div>
      </section>
      </main>

      <section id="contato" className="marketing-deferred-section scroll-mt-24 px-6 py-24">
        <div className="relative mx-auto max-w-7xl overflow-hidden rounded-3xl border border-dz23-blue/15 bg-[#f7faff] px-8 py-16">
          <div className="relative grid gap-12 lg:grid-cols-2">
            <div>
              <h2 className="text-4xl font-semibold tracking-[-0.035em]">Coloque sua empresa para operar em minutos.</h2>
              <p className="mt-4 text-bolten-ink/65">
                Teste por {TRIAL_DAYS} dias grátis, sem cartão, e deixe a Sofia organizar o próximo passo.
              </p>
              <div className="mt-8 flex flex-wrap gap-3">
                <a
                  href="/checkout?plan=starter&cycle=monthly"
                  className="inline-flex min-h-12 items-center gap-2 rounded-lg bg-dz23-blue px-6 py-3 text-sm font-semibold text-white hover:bg-dz23-blue-deep"
                >
                  Criar conta grátis <ArrowRight className="h-4 w-4" />
                </a>
                <a
                  href="/auth/login"
                  className="inline-flex min-h-12 items-center gap-2 rounded-lg border border-dz23-blue/30 px-6 py-3 text-sm font-semibold text-dz23-blue hover:bg-white"
                >
                  Entrar
                </a>
              </div>
            </div>
            <div className="grid gap-3 self-center">
              <a
                href={buildWhatsappLink("Olá, preciso de ajuda com o DZ23.")}
                target="_blank"
                rel="noreferrer"
                className="group flex items-center justify-between gap-4 rounded-2xl border border-black/5 bg-white px-5 py-4 transition hover:border-dz23-blue/20"
              >
                <div className="flex items-center gap-3">
                  <MessageCircle className="h-5 w-5 text-bolten-green" />
                  <div>
                    <div className="text-sm font-semibold">WhatsApp de suporte</div>
                    {/* O número em texto: quem prefere salvar o contato ou ligar
                        não depende do link, e o rastreador consegue lê-lo. */}
                    <div className="text-xs text-bolten-ink/70">
                      {COMPANY_WHATSAPP_DISPLAY} · resposta em horário comercial
                    </div>
                  </div>
                </div>
                <ArrowRight className="h-4 w-4 text-dz23-blue opacity-60 transition group-hover:translate-x-1" />
              </a>
              <a
                href="#precos"
                className="group flex items-center justify-between gap-4 rounded-2xl border border-black/5 bg-white px-5 py-4 transition hover:border-dz23-blue/20"
              >
                <div className="flex items-center gap-3">
                  <Sparkles className="h-5 w-5 text-dz23-blue" />
                  <div>
                    <div className="text-sm font-semibold">Comparar planos online</div>
                    <div className="text-xs text-bolten-ink/70">
                      {TRIAL_DAYS} dias grátis, sem cartão, em qualquer plano
                    </div>
                  </div>
                </div>
                <ArrowRight className="h-4 w-4 text-dz23-blue opacity-60 transition group-hover:translate-x-1" />
              </a>
              <a
                href={buildMailtoGeneral()}
                className="group flex items-center justify-between gap-4 rounded-2xl border border-black/5 bg-white px-5 py-4 transition hover:border-dz23-blue/20"
              >
                <div className="flex items-center gap-3">
                  <Shield className="h-5 w-5 text-dz23-blue" />
                  <div>
                    <div className="text-sm font-semibold">Contato geral</div>
                    <div className="text-xs text-bolten-ink/70">{COMPANY_EMAIL_GENERAL}</div>
                  </div>
                </div>
                <ArrowRight className="h-4 w-4 text-dz23-blue opacity-60 transition group-hover:translate-x-1" />
              </a>
            </div>
          </div>
        </div>
      </section>

      {/* Footer */}
      <footer className="border-t border-black/5 bg-white">
        <div className="mx-auto grid max-w-7xl gap-10 px-6 py-12 text-sm text-bolten-ink/65 md:grid-cols-2 lg:grid-cols-[1.2fr_1fr_1fr]">
          <div>
            <div className="flex items-center gap-3">
            <MarketingLogo size={24} />
            <div className="leading-tight">
              <div className="font-bold text-dz23-blue">DZ23</div>
              <div className="text-[10px] uppercase tracking-wider text-bolten-ink/70">
                Growth Command Center
              </div>
            </div>
            </div>
            <p className="mt-4 max-w-sm leading-6">Tecnologia para empresas venderem, atenderem e administrarem sua operação com mais clareza.</p>
          </div>
          <div>
            <h2 className="font-semibold text-bolten-ink">Empresa responsável</h2>
            <address className="mt-3 space-y-1 not-italic leading-6">
              <p>{COMPANY_LEGAL_NAME}</p>
              <p>CNPJ: {COMPANY_TAX_ID}</p>
              <p>{COMPANY_LOCATION} · CEP {COMPANY_POSTAL_CODE}</p>
            </address>
          </div>
          <div>
            <h2 className="font-semibold text-bolten-ink">Canais oficiais</h2>
            <nav aria-label="Redes sociais" className="mt-3 grid grid-cols-2 gap-2">
              {[
                { label: "Instagram", href: COMPANY_INSTAGRAM_URL, icon: Instagram, color: "text-fuchsia-600" },
                { label: "Facebook", href: COMPANY_FACEBOOK_URL, icon: Facebook, color: "text-blue-600" },
                { label: "WhatsApp", href: buildWhatsappLink(), icon: MessageCircle, color: "text-emerald-600" },
              ].map(({ label, href, icon: Icon, color }) => (
                <a
                  key={label}
                  href={href}
                  target="_blank"
                  rel="noopener noreferrer"
                  className="group flex min-h-11 items-center gap-2 rounded-lg border border-black/5 bg-bolten-off-white px-3 py-2 font-medium text-bolten-ink transition hover:border-dz23-blue/25 hover:bg-white hover:text-dz23-blue focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-dz23-blue focus-visible:ring-offset-2"
                >
                  <Icon aria-hidden="true" className={`h-5 w-5 shrink-0 ${color} transition-transform group-hover:scale-110`} />
                  <span>{label}</span>
                </a>
              ))}
            </nav>
          </div>
        </div>
        <div className="border-t border-black/5 px-6 pb-24 pt-5 text-center text-xs text-bolten-ink/70 sm:py-5">© {new Date().getFullYear()} DZ23. Todos os direitos reservados.</div>
      </footer>
      <SofiaSalesAssistant />
    </div>
  );
}

function MarketingLogo({ size }: { size: number }) {
  return <img src="/assets/logo/logo-icon-128.webp" alt="DZ23 — Growth Command Center" width={size} height={size} className="rounded-lg object-contain" decoding="async" />;
}
