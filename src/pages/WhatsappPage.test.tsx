import { act, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { MemoryRouter } from "react-router";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const getStatus = vi.fn();
const getChannelPreference = vi.fn();
const setChannelPreference = vi.fn();
const activateEvolutionSofia = vi.fn();
const activateMetaSofia = vi.fn();
const setPreferredChannel = vi.fn();
const connectEvolution = vi.fn();
const getEvolutionConnectionState = vi.fn();
const deleteMetaConnection = vi.fn();
const deleteEvolutionInstance = vi.fn();

vi.mock("@/config/runtime", () => ({
  runtime: { USE_REST_API: true },
}));

vi.mock("@/hooks/usePageTitle", () => ({ usePageTitle: vi.fn() }));

vi.mock("@/stores/whatsappStore", () => ({
  useWhatsappStore: () => ({
    status: "disconnected",
    number: null,
    lastSync: null,
    mode: "human",
    queue: [],
    quickReplies: [],
    setMode: vi.fn(),
    disconnect: vi.fn(),
    sync: vi.fn(),
    addAgent: vi.fn(),
    removeAgent: vi.fn(),
    addQuickReply: vi.fn(),
    removeQuickReply: vi.fn(),
  }),
}));

vi.mock("@/stores/whatsappChannelPreferenceStore", () => ({
  useWhatsAppChannelPreferenceStore: () => ({
    provider: null,
    setPreferredChannel,
  }),
}));

vi.mock("@/services/whatsapp-runtime-api-client", () => ({
  WhatsAppRuntimeApiClient: {
    getStatus: (...args: unknown[]) => getStatus(...args),
    getChannelPreference: (...args: unknown[]) => getChannelPreference(...args),
    setChannelPreference: (...args: unknown[]) => setChannelPreference(...args),
    activateEvolutionSofia: (...args: unknown[]) => activateEvolutionSofia(...args),
    activateMetaSofia: (...args: unknown[]) => activateMetaSofia(...args),
    getEvolutionConnectionState: (...args: unknown[]) => getEvolutionConnectionState(...args),
    connectEvolution: (...args: unknown[]) => connectEvolution(...args),
    disconnectEvolution: vi.fn(),
    deleteMetaConnection: (...args: unknown[]) => deleteMetaConnection(...args),
    deleteEvolutionInstance: (...args: unknown[]) => deleteEvolutionInstance(...args),
  },
}));

vi.mock("@/services/whatsapp", () => ({ sendTestMessage: vi.fn() }));
import { sendTestMessage } from "@/services/whatsapp";
import { ApiError } from "@/lib/api";
import { WhatsappPage } from "./WhatsappPage";

function runtimeStatus(evolutionRouteActive = false) {
  return {
    management: { canManageInstance: true },
    meta: {
      status: "configured", configured: true, webhookUrl: "", callbackUrl: "", apiVersion: "v23.0",
      outboundConfigured: true, signatureValidationConfigured: true, required: {}, optional: {},
      phone: { checked: true, status: "CONNECTED", codeVerificationStatus: "VERIFIED" },
    },
    evolution: {
      status: "configured", configured: true, webhookUrl: "", required: {}, optional: {},
      instanceDefaultConfigured: true, connection: { state: "open", connected: true, checked: true, connectedPhoneNumber: "+595975805599" },
    },
    sofia: {
      nativePipelineEnabled: true,
      inboundCanReply: evolutionRouteActive,
      routes: {
        meta: { checked: true, active: true, companyScoped: true },
        evolution: { checked: true, active: evolutionRouteActive, companyScoped: true },
      },
    },
  };
}

describe("WhatsappPage backend-backed controls", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    getStatus.mockResolvedValue(runtimeStatus(false));
    getChannelPreference.mockResolvedValue({ provider: "meta_whatsapp", options: [
      { provider: "meta_whatsapp", connected: true, label: "Meta WhatsApp Cloud API" },
      { provider: "evolution", connected: true, label: "Evolution API" },
    ] });
    setChannelPreference.mockImplementation(async (provider: string) => ({ provider, options: [
      { provider: "meta_whatsapp", connected: true, label: "Meta WhatsApp Cloud API" },
      { provider: "evolution", connected: true, label: "Evolution API" },
    ] }));
    activateEvolutionSofia.mockResolvedValue({ instanceName: "company-instance", active: true });
    activateMetaSofia.mockResolvedValue({ phoneNumberId: "phone-company", active: true });
    connectEvolution.mockResolvedValue({ state: "connecting", qrCode: "data:image/png;base64,qr" });
    deleteMetaConnection.mockResolvedValue(undefined);
    deleteEvolutionInstance.mockResolvedValue(undefined);
  });

  it.each([
    ["info", "status", "Mensagem na fila de envio. Acompanhe pela conversa no Atendimento."],
    ["success", "status", "Mensagem aceita pelo WhatsApp oficial (Meta). A entrega ainda não foi confirmada."],
    ["error", "alert", "Mensagem não enviada. O WhatsApp da empresa não está conectado. Conecte em Configurações."],
    ["error", "alert", "Não dá para saber se a mensagem chegou. Não mande de novo ainda: confira com a pessoa."],
  ] as const)("F7-B1: the test message result (%s) is read out in plain words inside the dialog", async (tone, role, text) => {
    vi.mocked(sendTestMessage).mockResolvedValue({ ok: tone === "success", provider: "meta_whatsapp", status: "queued", reasonCode: "CODIGO_INTERNO", at: "", notice: { tone, text } });
    const user = userEvent.setup();
    render(<MemoryRouter><WhatsappPage /></MemoryRouter>);
    await screen.findByText(/· número \+/u);
    await user.click(document.querySelector<HTMLElement>('[aria-haspopup="menu"]')!);
    await user.click(await screen.findByRole("menuitem", { name: "Enviar teste" }));
    const dialog = await screen.findByRole("dialog", { name: "Enviar mensagem de teste" });
    await user.type(within(dialog).getByPlaceholderText("Telefone destino"), "+5511999999999");
    await user.type(within(dialog).getByPlaceholderText("Mensagem"), "Teste");
    await user.click(within(dialog).getByRole("button", { name: "Enviar" }));
    await waitFor(() => expect(within(dialog).getByRole(role)).toHaveTextContent(text));
    expect(screen.queryByText(/CODIGO_INTERNO/)).not.toBeInTheDocument();
  });

  it("PONTOS-W2: o número lido no QR Code já está em outra conexão: a janela diz, em vez de esperar para sempre", async () => {
    getChannelPreference.mockResolvedValue({ provider: "evolution", options: [{ provider: "evolution", connected: false, label: "Evolution API" }] });
    getStatus.mockResolvedValue({ ...runtimeStatus(false), evolution: { ...runtimeStatus(false).evolution, connection: { state: "close", connected: false, checked: true } } });
    getEvolutionConnectionState.mockRejectedValue(new ApiError({ code: "conflict", message: "Este número já está ligado em outra conexão do DZ23. Desligue-o lá antes de usar aqui.", httpStatus: 409, details: { serverCode: "WHATSAPP_NUMBER_IN_USE" } }));
    const user = userEvent.setup();
    render(<MemoryRouter><WhatsappPage /></MemoryRouter>);
    await user.click(await screen.findByRole("button", { name: "Conectar por QR Code" }));
    const dialog = await screen.findByRole("dialog");
    expect(await within(dialog).findByText(/já está ligado em outra conexão do DZ23/u, undefined, { timeout: 6_000 })).toBeInTheDocument();
  }, 10_000);

  // FIX-F7-W2D: número em uso não se resolve esperando; a consulta só volta com um QR Code novo.
  describe("consulta da conexão com o QR Code aberto", () => {
    const inUse = () => new ApiError({ code: "conflict", message: "Este número já está ligado em outra conexão do DZ23.", httpStatus: 409, details: { serverCode: "WHATSAPP_NUMBER_IN_USE" } });
    const pass = (ms: number) => act(async () => { await vi.advanceTimersByTimeAsync(ms); });
    const openQr = async () => {
      getChannelPreference.mockResolvedValue({ provider: "evolution", options: [{ provider: "evolution", connected: false, label: "Evolution API" }] });
      getStatus.mockResolvedValue({ ...runtimeStatus(false), evolution: { ...runtimeStatus(false).evolution, connection: { state: "close", connected: false, checked: true } } });
      render(<MemoryRouter><WhatsappPage /></MemoryRouter>);
      await pass(0);
      fireEvent.click(screen.getByRole("button", { name: "Conectar por QR Code" }));
      await pass(0);
    };
    beforeEach(() => { getEvolutionConnectionState.mockReset(); vi.useFakeTimers(); });
    afterEach(() => { vi.useRealTimers(); });

    it("para no número em uso e volta quando a pessoa pede outro QR Code", async () => {
      getEvolutionConnectionState.mockRejectedValue(inUse());
      await openQr();
      await pass(4_000);
      expect(getEvolutionConnectionState).toHaveBeenCalledTimes(1);
      expect(screen.getByText(/já está ligado em outra conexão/u)).toBeInTheDocument();
      await pass(60_000);
      expect(getEvolutionConnectionState).toHaveBeenCalledTimes(1);

      getEvolutionConnectionState.mockResolvedValue({ connected: false, state: "connecting" });
      fireEvent.click(screen.getByRole("button", { name: /Recarregar QR/u }));
      await pass(0);
      expect(screen.queryByText(/já está ligado em outra conexão/u)).not.toBeInTheDocument();
      await pass(8_000);
      expect(getEvolutionConnectionState).toHaveBeenCalledTimes(3);
    });

    it("outro erro não para a consulta", async () => {
      getEvolutionConnectionState.mockRejectedValue(new Error("rede fora"));
      await openQr();
      await pass(12_000);
      expect(getEvolutionConnectionState).toHaveBeenCalledTimes(3);
    });

    it("resposta atrasada do QR Code anterior não derruba o novo", async () => {
      let late: ((error: unknown) => void) | undefined;
      getEvolutionConnectionState.mockImplementationOnce(() => new Promise((_done, fail) => { late = fail; })).mockResolvedValue({ connected: false, state: "connecting" });
      await openQr();
      await pass(4_000);
      fireEvent.click(screen.getByRole("button", { name: /Recarregar QR/u }));
      await pass(0);
      late?.(inUse());
      await pass(0);
      expect(screen.queryByText(/já está ligado em outra conexão/u)).not.toBeInTheDocument();
      await pass(4_000);
      expect(getEvolutionConnectionState).toHaveBeenCalledTimes(2);
    });
  });

  it("fechar o teste pelo Cancelar não deixa o resultado velho para a próxima vez (FIX-F7-W2)", async () => {
    vi.mocked(sendTestMessage).mockResolvedValue({ ok: false, provider: "meta_whatsapp", status: "failed", at: "", notice: { tone: "error", text: "Resultado antigo SINTETICO" } } as Awaited<ReturnType<typeof sendTestMessage>>);
    const user = userEvent.setup();
    render(<MemoryRouter><WhatsappPage /></MemoryRouter>);
    await screen.findByText(/· número \+/u);
    const open = async () => {
      await user.click(document.querySelector<HTMLElement>('[aria-haspopup="menu"]')!);
      await user.click(await screen.findByRole("menuitem", { name: "Enviar teste" }));
      return screen.findByRole("dialog", { name: "Enviar mensagem de teste" });
    };
    const first = await open();
    await user.type(within(first).getByPlaceholderText("Telefone destino"), "+5511999999999");
    await user.type(within(first).getByPlaceholderText("Mensagem"), "Teste");
    await user.click(within(first).getByRole("button", { name: "Enviar" }));
    await within(first).findByText("Resultado antigo SINTETICO");
    await user.click(within(first).getByRole("button", { name: "Cancelar" }));
    await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());
    const second = await open();
    expect(within(second).queryByText("Resultado antigo SINTETICO")).toBeNull();
  });

  it("shows the real Evolution destination number returned by the provider", async () => {
    render(<MemoryRouter><WhatsappPage /></MemoryRouter>);

    expect(await screen.findByText(/· número \+595975805599/i)).toBeVisible();
  });

  it("keeps channel setup here and sends the operator to the unified Atendimento inbox", async () => {
    render(<MemoryRouter><WhatsappPage /></MemoryRouter>);

    expect(await screen.findByRole("link", { name: "Abrir Atendimento" })).toHaveAttribute(
      "href",
      "/dashboard/mensagens",
    );
    expect(screen.queryByText("Conversas carregadas")).not.toBeInTheDocument();
  });

  it("persists the selected sending channel before changing the visible state", async () => {
    const user = userEvent.setup();
    render(<MemoryRouter><WhatsappPage /></MemoryRouter>);

    await waitFor(() => expect(getChannelPreference).toHaveBeenCalled());
    const evolution = screen.getByRole("radio", { name: /WhatsApp por QR Code/ });
    await user.click(evolution);

    await waitFor(() => expect(setChannelPreference).toHaveBeenCalledWith("evolution"));
    expect(setPreferredChannel).toHaveBeenLastCalledWith({
      provider: "evolution",
      connectionId: "backend-evolution-default",
    });
  });

  it("keeps the Evolution connection action visible when Meta is already connected", async () => {
    const user = userEvent.setup();
    const status = runtimeStatus(false);
    status.evolution.connection = {
      state: "close",
      connected: false,
      checked: true,
      connectedPhoneNumber: "+595975805599",
    };
    getStatus.mockResolvedValue(status);

    render(<MemoryRouter><WhatsappPage /></MemoryRouter>);

    const connect = await screen.findByRole("button", { name: "Conectar e gerar QR Code" });
    expect(screen.getAllByText("WhatsApp por QR Code").length).toBeGreaterThan(0);
    await user.click(connect);

    await waitFor(() => expect(connectEvolution).toHaveBeenCalledTimes(1));
    expect(await screen.findByRole("heading", { name: "Escaneie o QR Code" })).toBeVisible();
    expect(screen.getByRole("img", { name: /QR Code de conexão do WhatsApp/ })).toBeVisible();
  });

  it("lets an administrator replace the connected Evolution instance and opens a fresh QR Code", async () => {
    const user = userEvent.setup();
    render(<MemoryRouter><WhatsappPage /></MemoryRouter>);

    await user.click(await screen.findByRole("button", { name: "Trocar WhatsApp" }));
    expect(screen.getByRole("heading", { name: "Trocar o WhatsApp conectado por QR Code?" })).toBeVisible();
    await user.click(screen.getByRole("button", { name: "Remover e gerar novo QR Code" }));

    await waitFor(() => expect(deleteEvolutionInstance).toHaveBeenCalledTimes(1));
    await waitFor(() => expect(connectEvolution).toHaveBeenCalledTimes(1));
    expect(await screen.findByRole("heading", { name: "Escaneie o QR Code" })).toBeVisible();
  });

  it("activates Sofia through the real company endpoint instead of a local mode toggle", async () => {
    const user = userEvent.setup();
    getChannelPreference.mockResolvedValue({ provider: "evolution", options: [] });
    render(<MemoryRouter><WhatsappPage /></MemoryRouter>);

    const activate = await screen.findByRole("button", { name: "Ativar respostas da Sofia" });
    await user.click(activate);

    await waitFor(() => expect(activateEvolutionSofia).toHaveBeenCalledTimes(1));
    expect(getStatus).toHaveBeenCalledTimes(2);
    expect(screen.queryByRole("radio", { name: "Sofia responde primeiro" })).not.toBeInTheDocument();
  });

  it("activates Sofia explicitly for the selected Meta company connection", async () => {
    const user = userEvent.setup();
    getChannelPreference.mockResolvedValue({ provider: "meta_whatsapp", options: [
      { provider: "meta_whatsapp", connected: true, label: "Meta WhatsApp Cloud API" },
    ] });
    getStatus.mockResolvedValue(runtimeStatus(false));
    const status = runtimeStatus(false);
    status.sofia.routes.meta.active = false;
    status.sofia.inboundCanReply = false;
    getStatus.mockResolvedValue(status);
    render(<MemoryRouter><WhatsappPage /></MemoryRouter>);

    const activate = await screen.findByRole("button", { name: "Ativar respostas da Sofia" });
    await user.click(activate);

    await waitFor(() => expect(activateMetaSofia).toHaveBeenCalledTimes(1));
    expect(activateEvolutionSofia).not.toHaveBeenCalled();
    expect(getStatus).toHaveBeenCalledTimes(2);
  });

  it("lets an administrator edit, select and safely delete the official Meta connection", async () => {
    const user = userEvent.setup();
    render(<MemoryRouter><WhatsappPage /></MemoryRouter>);

    expect(await screen.findByRole("button", { name: "Selecionado" })).toBeDisabled();
    expect(screen.getByRole("link", { name: "Editar" })).toHaveAttribute(
      "href",
      "/dashboard/configuracoes/integracoes/meta_whatsapp",
    );
    await user.click(screen.getByRole("button", { name: "Excluir" }));
    expect(screen.getByRole("heading", { name: "Excluir conexão do WhatsApp oficial?" })).toBeVisible();
    await user.click(screen.getByRole("button", { name: "Excluir conexão" }));

    await waitFor(() => expect(deleteMetaConnection).toHaveBeenCalledTimes(1));
    expect(getStatus).toHaveBeenCalledTimes(2);
  });

  it("does not expose Meta as a selectable channel when the server does not list it", async () => {
    const status = runtimeStatus(false);
    status.meta.outboundConfigured = false;
    status.meta.phone.codeVerificationStatus = "EXPIRED";
    getStatus.mockResolvedValue(status);
    getChannelPreference.mockResolvedValue({ provider: null, options: [
      { provider: "evolution", connected: false, label: "Evolution API", reasonCode: "EVOLUTION_NOT_CONNECTED" },
    ] });

    render(<MemoryRouter><WhatsappPage /></MemoryRouter>);

    expect(await screen.findByRole("button", { name: "Conectar por QR Code" })).toBeVisible();
    expect(screen.queryByRole("radio", { name: /WhatsApp oficial \(Meta\)/ })).not.toBeInTheDocument();
  });

  it("offers each connection path with an honest label when no number is connected (F0-B6)", async () => {
    const status = runtimeStatus(false);
    status.meta.outboundConfigured = false;
    getStatus.mockResolvedValue(status);
    getChannelPreference.mockResolvedValue({ provider: null, options: [
      { provider: "evolution", connected: false, label: "Evolution API", reasonCode: "EVOLUTION_NOT_CONNECTED" },
    ] });

    render(<MemoryRouter><WhatsappPage /></MemoryRouter>);

    expect(await screen.findByRole("button", { name: "Conectar por QR Code" })).toBeVisible();
    expect(screen.getByRole("link", { name: "Usar um número oficial da Meta" })).toHaveAttribute("href", "/dashboard/configuracoes/integracoes/meta_whatsapp");
    expect(screen.queryByText("Ver as duas formas de conexão")).not.toBeInTheDocument();
  });

  it("does not advertise Meta as connected when the server exposes no selectable Meta channel", async () => {
    const status = runtimeStatus(false);
    status.evolution.connection = {
      state: "close",
      connected: false,
      checked: true,
      connectedPhoneNumber: "+595975805599",
    };
    getStatus.mockResolvedValue(status);
    getChannelPreference.mockResolvedValue({ provider: null, options: [
      { provider: "evolution", connected: false, label: "Evolution API", reasonCode: "EVOLUTION_NOT_CONNECTED" },
    ] });

    render(<MemoryRouter><WhatsappPage /></MemoryRouter>);

    expect(await screen.findByRole("button", { name: "Conectar por QR Code" })).toBeVisible();
    expect(screen.getAllByText("WhatsApp não conectado").length).toBeGreaterThan(0);
    expect(screen.queryByText("Número ativo")).not.toBeInTheDocument();
  });

  it("keeps a connected Meta number selectable when only its one-time registration code expired", async () => {
    const status = runtimeStatus(false);
    status.meta.phone.codeVerificationStatus = "EXPIRED";
    getStatus.mockResolvedValue(status);
    getChannelPreference.mockResolvedValue({ provider: "meta_whatsapp", options: [
      { provider: "meta_whatsapp", connected: true, label: "Meta WhatsApp Cloud API" },
      { provider: "evolution", connected: false, label: "Evolution API", reasonCode: "EVOLUTION_NOT_CONNECTED" },
    ] });

    render(<MemoryRouter><WhatsappPage /></MemoryRouter>);

    expect(await screen.findByRole("button", { name: "Selecionado" })).toBeDisabled();
    expect(screen.getByRole("radio", { name: /WhatsApp oficial \(Meta\)/ })).toBeEnabled();
    expect(screen.getByText(/verificação vencida \(o envio continua\)/u)).toBeVisible();
    expect(screen.getAllByText("WhatsApp oficial (Meta)").length).toBeGreaterThan(0);
  });
});
