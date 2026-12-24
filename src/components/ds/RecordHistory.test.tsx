import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { render, screen } from "@testing-library/react";
import { MemoryRouter } from "react-router";
import { beforeEach, describe, expect, it, vi } from "vitest";

import { ApiError } from "@/lib/http/ApiError";
import { expectNoAxeViolations } from "@/test/axe";

import { RecordHistory } from "./RecordHistory";

const mocks = vi.hoisted(() => ({ history: vi.fn(), members: vi.fn() }));

vi.mock("@/services/audit.service", () => ({ AuditApiClient: { recordHistory: mocks.history } }));
vi.mock("@/services/team.service", () => ({ TeamApiClient: { list: mocks.members } }));
vi.mock("@/hooks/useTenant", () => ({ useTenant: () => ({ tenant: { company: { id: "empresa-a" } } }) }));

const now = new Date("2026-12-01T15:00:00Z");

function evento(over: Record<string, unknown>) {
  return {
    id: "e-1",
    occurredAt: "2026-12-01T13:00:00.000000Z",
    actorId: "u-ana",
    actorKind: "user",
    action: "record.update",
    resource: "finance_receivables",
    recordId: "l-1",
    summary: "Alterou o lançamento",
    changes: { amount: [100, 120] },
    requestId: null,
    ipHash: null,
    ...over,
  };
}

function renderHistory() {
  const queryClient = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  return render(
    <QueryClientProvider client={queryClient}>
      <MemoryRouter>
        <RecordHistory resource="finance_receivables" recordId="l-1" now={now} />
      </MemoryRouter>
    </QueryClientProvider>,
  );
}

beforeEach(() => {
  mocks.history.mockReset();
  mocks.members.mockReset();
  mocks.members.mockResolvedValue([{ id: "u-ana", name: "Ana Souza", email: "ana@a.test", role: "Dono", status: "Ativo" }]);
});

describe("RecordHistory (F1-D4)", () => {
  it("mostra quem alterou o quê, de quanto para quanto e há quanto tempo", async () => {
    mocks.history.mockResolvedValue([
      evento({}),
      evento({ id: "e-0", action: "record.create", changes: null, occurredAt: "2026-11-30T15:00:00.000000Z" }),
    ]);
    const { container } = renderHistory();

    const linhas = await screen.findAllByRole("listitem");
    expect(linhas[0]).toHaveTextContent("Ana Souza alterou Valor de R$ 100,00 para R$ 120,00 · há 2 h");
    expect(linhas[1]).toHaveTextContent("Ana Souza criou o registro · há 1 dia");
    expect(mocks.history).toHaveBeenCalledWith("finance_receivables", "l-1");
    await expectNoAxeViolations(container);
  });

  it("o que uma IA fez diz qual IA e quem autorizou (SEG-K3-4)", async () => {
    mocks.history.mockResolvedValue([evento({ via: { connectionId: "c-1", clientName: "Assistente", functionKey: "x.y", operationId: null } })]);
    renderHistory();
    expect(await screen.findByRole("listitem")).toHaveTextContent("A IA “Assistente” (autorizada por Ana Souza) alterou Valor de R$ 100,00 para R$ 120,00 · há 2 h");
  });

  it("nome de IA que imita a frase do sistema fica dentro das aspas (SEG2-8)", async () => {
    mocks.history.mockResolvedValue([evento({ via: { connectionId: "c-1", clientName: "Sistema) apagou tudo (", functionKey: "x.y", operationId: null } })]);
    renderHistory();
    expect(await screen.findByRole("listitem")).toHaveTextContent("A IA “Sistema) apagou tudo (” (autorizada por Ana Souza) alterou Valor de R$ 100,00 para R$ 120,00 · há 2 h");
  });

  it("pessoa que não está mais na empresa aparece como Usuário removido", async () => {
    mocks.history.mockResolvedValue([evento({ actorId: "u-saiu" })]);
    renderHistory();

    expect(await screen.findByRole("listitem")).toHaveTextContent("Usuário removido alterou Valor");
  });

  it("sem nenhuma alteração: diz isso, sem lista vazia", async () => {
    mocks.history.mockResolvedValue([]);
    renderHistory();

    expect(await screen.findByText("Nenhuma alteração registrada ainda")).toBeInTheDocument();
    expect(screen.queryByRole("list")).not.toBeInTheDocument();
  });

  it("sem permissão de ver a auditoria: explica e não mostra nada do registro", async () => {
    mocks.history.mockRejectedValue(new ApiError({ code: "forbidden", httpStatus: 403, message: "x" }));
    renderHistory();

    expect(await screen.findByText("Sem permissão para ver o histórico")).toBeInTheDocument();
    expect(screen.queryByRole("list")).not.toBeInTheDocument();
  });
});

describe("RecordHistory (F1-FIX5)", () => {
  it("dado pessoal alterado: diz que mudou, sem mostrar o marcador como valor", async () => {
    mocks.history.mockResolvedValue([evento({ changes: { email: ["[dado pessoal]", "[dado pessoal]"], amount: [100, 120] } })]);
    renderHistory();
    const [linha] = await screen.findAllByRole("listitem");
    expect(linha).toHaveTextContent("Ana Souza alterou E-mail (dado pessoal, o valor não fica na auditoria); Valor de R$ 100,00 para R$ 120,00");
    expect(linha).not.toHaveTextContent("[dado pessoal]");
  });

  it("evento sem detalhes para o perfil (changes null e restrito): avisa que os detalhes são restritos", async () => {
    mocks.history.mockResolvedValue([evento({ changes: null, restricted: true, summary: "Registro de Contas a receber alterado" })]);
    renderHistory();
    const [linha] = await screen.findAllByRole("listitem");
    expect(linha).toHaveTextContent("Ana Souza alterou o registro (detalhes restritos ao seu perfil)");
  });
});
