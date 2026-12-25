import { screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { beforeEach, describe, expect, it, vi } from "vitest";

import { expectNoAxeViolations } from "@/test/axe";
import { apiError, apiMock } from "@/test/parties";

import { renderBuilder, serveApi, type FakeCall, type FakeHandler } from "./test-utils-builder";
import { definitionView, savedView } from "./test-utils-builder";

const http = vi.hoisted(() => ({ get: vi.fn(), post: vi.fn(), patch: vi.fn(), delete: vi.fn() }));
vi.mock("@/lib/api", () => ({ api: http }));
const toast = vi.hoisted(() => ({ error: vi.fn(), success: vi.fn(), warning: vi.fn(), info: vi.fn() }));
vi.mock("sonner", () => ({ toast }));

import { ShareConfirmDialog } from "./ShareConfirmDialog";

const DEF_ID = "d1d1d1d1-1111-4111-8111-111111111111";
const VIEW_ID = "a1a1a1a1-1111-4111-8111-111111111111";
const NOTICE = "Compartilhar leva só a configuração: cada pessoa vê o relatório com o próprio acesso.";

const definitionPreview = (overrides: Record<string, unknown> = {}) => ({
  preview: {
    definitionId: DEF_ID, version: 1, name: "Vendas por produto SINTETICO", description: null, dataset: "vendas_itens", datasetLabel: "Vendas por item",
    dimensions: ["Produto"], measures: ["Faturamento após descontos"], filters: ["Canais"], period: { preset: "mes_atual" }, comparison: "nenhuma", audience: "empresa", notice: NOTICE,
    ...overrides,
  },
  previewHash: "a".repeat(64),
});

const viewPreview = () => ({
  preview: { viewId: VIEW_ID, version: 1, name: "Vendas do mês SINTETICO", target: { kind: "biblioteca", reportKey: "vendas" }, filters: { preset: "mes_atual", canal: "pdv" }, comparison: "periodo_anterior", audience: "empresa", notice: NOTICE },
  previewHash: "c".repeat(64),
});

let calls: FakeCall[] = [];
const serve = (table: Record<string, FakeHandler>) => { calls = serveApi(apiMock(http), table); };
const sharedBodies = () => calls.filter((call) => call.method === "POST" && call.path.endsWith("/share")).map((call) => call.body);

beforeEach(() => {
  Object.values(http).forEach((fn) => fn.mockReset());
  toast.error.mockReset();
  toast.success.mockReset();
});

describe("ShareConfirmDialog — a prévia vem antes, e a confirmação leva o previewHash", () => {
  it("mostra o que vai e para quem; só confirma depois da prévia chegar", async () => {
    serve({ [`POST /api/reports/definitions/:id/share/preview`]: () => definitionPreview() });
    renderBuilder(<ShareConfirmDialog kind="definition" id={DEF_ID} open onOpenChange={() => undefined} />);

    const dialog = await screen.findByRole("dialog", { name: "Compartilhar com a empresa" });
    expect(await within(dialog).findByText("Vendas por produto SINTETICO")).toBeInTheDocument();
    expect(within(dialog).getByText(/Vendas por item/u)).toBeInTheDocument();
    expect(within(dialog).getByText(/Produto/u)).toBeInTheDocument();
    expect(within(dialog).getByText(/Faturamento após descontos/u)).toBeInTheDocument();
    expect(within(dialog).getByText(/Mês atual/u)).toBeInTheDocument();
    expect(within(dialog).getByText(/Toda a empresa/u)).toBeInTheDocument();
    expect(within(dialog).getByText(NOTICE)).toBeInTheDocument();
    expect(within(dialog).getByRole("button", { name: "Compartilhar com a empresa" })).toBeEnabled();
    expect(sharedBodies()).toEqual([]);
  });

  it("confirmar envia o previewHash da prévia exibida e avisa que compartilhou", async () => {
    const onShared = vi.fn();
    const onOpenChange = vi.fn();
    serve({
      "POST /api/reports/definitions/:id/share/preview": () => definitionPreview(),
      "POST /api/reports/definitions/:id/share": () => ({ definition: definitionView({ visibility: "empresa" }), replayed: false }),
    });
    renderBuilder(<ShareConfirmDialog kind="definition" id={DEF_ID} open onOpenChange={onOpenChange} onShared={onShared} />);

    const dialog = await screen.findByRole("dialog");
    await within(dialog).findByText("Vendas por produto SINTETICO");
    await userEvent.setup().click(within(dialog).getByRole("button", { name: "Compartilhar com a empresa" }));

    await waitFor(() => expect(onShared).toHaveBeenCalledTimes(1));
    expect(sharedBodies()).toEqual([{ previewHash: "a".repeat(64) }]);
    expect(onOpenChange).toHaveBeenCalledWith(false);
    expect(toast.success).toHaveBeenCalledWith(expect.stringMatching(/compartilhad/u));
  });

  it("409 REPORT_PREVIEW_STALE: 'A definição mudou. Confira de novo.', a prévia nova é carregada e a próxima confirmação leva o hash novo", async () => {
    let previews = 0;
    let shares = 0;
    serve({
      "POST /api/reports/definitions/:id/share/preview": () => {
        previews += 1;
        return previews === 1 ? definitionPreview() : { ...definitionPreview({ name: "Vendas por produto (editada) SINTETICO", version: 2 }), previewHash: "d".repeat(64) };
      },
      "POST /api/reports/definitions/:id/share": () => {
        shares += 1;
        if (shares === 1) throw apiError(409, "REPORT_PREVIEW_STALE", "O item mudou depois da prévia. Abra a prévia de novo, confira e confirme.");
        return { definition: definitionView({ visibility: "empresa" }), replayed: false };
      },
    });
    const onShared = vi.fn();
    renderBuilder(<ShareConfirmDialog kind="definition" id={DEF_ID} open onOpenChange={() => undefined} onShared={onShared} />);
    const user = userEvent.setup();

    const dialog = await screen.findByRole("dialog");
    await within(dialog).findByText("Vendas por produto SINTETICO");
    await user.click(within(dialog).getByRole("button", { name: "Compartilhar com a empresa" }));

    expect(await within(dialog).findByText("A definição mudou. Confira de novo.")).toBeInTheDocument();
    expect(onShared).not.toHaveBeenCalled();
    expect(await within(dialog).findByText("Vendas por produto (editada) SINTETICO")).toBeInTheDocument();

    await user.click(within(dialog).getByRole("button", { name: "Compartilhar com a empresa" }));
    await waitFor(() => expect(onShared).toHaveBeenCalledTimes(1));
    expect(sharedBodies()).toEqual([{ previewHash: "a".repeat(64) }, { previewHash: "d".repeat(64) }]);
  });

  it("perfil sem permissão (403): mostra a mensagem do servidor e não deixa confirmar", async () => {
    serve({ "POST /api/reports/definitions/:id/share/preview": () => { throw apiError(403, "ACCESS_OWN_ONLY", "Só o dono e o administrador compartilham com a empresa. Peça a um deles para compartilhar."); } });
    renderBuilder(<ShareConfirmDialog kind="definition" id={DEF_ID} open onOpenChange={() => undefined} />);

    const dialog = await screen.findByRole("dialog");
    expect(await within(dialog).findByRole("alert")).toHaveTextContent("Só o dono e o administrador compartilham com a empresa");
    expect(within(dialog).queryByRole("button", { name: "Compartilhar com a empresa" })).toBeNull();
  });

  it("visão: usa as rotas das visões, mostra o filtro do relatório pelo rótulo e, se estourar, diz 'A visão mudou'", async () => {
    serve({
      "POST /api/reports/views/:id/share/preview": () => viewPreview(),
      "POST /api/reports/views/:id/share": () => { throw apiError(409, "REPORT_PREVIEW_STALE", "O item mudou depois da prévia."); },
    });
    renderBuilder(<ShareConfirmDialog kind="view" id={VIEW_ID} targetTitle="Vendas por canal" open onOpenChange={() => undefined} />);
    const dialog = await screen.findByRole("dialog");
    await within(dialog).findByText("Vendas do mês SINTETICO");
    expect(within(dialog).getByText(/Vendas por canal/u)).toBeInTheDocument();
    expect(within(dialog).getByText(/Canal: Caixa \(PDV\)/u)).toBeInTheDocument();
    expect(within(dialog).getByText(/Período anterior/u)).toBeInTheDocument();

    await userEvent.setup().click(within(dialog).getByRole("button", { name: "Compartilhar com a empresa" }));
    expect(await within(dialog).findByText("A visão mudou. Confira de novo.")).toBeInTheDocument();
  });

  it("visão de relatório personalizado ainda privado: a mensagem do servidor diz o próximo passo", async () => {
    serve({ "POST /api/reports/views/:id/share/preview": () => { throw apiError(409, "REPORT_VIEW_DEFINITION_PRIVATE", "O relatório personalizado desta visão ainda é privado. Compartilhe o relatório com a empresa antes da visão."); } });
    renderBuilder(<ShareConfirmDialog kind="view" id={savedView().id} open onOpenChange={() => undefined} />);
    const dialog = await screen.findByRole("dialog");
    expect(await within(dialog).findByRole("alert")).toHaveTextContent("Compartilhe o relatório com a empresa antes da visão");
  });

  it("Cancelar fecha sem compartilhar; não tem violação de acessibilidade", async () => {
    const onOpenChange = vi.fn();
    serve({ "POST /api/reports/definitions/:id/share/preview": () => definitionPreview() });
    renderBuilder(<ShareConfirmDialog kind="definition" id={DEF_ID} open onOpenChange={onOpenChange} />);
    const dialog = await screen.findByRole("dialog");
    await within(dialog).findByText("Vendas por produto SINTETICO");
    await expectNoAxeViolations(document.body);
    await userEvent.setup().click(within(dialog).getByRole("button", { name: "Cancelar" }));
    expect(onOpenChange).toHaveBeenCalledWith(false);
    expect(sharedBodies()).toEqual([]);
  });
});
