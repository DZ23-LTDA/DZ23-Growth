import { fireEvent, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { useState } from "react";
import { beforeEach, describe, expect, it, vi } from "vitest";

import { api } from "@/lib/api";
import { expectNoAxeViolations } from "@/test/axe";
import type { FakeAccessOptions } from "@/test/access";

import { PartyDetail } from "./PartyDetail";
import { apiError, apiMock, makeParty, makeSummary, ok, renderWithProviders, routeApi } from "@/test/parties";

vi.mock("@/lib/api", () => ({ api: { get: vi.fn(), post: vi.fn(), patch: vi.fn(), delete: vi.fn() } }));
vi.mock("sonner", () => ({ toast: { success: vi.fn(), error: vi.fn() } }));
vi.mock("@/components/ds/RecordHistory", () => ({
  RecordHistory: ({ resource, recordId }: { resource: string; recordId: string }) => <p>{`histórico de ${resource}/${recordId}`}</p>,
}));
const accessState = vi.hoisted(() => ({ options: {} as FakeAccessOptions }));
vi.mock("@/features/access/useAccess", async () => {
  const { fakeAccess } = await import("@/test/access");
  return { useAccess: () => fakeAccess(accessState.options) };
});

const mockedApi = apiMock(api);
const PARTY = makeParty({ addresses: [{ kind: "principal", city: "Campinas", state: "SP" }] });
const state = vi.hoisted(() => ({ summary: null as unknown, party: null as unknown }));

function defaultRoutes() {
  routeApi(mockedApi, {
    get: (path) => {
      if (path === `/api/parties/${PARTY.id}`) return ok(state.party ?? PARTY);
      if (path === `/api/parties/${PARTY.id}/summary`) {
        if (state.summary instanceof Error) throw state.summary;
        return ok(state.summary ?? makeSummary());
      }
      if (path === `/api/parties/${PARTY.id}/credit-checks`) return ok({ items: [] });
      if (path === `/api/parties/${PARTY.id}/personal-data`) return ok({ cadastro: { nome: "Maria Souza" } });
      if (path === "/api/privacy/subject-requests") return ok({ items: [], total: 0, page: 1, pageSize: 50 });
      if (path === "/api/sales/documents") {
        return ok({ items: [{ id: "s1", kind: "venda", number: 12, status: "confirmada", issueDate: "2026-11-10", totals: { totalCents: 15990 } }], total: 1 });
      }
      // F2-G8: títulos da pessoa pela rota própria (F2-FIX7); o servidor já filtra a pessoa.
      if (path === `/api/parties/${PARTY.id}/receivables`) {
        return ok({ items: [
          { id: "f1", description: "Venda nº 12 · parcela 1/1", amountCents: 15990, paidCents: 0, openCents: 15990, dueDate: "2026-12-10", status: "aberta", origin: "venda", saleId: "s1", saleNumber: 12, installment: 1, installments: 1 },
        ], total: 1, page: 1, pageSize: 20 });
      }
      throw new Error(`GET inesperado ${path}`);
    },
  });
}

function renderDetail() {
  const onEdit = vi.fn();
  const onDeleted = vi.fn();
  const view = renderWithProviders(
    <PartyDetail partyId={PARTY.id} open onOpenChange={vi.fn()} onEdit={onEdit} onDeleted={onDeleted} />,
  );
  return { ...view, onEdit, onDeleted };
}

async function openTab(name: string) {
  await userEvent.click(await screen.findByRole("tab", { name }));
}

describe("PartyDetail — ficha 360° (F2-G1)", () => {
  beforeEach(() => {
    accessState.options = {};
    state.summary = null;
    state.party = null;
    for (const fn of Object.values(mockedApi)) fn.mockReset();
    defaultRoutes();
  });

  it("R27 (P9): a ficha mostra o tipo de comprador do órgão público e, sem resposta, pede para completar", async () => {
    state.party = { ...PARTY, kind: "pj", name: "Prefeitura Municipal SINTETICO", buyerType: "municipio" };
    const { unmount } = renderDetail();
    expect(await screen.findByText("Tipo de comprador")).toBeInTheDocument();
    expect(screen.getByText("Prefeitura, órgão, autarquia ou fundação municipal")).toBeInTheDocument();
    unmount();
    state.party = { ...PARTY, kind: "pj", name: "Prefeitura Municipal SINTETICO" };
    renderDetail();
    expect(await screen.findByText(/Falta responder/u)).toBeInTheDocument();
  });
  it("R27: a ficha pede a resposta de quem o nome não decide, e não pede da empresa limitada", async () => {
    state.party = { ...PARTY, kind: "pj", name: "Hospital Santa SINTETICO" };
    const { unmount } = renderDetail();
    expect(await screen.findByText(/^Falta responder\. Edite o cadastro/u)).toBeInTheDocument();
    unmount();
    state.party = { ...PARTY, kind: "pj", name: "Comércio SINTETICO Ltda" };
    renderDetail();
    await screen.findByRole("dialog", { name: "Comércio SINTETICO Ltda" });
    expect(screen.queryByText("Tipo de comprador")).toBeNull();
  });
  it("cliente sem vendas: \"R$ 0,00\" e \"Nenhuma venda\" no Resumo (zero real, não erro)", async () => {
    renderDetail();
    const panel = await screen.findByRole("dialog", { name: "Maria Souza" });
    const total = await within(panel).findByRole("group", { name: "Total vendido" });
    expect(total).toHaveTextContent("R$ 0,00");
    expect(total).toHaveTextContent("Nenhuma venda");
    expect(within(panel).getByRole("group", { name: "Última compra" })).toHaveTextContent("Nenhuma compra ainda");
    expect(panel).toHaveTextContent("Campinas/SP");
  });

  it("resumo indisponível mostra \"—\" (nunca zero) com como tentar de novo", async () => {
    state.summary = apiError(500, "INTERNAL", "Falhou");
    renderDetail();
    const total = await screen.findByRole("group", { name: "Total vendido" });
    await waitFor(() => expect(total).toHaveTextContent("—"));
    expect(total).not.toHaveTextContent("R$ 0,00");
    expect(within(total).getByText("Valor indisponível")).toBeInTheDocument();
  });

  it("parte sem acesso (restricted) diz \"Sem acesso\" em vez de zero", async () => {
    state.summary = makeSummary({ openReceivablesCents: null, overdueReceivablesCents: null, restricted: ["receivables"] });
    renderDetail();
    const open = await screen.findByRole("group", { name: "Em aberto" });
    await waitFor(() => expect(open).toHaveTextContent("Sem acesso"));
    expect(open).not.toHaveTextContent("R$ 0,00");
  });

  it("FIX-O22C: o cartão \"Atrasado\" diz que soma contas a receber vencidas de qualquer origem (não só parcelas de vendas)", async () => {
    state.summary = makeSummary({ overdueReceivablesCents: 4400 });
    renderDetail();
    const overdue = await screen.findByRole("group", { name: "Atrasado" });
    await waitFor(() => expect(overdue).toHaveTextContent("R$ 44,00"));
    expect(within(overdue).getByTitle("Fonte: Contas a receber vencidas hoje deste cadastro")).toBeInTheDocument();
    expect(within(overdue).queryByTitle(/Parcelas vencidas das vendas/u)).not.toBeInTheDocument();
  });

  it("vendedor sem credit_checks.view vê só a situação na aba Crédito (nenhum histórico pedido)", async () => {
    accessState.options = { denyActions: [["credit_checks", "view"], ["credit_checks", "create"]] };
    state.party = makeParty({ creditStatus: "atencao" });
    state.summary = makeSummary({ creditStatus: "atencao" });
    renderDetail();
    await openTab("Crédito");
    expect(await screen.findByText("Atenção")).toBeInTheDocument();
    expect(screen.getByText(/só a situação/u)).toBeInTheDocument();
    expect(mockedApi.get.mock.calls.some(([path]) => String(path).endsWith("/credit-checks"))).toBe(false);
  });

  it("aba Vendas lista as vendas da pessoa (consulta filtrada por partyId)", async () => {
    renderDetail();
    await openTab("Vendas");
    expect(await screen.findByText(/Venda nº 12/u)).toBeInTheDocument();
    expect(screen.getByText("R$ 159,90")).toBeInTheDocument();
    const call = mockedApi.get.mock.calls.find(([path]) => path === "/api/sales/documents");
    expect(call?.[1]).toMatchObject({ query: { partyId: PARTY.id } });
  });

  it("sem acesso a vendas e ao financeiro, as abas explicam e não pedem nada ao servidor", async () => {
    accessState.options = { deny: ["sales", "finance_receivables"] };
    renderDetail();
    await openTab("Vendas");
    expect(await screen.findByText(/Seu perfil não inclui vendas/u)).toBeInTheDocument();
    await openTab("Financeiro");
    expect(await screen.findByText(/Seu perfil não inclui contas a receber/u)).toBeInTheDocument();
    const paths = mockedApi.get.mock.calls.map(([path]) => path);
    expect(paths).not.toContain("/api/sales/documents");
    expect(paths).not.toContain("/api/finance");
    expect(paths).not.toContain(`/api/parties/${PARTY.id}/receivables`);
  });

  it("aba Financeiro lê os títulos da pessoa na rota própria e liga o título à venda (F2-G8)", async () => {
    renderDetail();
    await openTab("Financeiro");
    expect(await screen.findByText("Venda nº 12 · parcela 1/1")).toBeInTheDocument();
    expect(screen.getByRole("link", { name: "Venda nº 12" })).toHaveAttribute("href", "/dashboard/vendas?documento=s1");
    const paths = mockedApi.get.mock.calls.map(([path]) => path);
    expect(paths).not.toContain("/api/finance");
  });

  it("aba Histórico mostra a trilha do cadastro", async () => {
    renderDetail();
    await openTab("Histórico");
    expect(await screen.findByText(`histórico de parties/${PARTY.id}`)).toBeInTheDocument();
  });

  it("LGPD: sem privacy_requests.approve não há \"Baixar dados do titular\"", async () => {
    accessState.options = { denyActions: [["privacy_requests", "approve"]] };
    renderDetail();
    await screen.findByRole("dialog", { name: "Maria Souza" });
    expect(screen.queryByRole("button", { name: "Baixar dados do titular" })).not.toBeInTheDocument();
  });

  it("LGPD: com privacy_requests.approve, baixa o JSON do titular", async () => {
    const createObjectURL = vi.fn(() => "blob:titular");
    const revokeObjectURL = vi.fn();
    Object.defineProperty(URL, "createObjectURL", { configurable: true, writable: true, value: createObjectURL });
    Object.defineProperty(URL, "revokeObjectURL", { configurable: true, writable: true, value: revokeObjectURL });
    const click = vi.spyOn(HTMLAnchorElement.prototype, "click").mockImplementation(() => {});
    renderDetail();
    // F2-H4: o botão mudou para a aba Privacidade.
    await openTab("Privacidade");
    await userEvent.click(await screen.findByRole("button", { name: "Baixar dados do titular" }));
    await waitFor(() => expect(createObjectURL).toHaveBeenCalledTimes(1));
    expect(mockedApi.get).toHaveBeenCalledWith(`/api/parties/${PARTY.id}/personal-data`, expect.anything());
    expect(click).toHaveBeenCalled();
  });

  it("cadastro anonimizado (LGPD): aviso com a guarda legal, sem crédito", async () => {
    state.party = makeParty({ name: "Titular anonimizado LGPD-2026-000001", document: undefined, anonymizedAt: "2026-11-30T12:00:00.000Z", retentionUntil: "2031-11-30" });
    state.summary = makeSummary({ anonymized: true, creditStatus: null });
    renderDetail();
    const panel = await screen.findByRole("dialog", { name: "Titular anonimizado LGPD-2026-000001" });
    expect(within(panel).getByText(/anonimizado a pedido do titular/u)).toHaveTextContent("30/11/2031");
    await openTab("Crédito");
    expect(await screen.findByText(/não há dados de crédito/u)).toBeInTheDocument();
  });

  it("sem editar nem excluir: os botões somem; com: Editar chama a edição", async () => {
    accessState.options = { denyActions: [["customers", "edit"], ["customers", "delete"]] };
    const first = renderDetail();
    await screen.findByRole("dialog", { name: "Maria Souza" });
    expect(screen.queryByRole("button", { name: "Editar" })).not.toBeInTheDocument();
    expect(screen.queryByRole("button", { name: "Excluir" })).not.toBeInTheDocument();
    first.unmount();

    accessState.options = {};
    const { onEdit } = renderDetail();
    await userEvent.click(await screen.findByRole("button", { name: "Editar" }));
    expect(onEdit).toHaveBeenCalledWith(expect.objectContaining({ id: PARTY.id }));
  });

  it("excluir pessoa com vendas: mostra o motivo e oferece inativar", async () => {
    const user = userEvent.setup();
    mockedApi.delete.mockRejectedValue(apiError(409, "PARTY_IN_USE", "Esta pessoa tem vendas. Inative em vez de excluir."));
    mockedApi.patch.mockResolvedValue(ok(makeParty({ active: false })));
    renderDetail();
    await user.click(await screen.findByRole("button", { name: "Excluir" }));
    await user.click(await screen.findByRole("button", { name: "Excluir cadastro" }));
    expect(await screen.findByText("Esta pessoa tem vendas. Inative em vez de excluir.")).toBeInTheDocument();
    await user.click(screen.getByRole("button", { name: "Inativar cadastro" }));
    await waitFor(() => expect(mockedApi.patch).toHaveBeenCalledWith(`/api/parties/${PARTY.id}`, { active: false }, expect.anything()));
  });

  it("F2-FIX14: o aviso \"esta pessoa tem vendas\" some ao abrir OUTRA pessoa no mesmo painel", async () => {
    const user = userEvent.setup();
    const OTHER = makeParty({ id: "22222222-2222-4222-8222-222222222222", name: "João Lima" });
    const base = mockedApi.get.getMockImplementation()!;
    mockedApi.get.mockImplementation(async (path: string, arg?: unknown) => {
      if (path === `/api/parties/${OTHER.id}`) return ok(OTHER);
      return base(path.replace(OTHER.id, PARTY.id), arg);
    });
    mockedApi.delete.mockRejectedValue(apiError(409, "PARTY_IN_USE", "Esta pessoa tem vendas. Inative em vez de excluir."));
    function Switcher() {
      const [id, setId] = useState(PARTY.id);
      return (
        <>
          <button type="button" onClick={() => setId(OTHER.id)}>abrir João</button>
          <PartyDetail partyId={id} open onOpenChange={vi.fn()} onEdit={vi.fn()} onDeleted={vi.fn()} />
        </>
      );
    }
    renderWithProviders(<Switcher />);
    await user.click(await screen.findByRole("button", { name: "Excluir" }));
    await user.click(await screen.findByRole("button", { name: "Excluir cadastro" }));
    expect(await screen.findByText("Esta pessoa tem vendas. Inative em vez de excluir.")).toBeInTheDocument();
    // Painel aberto: troca a pessoa por fora do painel (como a lista faz ao clicar em outra linha).
    fireEvent.click(screen.getByRole("button", { name: "abrir João", hidden: true }));
    await screen.findByRole("dialog", { name: "João Lima" });
    expect(screen.queryByText("Esta pessoa tem vendas. Inative em vez de excluir.")).toBeNull();
    expect(screen.queryByRole("button", { name: "Inativar cadastro" })).toBeNull();
  });

  it("LGPD (F2-H4): aba Privacidade aparece com privacy_requests e some sem nenhuma ação", async () => {
    const first = renderDetail();
    await openTab("Privacidade");
    expect(await screen.findByText("Nenhum pedido deste titular ainda.")).toBeInTheDocument();
    first.unmount();
    mockedApi.get.mockClear();

    accessState.options = { deny: ["privacy_requests"] };
    renderDetail();
    await screen.findByRole("tab", { name: "Resumo" });
    expect(screen.queryByRole("tab", { name: "Privacidade" })).not.toBeInTheDocument();
    expect(mockedApi.get.mock.calls.some(([path]) => path === "/api/privacy/subject-requests")).toBe(false);
  });

  it("LGPD (F2-H4): cadastro anonimizado não oferece Excluir nem Editar", async () => {
    state.party = makeParty({ name: "Titular anonimizado LGPD-2026-000001", document: undefined, anonymizedAt: "2026-11-30T12:00:00.000Z" });
    state.summary = makeSummary({ anonymized: true, creditStatus: null });
    renderDetail();
    await screen.findByRole("dialog", { name: "Titular anonimizado LGPD-2026-000001" });
    expect(screen.queryByRole("button", { name: "Excluir" })).not.toBeInTheDocument();
    expect(screen.queryByRole("button", { name: "Editar" })).not.toBeInTheDocument();
  });

  it("LGPD (F2-FIX7): excluir quem foi anonimizado em outra tela recebe 409 e a ficha se atualiza", async () => {
    const user = userEvent.setup();
    mockedApi.delete.mockRejectedValue(apiError(409, "PARTY_ANONYMIZED", "Este cadastro foi anonimizado a pedido do titular (LGPD) e não pode mais ser alterado nem excluído."));
    renderDetail();
    await user.click(await screen.findByRole("button", { name: "Excluir" }));
    state.party = makeParty({ name: "Titular anonimizado LGPD-2026-000009", document: undefined, anonymizedAt: "2026-12-02T12:00:00.000Z" });
    await user.click(await screen.findByRole("button", { name: "Excluir cadastro" }));
    expect(await screen.findByRole("dialog", { name: "Titular anonimizado LGPD-2026-000009" })).toBeInTheDocument();
    expect(screen.getByText(/anonimizado a pedido do titular/u)).toBeInTheDocument();
  });

  it("sem violações de acessibilidade (axe)", async () => {
    renderDetail();
    const panel = await screen.findByRole("dialog", { name: "Maria Souza" });
    await within(panel).findByRole("group", { name: "Total vendido" });
    await expectNoAxeViolations(panel);
  });
});
