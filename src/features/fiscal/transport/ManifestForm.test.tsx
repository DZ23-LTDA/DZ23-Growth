import { screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { api } from "@/lib/api";
import { expectNoAxeViolations } from "@/test/axe";
import { apiError, apiMock, routeApi, setViewport } from "@/test/parties";

import { renderFiscal } from "../test-utils";
import { ManifestForm, type ManifestFormProps } from "./ManifestForm";
import { DRIVER_ID, MANIFEST_ID, NFE_KEY_1, VEHICLE_ID, makeManifest, newTransportFake, settle, transportRoutes, type TransportFake } from "./transport-test-support";

vi.mock("@/lib/api", () => ({ api: { get: vi.fn(), post: vi.fn(), patch: vi.fn(), delete: vi.fn() } }));

const mockedApi = apiMock(api);
let fake: TransportFake;

const NOW = "2026-12-10T15:00:00.000Z";

function renderForm(extra: Partial<ManifestFormProps> = {}) {
  const props: ManifestFormProps = { open: true, onOpenChange: vi.fn(), ...extra };
  return { ...renderFiscal(<ManifestForm {...props} />), props };
}

const user = () => userEvent.setup({ advanceTimers: () => undefined });
const createCalls = () => mockedApi.post.mock.calls.filter((call) => call[0] === "/api/fiscal/v2/manifests");

async function fillRequired(dialog: HTMLElement, u: ReturnType<typeof userEvent.setup>) {
  await u.selectOptions(within(dialog).getByLabelText("UF de início"), "GO");
  await u.selectOptions(within(dialog).getByLabelText("UF de fim"), "SP");
  await u.type(within(dialog).getByLabelText("UFs do percurso (opcional)"), "MG");
  await u.type(within(dialog).getByLabelText(/Município de carregamento/u), "5208707");
  await u.type(within(dialog).getByLabelText(/Município de descarga 1/u), "3550308");
  await u.type(within(dialog).getByLabelText(/Chaves das NF-e do município 1/u), NFE_KEY_1);
  await within(dialog).findByRole("option", { name: /ABC1D23/u });
  await u.selectOptions(within(dialog).getByLabelText("Veículo de tração"), VEHICLE_ID);
  await u.click(await within(dialog).findByRole("checkbox", { name: /José da Silva/u }));
  await u.type(within(dialog).getByLabelText("Valor da carga (R$)"), "8000,00");
  await u.type(within(dialog).getByLabelText("Peso bruto"), "1500");
}

beforeEach(() => {
  vi.clearAllMocks();
  setViewport(1280);
  vi.useFakeTimers({ toFake: ["Date"] });
  vi.setSystemTime(new Date(NOW));
  fake = newTransportFake({ manifests: [] });
  routeApi(mockedApi, transportRoutes(fake));
});

afterEach(() => {
  vi.useRealTimers();
});

describe("ManifestForm — manifesto do MDF-e (F4-M8a)", () => {
  it("cria o manifesto com veículo, condutor, percurso e documentos por município", async () => {
    const u = user();
    const { props } = renderForm();
    const dialog = await screen.findByRole("dialog", { name: "Novo manifesto" });
    await fillRequired(dialog, u);
    await u.click(within(dialog).getByRole("button", { name: "Salvar manifesto" }));
    await waitFor(() => expect(createCalls()).toHaveLength(1));
    const [, body, options] = createCalls()[0]!;
    expect(body).toMatchObject({
      emitterType: "carga_propria", startUf: "GO", endUf: "SP", route: ["MG"], loadingCities: ["5208707"],
      unloading: [{ cityIbge: "3550308", cteKeys: [], nfeKeys: [NFE_KEY_1] }], vehicleId: VEHICLE_ID, driverIds: [DRIVER_ID],
      cargo: { valueCents: 800000, quantityDec: "1500", unit: "KG" }, factDate: "2026-12-10",
    });
    expect((options as { idempotencyKey?: string }).idempotencyKey).toBe((body as { idempotencyKey: string }).idempotencyKey);
    expect(props.onOpenChange).toHaveBeenCalledWith(false);
  });

  it("FIX-O9 (14): chave inválida digitada antes de ligar o carregamento posterior não bloqueia o salvar (campo escondido é ignorado)", async () => {
    const u = user();
    renderForm();
    const dialog = await screen.findByRole("dialog", { name: "Novo manifesto" });
    await fillRequired(dialog, u);
    const keys = within(dialog).getByLabelText(/Chaves das NF-e do município 1/u);
    await u.clear(keys);
    await u.type(keys, "123");
    await u.click(within(dialog).getByRole("checkbox", { name: /Carregamento posterior/u }));
    await u.click(within(dialog).getByRole("button", { name: "Salvar manifesto" }));
    await waitFor(() => expect(createCalls()).toHaveLength(1));
    expect(createCalls()[0]![1]).toMatchObject({ laterLoading: true, unloading: [{ cityIbge: "3550308", cteKeys: [], nfeKeys: [] }] });
  });

  it("prestador de serviço leva as chaves de CT-e no lugar das de NF-e", async () => {
    renderForm({ defaultEmitterType: "prestador_servico" });
    const dialog = await screen.findByRole("dialog", { name: "Novo manifesto" });
    expect(within(dialog).getByLabelText(/Chaves dos CT-e do município 1/u)).toBeInTheDocument();
    expect(within(dialog).queryByLabelText(/Chaves das NF-e do município 1/u)).toBeNull();
  });

  it("MDF-e sem condutor: o servidor recusa e a tela mostra a regra", async () => {
    fake.forced.set("POST /api/fiscal/v2/manifests", () => {
      throw apiError(422, "MDFE_DRIVER_REQUIRED", "O MDF-e rodoviário precisa de pelo menos um condutor (até 10). Escolha o condutor do veículo e salve de novo.");
    });
    const u = user();
    renderForm();
    const dialog = await screen.findByRole("dialog", { name: "Novo manifesto" });
    await fillRequired(dialog, u);
    await u.click(within(dialog).getByRole("checkbox", { name: /José da Silva/u }));
    await u.click(within(dialog).getByRole("button", { name: "Salvar manifesto" }));
    expect(await within(dialog).findByRole("alert")).toHaveTextContent(/precisa de pelo menos um condutor/u);
  });

  it("cada município de descarga pode ser acrescentado e removido", async () => {
    const u = user();
    renderForm();
    const dialog = await screen.findByRole("dialog", { name: "Novo manifesto" });
    await u.click(within(dialog).getByRole("button", { name: "Adicionar município de descarga" }));
    expect(within(dialog).getByLabelText(/Município de descarga 2/u)).toBeInTheDocument();
    await u.click(within(dialog).getByRole("button", { name: "Remover município de descarga 2" }));
    expect(within(dialog).queryByLabelText(/Município de descarga 2/u)).toBeNull();
  });

  it("editar manda a versão lida e a chave; manifesto com MDF-e vivo volta 409 do servidor", async () => {
    fake.manifests = [makeManifest()];
    fake.forced.set(`PATCH /api/fiscal/v2/manifests/${MANIFEST_ID}`, () => {
      throw apiError(409, "FISCAL_ORIGIN_LOCKED", "Este manifesto já tem um MDF-e em andamento ou autorizado e não pode ser alterado.");
    });
    const u = user();
    renderForm({ manifest: makeManifest() });
    const dialog = await screen.findByRole("dialog", { name: "Editar manifesto" });
    await within(dialog).findByRole("option", { name: /ABC1D23/u });
    await u.click(within(dialog).getByRole("button", { name: "Salvar manifesto" }));
    expect(await within(dialog).findByRole("alert")).toHaveTextContent(/não pode ser alterado/u);
    const [path, body] = mockedApi.patch.mock.calls[0]!;
    expect(path).toBe(`/api/fiscal/v2/manifests/${MANIFEST_ID}`);
    expect(body).toMatchObject({ expectedRowVersion: 1, vehicleId: VEHICLE_ID });
  });

  it("390 px sem rolagem horizontal e sem violação de acessibilidade", async () => {
    setViewport(390);
    renderForm();
    const dialog = await screen.findByRole("dialog", { name: "Novo manifesto" });
    await within(dialog).findByRole("option", { name: /ABC1D23/u });
    await within(dialog).findByRole("checkbox", { name: /José da Silva/u });
    await settle();
    expect(document.documentElement.scrollWidth).toBeLessThanOrEqual(390);
    await expectNoAxeViolations(document.body);
  });
});
