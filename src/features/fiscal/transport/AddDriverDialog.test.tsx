import { screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { beforeEach, describe, expect, it, vi } from "vitest";

import { api } from "@/lib/api";
import { expectNoAxeViolations } from "@/test/axe";
import { apiError, apiMock, ok, routeApi, setViewport } from "@/test/parties";

import { renderFiscal } from "../test-utils";
import { AddDocumentsDialog } from "./AddDocumentsDialog";
import { AddDriverDialog, type AddDriverDialogProps } from "./AddDriverDialog";
import {
  DFE_HASH, DRIVER_2_ID, DRIVER_HASH, DRIVER_ID, MDFE_DOC_ID, NFE_KEY_1, NFE_KEY_2, callsTo, makeMdfe, newTransportFake, transportRoutes, type TransportFake,
} from "./transport-test-support";

vi.mock("@/lib/api", () => ({ api: { get: vi.fn(), post: vi.fn(), patch: vi.fn(), delete: vi.fn() } }));

const mockedApi = apiMock(api);
let fake: TransportFake;

const driverCalls = () => mockedApi.post.mock.calls.filter((call) => String(call[0]).endsWith("/mdfe/drivers"));
const documentCalls = () => mockedApi.post.mock.calls.filter((call) => String(call[0]).endsWith("/mdfe/documents"));

function renderDialog(extra: Partial<AddDriverDialogProps> = {}) {
  const props: AddDriverDialogProps = { open: true, onOpenChange: vi.fn(), document: makeMdfe(), includedDriverIds: [DRIVER_ID], ...extra };
  return { ...renderFiscal(<AddDriverDialog {...props} />), props };
}

beforeEach(() => {
  vi.clearAllMocks();
  setViewport(1280);
  fake = newTransportFake();
  routeApi(mockedApi, transportRoutes(fake));
});

describe("AddDriverDialog — incluir condutor (F4-M8a)", () => {
  it("escolhe o condutor, mostra o CPF mascarado na prévia e manda o previewHash", async () => {
    const user = userEvent.setup();
    renderDialog();
    const dialog = await screen.findByRole("dialog", { name: "Incluir condutor" });
    // Quem já está no MDF-e não é oferecido de novo.
    const select = await within(dialog).findByLabelText("Condutor");
    await waitFor(() => expect(within(select).getByRole("option", { name: /Pedro Alves/u })).toBeInTheDocument());
    expect(within(select).queryByRole("option", { name: /José da Silva/u })).toBeNull();
    await user.selectOptions(select, DRIVER_2_ID);
    await user.click(within(dialog).getByRole("button", { name: "Conferir" }));
    const preview = await within(dialog).findByRole("region", { name: "Prévia do servidor" });
    expect(within(preview).getByText(/\*\*\*\.111\.222-\*\*/u)).toBeInTheDocument();
    expect(callsTo(fake, "POST", /\/mdfe\/drivers\/preview$/u)[0]!.body).toEqual({ driverId: DRIVER_2_ID });
    expect(document.body.textContent).not.toMatch(/\d{3}\.\d{3}\.\d{3}-\d{2}/u);

    await user.click(within(dialog).getByRole("button", { name: "Incluir o condutor" }));
    await waitFor(() => expect(driverCalls()).toHaveLength(1));
    const [path, body, options] = driverCalls()[0]!;
    expect(path).toBe(`/api/fiscal/v2/documents/${MDFE_DOC_ID}/mdfe/drivers`);
    expect(body).toMatchObject({ driverId: DRIVER_2_ID, previewHash: DRIVER_HASH });
    expect((options as { idempotencyKey?: string }).idempotencyKey).toBe((body as { idempotencyKey: string }).idempotencyKey);
    expect(await within(dialog).findByRole("status", { name: "Resultado da inclusão" })).toHaveTextContent("Condutor incluído no MDF-e.");
  });

  it("evento sem resposta final não afirma que o condutor entrou", async () => {
    fake.forced.set(`POST /api/fiscal/v2/documents/${MDFE_DOC_ID}/mdfe/drivers`, () => ok({
      document: makeMdfe(), closure: { state: "aberto", protocol: null, closedAt: null }, event: { id: "e" },
      outcome: { status: "situacao_incerta", protocol: null, sequence: null, rejection: null }, replayed: false,
    }));
    const user = userEvent.setup();
    renderDialog();
    const dialog = await screen.findByRole("dialog", { name: "Incluir condutor" });
    const select = await within(dialog).findByLabelText("Condutor");
    await waitFor(() => expect(within(select).getByRole("option", { name: /Pedro Alves/u })).toBeInTheDocument());
    await user.selectOptions(select, DRIVER_2_ID);
    await user.click(within(dialog).getByRole("button", { name: "Conferir" }));
    await user.click(await within(dialog).findByRole("button", { name: "Incluir o condutor" }));
    const result = await within(dialog).findByRole("status", { name: "Resultado da inclusão" });
    expect(result).toHaveTextContent(/ainda não confirmou/u);
    expect(result).not.toHaveTextContent("Condutor incluído no MDF-e.");
  });

  it("sem escolher o condutor a tela pede e não consulta o servidor", async () => {
    const user = userEvent.setup();
    renderDialog();
    const dialog = await screen.findByRole("dialog", { name: "Incluir condutor" });
    await user.click(await within(dialog).findByRole("button", { name: "Conferir" }));
    expect(await within(dialog).findByText("Escolha o condutor que entra no MDF-e.")).toBeInTheDocument();
    expect(callsTo(fake, "POST", /drivers\/preview$/u)).toHaveLength(0);
  });

  it("erro do servidor na prévia aparece com a próxima ação", async () => {
    fake.forced.set(`POST /api/fiscal/v2/documents/${MDFE_DOC_ID}/mdfe/drivers/preview`, () => {
      throw apiError(409, "MDFE_NOT_AUTHORIZED", "O evento só pode ser registrado em MDF-e autorizado. A situação do manifesto foi mantida.");
    });
    const user = userEvent.setup();
    renderDialog();
    const dialog = await screen.findByRole("dialog", { name: "Incluir condutor" });
    const select = await within(dialog).findByLabelText("Condutor");
    await waitFor(() => expect(within(select).getByRole("option", { name: /Pedro Alves/u })).toBeInTheDocument());
    await user.selectOptions(select, DRIVER_2_ID);
    await user.click(within(dialog).getByRole("button", { name: "Conferir" }));
    expect(await within(dialog).findByRole("alert")).toHaveTextContent(/só pode ser registrado em MDF-e autorizado/u);
  });

  it("390 px sem rolagem horizontal e sem violação de acessibilidade", async () => {
    setViewport(390);
    renderDialog();
    await screen.findByRole("dialog", { name: "Incluir condutor" });
    expect(document.documentElement.scrollWidth).toBeLessThanOrEqual(390);
    await expectNoAxeViolations(document.body);
  });
});

describe("AddDocumentsDialog — incluir NF-e no MDF-e com carregamento posterior (F4-M8a)", () => {
  it("cola as chaves, confere e manda o previewHash", async () => {
    const user = userEvent.setup();
    renderFiscal(<AddDocumentsDialog open onOpenChange={vi.fn()} document={makeMdfe()} defaultCityIbge="3550308" />);
    const dialog = await screen.findByRole("dialog", { name: "Incluir NF-e" });
    await user.type(within(dialog).getByLabelText(/Chaves das NF-e/u), `${NFE_KEY_1}\n${NFE_KEY_2}`);
    await user.click(within(dialog).getByRole("button", { name: "Conferir" }));
    await within(dialog).findByText(/evento 110115/u);
    expect(callsTo(fake, "POST", /\/mdfe\/documents\/preview$/u)[0]!.body).toMatchObject({ cityIbge: "3550308", keys: [NFE_KEY_1, NFE_KEY_2] });
    await user.click(within(dialog).getByRole("button", { name: "Incluir as NF-e" }));
    await waitFor(() => expect(documentCalls()).toHaveLength(1));
    expect(documentCalls()[0]![1]).toMatchObject({ cityIbge: "3550308", keys: [NFE_KEY_1, NFE_KEY_2], previewHash: DFE_HASH });
    expect(await within(dialog).findByRole("status", { name: "Resultado da inclusão" })).toHaveTextContent("NF-e incluídas no MDF-e.");
  });

  it("chave com dígito verificador errado é recusada antes de ir ao servidor", async () => {
    const user = userEvent.setup();
    renderFiscal(<AddDocumentsDialog open onOpenChange={vi.fn()} document={makeMdfe()} defaultCityIbge="3550308" />);
    const dialog = await screen.findByRole("dialog", { name: "Incluir NF-e" });
    await user.type(within(dialog).getByLabelText(/Chaves das NF-e/u), `${NFE_KEY_1.slice(0, 43)}${(Number(NFE_KEY_1[43]) + 1) % 10}`);
    await user.click(within(dialog).getByRole("button", { name: "Conferir" }));
    expect(await within(dialog).findByText(/não é uma chave de NF-e válida/u)).toBeInTheDocument();
    expect(callsTo(fake, "POST", /documents\/preview$/u)).toHaveLength(0);
  });
});
