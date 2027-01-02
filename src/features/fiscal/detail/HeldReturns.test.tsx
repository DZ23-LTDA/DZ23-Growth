import { screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { beforeEach, describe, expect, it, vi } from "vitest";

import { api } from "@/lib/api";
import { expectNoAxeViolations } from "@/test/axe";
import { apiError, apiMock, ok, routeApi, setViewport } from "@/test/parties";

import { renderFiscal } from "../test-utils";
import { makeDetail } from "./detail-test-support";
import { HeldReturns } from "./HeldReturns";
import { makeHeld } from "./returns-test-support";

import type { HeldReturn, RelatedReturn } from "./returns-api";

vi.mock("@/lib/api", () => ({ api: { get: vi.fn(), post: vi.fn(), patch: vi.fn(), delete: vi.fn() } }));

const mockedApi = apiMock(api);
const base = "/api/fiscal/v2/returns/pedido-guardado-1";
let blocked: boolean;
let refuse: (() => never) | null;

const related = (held: HeldReturn): RelatedReturn => ({ requestId: held.requestId, kind: "devolucao", factDate: "2027-01-15", createdAt: held.heldAt, createdBy: "dono-1",
  lines: [{ itemId: "1", quantity: "3" }], complement: null, document: null, held });
const show = (props: { held?: HeldReturn; canIssue?: boolean; canUndo?: boolean } = {}) => renderFiscal(
  <HeldReturns documentId="nota-1" returns={[related(props.held ?? makeHeld())]} canIssue={props.canIssue ?? true} canUndo={props.canUndo ?? true} />, "/dashboard/fiscal/nota-1");
const posts = (path: string) => mockedApi.post.mock.calls.filter((call) => call[0] === path);

beforeEach(() => {
  vi.clearAllMocks();
  setViewport(1280);
  blocked = false;
  refuse = null;
  routeApi(mockedApi, {
    get: () => ok({}),
    post: (path) => {
      if (path === `${base}/preview`) {
        return ok({ preview: { previewHash: "c".repeat(64), factDate: "2027-01-15", ...(blocked ? { blocked: true } : {}), original: { source: "emitida", documentId: "nota-1", accessKey: "3", model: "nfe" },
          operationRule: { id: "r", name: "Devolução SINTETICO", version: 1 }, capability: { available: true, reason: null }, consequences: ["O dinheiro desta devolução já entrou no financeiro: nada é lançado de novo."],
          preview: { purpose: "devolucao", result: { totals: { productsCents: 30_000, documentCents: 30_000 } }, items: [], warnings: [] }, items: [] } });
      }
      if (refuse) refuse();
      if (path === `${base}/issue`) return ok({ request: { id: "pedido-guardado-1", kind: "devolucao" }, document: makeDetail(), replayed: false });
      return ok({ held: makeHeld({ waiting: false }) });
    },
  });
});

describe("HeldReturns: devolução guardada (R27)", () => {
  it("mostra o que já foi feito e o que falta; sem devolução esperando, não aparece", () => {
    const { unmount } = show();
    expect(within(screen.getByRole("list", { name: "Já feito" })).getAllByRole("listitem")).toHaveLength(2);
    expect(within(screen.getByRole("list", { name: "Falta" })).getAllByRole("listitem")).toHaveLength(2);
    unmount();
    show({ held: makeHeld({ waiting: false }) });
    expect(screen.queryByRole("heading", { name: "Devolução guardada" })).not.toBeInTheDocument();
  });

  it("emite com a prévia de agora e diz que o dinheiro não entra de novo", async () => {
    const user = userEvent.setup();
    show();
    await user.click(screen.getByRole("button", { name: "Emitir a nota de devolução" }));
    const dialog = await screen.findByRole("dialog", { name: "Emitir a nota de devolução" });
    expect(await within(dialog).findByText(/nada é lançado de novo/u)).toBeInTheDocument();
    await user.click(within(dialog).getByRole("button", { name: "Emitir a nota" }));
    await waitFor(() => expect(posts(`${base}/issue`)).toHaveLength(1));
    expect(posts(`${base}/issue`)[0]![1]).toMatchObject({ previewHash: "c".repeat(64), idempotencyKey: expect.stringMatching(/.{16,}/u) as string });
    await waitFor(() => expect(screen.queryByRole("dialog")).not.toBeInTheDocument());
  });

  it("emissão ainda travada: explica e não deixa emitir", async () => {
    blocked = true;
    const user = userEvent.setup();
    show();
    await user.click(screen.getByRole("button", { name: "Emitir a nota de devolução" }));
    const dialog = await screen.findByRole("dialog", { name: "Emitir a nota de devolução" });
    expect(await within(dialog).findByText(/ainda não foi liberada/u)).toBeInTheDocument();
    expect(within(dialog).getByRole("button", { name: "Emitir a nota" })).toBeDisabled();
  });

  it("desfazer pede o motivo; a recusa do servidor aparece e a janela fica", async () => {
    refuse = () => { throw apiError(409, "FISCAL_RETURN_HOLD_HAS_NOTE", "Esta devolução já tem nota. Cancele a nota."); };
    const user = userEvent.setup();
    show();
    await user.click(screen.getByRole("button", { name: "Desfazer devolução guardada" }));
    const dialog = await screen.findByRole("dialog", { name: "Desfazer devolução guardada" });
    const confirm = within(dialog).getByRole("button", { name: "Desfazer devolução" });
    expect(confirm).toBeDisabled();
    await user.type(within(dialog).getByLabelText("Por que está desfazendo"), "O cliente desistiu");
    await user.click(confirm);
    expect(await within(dialog).findByRole("alert")).toHaveTextContent("Cancele a nota");
    refuse = null;
    await user.click(confirm);
    await waitFor(() => expect(screen.queryByRole("dialog")).not.toBeInTheDocument());
    expect(posts(`${base}/cancel`).at(-1)![1]).toEqual({ reason: "O cliente desistiu" });
  });

  it("quem só vê notas não tem os botões; 360 px sem violação de acessibilidade", async () => {
    setViewport(360);
    const { container } = show({ canIssue: false, canUndo: false });
    expect(screen.queryByRole("button")).not.toBeInTheDocument();
    await expectNoAxeViolations(container);
  });
});
