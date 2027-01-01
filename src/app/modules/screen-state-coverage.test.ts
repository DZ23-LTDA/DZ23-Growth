/**
 * F1-B7 — toda tela principal tem um cabeçalho (`PageHeader`, um só `h1`) e decide o corpo pelos
 * estados obrigatórios (`useScreenState` + `ScreenState`): nunca uma tela em branco enquanto carrega
 * nem quando a API falha.
 *
 * Cada tela do registro (menos o Início, que é da F4) e as telas de Configurações são montadas com
 * uma API falsa em quatro situações:
 * - carregando: a API não responde → região `role="status"` dizendo que está carregando;
 * - vazio: a API devolve lista vazia → texto explicando e uma ação (botão ou link);
 * - erro 500: → botão "Tentar de novo";
 * - erro 403: → mensagem de acesso ("Peça acesso a quem administra a empresa").
 *
 * A API falsa troca só o transporte (`@/lib/api`): os serviços, os hooks do React Query e as
 * próprias telas rodam de verdade.
 */
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { render, screen, waitFor, within } from "@testing-library/react";
import { createElement as h, type ComponentType } from "react";
import { MemoryRouter } from "react-router";
import { afterEach, describe, expect, it, vi } from "vitest";

import { AuthContext, type AuthContextValue } from "@/contexts/auth-context";
import { TenantContext } from "@/contexts/tenant-context";
import { financeSettingsKeys } from "@/features/finance-settings/keys";
import { useAuthStore } from "@/stores/authStore";
import { useInboxStore } from "@/stores/inboxStore";
import { fakeAccess } from "@/test/access";
import type { Tenant } from "@/types/tenant";

import { menuEntries } from "./registry";

type Situation = "loading" | "empty" | "error" | "forbidden";

const fake = vi.hoisted(() => ({ situation: "loading" as "loading" | "empty" | "error" | "forbidden" }));

/**
 * Resposta "vazia" de cada endpoint. Listas voltam `[]`; os poucos endpoints que devolvem um objeto
 * (números de um painel) voltam o objeto zerado, como o servidor responde para uma empresa nova.
 */
const EMPTY_OBJECTS: ReadonlyArray<readonly [RegExp, unknown]> = [
  // F6-F1: empresa nova ou sem módulo ligado — o resumo operacional chega sem nenhum bloco.
  [/\/api\/reports\/indicators\/operational-summary/u, { summary: { period: { from: "2026-12-01", to: "2026-12-21" }, timeZone: "America/Sao_Paulo", today: "2026-12-21", blocks: {}, restricted: [], partial: false, metrics: [], metricBases: {}, limitations: [], generatedAt: "2026-12-21T12:00:00.000Z", dataAsOf: "2026-12-21T12:00:00.000Z" } }],
  [/\/api\/inbox\/quality/u, { volume: 0, resolved: 0, slaBreaches: 0, reopened: 0, transferred: 0 }],
  // Conta nova: perfil sem o nome preenchido.
  [/\/api\/profile$/u, { name: "", email: "ana@empresa-a.test", phone: "", language: "pt-BR", timezone: "America/Sao_Paulo" }],
  // Empresa nova: nenhum caixa aberto ainda.
  [/\/api\/pos\/register\/current/u, null],
  // Junção FIX-O8 (P-D7-c): empresa nova sem Configurações › Caixa gravadas — o servidor devolve os padrões (updatedAt null).
  [/\/api\/pos\/v2\/settings$/u, { settings: { offlineSalesEnabled: false, blindClosing: false, scaleLabelFormat: null, updatedAt: null } }],
  // Lote 18 (Codex): empresa nova — fluxo de caixa sem movimento, conferido com o razão (relatório sem corpo agora é erro).
  [/\/api\/finance\/cash-flow/u, { granularity: "mes", from: "2026-12", to: "2026-12", rows: [], partial: false, overdue: { inCents: 0, outCents: 0 }, ledgerCheck: { ledgerCashCents: 0, differenceCents: 0 } }],
  // F2-J1: empresa nova já tem o funil padrão (o servidor cria na primeira leitura, F2-C7), sem oportunidades.
  [/\/api\/crm\/pipelines$/u, {
    items: [{
      id: "p-padrao", name: "Funil de vendas", isDefault: true, position: 0, createdAt: "", updatedAt: "",
      stages: [
        { id: "s-novo", pipelineId: "p-padrao", name: "Novo lead", position: 0, probabilityBp: 1000, kind: "aberta", createdAt: "", updatedAt: "" },
        { id: "s-ganho", pipelineId: "p-padrao", name: "Fechado ganho", position: 1, probabilityBp: 10000, kind: "ganha", createdAt: "", updatedAt: "" },
        { id: "s-perdido", pipelineId: "p-padrao", name: "Perdido", position: 2, probabilityBp: 0, kind: "perdida", createdAt: "", updatedAt: "" },
      ],
    }],
  }],
];

/**
 * Lista vazia que serve aos dois formatos de lista da API: o array puro (`{ data: [] }`) e a página
 * (`{ data: { items: [], nextCursor: null } }`).
 */
function emptyList(): unknown[] {
  return Object.assign([], { items: [], nextCursor: null });
}

vi.mock("@/lib/api", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/lib/api")>();
  function respond(path: string): Promise<unknown> {
    switch (fake.situation) {
      case "empty":
      {
        const match = EMPTY_OBJECTS.find(([pattern]) => pattern.test(path));
        return Promise.resolve({ success: true, data: match ? match[1] : emptyList() });
      }
      case "error":
        return Promise.reject(new actual.ApiError({ code: "server", httpStatus: 500, message: "Falha no servidor" }));
      case "forbidden":
        return Promise.reject(new actual.ApiError({ code: "forbidden", httpStatus: 403, message: "Sem permissão" }));
      default:
        return new Promise(() => undefined);
    }
  }
  const verb = (path: string) => respond(path);
  return {
    ...actual,
    apiRequest: verb,
    api: { get: verb, head: verb, post: verb, put: verb, patch: verb, delete: verb },
  };
});

vi.mock("@/features/access/useAccess", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/features/access/useAccess")>();
  return { ...actual, useAccess: () => fakeAccess() };
});

vi.mock("@/providers/useWorkspace", () => {
  const value = {
    ready: true,
    layout: {},
    favorites: [],
    recents: [],
    preferences: {},
    isFavorite: () => false,
    toggleFavorite: () => undefined,
    addFavorite: () => undefined,
    removeFavorite: () => undefined,
    setFavoritePinned: () => undefined,
    reorderFavorites: () => undefined,
    trackRecent: () => undefined,
    clearRecents: () => undefined,
    updatePreferences: () => undefined,
  };
  return { useWorkspace: () => value, useFavorites: () => value, useRecents: () => value };
});

const tenant: Tenant = {
  company: {
    id: "empresa-a",
    name: "Empresa A",
    slug: "empresa-a",
    plan: "enterprise",
    branding: { brandName: "DZ23", accent: "#2563eb" },
    createdAt: "2026-01-01T00:00:00.000Z",
  },
  workspace: { id: "ws-a", companyId: "empresa-a", name: "Empresa A", slug: "empresa-a" },
  membership: { id: "m-a", userId: "user-a", companyId: "empresa-a", workspaceId: "ws-a", role: "owner" },
};

const never = () => new Promise<never>(() => undefined);
const auth = {
  user: { id: "user-a", name: "Ana Dona", email: "ana@empresa-a.test", role: "owner" },
  session: null,
  isAuthenticated: true,
  loading: false,
  signIn: never,
  signInWithPasskey: never,
  signInWithPasskeyStep: never,
  signInWithGoogleCredential: never,
  signInWithTotp: never,
  signUp: never,
  signOut: never,
  refreshSession: never,
  listSessions: never,
  renameSession: never,
  revokeSession: never,
  revokeOtherSessions: never,
  setRole: () => undefined,
} as unknown as AuthContextValue;

interface Screen {
  id: string;
  path: string;
  load: () => Promise<ComponentType>;
}

/**
 * F2-I4: entradas do registro que só redirecionam para outra tela coberta aqui. "Contratos" leva a
 * Vendas › Contratos (`src/pages/ContractsPage.test.tsx` confere o destino); a tela de Vendas é
 * coberta pela entrada "vendas".
 */
const REDIRECT_ONLY: ReadonlySet<string> = new Set(["contratos"]);

/** Telas do registro (o Início é da F4) mais as telas próprias de Configurações. */
const SCREENS: Screen[] = [
  ...menuEntries()
    .filter((entry) => entry.id !== "inicio" && !REDIRECT_ONLY.has(entry.id))
    .map((entry) => ({ id: entry.id, path: entry.path, load: () => entry.page().then((m) => m.default) })),
  {
    id: "configuracoes/usuarios-e-perfis",
    path: "/dashboard/configuracoes/usuarios-e-perfis",
    load: () => import("@/pages/settings/AccessProfilesPage").then((m) => m.AccessProfilesPage),
  },
  {
    id: "configuracoes/auditoria",
    path: "/dashboard/configuracoes/auditoria",
    load: () => import("@/pages/settings/AuditPage").then((m) => m.AuditPage),
  },
  {
    id: "configuracoes/integracoes",
    path: "/dashboard/configuracoes/integracoes",
    load: () => import("@/pages/settings/IntegrationsIndexPage").then((m) => m.IntegrationsIndexPage),
  },
];

/**
 * Ajustes que esta tarefa NÃO aplicou porque o arquivo está com outra tarefa agora (regra do
 * implementador: não mexer em arquivo de outra tarefa). Cada caso aqui roda como `it.fails`: quando
 * o coordenador aplicar o trecho do relatório da B7, o caso passa a passar, o `it.fails` fica
 * vermelho e a entrada sai desta lista.
 * (vazia: o ajuste da `AuditPage.tsx` foi aplicado na F1-FIX5)
 */
const PENDING: Readonly<Record<string, readonly Situation[]>> = {};

function caseFor(target: Screen, situation: Situation): typeof it {
  return PENDING[target.id]?.includes(situation) ? (it.fails as unknown as typeof it) : it;
}

async function renderScreen(target: Screen, situation: Situation) {
  fake.situation = situation;
  // F1-FIX12 item 6: a tela de Atendimento lê a carga das conversas da store (fonte única). A
  // carga "carregando" deste teste nunca termina e a store junta pedidos da mesma sessão: cada
  // caso usa uma sessão nova e começa com a caixa zerada.
  useAuthStore.setState({ sessionId: `sessao-${Math.random().toString(36).slice(2)}` });
  useInboxStore.setState({ threads: [], activeId: null, loading: false, error: null, partialError: null, forbidden: false });
  // Pessoa logada com a empresa A escolhida (os clientes de API leem a empresa da sessão).
  useAuthStore.setState({
    selectedCompanyId: tenant.company.id,
    user: { id: "user-a", name: "Ana Dona", email: "ana@empresa-a.test", role: "admin", permissions: [] },
  });
  const Page = await target.load();
  const queryClient = new QueryClient({
    defaultOptions: { queries: { retry: false, refetchOnWindowFocus: false }, mutations: { retry: false } },
  });
  // FUSO-TELAS: as telas que contam o dia leem o fuso da empresa; a empresa A do teste está em Brasília (fuso já lido, só o arranjo).
  queryClient.setQueryData(financeSettingsKeys.timezone(tenant.company.id), { businessTimezone: "America/Sao_Paulo" });
  return render(
    h(QueryClientProvider, { client: queryClient },
      h(AuthContext.Provider, { value: auth },
        h(TenantContext.Provider, { value: { tenant, tenants: [tenant], switchTenant: () => Promise.resolve() } },
          h(MemoryRouter, { initialEntries: [target.path] }, h(Page)),
        ),
      ),
    ),
  );
}

async function expectSingleH1() {
  const headings = await screen.findAllByRole("heading", { level: 1 });
  expect(headings).toHaveLength(1);
}

afterEach(() => {
  fake.situation = "loading";
});

describe.each(SCREENS.map((target) => [target.id, target] as const))("tela %s (F1-B7)", (_id, target) => {
  caseFor(target, "loading")("carregando: cabeçalho e região de status dizendo que está carregando", async () => {
    await renderScreen(target, "loading");
    await expectSingleH1();
    await waitFor(() => {
      const statuses = screen.getAllByRole("status");
      expect(statuses.some((node) => /carregando/i.test(node.textContent ?? ""))).toBe(true);
    });
  });

  caseFor(target, "empty")("vazio: explica e oferece uma ação", async () => {
    await renderScreen(target, "empty");
    await expectSingleH1();
    await waitFor(() => {
      const regions = screen.getAllByRole("status").filter((node) => within(node).queryByRole("heading") !== null);
      expect(
        regions.some((node) => within(node).queryAllByRole("button").length + within(node).queryAllByRole("link").length > 0),
      ).toBe(true);
    });
  });

  caseFor(target, "error")("erro 500: botão Tentar de novo", async () => {
    await renderScreen(target, "error");
    await expectSingleH1();
    expect(await screen.findByRole("button", { name: /tentar de novo/i })).toBeInTheDocument();
  });

  caseFor(target, "forbidden")("erro 403: mensagem de acesso", async () => {
    await renderScreen(target, "forbidden");
    await expectSingleH1();
    expect((await screen.findAllByText(/peça acesso a quem administra a empresa/i)).length).toBeGreaterThan(0);
  });
});
