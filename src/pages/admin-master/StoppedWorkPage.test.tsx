import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { beforeEach, describe, expect, it, vi } from "vitest";

import { ApiError } from "@/lib/http/ApiError";

const repo = vi.hoisted(() => ({ listStoppedWork: vi.fn(), retryStoppedWork: vi.fn() }));
vi.mock("@/features/platform-admin/PlatformAdminRepository", () => ({ getPlatformAdminRepository: () => repo }));
vi.mock("@/contexts/company-zone", () => ({ useCompanyZone: () => "America/Sao_Paulo" }));

import { StoppedWorkPage } from "./StoppedWorkPage";

const item = { queue: "relatorios", id: "rel-1", companyId: "emp-1", reason: "REPORT_TIMEOUT", attempts: 3, stoppedAt: "2026-12-30T12:00:00.000Z", waiting: false, lastRetry: null };
const queue = (name: string, retryable: boolean, items: unknown[], total = items.length) => ({ queue: name, retryable, total, items });
const show = () => render(<QueryClientProvider client={new QueryClient({ defaultOptions: { queries: { retry: false } } })}><StoppedWorkPage /></QueryClientProvider>);

describe("O que parou", () => {
  beforeEach(() => {
    repo.listStoppedWork.mockReset().mockResolvedValue([queue("relatorios", true, [item]), queue("emails", false, [{ ...item, queue: "emails", id: "mail-1" }]), queue("mensagens", false, [])]);
    repo.retryStoppedWork.mockReset().mockResolvedValue({ id: "rel-1", ok: true, retried: true, status: "requeued", reason: null });
  });

  it("mostra cada fila com o que fazer e só oferece repetir onde é seguro", async () => {
    show();
    expect(await screen.findByText("Relatórios (1)")).toBeTruthy();
    expect(screen.getByText(/o e-mail pode ter saído/u)).toBeTruthy();
    expect(screen.getAllByRole("button", { name: /^Repetir/u })).toHaveLength(1);
    expect(screen.getByText(/Sem nada parado: Mensagens do atendimento/u)).toBeTruthy();
  });

  it("repete uma vez, mostra o resultado no item e lê a lista de novo", async () => {
    show();
    const button = await screen.findByRole("button", { name: "Repetir Relatórios, item rel-1" });
    fireEvent.click(button);
    fireEvent.click(button);
    expect(await screen.findByText("Agora: voltou para a fila")).toBeTruthy();
    expect(repo.retryStoppedWork).toHaveBeenCalledTimes(1);
    expect(repo.retryStoppedWork).toHaveBeenCalledWith("relatorios", "rel-1");
    await waitFor(() => expect(repo.listStoppedWork).toHaveBeenCalledTimes(2));
  });

  it("quando a repetição não resolve, diz por quê e não diz que deu certo", async () => {
    repo.listStoppedWork.mockResolvedValue([queue("avisos_da_stripe", true, [{ ...item, queue: "avisos_da_stripe", id: "evt_1" }])]);
    repo.retryStoppedWork.mockRejectedValue(new ApiError({ code: "CONFLICT", message: "x", httpStatus: 409, details: { serverCode: "STRIPE_EVENT_NOT_AVAILABLE" } } as never));
    show();
    fireEvent.click(await screen.findByRole("button", { name: /Repetir Avisos da Stripe/u }));
    expect(await screen.findByText("Agora: a Stripe não tem mais este aviso")).toBeTruthy();
  });

  it("item que já está na vez não repete, e a última repetição aparece", async () => {
    repo.listStoppedWork.mockResolvedValue([queue("apagamentos", true, [{ ...item, queue: "apagamentos", waiting: true, lastRetry: { at: "2026-12-31T12:00:00.000Z", outcome: "requeued" } }])]);
    show();
    expect(await screen.findByText(/Última repetição em .*: voltou para a fila/u)).toBeTruthy();
    expect((screen.getByRole("button", { name: /Repetir Pedidos/u }) as HTMLButtonElement).disabled).toBe(true);
  });

  it("fila com mais de uma página busca só a dela", async () => {
    repo.listStoppedWork.mockImplementation(async (query: { queue?: string }) => query.queue
      ? [queue("relatorios", true, [{ ...item, id: "rel-21" }], 21)]
      : [queue("relatorios", true, [item], 21)]);
    show();
    const pages = await screen.findByRole("navigation", { name: "Páginas de Relatórios" });
    fireEvent.click(within(pages).getByRole("button", { name: "Próxima" }));
    expect(await screen.findByText(/rel-21/u)).toBeTruthy();
    expect(repo.listStoppedWork).toHaveBeenLastCalledWith({ queue: "relatorios", page: 2, pageSize: 20 });
  });
});
