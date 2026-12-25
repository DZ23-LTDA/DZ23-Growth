import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { render } from "@testing-library/react";
import type { ReactElement } from "react";
import { MemoryRouter } from "react-router";

import type { AccessAction, AccessGrant, EffectiveAccess } from "../../../backend/shared/src/access-control";
import { TenantContext, type TenantContextValue } from "@/contexts/tenant-context";
import type { TeamMember } from "@/stores/teamStore";
import type { Tenant } from "@/types/tenant";

import type { ReportExportItem, ReportExportList } from "./api-exports";
import type { AuthorizationPreview, ReportSchedule, ScheduleDelivery, ScheduleList } from "./api-schedules";

/**
 * F6-F3 — apoio dos testes das telas de exportações e de envios agendados: provedores (QueryClient REAL, empresa com
 * workspace e vínculo, para o rascunho do formulário), perfis de acesso de verdade (concessões e "só os seus") e as respostas
 * do servidor, todas `SINTETICO`. Os valores são os do plano: segunda-feira 08:00 no fuso da empresa, próximas 3 datas.
 */
const TENANT: TenantContextValue = {
  tenant: {
    company: { id: "empresa-1" },
    workspace: { id: "workspace-1" },
    membership: { userId: "u-dono" },
  } as Tenant,
  tenants: [],
  switchTenant: async () => undefined,
};

export function renderReports(ui: ReactElement, options: { route?: string } = {}) {
  const client = new QueryClient({ defaultOptions: { queries: { retry: false }, mutations: { retry: false } } });
  const view = render(
    <QueryClientProvider client={client}>
      <TenantContext.Provider value={TENANT}>
        <MemoryRouter initialEntries={[options.route ?? "/dashboard/relatorios"]}>{ui}</MemoryRouter>
      </TenantContext.Provider>
    </QueryClientProvider>,
  );
  return { ...view, client };
}

/* ---------------------------------- perfis de acesso ---------------------------------- */

const ALL_ACTIONS: AccessAction[] = ["view", "create", "edit", "delete", "approve"];

function profile(name: string, isOwner: boolean, grants: AccessGrant[]): EffectiveAccess {
  return { profileId: `perfil-${name}`, profileName: name, isOwner, grants, scopes: { bankAccountIds: "all", costCenterIds: "all" } };
}

export const ACCESS = {
  /** Dono: pode tudo, inclusive autorizar. */
  dono: profile("Dono", true, []),
  /** Administrador: relatórios com todas as ações e sem "só os seus". */
  administrador: profile("Administrador", false, [{ resource: "reports", actions: ALL_ACTIONS, ownOnly: false }]),
  /** Financeiro: o perfil pronto do servidor (`presets.ts`): cria, edita e exclui SÓ os seus e não autoriza (R-F6-01). */
  financeiro: profile("Financeiro", false, [{ resource: "reports", actions: ["view", "create", "edit", "delete"], ownOnly: true }]),
  /** Perfil personalizado que edita o de qualquer dono, mas não autoriza. */
  editaTodos: profile("Edita todos", false, [{ resource: "reports", actions: ["view", "create", "edit", "delete"], ownOnly: false }]),
  /** Perfil com "autorizar", mas só nos próprios registros: o servidor recusa, então a tela não mostra "Autorizar". */
  autorizaSoOsSeus: profile("Autoriza só os seus", false, [{ resource: "reports", actions: ALL_ACTIONS, ownOnly: true }]),
  /** Só vê relatórios. */
  leitura: profile("Somente leitura", false, [{ resource: "reports", actions: ["view"], ownOnly: false }]),
  /** Sem a permissão de relatórios (vendedor, atendente). */
  semRelatorios: profile("Vendedor", false, [{ resource: "sales", actions: ["view", "create"], ownOnly: true }]),
} as const;

/* ---------------------------------- respostas do servidor ---------------------------------- */

export const MEMBERS: TeamMember[] = [
  { id: "u-ana", name: "Ana Souza SINTETICO", email: "ana@sintetico.invalid", role: "Administrador", status: "Ativo" },
  { id: "u-bruno", name: "Bruno Lima SINTETICO", email: "bruno@sintetico.invalid", role: "Financeiro", status: "Ativo" },
  { id: "u-carla", name: "Carla Dias SINTETICO", email: "carla@sintetico.invalid", role: "Gerente", status: "Ativo" },
  { id: "u-diego", name: "Diego Rocha SINTETICO", email: "diego@sintetico.invalid", role: "Atendente", status: "Pendente" },
];

const NOW = "2026-12-22T13:30:00.000Z";

export function makeSchedule(overrides: Partial<ReportSchedule> = {}): ReportSchedule {
  return {
    id: "11111111-1111-4111-8111-111111111111",
    name: "Vendas da semana SINTETICO",
    ownerId: "u-dono",
    isMine: true,
    source: { kind: "biblioteca", reportKey: "vendas" },
    filters: { preset: "mes_anterior", canal: "todos", agruparPor: "canal" },
    format: "xlsx",
    frequency: "semanal",
    weekday: 1,
    monthDay: null,
    localTime: "08:00",
    timeZone: "America/Sao_Paulo",
    status: "aguardando_autorizacao",
    version: 1,
    authorizedBy: null,
    authorizedAt: null,
    suspendedReason: null,
    suspendedMessage: null,
    nextOccurrenceAt: null,
    recipients: ["u-ana", "u-bruno"],
    createdAt: NOW,
    updatedAt: NOW,
    capabilities: { edit: true, authorize: true, pause: false, resume: false, close: true },
    ...overrides,
  };
}

export function makePreview(overrides: Partial<AuthorizationPreview["resumo"]> = {}): AuthorizationPreview {
  return {
    previewHash: "a".repeat(64),
    resumo: {
      nome: "Vendas da semana SINTETICO",
      versao: 1,
      fonte: { kind: "biblioteca", reportKey: "vendas", titulo: "Vendas por canal" },
      filtros: { preset: "mes_anterior", canal: "todos", agruparPor: "canal" },
      formato: "xlsx",
      frequencia: { tipo: "semanal", diaSemana: 1, diaMes: null, hora: "08:00", fuso: "America/Sao_Paulo" },
      proximasOcorrencias: [
        { key: "2026-12-28T08:00", at: "2026-12-28T11:00:00.000Z" },
        { key: "2027-01-04T08:00", at: "2027-01-04T11:00:00.000Z" },
        { key: "2027-01-11T08:00", at: "2027-01-11T11:00:00.000Z" },
      ],
      destinatarios: [
        { userId: "u-ana", name: "Ana Souza SINTETICO", temEmail: true },
        { userId: "u-bruno", name: "Bruno Lima SINTETICO", temEmail: true },
      ],
      aviso: "Cada pessoa recebe por e-mail só o nome, o período e o link; o arquivo é gerado com o acesso dela e fica dentro do DZ23.",
      ...overrides,
    },
  };
}

export function makeDelivery(overrides: Partial<ScheduleDelivery> = {}): ScheduleDelivery {
  return {
    id: "d-1",
    scheduleVersion: 1,
    occurrenceKey: "2026-12-21T08:00",
    recipientUserId: "u-ana",
    status: "enviada",
    reason: null,
    exportId: "e-1",
    provider: "simulador",
    createdAt: "2026-12-21T11:00:05.000Z",
    ...overrides,
  };
}

export function makeExport(overrides: Partial<ReportExportItem> = {}): ReportExportItem {
  return {
    id: "aaaaaaaa-1111-4111-8111-111111111111",
    sourceKind: "biblioteca",
    reportKey: "vendas",
    definitionId: null,
    definitionVersion: null,
    format: "csv",
    status: "pronto",
    requestedBy: "u-dono",
    filters: { preset: "mes_anterior" },
    rowCount: 5001,
    byteSize: 420_000,
    errorCode: null,
    createdAt: NOW,
    finishedAt: "2026-12-22T13:31:00.000Z",
    expiresAt: "2026-12-29T13:31:00.000Z",
    capabilities: { download: overrides.status === undefined || overrides.status === "pronto" },
    ...overrides,
  };
}

/* ---------------------------------- `capabilities`, ditas pelo servidor ---------------------------------- */

const has = (access: EffectiveAccess | null, action: AccessAction, anyOwner = false): boolean => access?.isOwner === true
  || (access?.grants.some((grant) => grant.resource === "reports" && grant.actions.includes(action) && !(anyOwner && grant.ownOnly)) ?? false);

/**
 * O servidor falso responde `capabilities` como o de verdade (a regra e a prova dela: `backend/tests/f6-risco-envios-permissoes.test.ts`).
 * `writes: false` = o papel da empresa só lê.
 */
export function schedulesFor(access: EffectiveAccess | null, items: readonly ReportSchedule[], options: { writes?: boolean } = {}): ScheduleList {
  const writes = options.writes ?? true;
  return {
    capabilities: { create: writes && has(access, "create") },
    items: items.map((item) => {
      const touch = (action: AccessAction) => writes && ((item.isMine && has(access, action)) || has(access, action, true));
      const authorizes = writes && has(access, "approve", true);
      const operates = authorizes || (writes && item.isMine && has(access, "edit"));
      return {
        ...item,
        capabilities: {
          edit: item.status !== "encerrado" && touch("edit"), authorize: authorizes && (item.status === "aguardando_autorizacao" || item.status === "suspenso"),
          pause: item.status === "ativo" && operates, resume: item.status === "pausado" && operates, close: item.status !== "encerrado" && touch("delete"),
        },
      };
    }),
  };
}

export const exportsFor = (access: EffectiveAccess | null, items: readonly ReportExportItem[], timeZone: string | null): ReportExportList =>
  ({ items: [...items], timeZone, capabilities: { seeAll: has(access, "approve", true) } });
