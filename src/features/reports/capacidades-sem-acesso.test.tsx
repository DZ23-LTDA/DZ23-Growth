import { screen, waitFor, within } from "@testing-library/react";
import { beforeEach, describe, expect, it, vi } from "vitest";

import { expectNoAxeViolations } from "@/test/axe";
import { apiError, apiMock, ok, setViewport } from "@/test/parties";

import { DATASET_TITULOS, definitionView, renderBuilder, savedView } from "./test-utils-builder";
import { MEMBERS, makeExport, makeSchedule } from "./test-utils-envios";

/**
 * F6-FIX-EXPORTA (J2-D25, J2-D26): quem não abre os dados não vê botão que termina em recusa, nem o nome interno do relatório; quem não tem
 * nenhuma fonte não vê "Novo relatório" nem "Novo envio" e lê o motivo. A resposta é a das rotas (prova: `backend/tests/f6-fix-exporta-capacidades.test.ts`).
 */
const http = vi.hoisted(() => ({ get: vi.fn(), post: vi.fn(), patch: vi.fn(), delete: vi.fn() }));
vi.mock("@/lib/api", () => ({ api: http }));
const teamList = vi.hoisted(() => vi.fn());
vi.mock("@/services/team.service", async (importOriginal) => ({ ...(await importOriginal<typeof import("@/services/team.service")>()), TeamApiClient: { list: teamList } }));
vi.mock("@/features/access/useAccess", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/features/access/useAccess")>()), useAccess: () => ({ access: null, status: "ready" as const, can: () => true }),
}));

import { ExportsList } from "./ExportsList";
import { ReportBuilder } from "./ReportBuilder";
import { SavedViews } from "./SavedViews";
import { SchedulesList } from "./SchedulesList";

const NO_DATA = "Sem acesso aos dados deste relatório";
const NO_REPORT = "Relatório sem acesso";
const NO_SOURCE = "Nenhuma fonte de dados está disponível para você, então não dá para criar relatórios nem envios: peça acesso a quem administra a empresa.";
const CLOSED = { open: false, edit: false, archive: true, share: false };
const VENDAS_SEM_ACESSO = definitionView({ capabilities: CLOSED });
const LIBRARY = [{ key: "contas_receber", title: "Contas a receber", module: "finance" }];

/** As respostas exatas do servidor, sem a tabela de apoio que calcula `capabilities`. */
function serve(responses: Record<string, unknown>) {
  const table: Record<string, unknown> = {
    "/api/reports/datasets": { items: [DATASET_TITULOS] }, "/api/reports/library": { items: LIBRARY },
    "/api/reports/definitions": { items: [], capabilities: { create: true, saveView: true } }, ...responses,
  };
  apiMock(http).get.mockImplementation(async (path: string) => {
    if (!(path in table)) throw new Error(`chamada inesperada: GET ${path}`);
    const found = table[path];
    if (found instanceof Error) throw found;
    return ok(found);
  });
}

beforeEach(() => {
  Object.values(http).forEach((fn) => fn.mockReset());
  teamList.mockResolvedValue(MEMBERS);
  setViewport(390);
});

describe("J2-D25: sem acesso aos dados", () => {
  it("Meus relatórios: a frase no lugar de Abrir; nem Editar nem Compartilhar; Arquivar fica; o nome interno do conjunto não aparece", async () => {
    serve({ "/api/reports/definitions": { items: [VENDAS_SEM_ACESSO, definitionView({ id: "d2", name: "Títulos SINTETICO", dataset: "titulos_financeiros" })], capabilities: { create: true, saveView: true } } });
    const { container } = renderBuilder(<ReportBuilder />);
    expect(await screen.findByText(NO_DATA)).toBeInTheDocument();
    for (const action of ["Abrir", "Editar", "Compartilhar com a empresa:"]) expect(screen.queryByRole("button", { name: `${action} ${VENDAS_SEM_ACESSO.name}` })).toBeNull();
    expect(screen.getByRole("button", { name: `Arquivar ${VENDAS_SEM_ACESSO.name}` })).toBeInTheDocument();
    // O outro relatório, com acesso, continua com tudo e com o rótulo do conjunto.
    expect(screen.getByRole("button", { name: "Abrir Títulos SINTETICO" })).toBeInTheDocument();
    expect(await screen.findByText("Títulos financeiros")).toBeInTheDocument();
    expect(screen.getByText("Dados sem acesso")).toBeInTheDocument();
    expect(container).not.toHaveTextContent("vendas_itens");
    await expectNoAxeViolations(container);
  });

  it("Visões salvas: mesma frase na biblioteca e no personalizado, e o relatório aparece como 'Relatório sem acesso'", async () => {
    serve({
      "/api/reports/definitions": { items: [VENDAS_SEM_ACESSO], capabilities: { create: true, saveView: true } },
      "/api/reports/views": {
        capabilities: { create: true, saveView: true }, items: [
          savedView({ id: "v1", name: "Da biblioteca", target: { kind: "biblioteca", reportKey: "relatorio_interno" }, capabilities: CLOSED }),
          savedView({ id: "v2", name: "Do personalizado", target: { kind: "personalizado", definitionId: VENDAS_SEM_ACESSO.id }, capabilities: CLOSED }),
          savedView({ id: "v3", name: "Do arquivado", target: { kind: "personalizado", definitionId: "d9" }, capabilities: CLOSED }),
          savedView({ id: "v4", name: "Com acesso", target: { kind: "biblioteca", reportKey: "contas_receber" } }),
        ],
      },
    });
    const { container } = renderBuilder(<SavedViews />);
    expect(await screen.findByText("Este relatório não está mais disponível para você")).toBeInTheDocument();
    expect(screen.getAllByText(NO_DATA)).toHaveLength(2);
    expect(await screen.findByText(NO_REPORT)).toBeInTheDocument();
    expect(screen.getAllByRole("button", { name: /^Abrir/u }).map((button) => button.getAttribute("aria-label"))).toEqual(["Abrir Com acesso"]);
    expect(screen.getAllByRole("button", { name: /^Arquivar/u })).toHaveLength(4);
    expect(container).not.toHaveTextContent("relatorio_interno");
    await expectNoAxeViolations(container);
  });

  it("Exportações e Envios: 'Relatório sem acesso' no lugar da chave; com a biblioteca fora do ar, só 'Relatório'", async () => {
    setViewport(1280);
    const responses = {
      "/api/reports/exports": { items: [makeExport({ reportKey: "relatorio_interno" })], capabilities: { seeAll: false }, timeZone: "America/Sao_Paulo" },
      "/api/reports/schedules": { items: [makeSchedule({ source: { kind: "biblioteca", reportKey: "relatorio_interno" } })], capabilities: { create: true } },
    };
    for (const Screen of [ExportsList, SchedulesList]) {
      serve(responses);
      const known = renderBuilder(<Screen />);
      expect(await screen.findByText(NO_REPORT)).toBeInTheDocument();
      expect(known.container).not.toHaveTextContent("relatorio_interno");
      known.unmount();

      serve({ ...responses, "/api/reports/library": apiError(500, "INTERNAL", "falhou") });
      const unknown = renderBuilder(<Screen />);
      await screen.findByRole("table");
      await waitFor(() => expect(http.get).toHaveBeenCalledWith("/api/reports/library", expect.anything()));
      expect(screen.queryByText(NO_REPORT)).toBeNull();
      expect(within(screen.getByRole("table")).getAllByText("Relatório").length).toBeGreaterThan(1);
      expect(unknown.container).not.toHaveTextContent("relatorio_interno");
      unknown.unmount();
    }
  });
});

describe("J2-D26: sem nenhuma fonte de dados", () => {
  it("Meus relatórios: não oferece 'Novo relatório' e diz por quê", async () => {
    serve({ "/api/reports/datasets": { items: [] }, "/api/reports/definitions": { items: [], capabilities: { create: false, saveView: true }, createBlocked: "sem_fonte" } });
    renderBuilder(<ReportBuilder />);
    expect(await screen.findByText(NO_SOURCE)).toBeInTheDocument();
    expect(screen.queryByRole("button", { name: "Novo relatório" })).toBeNull();
  });

  it("Envios agendados: não oferece 'Novo envio' e diz por quê", async () => {
    serve({ "/api/reports/library": { items: [] }, "/api/reports/schedules": { items: [], capabilities: { create: false }, createBlocked: "sem_fonte" } });
    renderBuilder(<SchedulesList />);
    expect(await screen.findByText(NO_SOURCE)).toBeInTheDocument();
    expect(screen.queryByRole("button", { name: "Novo envio" })).toBeNull();
  });

  it("Envios agendados com fonte só no construtor: aponta o caminho do personalizado em vez de abrir um formulário vazio", async () => {
    serve({ "/api/reports/library": { items: [] }, "/api/reports/schedules": { items: [], capabilities: { create: true } } });
    renderBuilder(<SchedulesList />);
    expect(await screen.findByText("Para agendar um relatório personalizado, abra-o em Meus relatórios e use “Agendar envio”.")).toBeInTheDocument();
    expect(screen.queryByRole("button", { name: "Novo envio" })).toBeNull();
    expect(screen.queryByText(NO_SOURCE)).toBeNull();
  });

  it("quem não cria por causa do papel ou do perfil não lê o motivo da fonte", async () => {
    serve({ "/api/reports/definitions": { items: [], capabilities: { create: false, saveView: false } } });
    renderBuilder(<ReportBuilder />);
    expect(await screen.findByText("Nenhum relatório personalizado ainda")).toBeInTheDocument();
    expect(screen.queryByText(NO_SOURCE)).toBeNull();
    expect(screen.queryByRole("button", { name: "Novo relatório" })).toBeNull();
  });
});
