import { fireEvent, render, screen, waitFor } from "@testing-library/react";
import { MemoryRouter } from "react-router";
import { beforeEach, describe, expect, it, vi } from "vitest";

import { ConversationPanel } from "./ConversationPanel";
import { consolidateWhatsAppThreads } from "@/lib/whatsappIdentity";
import { useInboxStore, type InboxThread } from "@/stores/inboxStore";
import { expectNoAxeViolations } from "@/test/axe";
import type { FakeAccessOptions } from "@/test/access";

/** SEG-13: "Este número mudou de dono" separa o histórico; a conversa antiga fica só para consulta. */
const { toastError } = vi.hoisted(() => ({ toastError: vi.fn() }));
vi.mock("sonner", () => ({ toast: Object.assign(vi.fn(), { success: vi.fn(), error: toastError }) }));
const accessState = vi.hoisted(() => ({ options: {} as FakeAccessOptions }));
vi.mock("@/features/access/useAccess", async () => {
  const { fakeAccess } = await import("@/test/access");
  return { useAccess: () => fakeAccess(accessState.options) };
});
vi.mock("@/contexts/company-zone", async (original) => ({ ...(await original<typeof import("@/contexts/company-zone")>()), useCompanyZone: () => "America/Noronha" }));
vi.mock("@/services/hooks", () => ({ useKnowledgeBase: () => ({ data: [] }) }));

const thread: InboxThread = {
  id: "conversa-1", customer: "Marina", channel: "WhatsApp", priority: "Média", status: "Em atendimento", assignee: null, tags: ["wa:5511988776655", "provider:evolution"],
  unread: false, slaDueAt: "2099-01-01T00:00:00.000Z", createdAt: "2026-01-01T00:00:00.000Z", updatedAt: "2026-01-01T00:01:00.000Z",
  messages: [{ id: "m-1", author: "customer", body: "Oi", at: "2026-01-01T00:00:00.000Z" }], notes: [],
};
const show = (value: InboxThread) => render(<MemoryRouter><ConversationPanel thread={value} /></MemoryRouter>);
const openMenu = () => {
  const trigger = screen.getByRole("button", { name: "Mais opções da conversa" });
  trigger.focus();
  fireEvent.keyDown(trigger, { key: "Enter" });
};

describe("Este número mudou de dono", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    accessState.options = {};
    Object.defineProperty(HTMLElement.prototype, "scrollIntoView", { configurable: true, value: vi.fn() });
  });

  it("só separa depois da confirmação e mostra o que falta fazer no cadastro", async () => {
    const numberChanged = vi.fn().mockResolvedValue({ conversations: 1, unsentMessages: 2, undoUntil: "2026-12-31T02:30:00.000Z", partiesWithNumber: 1, parties: [{ id: "p-1", name: "Marina Lima" }] });
    useInboxStore.setState({ numberChanged });
    show(thread);
    openMenu();
    fireEvent.click(await screen.findByRole("menuitem", { name: "Este número mudou de dono" }));
    const dialog = await screen.findByRole("alertdialog", { name: "O número de Marina mudou de dono?" });
    for (const text of ["ainda pode ver o nome antigo", "ficam só como histórico", "são canceladas", "processo", "Quem aprova recebe um aviso", "desfazer em 30 dias"]) expect(dialog).toHaveTextContent(text);
    expect(numberChanged).not.toHaveBeenCalled();
    await expectNoAxeViolations(dialog);
    fireEvent.click(screen.getByRole("button", { name: "Sim, mudou de dono" }));
    expect(await screen.findByText("Pronto: o histórico foi separado")).toBeVisible();
    expect(numberChanged).toHaveBeenCalledExactlyOnceWith("conversa-1");
    expect(screen.getByText(/2 mensagens que ainda não tinham saído foram canceladas/u)).toBeVisible();
    expect(screen.getByText(/A Sofia deixa de usar as conversas, as tarefas e as lembranças que foram separadas\. A equipe ainda pode ver o nome antigo, também nas respostas da Sofia à equipe: na ficha dele, em texto escrito à mão e em conversa do site ou da API\./u)).toBeVisible(); // seg13-sofia-dono-atual prova cada uma
    expect(screen.getByText(/desfaça até 31\/12\/2026 00:30\./u)).toBeVisible(); // hora da empresa (Noronha), não a do computador
    expect(screen.getByRole("link", { name: "Marina Lima" })).toHaveAttribute("href", "/dashboard/contatos?registro=p-1");
    fireEvent.click(screen.getByRole("button", { name: "Entendi" }));
    await waitFor(() => expect(screen.queryByRole("alertdialog")).not.toBeInTheDocument());
  });

  it("quem não vê os cadastros é avisado sem nomes, e o erro do servidor aparece", async () => {
    const numberChanged = vi.fn().mockRejectedValueOnce(new Error("Falhou")).mockResolvedValue({ conversations: 1, unsentMessages: 0, partiesWithNumber: 1 });
    useInboxStore.setState({ numberChanged });
    show(thread);
    openMenu();
    fireEvent.click(await screen.findByRole("menuitem", { name: "Este número mudou de dono" }));
    fireEvent.click(await screen.findByRole("button", { name: "Sim, mudou de dono" }));
    await waitFor(() => expect(toastError).toHaveBeenCalled());
    fireEvent.click(await screen.findByRole("button", { name: "Sim, mudou de dono" }));
    expect(await screen.findByText("Peça a quem cuida dos cadastros.")).toBeVisible();
  });

  it("não aparece para quem não edita conversas, no chat do site nem na conversa que já foi separada", async () => {
    accessState.options = { denyActions: [["inbox", "edit"]] };
    const { unmount } = show(thread);
    openMenu();
    expect(await screen.findByRole("menuitem", { name: /Marcar como não lida/u })).toBeVisible();
    expect(screen.queryByRole("menuitem", { name: "Este número mudou de dono" })).not.toBeInTheDocument();
    unmount();
    accessState.options = {};
    show({ ...thread, channel: "Chat" });
    openMenu();
    expect(await screen.findByRole("menuitem", { name: /Marcar como não lida/u })).toBeVisible();
    expect(screen.queryByRole("menuitem", { name: "Este número mudou de dono" })).not.toBeInTheDocument();
  });

  it("quem edita conversas desfaz a troca depois de confirmar; a recusa do servidor aparece", async () => {
    const undoNumberChange = vi.fn().mockRejectedValueOnce(new Error("Não dá mais para desfazer")).mockResolvedValue({ conversations: 1 });
    useInboxStore.setState({ undoNumberChange });
    const { unmount } = show({ ...thread, numberChanged: true, status: "Resolvida" });
    fireEvent.click(screen.getByRole("button", { name: "Foi engano: desfazer" }));
    const dialog = await screen.findByRole("alertdialog", { name: "Desfazer a troca de dono?" });
    expect(undoNumberChange).not.toHaveBeenCalled();
    await expectNoAxeViolations(dialog);
    fireEvent.click(screen.getByRole("button", { name: "Sim, desfazer" }));
    await waitFor(() => expect(toastError).toHaveBeenCalled());
    fireEvent.click(await screen.findByRole("button", { name: "Sim, desfazer" }));
    await waitFor(() => expect(screen.queryByRole("alertdialog")).not.toBeInTheDocument());
    expect(undoNumberChange.mock.calls).toEqual([["conversa-1"], ["conversa-1"]]);
    unmount();
    accessState.options = { denyActions: [["inbox", "edit"]] };
    show({ ...thread, numberChanged: true, status: "Resolvida" });
    expect(screen.queryByRole("button", { name: "Foi engano: desfazer" })).not.toBeInTheDocument();
  });

  it("a conversa separada fica só para consulta e não se junta à de quem usa o número hoje", async () => {
    const old: InboxThread = { ...thread, numberChanged: true, status: "Resolvida", tags: ["provider:evolution"],
      messages: [...thread.messages, { id: "m-incerta", author: "agent", body: "Seu boleto", at: "2026-01-01T00:02:00.000Z", deliveryStatus: "uncertain" }] };
    show(old);
    expect(screen.getByText("Seu boleto")).toBeInTheDocument();
    expect(screen.getByText("Envio incerto")).toBeInTheDocument();
    expect(screen.queryByRole("button", { name: /Reenviar/u })).not.toBeInTheDocument();
    expect(screen.getByRole("status")).toHaveTextContent("O número desta conversa mudou de dono");
    expect(screen.queryByRole("button", { name: "Enviar" })).not.toBeInTheDocument();
    openMenu();
    expect(await screen.findByRole("menuitem", { name: /Marcar como não lida/u })).toBeVisible();
    expect(screen.queryByRole("menuitem", { name: "Reabrir conversa" })).not.toBeInTheDocument();
    const now: InboxThread = { ...thread, id: "conversa-2", customer: "João", messages: [{ id: "m-2", author: "customer", body: "Quem fala?", at: "2026-02-01T00:00:00.000Z" }] };
    expect(consolidateWhatsAppThreads([old, now]).map((item) => [item.id, item.messages.length])).toEqual([["conversa-2", 1], ["conversa-1", old.messages.length]]);
  });
});
