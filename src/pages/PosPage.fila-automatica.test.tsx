import { act, screen } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { connection } from "@/features/pos/offline/device";
import { fakeApi, fakePosService, installPosFake, newPosFake, renderPos, setNavigatorOnline } from "@/features/pos/test-utils";
import { api } from "@/lib/api";
import { setViewport } from "@/test/parties";

import { PosPage } from "./PosPage";

/*
 * J2-D16: a venda feita sem internet só subia se a página do caixa estivesse aberta na volta da internet. Aqui a página é a que a
 * rota entrega (PosPage), com relógio falso; a fila e o envio são o `posService` falso (a fila real está em pos.service.test.ts).
 */
vi.mock("@/lib/api", () => ({ api: { get: vi.fn(), post: vi.fn(), put: vi.fn(), patch: vi.fn(), delete: vi.fn() } }));
const mocks = vi.hoisted(() => ({ service: null as null | ReturnType<typeof import("@/features/pos/test-utils").fakePosService> }));
vi.mock("@/features/access/useAccess", async () => {
  const { fakeAccess } = await import("@/test/access");
  return { useAccess: () => fakeAccess({}) };
});
vi.mock("@/services/pos.service", () => ({
  get posService() {
    return mocks.service!.posService;
  },
}));
vi.mock("@/features/modules/ModuleOffGate", () => ({ ModuleOffGate: ({ children }: { children: unknown }) => children }));
vi.mock("sonner", () => ({ toast: { error: vi.fn(), success: vi.fn(), warning: vi.fn(), info: vi.fn() } }));

type Outcome = Awaited<ReturnType<ReturnType<typeof fakePosService>["posService"]["syncOffline"]>>;
const outcome = (extra: Partial<Record<keyof Outcome, unknown>> = {}) =>
  ({ accepted: 0, pending: 0, rejected: 0, stopped: null, retryInMs: null, synced: 0, at: "2026-12-23T12:00:00.000Z", ...extra }) as Outcome;
const tick = (ms: number) => act(async () => { await vi.advanceTimersByTimeAsync(ms); });
const QUEUED = "1 venda esperando internet";

describe("PosPage — a fila do aparelho sobe sozinha (J2-D16)", () => {
  const sync = () => mocks.service!.posService.syncOffline;
  /** O servidor aceitou tudo: a fila esvazia. */
  const drains = async () => {
    mocks.service!.summary.pending = 0;
    return outcome({ accepted: 1, synced: 1 });
  };

  beforeEach(() => {
    vi.useFakeTimers();
    const mockedApi = fakeApi(api);
    for (const fn of Object.values(mockedApi)) fn.mockReset();
    installPosFake(mockedApi, newPosFake());
    mocks.service = fakePosService();
    connection.reset();
    window.localStorage.clear();
    setViewport(1280);
  });

  afterEach(() => {
    vi.useRealTimers();
    connection.reset();
    setNavigatorOnline(true);
  });

  it("aberta já com internet e com venda na fila: envia sem ninguém clicar e o selo some", async () => {
    mocks.service!.summary.pending = 1;
    sync().mockImplementation(drains);
    renderPos(<PosPage />);
    await tick(100);
    expect(sync()).toHaveBeenCalledTimes(1);
    await tick(100);
    expect(screen.queryByText(QUEUED)).toBeNull();
    await tick(600_000);
    expect(sync()).toHaveBeenCalledTimes(1);
  });

  it("fila vazia: não chama o envio", async () => {
    renderPos(<PosPage />);
    await tick(600_000);
    expect(sync()).not.toHaveBeenCalled();
  });

  it("venda já aceita com via impressa sem internet ainda por registrar: envia ao abrir", async () => {
    mocks.service!.posService.offline.list.mockResolvedValue([{ id: "v1", state: "aceita", items: [], payments: [], receiptPrints: [{ printId: "p1", paper: "80mm", at: "2026-12-23T11:00:00.000Z", sent: false }] }]);
    renderPos(<PosPage />);
    await tick(100);
    expect(sync()).toHaveBeenCalledTimes(1);
    await tick(60_000);
    expect(sync()).toHaveBeenCalledTimes(1);
  });

  it("parou por rede: tenta de novo na hora marcada (5 s, 15 s) até a fila esvaziar, e então para", async () => {
    mocks.service!.summary.pending = 1;
    sync()
      .mockImplementationOnce(async () => outcome({ stopped: "rede", retryInMs: 5_000 }))
      .mockImplementationOnce(async () => outcome({ stopped: "rede", retryInMs: 15_000 }))
      .mockImplementation(drains);
    renderPos(<PosPage />);
    await tick(100);
    expect(sync()).toHaveBeenCalledTimes(1);
    await tick(4_500);
    expect(sync()).toHaveBeenCalledTimes(1);
    await tick(1_000);
    expect(sync()).toHaveBeenCalledTimes(2);
    await tick(13_000);
    expect(sync()).toHaveBeenCalledTimes(2);
    await tick(3_000);
    expect(sync()).toHaveBeenCalledTimes(3);
    await tick(600_000);
    expect(sync()).toHaveBeenCalledTimes(3);
  });

  it("servidor com erro que se repete: a volta de outras respostas não fura a espera (nada de envio em laço)", async () => {
    mocks.service!.summary.pending = 1;
    sync().mockImplementation(async () => {
      connection.markUp();
      connection.markDown();
      return outcome({ stopped: "rede", retryInMs: 60_000 });
    });
    renderPos(<PosPage />);
    await tick(55_000);
    expect(sync()).toHaveBeenCalledTimes(1);
    await tick(10_000);
    expect(sync()).toHaveBeenCalledTimes(2);
  });

  it("sem internet não tenta; quando o navegador volta, envia na hora", async () => {
    setNavigatorOnline(false);
    mocks.service!.summary.pending = 1;
    sync().mockImplementation(drains);
    renderPos(<PosPage />);
    await tick(120_000);
    expect(sync()).not.toHaveBeenCalled();
    setNavigatorOnline(true);
    await act(async () => { window.dispatchEvent(new Event("online")); await vi.advanceTimersByTimeAsync(100); });
    expect(sync()).toHaveBeenCalledTimes(1);
  });

  it("a internet caiu com a nova tentativa marcada: a hora passa sem envio e a volta envia", async () => {
    mocks.service!.summary.pending = 1;
    sync().mockImplementationOnce(async () => outcome({ stopped: "rede", retryInMs: 5_000 })).mockImplementation(drains);
    renderPos(<PosPage />);
    await tick(100);
    setNavigatorOnline(false);
    await act(async () => { window.dispatchEvent(new Event("offline")); await vi.advanceTimersByTimeAsync(60_000); });
    expect(sync()).toHaveBeenCalledTimes(1);
    setNavigatorOnline(true);
    await act(async () => { window.dispatchEvent(new Event("online")); await vi.advanceTimersByTimeAsync(100); });
    expect(sync()).toHaveBeenCalledTimes(2);
  });

  it("uma rodada por vez: a internet oscila durante o envio e não abre um segundo", async () => {
    mocks.service!.summary.pending = 1;
    let release!: () => void;
    sync().mockImplementation(() => new Promise<Outcome>((resolve) => { release = () => { void drains().then(resolve); }; }));
    renderPos(<PosPage />);
    await tick(100);
    await act(async () => { window.dispatchEvent(new Event("online")); await vi.advanceTimersByTimeAsync(60_000); });
    expect(sync()).toHaveBeenCalledTimes(1);
    await act(async () => { release(); await vi.advanceTimersByTimeAsync(100); });
    expect(sync()).toHaveBeenCalledTimes(1);
  });

  it("sessão vencida ou sem permissão: não insiste sozinho", async () => {
    mocks.service!.summary.pending = 1;
    sync().mockImplementation(async () => outcome({ stopped: "sessao" }));
    renderPos(<PosPage />);
    await tick(600_000);
    expect(sync()).toHaveBeenCalledTimes(1);
  });

  it("fechou o caixa com a nova tentativa marcada: o relógio dele não fica rodando", async () => {
    mocks.service!.summary.pending = 1;
    sync().mockImplementation(async () => outcome({ stopped: "rede", retryInMs: 5_000 }));
    const view = renderPos(<PosPage />);
    await tick(100);
    view.unmount();
    await tick(60_000);
    expect(sync()).toHaveBeenCalledTimes(1);
  });

  it("o envio falhou no aparelho: avisa, tenta de novo sozinho e tira o aviso quando dá certo", async () => {
    mocks.service!.summary.pending = 1;
    sync().mockImplementationOnce(async () => { throw new Error("IndexedDB"); }).mockImplementation(drains);
    renderPos(<PosPage />);
    await tick(100);
    expect(screen.getByText(/^A fila deste aparelho não foi enviada agora/u)).toBeInTheDocument();
    await tick(61_000);
    expect(sync()).toHaveBeenCalledTimes(2);
    expect(screen.queryByText(/^A fila deste aparelho não foi enviada agora/u)).toBeNull();
  });

  it("o envio falhou e a pessoa resolveu a fila por conta própria: o aviso não fica preso na tela", async () => {
    mocks.service!.summary.pending = 1;
    sync().mockRejectedValueOnce(new Error("IndexedDB"));
    renderPos(<PosPage />);
    await tick(100);
    expect(screen.getByText(/^A fila deste aparelho não foi enviada agora/u)).toBeInTheDocument();
    mocks.service!.summary.pending = 0;
    await tick(16_000);
    expect(screen.queryByText(/^A fila deste aparelho não foi enviada agora/u)).toBeNull();
    await tick(120_000);
    expect(sync()).toHaveBeenCalledTimes(1);
    expect(screen.queryByText(/^A fila deste aparelho não foi enviada agora/u)).toBeNull();
  });
});
