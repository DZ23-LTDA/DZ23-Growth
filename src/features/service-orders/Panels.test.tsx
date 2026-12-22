import { fireEvent, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { useState } from "react";
import { beforeEach, describe, expect, it, vi } from "vitest";

import { api } from "@/lib/api";
import { expectNoAxeViolations } from "@/test/axe";
import { apiError, setViewport } from "@/test/parties";
import type { FakeAccessOptions } from "@/test/access";

import { ChecklistPanel } from "./ChecklistPanel";
import { PhotosPanel } from "./PhotosPanel";
import { ScheduleDialog } from "./ScheduleDialog";
import { SignaturePad } from "./SignaturePad";
import { AcceptanceDialog } from "./AcceptanceDialog";
import { ServiceOrderTimeline } from "./ServiceOrderTimeline";
import {
  ORDER_ID, TEMPLATE_ID, TECHNICIAN, TECHNICIAN_2, TECHNICIAN_2_NAME, TECHNICIAN_NAME, installFake, makeEvent, makeOrder, makeTemplate, newFake, renderOs,
  type FakeServiceOrders, type OsApiMock,
} from "./test-utils";

vi.mock("@/lib/api", () => ({ api: { get: vi.fn(), post: vi.fn(), put: vi.fn(), patch: vi.fn(), delete: vi.fn() } }));
const mocks = vi.hoisted(() => ({ access: { options: {} as FakeAccessOptions } }));
vi.mock("@/features/access/useAccess", async () => {
  const { fakeAccess } = await import("@/test/access");
  return { useAccess: () => fakeAccess(mocks.access.options) };
});

const mockedApi = api as unknown as OsApiMock;
let fake: FakeServiceOrders;

beforeEach(() => {
  vi.clearAllMocks();
  setViewport(1280);
  mocks.access.options = {};
  fake = newFake();
  installFake(mockedApi, fake);
});

describe("ChecklistPanel — checklist da OS (F5-E5)", () => {
  it("escolhe o modelo, responde e salva com a versão da OS", async () => {
    const user = userEvent.setup();
    renderOs(<ChecklistPanel order={makeOrder({ version: 4 })} />);
    await screen.findByRole("option", { name: "Entrada do equipamento" });
    await user.selectOptions(screen.getByLabelText("Modelo de checklist"), TEMPLATE_ID);
    const group = await screen.findByRole("group", { name: "O equipamento liga?" });
    await user.click(within(group).getByRole("radio", { name: "Sim" }));
    await user.type(screen.getByLabelText("Acessórios entregues"), "Carregador e capa");
    await user.click(screen.getByRole("button", { name: "Salvar checklist" }));
    await waitFor(() => expect(fake.bodies.some((call) => call.method === "PUT")).toBe(true));
    expect(fake.bodies.find((call) => call.method === "PUT")!.body).toEqual({
      templateId: TEMPLATE_ID,
      answers: [{ itemKey: "liga", value: true }, { itemKey: "acessorios", value: "Carregador e capa" }],
      expectedVersion: 4,
    });
  });

  it("OS fora da edição só mostra as respostas já dadas", async () => {
    const order = makeOrder({
      status: "concluida",
      checklist: [{ templateId: TEMPLATE_ID, itemKey: "liga", label: "O equipamento liga?", type: "sim_nao", value: false, answeredBy: "usuario-1", answeredAt: "2026-12-15T12:00:00.000Z" }],
    });
    renderOs(<ChecklistPanel order={order} />);
    const list = await screen.findByRole("list", { name: "Respostas do checklist" });
    expect(within(list).getByText("O equipamento liga?")).toBeInTheDocument();
    expect(within(list).getByText("Não")).toBeInTheDocument();
    expect(screen.queryByRole("button", { name: "Salvar checklist" })).toBeNull();
  });

  it("sem modelo cadastrado, diz como criar", async () => {
    fake.templates = [];
    renderOs(<ChecklistPanel order={makeOrder()} />);
    expect(await screen.findByText(/Nenhum modelo de checklist cadastrado/u)).toBeInTheDocument();
  });

  it("G-19: enquanto os modelos carregam, mostra o carregando (não o formulário vazio)", async () => {
    fake.forced.set("GET /api/service-orders/checklist-templates", () => new Promise(() => undefined));
    renderOs(<ChecklistPanel order={makeOrder()} />);
    expect(await screen.findByText("Carregando os modelos de checklist…")).toBeInTheDocument();
    expect(screen.queryByLabelText("Modelo de checklist")).toBeNull();
  });

  it("FIX-O11C: modelo desativado não é oferecido; com um só modelo ativo, as perguntas já abrem", async () => {
    fake.templates = [{ ...makeTemplate(), id: "ffffffff-0000-4000-8000-000000000009", name: "Modelo antigo", active: false }, makeTemplate()];
    renderOs(<ChecklistPanel order={makeOrder()} />);
    expect(await screen.findByRole("group", { name: "O equipamento liga?" })).toBeInTheDocument();
    expect(screen.queryByRole("option", { name: "Modelo antigo" })).toBeNull();
    expect(screen.getByRole("option", { name: "Entrada do equipamento" })).toBeInTheDocument();
    // FIX-O12E (T-O11-12 a): com um só modelo ativo a opção vazia seria inerte (o select volta ao único modelo): não é oferecida.
    expect(screen.queryByRole("option", { name: "Escolha um modelo" })).toBeNull();
  });

  it("FIX-O12E: com dois modelos ativos, a opção \"Escolha um modelo\" continua e nenhuma pergunta abre antes da escolha", async () => {
    fake.templates = [makeTemplate(), { ...makeTemplate(), id: "ffffffff-0000-4000-8000-000000000008", name: "Saída do equipamento" }];
    renderOs(<ChecklistPanel order={makeOrder()} />);
    expect(await screen.findByRole("option", { name: "Escolha um modelo" })).toBeInTheDocument();
    expect(screen.queryByRole("group", { name: "O equipamento liga?" })).toBeNull();
  });

  it("FIX-O11C: só modelos desativados = nenhum a escolher; quem edita vê o caminho para reativar", async () => {
    fake.templates = [{ ...makeTemplate(), active: false }];
    renderOs(<ChecklistPanel order={makeOrder()} />);
    // FIX-O12E (T-O11-12 c): há modelo (desativado): o texto não diz "cadastrado".
    expect(await screen.findByText(/Nenhum modelo de checklist ativo/u)).toBeInTheDocument();
    expect(screen.queryByText(/Nenhum modelo de checklist cadastrado/u)).toBeNull();
    expect(screen.getByRole("link", { name: "Crie ou reative um modelo" })).toHaveAttribute("href", "/dashboard/ordens-de-servico/modelos-de-checklist");
  });

  it("FIX-O11C: sem permissão de editar, o painel não oferece modelos nem o caminho deles", async () => {
    mocks.access.options = { denyActions: [["service_orders", "edit"]] };
    fake.templates = [];
    renderOs(<ChecklistPanel order={makeOrder()} />);
    // FIX-O12E (T-O11-12 b): sem permissão o painel não busca modelos e já está no estado estável (sem "Carregando"); só então
    // afirma a ausência do link e do seletor (antes passava ainda no carregamento, pelo motivo errado).
    expect(await screen.findByText("Nenhum checklist foi respondido nesta OS.")).toBeInTheDocument();
    expect(screen.queryByText(/Carregando os modelos de checklist/u)).toBeNull();
    expect(screen.queryByRole("link", { name: "Crie ou reative um modelo" })).toBeNull();
    expect(screen.queryByLabelText("Modelo de checklist")).toBeNull();
    expect(mockedApi.get).not.toHaveBeenCalledWith("/api/service-orders/checklist-templates", expect.anything());
  });

  it("FIX-O11C: item obrigatório vem marcado e a recusa do servidor aparece em português", async () => {
    const user = userEvent.setup();
    fake.templates = [{ ...makeTemplate(), items: [{ key: "liga", label: "O equipamento liga?", type: "sim_nao", required: true }, { key: "acessorios", label: "Acessórios entregues", type: "texto", required: true }, { key: "obs", label: "Observação", type: "texto" }] }];
    fake.forced.set(`PUT /api/service-orders/${ORDER_ID}/checklist`, () => { throw apiError(422, "SERVICE_ORDER_CHECKLIST_ANSWER_INVALID", "Resposta do checklist fora das regras: o item marcado como obrigatório precisa de resposta."); });
    renderOs(<ChecklistPanel order={makeOrder()} />);
    expect(await screen.findByRole("group", { name: "O equipamento liga? (obrigatório)" })).toBeInTheDocument();
    expect(screen.getByLabelText("Acessórios entregues (obrigatório)")).toHaveAttribute("aria-required", "true");
    expect(screen.getByLabelText("Observação")).not.toHaveAttribute("aria-required", "true");
    await user.type(screen.getByLabelText("Observação"), "Riscado");
    await user.click(screen.getByRole("button", { name: "Salvar checklist" }));
    expect(await screen.findByRole("alert")).toHaveTextContent("o item marcado como obrigatório precisa de resposta");
  });

  it("sem violações de acessibilidade", async () => {
    const view = renderOs(<ChecklistPanel order={makeOrder()} />);
    await screen.findByLabelText("Modelo de checklist");
    await expectNoAxeViolations(view.container);
  });
});

describe("PhotosPanel — fotos da OS (F5-E5)", () => {
  const withPhoto = () => makeOrder({
    photos: [{ id: "ffffffff-1111-4000-8000-000000000001", kind: "foto", mimeType: "image/jpeg", sha256: "e".repeat(64), sizeBytes: 2048, createdBy: "usuario-1", createdAt: "2026-12-15T12:00:00.000Z", removedAt: null }],
  });

  it("lista as fotos com o tamanho e abre pelo link curto do servidor", async () => {
    const user = userEvent.setup();
    const open = vi.spyOn(window, "open").mockImplementation(() => null);
    renderOs(<PhotosPanel order={withPhoto()} />);
    const list = await screen.findByRole("list", { name: "Fotos da ordem de serviço" });
    expect(within(list).getByText(/2 KiB/u)).toBeInTheDocument();
    await user.click(within(list).getByRole("button", { name: "Abrir foto 1" }));
    await waitFor(() => expect(open).toHaveBeenCalledWith("https://armazenamento.exemplo/foto?assinado=1", "_blank", "noopener,noreferrer"));
  });

  it("apaga a foto e mostra o 409 quando ela está sob guarda", async () => {
    const user = userEvent.setup();
    fake.forced.set("DELETE /api/service-orders/" + ORDER_ID + "/photos/ffffffff-1111-4000-8000-000000000001", () => {
      throw apiError(409, "DOCUMENT_UNDER_LEGAL_RETENTION", "Esta foto está sob guarda e não pode ser apagada.");
    });
    renderOs(<PhotosPanel order={withPhoto()} />);
    await user.click(await screen.findByRole("button", { name: "Apagar foto 1" }));
    expect(await screen.findByRole("alert")).toHaveTextContent("sob guarda");
  });

  it("OS fora da edição não aceita foto nova nem apagar", async () => {
    renderOs(<PhotosPanel order={{ ...withPhoto(), status: "concluida" }} />);
    await screen.findByRole("list", { name: "Fotos da ordem de serviço" });
    expect(screen.queryByLabelText("Tirar ou escolher foto")).toBeNull();
    expect(screen.queryByRole("button", { name: "Apagar foto 1" })).toBeNull();
  });

  it("sem fotos mostra o vazio", async () => {
    renderOs(<PhotosPanel order={makeOrder()} />);
    expect(await screen.findByText("Nenhuma foto ainda. Use a câmera do celular para registrar o equipamento.")).toBeInTheDocument();
  });

  it("sem violações de acessibilidade", async () => {
    const view = renderOs(<PhotosPanel order={withPhoto()} />);
    await screen.findByRole("list", { name: "Fotos da ordem de serviço" });
    await expectNoAxeViolations(view.container);
  });
});

describe("ScheduleDialog — agendar a OS (F5-E5)", () => {
  const onOpenChange = vi.fn();
  const scheduled = () => fake.bodies.filter((call) => call.method === "POST" && call.path.endsWith("/schedule"));

  async function fill(user: ReturnType<typeof userEvent.setup>) {
    // P-b: o técnico é escolhido pelo nome (a lista vem do servidor); o corpo leva o id.
    const technician = await screen.findByLabelText("Técnico");
    await within(technician).findByRole("option", { name: TECHNICIAN_NAME });
    await user.selectOptions(technician, TECHNICIAN_NAME);
    fireEvent.change(screen.getByLabelText("Data e hora"), { target: { value: "2026-12-20T09:00" } });
    const duration = screen.getByLabelText("Duração (minutos)");
    await user.clear(duration);
    await user.type(duration, "60");
  }

  it("P-b: agenda e manda o técnico (escolhido pelo nome), o instante com fuso e a duração", async () => {
    const user = userEvent.setup();
    renderOs(<ScheduleDialog open onOpenChange={onOpenChange} order={makeOrder({ status: "aberta" })} />);
    await fill(user);
    await user.click(screen.getByRole("button", { name: "Agendar" }));
    await waitFor(() => expect(scheduled()).toHaveLength(1));
    const sent = scheduled()[0]!.body as Record<string, unknown>;
    expect(sent).toMatchObject({ professionalMemberId: TECHNICIAN, durationMin: 60 });
    expect(String(sent.startsAt)).toMatch(/Z$/u);
    expect(sent).not.toHaveProperty("allowOutsideHours");
    expect(await screen.findByRole("link", { name: "Abrir a agenda" })).toHaveAttribute("href", "/dashboard/agenda");
  });

  it("conflito de agenda mostra o 409 do servidor, sem fechar", async () => {
    const user = userEvent.setup();
    fake.forced.set(`POST /api/service-orders/${ORDER_ID}/schedule`, () => {
      throw apiError(409, "APPOINTMENT_PROFESSIONAL_CONFLICT", "Lucas já tem atendimento das 09:00 às 10:00.");
    });
    renderOs(<ScheduleDialog open onOpenChange={onOpenChange} order={makeOrder({ status: "aberta" })} />);
    await fill(user);
    await user.click(screen.getByRole("button", { name: "Agendar" }));
    expect(await screen.findByRole("alert")).toHaveTextContent("Lucas já tem atendimento das 09:00 às 10:00.");
    expect(onOpenChange).not.toHaveBeenCalledWith(false);
  });

  it("fora do expediente (422) oferece 'Agendar mesmo assim', que reenvia com allowOutsideHours", async () => {
    const user = userEvent.setup();
    fake.forced.set(`POST /api/service-orders/${ORDER_ID}/schedule`, () => {
      throw apiError(422, "APPOINTMENT_OUTSIDE_WORKING_HOURS", "O horário é fora do expediente de Lucas.");
    });
    renderOs(<ScheduleDialog open onOpenChange={onOpenChange} order={makeOrder({ status: "aberta" })} />);
    await fill(user);
    await user.click(screen.getByRole("button", { name: "Agendar" }));
    fake.forced.clear();
    await user.click(await screen.findByRole("button", { name: "Agendar mesmo assim" }));
    await waitFor(() => expect(scheduled()).toHaveLength(2));
    expect(scheduled()[1]!.body).toMatchObject({ allowOutsideHours: true });
  });

  it("P-b: agenda escolhe o técnico pelo nome; sem técnico não agenda", async () => {
    const user = userEvent.setup();
    renderOs(<ScheduleDialog open onOpenChange={onOpenChange} order={makeOrder({ status: "aberta", technicianMemberId: null, technicianName: null })} />);
    const technician = await screen.findByLabelText("Técnico");
    expect(within(technician).queryByRole("option", { name: TECHNICIAN_2 })).toBeNull();
    fireEvent.change(screen.getByLabelText("Data e hora"), { target: { value: "2026-12-20T09:00" } });
    expect(screen.getByRole("button", { name: "Agendar" })).toBeDisabled();
    await within(technician).findByRole("option", { name: TECHNICIAN_2_NAME });
    await user.selectOptions(technician, TECHNICIAN_2_NAME);
    await user.click(screen.getByRole("button", { name: "Agendar" }));
    await waitFor(() => expect(scheduled()).toHaveLength(1));
    expect(scheduled()[0]!.body).toMatchObject({ professionalMemberId: TECHNICIAN_2 });
  });

  it("sem violações de acessibilidade", async () => {
    renderOs(<ScheduleDialog open onOpenChange={onOpenChange} order={makeOrder({ status: "aberta" })} />);
    await screen.findByRole("dialog", { name: "Agendar a OS" });
    await expectNoAxeViolations(document.body);
  });
});

describe("SignaturePad — traço no canvas (F5-E5)", () => {
  const context = { beginPath: vi.fn(), moveTo: vi.fn(), lineTo: vi.fn(), stroke: vi.fn(), clearRect: vi.fn(), fillRect: vi.fn(), set lineWidth(_: number) {}, set strokeStyle(_: string) {}, set lineCap(_: string) {}, set fillStyle(_: string) {} };

  beforeEach(() => {
    vi.spyOn(HTMLCanvasElement.prototype, "getContext").mockReturnValue(context as unknown as CanvasRenderingContext2D);
    vi.spyOn(HTMLCanvasElement.prototype, "toDataURL").mockReturnValue("data:image/png;base64,AAAA");
  });

  it("entrega o PNG em base64 (sem o prefixo) depois do traço e limpa", async () => {
    const user = userEvent.setup();
    const onChange = vi.fn();
    renderOs(<SignaturePad onChange={onChange} />);
    const canvas = screen.getByLabelText("Área para assinar com o dedo ou o mouse");
    fireEvent.pointerDown(canvas, { clientX: 5, clientY: 5, pointerId: 1 });
    fireEvent.pointerMove(canvas, { clientX: 40, clientY: 20, pointerId: 1 });
    fireEvent.pointerUp(canvas, { pointerId: 1 });
    expect(onChange).toHaveBeenLastCalledWith("AAAA");
    await user.click(screen.getByRole("button", { name: "Limpar traço" }));
    expect(onChange).toHaveBeenLastCalledWith(null);
  });

  it("sem traço entrega null e a área avisa que é opcional por teclado", () => {
    const onChange = vi.fn();
    renderOs(<SignaturePad onChange={onChange} />);
    expect(onChange).not.toHaveBeenCalledWith("AAAA");
    expect(screen.getByText(/Sem tela de toque ou mouse/u)).toBeInTheDocument();
  });

  it("G-19: traço solto depois de desabilitar não entrega assinatura", () => {
    const onChange = vi.fn();
    // O diálogo trava o traço (envio começou) com o dedo ainda na tela: o mesmo componente recebe `disabled`.
    function Harness() {
      const [locked, setLocked] = useState(false);
      return (
        <>
          <SignaturePad onChange={onChange} disabled={locked} />
          <button type="button" onClick={() => setLocked(true)}>Travar</button>
        </>
      );
    }
    renderOs(<Harness />);
    const canvas = screen.getByLabelText("Área para assinar com o dedo ou o mouse");
    fireEvent.pointerDown(canvas, { clientX: 5, clientY: 5, pointerId: 1 });
    fireEvent.pointerMove(canvas, { clientX: 40, clientY: 20, pointerId: 1 });
    fireEvent.click(screen.getByRole("button", { name: "Travar" }));
    fireEvent.pointerUp(canvas, { pointerId: 1 });
    expect(onChange).not.toHaveBeenCalled();
  });

  it("sem violações de acessibilidade", async () => {
    const view = renderOs(<SignaturePad onChange={vi.fn()} />);
    await expectNoAxeViolations(view.container);
  });
});

describe("ServiceOrderTimeline — linha do tempo (G-19)", () => {
  it("G-19: tipo de evento desconhecido aparece como 'Atualização do histórico', nunca o código cru", async () => {
    fake.events = [makeEvent(1, { kind: "evento_novo_sintetico", fromStatus: null, toStatus: null })];
    renderOs(<ServiceOrderTimeline orderId={ORDER_ID} />);
    const timeline = await screen.findByRole("list", { name: "Linha do tempo da ordem de serviço" });
    expect(within(timeline).getByText("Atualização do histórico")).toBeInTheDocument();
    expect(within(timeline).queryByText("evento_novo_sintetico")).toBeNull();
  });
});

describe("AcceptanceDialog — aceite do cliente (G-17)", () => {
  const strokes = { current: "data:image/png;base64,AAAA" };
  const context = { beginPath: vi.fn(), moveTo: vi.fn(), lineTo: vi.fn(), stroke: vi.fn(), clearRect: vi.fn(), fillRect: vi.fn(), set lineWidth(_: number) {}, set strokeStyle(_: string) {}, set lineCap(_: string) {}, set fillStyle(_: string) {} };
  const accepted = () => fake.bodies.filter((call) => call.method === "POST" && call.path.endsWith("/acceptance"));

  beforeEach(() => {
    strokes.current = "data:image/png;base64,AAAA";
    vi.spyOn(HTMLCanvasElement.prototype, "getContext").mockReturnValue(context as unknown as CanvasRenderingContext2D);
    vi.spyOn(HTMLCanvasElement.prototype, "toDataURL").mockImplementation(() => strokes.current);
  });

  function draw() {
    const canvas = screen.getByLabelText("Área para assinar com o dedo ou o mouse");
    fireEvent.pointerDown(canvas, { clientX: 5, clientY: 5, pointerId: 1 });
    fireEvent.pointerMove(canvas, { clientX: 40, clientY: 20, pointerId: 1 });
    fireEvent.pointerUp(canvas, { pointerId: 1 });
  }

  it("G-17: dois traços diferentes do mesmo tamanho levam chaves diferentes", async () => {
    const user = userEvent.setup();
    let attempt = 0;
    fake.forced.set(`POST /api/service-orders/${ORDER_ID}/acceptance`, () => {
      attempt += 1;
      if (attempt === 1) throw apiError(422, "SERVICE_ORDER_SIGNATURE_INVALID", "A assinatura não pôde ser lida. Faça o traço de novo.");
      return { success: true, data: { order: makeOrder({ status: "concluida" }), replayed: false } };
    });
    renderOs(<AcceptanceDialog open onOpenChange={vi.fn()} order={makeOrder()} />);
    const dialog = await screen.findByRole("dialog", { name: "Aceite do cliente" });
    await within(dialog).findByText("R$ 313,37");
    await user.type(within(dialog).getByLabelText("Nome de quem aceita"), "Maria Souza");
    draw();
    await user.click(within(dialog).getByRole("button", { name: "Confirmar aceite" }));
    expect(await within(dialog).findByRole("alert")).toHaveTextContent("A assinatura não pôde ser lida");
    await user.click(within(dialog).getByRole("button", { name: "Limpar traço" }));
    strokes.current = "data:image/png;base64,BBBB";
    draw();
    await user.click(within(dialog).getByRole("button", { name: "Confirmar aceite" }));
    await waitFor(() => expect(accepted()).toHaveLength(2));
    const [first, second] = accepted().map((call) => call.body as { idempotencyKey: string; signaturePngBase64: string });
    expect(first!.signaturePngBase64).toBe("AAAA");
    expect(second!.signaturePngBase64).toBe("BBBB");
    expect(second!.idempotencyKey).not.toBe(first!.idempotencyKey);
  });

  it("G-17: durante o envio os campos ficam travados e o sucesso usa o nome enviado", async () => {
    const user = userEvent.setup();
    let finish: (value: unknown) => void = () => undefined;
    fake.forced.set(`POST /api/service-orders/${ORDER_ID}/acceptance`, () => new Promise((resolve) => { finish = resolve; }));
    renderOs(<AcceptanceDialog open onOpenChange={vi.fn()} order={makeOrder()} />);
    const dialog = await screen.findByRole("dialog", { name: "Aceite do cliente" });
    await within(dialog).findByText("R$ 313,37");
    await user.click(within(dialog).getByRole("radio", { name: "Digitar nome como aceite" }));
    await user.type(within(dialog).getByLabelText("Nome de quem aceita"), "Maria Souza");
    await user.click(within(dialog).getByRole("button", { name: "Confirmar aceite" }));
    await waitFor(() => expect(accepted()).toHaveLength(1));
    expect(within(dialog).getByLabelText("Nome de quem aceita")).toBeDisabled();
    expect(within(dialog).getByLabelText("CPF ou CNPJ (opcional)")).toBeDisabled();
    expect(within(dialog).getByRole("radio", { name: "Assinar na tela" })).toBeDisabled();
    finish({ success: true, data: { order: makeOrder({ status: "concluida" }), replayed: false } });
    expect(await within(dialog).findByRole("status")).toHaveTextContent("Aceite registrado em nome de Maria Souza");
  });

  it("G-17: o documento aceita CNPJ alfanumérico (teclado de texto)", async () => {
    const user = userEvent.setup();
    renderOs(<AcceptanceDialog open onOpenChange={vi.fn()} order={makeOrder()} />);
    const dialog = await screen.findByRole("dialog", { name: "Aceite do cliente" });
    const signerDocument = within(dialog).getByLabelText("CPF ou CNPJ (opcional)");
    expect(signerDocument).not.toHaveAttribute("inputmode", "numeric");
    await user.type(signerDocument, "12.ABC.345/01DE-35");
    expect(signerDocument).toHaveValue("12.ABC.345/01DE-35");
  });
});
