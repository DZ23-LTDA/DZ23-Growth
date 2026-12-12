import { fireEvent, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { api } from "@/lib/api";
import { expectNoAxeViolations } from "@/test/axe";
import { apiError, apiMock, ok, routeApi, setViewport } from "@/test/parties";

import { renderFiscal } from "../test-utils";
import { CloseManifestDialog, type CloseManifestDialogProps } from "./CloseManifestDialog";
import { CLOSE_HASH, MDFE_DOC_ID, callsTo, makeManifest, makeMdfe, newTransportFake, transportRoutes, type TransportFake } from "./transport-test-support";

vi.mock("@/lib/api", () => ({ api: { get: vi.fn(), post: vi.fn(), patch: vi.fn(), delete: vi.fn() } }));

const mockedApi = apiMock(api);
let fake: TransportFake;

const NOW = "2026-12-10T15:00:00.000Z";

function renderDialog(extra: Partial<CloseManifestDialogProps> = {}) {
  const props: CloseManifestDialogProps = { open: true, onOpenChange: vi.fn(), document: makeMdfe(), manifest: makeManifest(), ...extra };
  return { ...renderFiscal(<CloseManifestDialog {...props} />), props };
}

const user = () => userEvent.setup({ advanceTimers: () => undefined });
const closeCalls = () => mockedApi.post.mock.calls.filter((call) => String(call[0]).endsWith("/mdfe/close"));

beforeEach(() => {
  vi.clearAllMocks();
  setViewport(1280);
  vi.useFakeTimers({ toFake: ["Date"] });
  vi.setSystemTime(new Date(NOW));
  fake = newTransportFake();
  routeApi(mockedApi, transportRoutes(fake));
});

afterEach(() => {
  vi.useRealTimers();
});

describe("CloseManifestDialog — encerrar o MDF-e (F4-M8a)", () => {
  it("Encerrar pede UF, município e data e manda o previewHash", async () => {
    renderDialog();
    const dialog = await screen.findByRole("dialog", { name: "Encerrar MDF-e" });
    // Os três campos do evento 110112, com o fim do manifesto como ponto de partida.
    expect(within(dialog).getByLabelText("UF de encerramento")).toHaveValue("SP");
    expect(within(dialog).getByLabelText(/Município de encerramento/u)).toHaveValue("3550308");
    expect(within(dialog).getByLabelText("Data do encerramento")).toHaveValue("2026-12-10");

    await user().click(within(dialog).getByRole("button", { name: "Conferir" }));
    expect(await within(dialog).findByText(/evento 110112/u)).toBeInTheDocument();
    expect(callsTo(fake, "POST", /\/mdfe\/close\/preview$/u)[0]!.body).toEqual({ uf: "SP", cityIbge: "3550308", closedOn: "2026-12-10" });
    expect(closeCalls()).toHaveLength(0);

    await user().click(within(dialog).getByRole("button", { name: "Encerrar o MDF-e" }));
    await waitFor(() => expect(closeCalls()).toHaveLength(1));
    const [path, body, options] = closeCalls()[0]!;
    expect(path).toBe(`/api/fiscal/v2/documents/${MDFE_DOC_ID}/mdfe/close`);
    expect(body).toMatchObject({ uf: "SP", cityIbge: "3550308", closedOn: "2026-12-10", previewHash: CLOSE_HASH });
    expect((options as { idempotencyKey?: string }).idempotencyKey).toBe((body as { idempotencyKey: string }).idempotencyKey);
    expect(await within(dialog).findByRole("status", { name: "Resultado do encerramento" })).toHaveTextContent(/MDF-e encerrado/u);
  });

  it("sem município a tela pede o dado e não consulta o servidor", async () => {
    renderDialog();
    const dialog = await screen.findByRole("dialog", { name: "Encerrar MDF-e" });
    await user().clear(within(dialog).getByLabelText(/Município de encerramento/u));
    await user().click(within(dialog).getByRole("button", { name: "Conferir" }));
    expect(await within(dialog).findByText("Informe o município de encerramento (código IBGE de 7 dígitos).")).toBeInTheDocument();
    expect(callsTo(fake, "POST", /close\/preview$/u)).toHaveLength(0);
  });

  it("mudar um campo depois da prévia exige conferir de novo", async () => {
    renderDialog();
    const dialog = await screen.findByRole("dialog", { name: "Encerrar MDF-e" });
    await user().click(within(dialog).getByRole("button", { name: "Conferir" }));
    await within(dialog).findByRole("button", { name: "Encerrar o MDF-e" });
    fireEvent.change(within(dialog).getByLabelText("Data do encerramento"), { target: { value: "2026-12-09" } });
    expect(within(dialog).queryByRole("button", { name: "Encerrar o MDF-e" })).toBeNull();
  });

  it("encerramento sem o protocolo do evento fica como pedido, nunca como encerrado", async () => {
    fake.forced.set(`POST /api/fiscal/v2/documents/${MDFE_DOC_ID}/mdfe/close`, () => ok({
      document: makeMdfe(), closure: { state: "encerramento_pendente", protocol: null, closedAt: null }, event: { id: "ev-9" },
      outcome: { status: "processando", protocol: null, sequence: null, rejection: null }, replayed: false,
    }));
    renderDialog();
    const dialog = await screen.findByRole("dialog", { name: "Encerrar MDF-e" });
    await user().click(within(dialog).getByRole("button", { name: "Conferir" }));
    await user().click(await within(dialog).findByRole("button", { name: "Encerrar o MDF-e" }));
    const result = await within(dialog).findByRole("status", { name: "Resultado do encerramento" });
    expect(result).toHaveTextContent(/aguardando a autoridade/u);
    expect(result).not.toHaveTextContent(/MDF-e encerrado/u);
  });

  it("evento rejeitado mostra o motivo da autoridade", async () => {
    fake.forced.set(`POST /api/fiscal/v2/documents/${MDFE_DOC_ID}/mdfe/close`, () => ok({
      document: makeMdfe(), closure: { state: "aberto", protocol: null, closedAt: null }, event: { id: "ev-9" },
      outcome: { status: "rejeitado", protocol: null, sequence: null, rejection: { code: "605", message: "Rejeição: município de encerramento fora da UF." } }, replayed: false,
    }));
    renderDialog();
    const dialog = await screen.findByRole("dialog", { name: "Encerrar MDF-e" });
    await user().click(within(dialog).getByRole("button", { name: "Conferir" }));
    await user().click(await within(dialog).findByRole("button", { name: "Encerrar o MDF-e" }));
    const result = await within(dialog).findByRole("status", { name: "Resultado do encerramento" });
    expect(result).toHaveTextContent(/não foi encerrado/u);
    expect(result).toHaveTextContent(/município de encerramento fora da UF/u);
  });

  it("prévia vencida pede para conferir de novo e usa chave nova", async () => {
    let first = true;
    fake.forced.set(`POST /api/fiscal/v2/documents/${MDFE_DOC_ID}/mdfe/close`, () => {
      if (first) {
        first = false;
        throw apiError(409, "MDFE_EVENT_PREVIEW_STALE", "O MDF-e mudou depois da prévia. Abra a prévia de novo, confira os dados e confirme.");
      }
      return ok({ document: makeMdfe(), closure: { state: "encerrado", protocol: "152260000000111", closedAt: NOW }, event: { id: "e" }, outcome: { status: "registrado", protocol: "152260000000111", sequence: 1, rejection: null }, replayed: false });
    });
    renderDialog();
    const dialog = await screen.findByRole("dialog", { name: "Encerrar MDF-e" });
    await user().click(within(dialog).getByRole("button", { name: "Conferir" }));
    await user().click(await within(dialog).findByRole("button", { name: "Encerrar o MDF-e" }));
    expect(await within(dialog).findByRole("alert")).toHaveTextContent(/mudou depois da prévia/u);
    await user().click(within(dialog).getByRole("button", { name: "Conferir de novo" }));
    await user().click(await within(dialog).findByRole("button", { name: "Encerrar o MDF-e" }));
    await waitFor(() => expect(closeCalls()).toHaveLength(2));
    const keys = closeCalls().map((call) => (call[1] as { idempotencyKey: string }).idempotencyKey);
    expect(keys[0]).not.toBe(keys[1]);
  });

  it("clique duplo em Encerrar manda um pedido só", async () => {
    renderDialog();
    const dialog = await screen.findByRole("dialog", { name: "Encerrar MDF-e" });
    await user().click(within(dialog).getByRole("button", { name: "Conferir" }));
    await user().dblClick(await within(dialog).findByRole("button", { name: "Encerrar o MDF-e" }));
    await waitFor(() => expect(closeCalls().length).toBeGreaterThan(0));
    expect(closeCalls()).toHaveLength(1);
  });

  it("390 px sem rolagem horizontal e sem violação de acessibilidade", async () => {
    setViewport(390);
    renderDialog();
    await screen.findByRole("dialog", { name: "Encerrar MDF-e" });
    expect(document.documentElement.scrollWidth).toBeLessThanOrEqual(390);
    await expectNoAxeViolations(document.body);
  });
});
