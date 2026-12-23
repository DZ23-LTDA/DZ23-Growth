import { fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { beforeEach, describe, expect, it, vi } from "vitest";

import { ConversationPanel } from "./ConversationPanel";
import { useInboxStore, type InboxThread } from "@/stores/inboxStore";

const { toastSuccess, toastError } = vi.hoisted(() => ({ toastSuccess: vi.fn(), toastError: vi.fn() }));
// PONTOS-W2: os nomes vêm da lista de pessoas da empresa no servidor (GET /api/users).
vi.mock("@/features/audit/useAuditActorNames", () => ({
  useAuditActorNames: () => ({ members: [{ id: "8a1f0000-0000-4000-8000-000000000002", name: "Carla Dias" }] }),
}));

vi.mock("sonner", () => ({ toast: Object.assign(vi.fn(), { success: toastSuccess, error: toastError }) }));

vi.mock("@/services/hooks", () => ({ useKnowledgeBase: () => ({ data: [] }) }));

const thread: InboxThread = {
  id: "thread-1",
  customer: "Cliente",
  channel: "WhatsApp",
  priority: "Média",
  status: "Em atendimento",
  assignee: null,
  tags: [],
  unread: false,
  slaDueAt: "2099-01-01T00:00:00.000Z",
  createdAt: "2026-01-01T00:00:00.000Z",
  updatedAt: "2026-01-01T00:01:00.000Z",
  messages: [
    { id: "message-1", author: "customer", body: "Primeira", at: "2026-01-01T00:00:00.000Z" },
    { id: "message-2", author: "agent", body: "Última", at: "2026-01-01T00:01:00.000Z" },
  ],
  notes: [],
};

describe("ConversationPanel", () => {
  const scrollIntoView = vi.fn();

  beforeEach(() => {
    vi.clearAllMocks();
    scrollIntoView.mockReset();
    Object.defineProperty(HTMLElement.prototype, "scrollIntoView", {
      configurable: true,
      value: scrollIntoView,
    });
  });

  it("shows success only after the backend-backed action resolves", async () => {
    let confirm: (() => void) | undefined;
    const take = vi.fn(() => new Promise<void>((resolve) => { confirm = resolve; }));
    useInboxStore.setState({ take });
    render(<ConversationPanel thread={thread} />);

    fireEvent.click(screen.getByRole("button", { name: "Assumir" }));
    expect(toastSuccess).not.toHaveBeenCalled();

    confirm?.();
    await waitFor(() => expect(toastSuccess).toHaveBeenCalledWith("Você assumiu a conversa"));
  });

  it("surfaces a persistence failure without showing a success toast", async () => {
    useInboxStore.setState({ take: vi.fn().mockRejectedValue(new Error("API indisponível")) });
    render(<ConversationPanel thread={thread} />);

    fireEvent.click(screen.getByRole("button", { name: "Assumir" }));

    await waitFor(() => expect(toastError).toHaveBeenCalledWith("API indisponível"));
    expect(toastSuccess).not.toHaveBeenCalled();
  });

  it("positions a newly opened conversation at its latest message", async () => {
    render(<ConversationPanel thread={thread} />);

    await waitFor(() => expect(scrollIntoView).toHaveBeenCalledWith({ block: "end" }));
  });

  it("positions an open conversation at a newly received message", async () => {
    const view = render(<ConversationPanel thread={thread} />);
    await waitFor(() => expect(scrollIntoView).toHaveBeenCalledTimes(1));

    view.rerender(<ConversationPanel thread={{
      ...thread,
      messages: [
        ...thread.messages,
        { id: "message-3", author: "customer", body: "Nova", at: "2026-01-01T00:02:00.000Z" },
      ],
    }} />);

    await waitFor(() => expect(scrollIntoView).toHaveBeenCalledTimes(2));
  });

  it("renders received image, audio, and document metadata from the real inbox contract", () => {
    render(<ConversationPanel thread={{
      ...thread,
      messages: [
        { id: "image", author: "customer", body: "Foto recebida", at: thread.createdAt, messageType: "image", media: { url: "https://media.example/image.jpg", caption: "Produto avariado" } },
        { id: "audio", author: "customer", body: "Áudio recebido", at: thread.createdAt, messageType: "audio", media: { url: "https://media.example/audio.ogg", mimeType: "audio/ogg", voice: true } },
        { id: "document", author: "customer", body: "Documento recebido", at: thread.createdAt, messageType: "document", media: { url: "https://media.example/manual.pdf", filename: "manual.pdf" } },
      ],
    }} />);

    expect(screen.getByRole("img", { name: "Produto avariado" })).toHaveAttribute("src", "https://media.example/image.jpg");
    expect(screen.getByLabelText("Áudio recebido")).toHaveAttribute("src", "https://media.example/audio.ogg");
    expect(screen.getByRole("link", { name: /manual\.pdf/i })).toHaveAttribute("href", "https://media.example/manual.pdf");
  });

  // F0-D8f item 3: anexo de saída não afirma "enviada" (o envio pode ter falhado ou ficado
  // incerto) nem usa rótulos de mídia recebida.
  it.each(["failed", "uncertain", "queued", "delivered"] as const)("labels outbound media neutrally when the delivery is %s (F0-D8f)", (deliveryStatus) => {
    render(<ConversationPanel thread={{
      ...thread,
      messages: [
        { id: "out-image", author: "agent", body: "", at: thread.createdAt, messageType: "image", deliveryStatus, mediaAssetId: "asset-1" },
        { id: "out-audio", author: "agent", body: "", at: thread.createdAt, messageType: "audio", deliveryStatus, mediaAssetId: "asset-2" },
        { id: "out-doc", author: "agent", body: "", at: thread.createdAt, messageType: "document", deliveryStatus, mediaAssetId: "asset-3" },
      ],
    }} />);
    expect(screen.getByText("Imagem de saída")).toBeInTheDocument();
    expect(screen.getByText("Áudio de saída")).toBeInTheDocument();
    expect(screen.getByText("Documento de saída")).toBeInTheDocument();
    expect(document.body.textContent).not.toMatch(/Imagem enviada|Áudio enviado|Documento enviado|recebid/u);
  });

  it("uses outbound alt and aria-label for outbound media with a URL (F0-D8f)", () => {
    render(<ConversationPanel thread={{
      ...thread,
      messages: [
        { id: "out-image", author: "agent", body: "", at: thread.createdAt, messageType: "image", deliveryStatus: "failed", media: { url: "https://media.example/out.jpg" } },
        { id: "out-audio", author: "agent", body: "", at: thread.createdAt, messageType: "audio", deliveryStatus: "failed", media: { url: "https://media.example/out.ogg" } },
      ],
    }} />);
    expect(screen.getByAltText("Imagem de saída")).toHaveAttribute("src", "https://media.example/out.jpg");
    expect(screen.getByLabelText("Abrir imagem de saída em tamanho original")).toHaveAttribute("href", "https://media.example/out.jpg");
    expect(screen.getByLabelText("Áudio de saída")).toHaveAttribute("src", "https://media.example/out.ogg");
    expect(screen.queryByLabelText(/recebid/u)).not.toBeInTheDocument();
    expect(screen.queryByAltText(/recebid/u)).not.toBeInTheDocument();
  });

  it("clears the highlight timer on unmount (F0-D8f)", () => {
    vi.useFakeTimers();
    try {
      const clearSpy = vi.spyOn(window, "clearTimeout");
      const { unmount } = render(<ConversationPanel thread={{
        ...thread,
        messages: [
          ...thread.messages,
          { id: "message-uncertain", author: "agent", body: "Seu pedido saiu", at: "2026-01-01T00:02:00.000Z", deliveryStatus: "uncertain" },
          { id: "message-resent", author: "agent", body: "Seu pedido saiu", at: "2026-01-01T00:03:00.000Z", deliveryStatus: "failed", resendOfMessageId: "message-uncertain" },
        ],
      }} />);
      fireEvent.click(screen.getByRole("button", { name: "Ir para a mensagem de reenvio" }));
      expect(vi.getTimerCount()).toBeGreaterThan(0);
      clearSpy.mockClear();
      unmount();
      expect(clearSpy).toHaveBeenCalled();
      expect(vi.getTimerCount()).toBe(0);
    } finally {
      vi.useRealTimers();
    }
  });

  it("does not expose non-HTTPS media URLs as clickable content", () => {
    render(<ConversationPanel thread={{
      ...thread,
      messages: [{ id: "document", author: "customer", body: "Documento recebido", at: thread.createdAt, messageType: "document", media: { url: "javascript:alert(1)", filename: "arquivo.pdf" } }],
    }} />);

    expect(screen.queryByRole("link", { name: /arquivo\.pdf/i })).not.toBeInTheDocument();
    expect(screen.getByText("arquivo.pdf")).toBeInTheDocument();
  });

  it("labels an outbound message without a provider receipt as unconfirmed", () => {
    render(<ConversationPanel thread={thread} />);

    expect(screen.getByText(/Entrega não confirmada/)).toBeInTheDocument();
  });

  it("diz em linguagem simples por que a mensagem espera ou falhou, e o que fazer (R-F7-55)", () => {
    render(<ConversationPanel thread={{
      ...thread,
      messages: [
        { id: "m-fila", author: "agent", body: "Oi SINTETICO", at: thread.createdAt, deliveryStatus: "queued", deliveryLabel: "Na fila para envio", reason: { code: "MESSAGE_WAITING_TURN", message: "A mensagem espera a vez dela na fila.", nextStep: "Aguarde: ela sai sozinha." } },
        { id: "m-falha", author: "agent", body: "Tchau SINTETICO", at: thread.createdAt, deliveryStatus: "failed", deliveryLabel: "Não foi enviada", reason: { code: "META_131026", message: "O número não recebe WhatsApp.", nextStep: "Confira o telefone." } },
        { id: "m-ok", author: "agent", body: "Certo SINTETICO", at: thread.createdAt, deliveryStatus: "delivered" },
      ],
    }} />);
    expect(screen.getByTestId("delivery-reason-m-fila")).toHaveTextContent("A mensagem espera a vez dela na fila. Aguarde: ela sai sozinha.");
    expect(screen.getByTestId("delivery-reason-m-falha")).toHaveTextContent("O número não recebe WhatsApp. Confira o telefone.");
    expect(screen.queryByTestId("delivery-reason-m-ok")).toBeNull();
    expect(screen.getByText(/Na fila para envio/u)).toBeInTheDocument();
    expect(screen.queryByText(/MESSAGE_WAITING_TURN|META_131026/u)).toBeNull();
  });

  it("warns on an uncertain send and only resends through an explicit click (F0-D8c)", async () => {
    const resendMessage = vi.fn().mockResolvedValue("queued");
    useInboxStore.setState({ resendMessage });
    render(<ConversationPanel thread={{
      ...thread,
      messages: [
        ...thread.messages,
        { id: "message-uncertain", author: "agent", body: "Seu pedido saiu", at: "2026-01-01T00:02:00.000Z", deliveryStatus: "uncertain" },
      ],
    }} />);

    expect(screen.getByText("Envio incerto — confira com o cliente antes de reenviar")).toBeInTheDocument();
    // Só a mensagem incerta tem o botão.
    expect(screen.getAllByRole("button", { name: /Reenviar/ })).toHaveLength(1);
    expect(resendMessage).not.toHaveBeenCalled();

    fireEvent.click(screen.getByRole("button", { name: "Reenviar mensagem de envio incerto" }));
    await waitFor(() => expect(resendMessage).toHaveBeenCalledWith("thread-1", "message-uncertain"));
    await waitFor(() => expect(toastSuccess).toHaveBeenCalledWith("Mensagem reenviada como nova mensagem"));
    expect(resendMessage).toHaveBeenCalledTimes(1);
  });

  it("hides the resend button once the uncertain message was resent (F0-D8d)", () => {
    render(<ConversationPanel thread={{
      ...thread,
      messages: [
        ...thread.messages,
        { id: "message-uncertain", author: "agent", body: "Seu pedido saiu", at: "2026-01-01T00:02:00.000Z", deliveryStatus: "uncertain" },
        { id: "message-resent", author: "agent", body: "Seu pedido saiu", at: "2026-01-01T00:03:00.000Z", deliveryStatus: "queued", resendOfMessageId: "message-uncertain" },
      ],
    }} />);

    expect(screen.queryByRole("button", { name: /Reenviar/ })).not.toBeInTheDocument();
    expect(screen.getByTestId("resend-state-message-uncertain")).toHaveTextContent("Reenvio: Na fila");
  });

  it.each([
    ["failed", "Falhou", "O reenvio também falhou — fale com o cliente por outro canal"],
    ["uncertain", "Envio incerto", "O reenvio também ficou incerto — confira com o cliente"],
  ] as const)("shows the resend state when the resend also ends %s, with a link to it (F0-D8e)", (status, label, warning) => {
    render(<ConversationPanel thread={{
      ...thread,
      messages: [
        ...thread.messages,
        { id: "message-uncertain", author: "agent", body: "Seu pedido saiu", at: "2026-01-01T00:02:00.000Z", deliveryStatus: "uncertain" },
        { id: "message-resent", author: "agent", body: "Seu pedido saiu", at: "2026-01-01T00:03:00.000Z", deliveryStatus: status, resendOfMessageId: "message-uncertain" },
      ],
    }} />);

    const banner = screen.getByTestId("resend-state-message-uncertain");
    expect(banner).toHaveAttribute("role", "alert");
    expect(banner).toHaveTextContent(`Reenvio: ${label}`);
    expect(banner).toHaveTextContent(warning);
    expect(screen.queryByText("Envio incerto — já reenviada como nova mensagem")).not.toBeInTheDocument();
    // A original não oferece outro reenvio (o reenvio incerto, como mensagem própria, segue a regra normal).
    expect(within(banner).queryByRole("button", { name: "Reenviar mensagem de envio incerto" })).not.toBeInTheDocument();

    scrollIntoView.mockClear();
    fireEvent.click(screen.getByRole("button", { name: "Ir para a mensagem de reenvio" }));
    const resent = document.getElementById("inbox-message-message-resent")!;
    expect(resent).toHaveAttribute("data-highlighted", "true");
    expect(scrollIntoView).toHaveBeenCalledTimes(1);
    expect(scrollIntoView.mock.contexts[0]).toBe(resent);
  });

  it("shows a calm resend state (no alert) when the resend went out (F0-D8e)", () => {
    render(<ConversationPanel thread={{
      ...thread,
      messages: [
        ...thread.messages,
        { id: "message-uncertain", author: "agent", body: "Seu pedido saiu", at: "2026-01-01T00:02:00.000Z", deliveryStatus: "uncertain" },
        { id: "message-resent", author: "agent", body: "Seu pedido saiu", at: "2026-01-01T00:03:00.000Z", deliveryStatus: "delivered", resendOfMessageId: "message-uncertain" },
      ],
    }} />);
    const banner = screen.getByTestId("resend-state-message-uncertain");
    expect(banner).not.toHaveAttribute("role", "alert");
    expect(banner).toHaveTextContent("Reenvio: Entregue");
  });

  it("surfaces a resend failure without a success toast", async () => {
    useInboxStore.setState({ resendMessage: vi.fn().mockResolvedValue(false), error: "Não foi possível reenviar a mensagem." });
    render(<ConversationPanel thread={{
      ...thread,
      messages: [{ id: "message-uncertain", author: "agent", body: "Oi", at: thread.createdAt, deliveryStatus: "uncertain" }],
    }} />);

    fireEvent.click(screen.getByRole("button", { name: "Reenviar mensagem de envio incerto" }));
    await waitFor(() => expect(toastError).toHaveBeenCalledWith("Não foi possível reenviar a mensagem."));
    expect(toastSuccess).not.toHaveBeenCalled();
  });

  it("PONTOS-W2: responsável, autor da nota e etiqueta do sistema aparecem em palavras", () => {
    const id = "8a1f0000-0000-4000-8000-000000000001";
    const { container } = render(<ConversationPanel thread={{ ...thread, assignee: id, tags: ["provider:meta_whatsapp", "vip"], slaDueAt: "2020-01-01T00:00:00.000Z" }} />);
    expect(container).toHaveTextContent("Responsável: Pessoa da equipe");
    expect(screen.getByText("WhatsApp oficial")).toBeInTheDocument();
    expect(screen.getByText("#vip")).toBeInTheDocument();
    expect(screen.getByText("Prazo vencido")).toBeInTheDocument();
    expect(screen.getByRole("button", { name: "Remover etiqueta vip" })).toBeInTheDocument();
    expect(container).not.toHaveTextContent(/8a1f0000|provider:/u);
  });

  it("PONTOS-W2: responsável que está na equipe aparece pelo nome", () => {
    const { container } = render(<ConversationPanel thread={{ ...thread, assignee: "8a1f0000-0000-4000-8000-000000000002" }} />);
    expect(container).toHaveTextContent("Responsável: Carla Dias");
  });
});
