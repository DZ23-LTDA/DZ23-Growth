import { IDBFactory } from "fake-indexeddb";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { api } from "@/lib/api";
import { ApiError } from "@/lib/http/ApiError";
import { useAuthStore } from "@/stores/authStore";
import { closePosDb, getPosDb } from "@/features/pos/offline/idb";
import { connection, saveOfflineEnabled } from "@/features/pos/offline/device";
import { createOfflineQueue } from "@/features/pos/offline/offline-queue";
import { posService } from "./pos.service";

vi.mock("@/lib/api", () => ({
  api: {
    get: vi.fn(),
    post: vi.fn(),
  },
}));

/*
 * F5-L1 (ADR-0008 §8): o caminho antigo em reais saiu do serviço (abrir/fechar/reabrir caixa, vender e cancelar pela rota
 * antiga, sangria antiga, o painel somado no navegador, o store zustand e o interruptor manual de "modo offline"). Ficam a fila
 * offline do IndexedDB (D6) — testada aqui pela MESMA porta que o caixa novo usa (`posService.offline.enqueue`) — e a leitura
 * das vendas antigas. Correspondência dos testes antigos no relatório da L1 (evidencias/F05/L1/README.md).
 */
const shiftId = "b2b2b2b2-0000-4000-8000-000000000002";
const openedAt = "2026-08-12T18:00:00.000Z";
const productId = "c3c3c3c3-0000-4000-8000-000000000003";
const terminalId = "a1a1a1a1-0000-4000-8000-000000000001";
const sessionScope = { tenantId: "tenant-sintetico", companyId: "empresa-a" };

/** A venda como o caixa novo (D7) a enfileira: centavos e milésimos, chave do carrinho. */
function queuedSale(overrides: { clientSaleId?: string; method?: "dinheiro" | "pix" | "credito" | "debito" } = {}) {
  return {
    clientSaleId: overrides.clientSaleId ?? crypto.randomUUID(),
    items: [{ productId, name: "Produto", qtyMilli: 1000, unitPriceCents: 2500, discountCents: 0 }],
    discountCents: 0,
    payments: [{ method: overrides.method ?? ("dinheiro" as const), amountCents: 2500 }],
    changeCents: 0,
  };
}

/** F5-D6: banco IndexedDB novo por teste (fake-indexeddb) e a empresa da sessão. */
async function freshOfflineStorage() {
  closePosDb();
  globalThis.indexedDB = new IDBFactory();
  connection.reset();
  useAuthStore.setState({ selectedTenantId: sessionScope.tenantId, selectedCompanyId: sessionScope.companyId });
}

/** FIX-O6 G-01: a chave da venda offline da empresa, como o heartbeat a gravaria. */
async function setOfflineEnabled(enabled: boolean) {
  await saveOfflineEnabled(await getPosDb(), sessionScope, enabled);
}

/** O turno aberto, como o caixa novo (D7) guarda enquanto há internet. */
async function rememberOpenShift() {
  await posService.offline.rememberShift({ terminalId, shiftId, openedAt, operatorUserId: "caixa-1", operatorName: "Caixa 1" });
}

/**
 * F5-D6: o caixa novo (D7) guarda o turno e o catálogo enquanto há internet; sem isso a venda offline falha fechada.
 * FIX-O6 G-01: e o heartbeat confirmou que a venda offline está LIGADA nesta empresa (sem a confirmação, falha fechada).
 */
async function prepareOfflineCashier() {
  await setOfflineEnabled(true);
  await rememberOpenShift();
  await posService.offline.saveCatalog([{ id: productId, name: "Produto", sku: null, gtin: null, priceCents: 2500, unit: "UN", tracksLots: false }]);
}

describe("posService: fila offline do caixa (D6) e leitura das vendas antigas", () => {
  beforeEach(async () => {
    vi.clearAllMocks();
    await freshOfflineStorage();
  });

  it("F5-L1: lê as vendas antigas direto do servidor (GET /api/pos/sales), sem POST nem cópia local; o serviço só expõe getSales, syncOffline e offline", async () => {
    vi.mocked(api.get).mockResolvedValueOnce({ data: [{ id: "venda-antiga", total: 25 }] });

    await expect(posService.getSales()).resolves.toEqual([{ id: "venda-antiga", total: 25 }]);
    expect(api.get).toHaveBeenCalledWith("/api/pos/sales");
    expect(api.post).not.toHaveBeenCalled();
    // FIX-O9 G-24: "sem cópia local" provado no próprio IndexedDB do caixa (fila, estado e catálogo continuam vazios).
    const db = await getPosDb();
    expect(await db.all("fila")).toEqual([]);
    expect(await db.all("estado")).toEqual([]);
    expect(await db.all("catalogo")).toEqual([]);
    expect(Object.keys(posService)).toEqual(["getSales", "syncOffline", "offline"]);
  });

  it("a venda sem internet vai para a fila do aparelho, sem chamar a API, no turno guardado", async () => {
    await prepareOfflineCashier();

    const sale = await posService.offline.enqueue(queuedSale());

    expect(sale.shiftId).toBe(shiftId);
    expect(sale.terminalId).toBe(terminalId);
    expect(api.post).not.toHaveBeenCalled();
    expect(await posService.offline.summary()).toMatchObject({ pending: 1, problems: 0 });
  });

  it("a sincronização manda a fila por POST /api/pos/v2/devices/:id/sales com a chave estável (deviceId + clientSaleId)", async () => {
    await prepareOfflineCashier();
    const local = await posService.offline.enqueue(queuedSale());
    const deviceId = await posService.offline.deviceId();
    vi.mocked(api.post).mockImplementation(async (url: string) => {
      if (url === "/api/pos/v2/devices") return { data: { device: { deviceId, terminalId }, replayed: true } };
      if (url.endsWith("/heartbeat")) return { data: { offlineSalesEnabled: true } };
      return { data: { result: { state: "aceita", saleId: "sale-server-1", offlineSaleId: "off-1", replayed: false, conflicts: [], lateSync: false } } };
    });

    await expect(posService.syncOffline()).resolves.toMatchObject({ synced: 1, accepted: 1 });
    const submit = vi.mocked(api.post).mock.calls.find(([url]) => String(url).endsWith("/sales"))!;
    expect(submit[0]).toBe(`/api/pos/v2/devices/${deviceId}/sales`);
    expect(submit[1]).toMatchObject({ deviceId, clientSaleId: local.clientSaleId, terminalId, shiftId, changeCents: 0,
      items: [{ productId, qtyMilli: 1000, unitPriceCents: 2500, discountCents: 0, name: "Produto" }],
      payments: [{ method: "dinheiro", amountCents: 2500 }] });
    expect(submit[2]).toMatchObject({ retry: false, timeoutMs: 8_000 });
    expect(await posService.offline.summary()).toMatchObject({ pending: 0 });
  });

  // FIX-O6 G-05: o caixa pronto (turno, catálogo em dia, venda offline ligada) recusa o cartão PELO cartão.
  it("F5-D6: sem turno guardado ou com catálogo vencido, a venda sem internet falha fechada (nada some)", async () => {
    await setOfflineEnabled(true);
    await expect(posService.offline.enqueue(queuedSale())).rejects.toMatchObject({ code: "POS_OFFLINE_SHIFT_UNKNOWN", message: expect.stringContaining("Sem internet") });
    await rememberOpenShift();
    await expect(posService.offline.enqueue(queuedSale())).rejects.toThrow("Catálogo desatualizado: conecte para atualizar.");
    await prepareOfflineCashier();
    for (const method of ["credito", "debito"] as const) {
      await expect(posService.offline.enqueue(queuedSale({ method }))).rejects.toMatchObject({ code: "POS_OFFLINE_CARD_NOT_ALLOWED" });
    }
    expect(await posService.offline.summary()).toMatchObject({ pending: 0 });
  });

  it("FIX-O6 G-01: venda offline com a configuração ausente ou desligada falha fechada, nada some", async () => {
    await rememberOpenShift();
    await posService.offline.saveCatalog([{ id: productId, name: "Produto", sku: null, gtin: null, priceCents: 2500, unit: "UN", tracksLots: false }]);

    // Aparelho que nunca recebeu a resposta do heartbeat (aparelho novo, IndexedDB limpo): não se sabe se está ligada.
    await expect(posService.offline.enqueue(queuedSale())).rejects.toMatchObject({ code: "POS_OFFLINE_DISABLED" });
    expect(await posService.offline.summary()).toMatchObject({ pending: 0 });

    await setOfflineEnabled(false);
    await expect(posService.offline.enqueue(queuedSale())).rejects.toMatchObject({ code: "POS_OFFLINE_DISABLED" });
    expect(await posService.offline.summary()).toMatchObject({ pending: 0 });

    await setOfflineEnabled(true);
    await expect(posService.offline.enqueue(queuedSale())).resolves.toMatchObject({ shiftId });
    expect(await posService.offline.summary()).toMatchObject({ pending: 1 });
    expect(api.post).not.toHaveBeenCalled();
  });

  it("FIX-O6 G-03: o mesmo carrinho (mesmo clientSaleId) enfileira uma venda só; outro carrinho é outra venda", async () => {
    await prepareOfflineCashier();
    const clientSaleId = crypto.randomUUID();

    await posService.offline.enqueue(queuedSale({ clientSaleId }));
    await posService.offline.enqueue(queuedSale({ clientSaleId }));
    expect(await posService.offline.summary()).toMatchObject({ pending: 1 });

    await posService.offline.enqueue(queuedSale());
    expect(await posService.offline.summary()).toMatchObject({ pending: 2 });
  });

  it("FIX-O6 G-02: sem empresa selecionada a fila offline falha fechada e nada é gravado no IndexedDB", async () => {
    useAuthStore.setState({ selectedCompanyId: null });

    await expect(posService.offline.rememberShift({ terminalId, shiftId, openedAt, operatorUserId: "caixa-1", operatorName: "Caixa 1" }))
      .rejects.toMatchObject({ code: "POS_OFFLINE_SCOPE_UNKNOWN" });
    await expect(posService.offline.summary()).rejects.toMatchObject({ code: "POS_OFFLINE_SCOPE_UNKNOWN" });
    await expect(posService.offline.enqueue(queuedSale())).rejects.toMatchObject({ code: "POS_OFFLINE_SCOPE_UNKNOWN" });

    const db = await getPosDb();
    expect(await db.all("fila")).toEqual([]);
    expect(await db.all("estado")).toEqual([]);
    expect(await db.all("catalogo")).toEqual([]);

    useAuthStore.setState({ selectedTenantId: null, selectedCompanyId: sessionScope.companyId });
    await expect(posService.offline.summary()).rejects.toMatchObject({ code: "POS_OFFLINE_SCOPE_UNKNOWN" });
  });

  it("FIX-O10B (B-03): recusa local sem linha no servidor conta como pendência no heartbeat (o turno não fecha calado)", async () => {
    await prepareOfflineCashier();
    const local = await posService.offline.enqueue(queuedSale());
    const deviceId = await posService.offline.deviceId();
    vi.mocked(api.post).mockImplementation(async (url: string) => {
      if (url === "/api/pos/v2/devices") return { data: { device: { deviceId, terminalId }, replayed: true } };
      if (url.endsWith("/heartbeat")) return { data: { offlineSalesEnabled: true } };
      // 400 de formato ANTES de o servidor guardar a recusa: nenhuma linha `recusada` no servidor (sem offlineSaleId).
      throw new ApiError({ code: "validation", httpStatus: 400, message: "Corpo fora do formato.", details: { serverCode: "VALIDATION_ERROR" } });
    });

    await expect(posService.syncOffline()).resolves.toMatchObject({ rejected: 1 });
    const beat = vi.mocked(api.post).mock.calls.filter(([url]) => String(url).endsWith("/heartbeat")).at(-1)!;
    expect(beat[1]).toMatchObject({ terminalId, pendingCount: 1 });
    expect((beat[1] as { oldestSoldAt: string | null }).oldestSoldAt).toBe(local.soldAt);
  });

  it("FIX-O13C (R2-B-01): a recusa local segura SÓ o turno em que a venda foi feita; o turno seguinte do aparelho fecha normal e a recusa continua na fila", async () => {
    await prepareOfflineCashier();
    const local = await posService.offline.enqueue(queuedSale());
    const deviceId = await posService.offline.deviceId();
    vi.mocked(api.post).mockImplementation(async (url: string) => {
      if (url === "/api/pos/v2/devices") return { data: { device: { deviceId, terminalId }, replayed: true } };
      if (url.endsWith("/heartbeat")) return { data: { offlineSalesEnabled: true } };
      throw new ApiError({ code: "validation", httpStatus: 400, message: "Corpo fora do formato.", details: { serverCode: "VALIDATION_ERROR" } });
    });
    await expect(posService.syncOffline()).resolves.toMatchObject({ rejected: 1 });
    expect(await posService.offline.summary()).toMatchObject({ shiftId, problems: 1 });

    // O turno da recusa fechou (forçado, com motivo, por quem aprova o caixa) e o caixa abriu um turno NOVO neste aparelho.
    const nextShiftId = "b2b2b2b2-0000-4000-8000-000000000099";
    await posService.offline.rememberShift({ terminalId, shiftId: nextShiftId, openedAt: "2026-08-13T11:00:00.000Z", operatorUserId: "caixa-1", operatorName: "Caixa 1" });
    vi.mocked(api.post).mockClear();
    await posService.offline.heartbeat();

    const beat = vi.mocked(api.post).mock.calls.filter(([url]) => String(url).endsWith("/heartbeat")).at(-1)!;
    expect(beat[1]).toEqual({ terminalId, pendingCount: 0, oldestSoldAt: null });
    // A venda recusada não some em silêncio: continua na fila, recusada, com o turno de origem e o motivo.
    const kept = (await posService.offline.list()).find((item) => item.clientSaleId === local.clientSaleId);
    expect(kept).toMatchObject({ state: "recusada", shiftId, offlineSaleId: null, reason: "Corpo fora do formato." });
    expect(await posService.offline.summary()).toMatchObject({ shiftId: nextShiftId, problems: 1 });
  });

  it("F5-D6: rede caída na sincronização deixa a venda na fila; o contador sai da fila real", async () => {
    await prepareOfflineCashier();
    await posService.offline.enqueue(queuedSale());
    vi.mocked(api.post).mockRejectedValue(new ApiError({ code: "network", message: "Sem rede" }));

    await expect(posService.syncOffline()).resolves.toMatchObject({ synced: 0, stopped: "rede" });
    expect(connection.isOffline()).toBe(true);
    expect(await posService.offline.summary()).toMatchObject({ pending: 1, offline: true });
  });

  describe("J2-D16: uma sincronização por vez e nova tentativa também quando o registro do aparelho cai", () => {
    const accepted = { data: { result: { state: "aceita", saleId: "sale-server-1", offlineSaleId: "off-1" } } };
    const submits = () => vi.mocked(api.post).mock.calls.filter(([url]) => String(url).endsWith("/sales"));

    it("duas chamadas ao mesmo tempo (tela aberta + Enviar agora) fazem UMA rodada: cada venda sai uma vez só", async () => {
      await prepareOfflineCashier();
      await posService.offline.enqueue(queuedSale());
      let release!: () => void;
      const held = new Promise<void>((resolve) => { release = resolve; });
      vi.mocked(api.post).mockImplementation(async (url: string) => {
        if (url === "/api/pos/v2/devices") return { data: {} };
        if (url.endsWith("/heartbeat")) return { data: { offlineSalesEnabled: true } };
        await held;
        return accepted;
      });
      const first = posService.syncOffline();
      await vi.waitFor(() => expect(submits()).toHaveLength(1));
      const second = posService.syncOffline();
      await new Promise((resolve) => setTimeout(resolve, 25));
      expect((await posService.offline.list())[0]).toMatchObject({ state: "enviando" });
      release();
      const outcomes = await Promise.all([first, second]);
      expect(outcomes.map((outcome) => outcome.accepted)).toEqual([1, 1]);
      expect(submits()).toHaveLength(1);
      // Terminada a rodada, a próxima chamada começa outra.
      await posService.offline.enqueue(queuedSale());
      await posService.syncOffline();
      expect(submits()).toHaveLength(2);
    });

    it("venda presa em \"enviando\" (página fechada no meio do envio) volta para a fila e sobe", async () => {
      await prepareOfflineCashier();
      const sale = await posService.offline.enqueue(queuedSale());
      await createOfflineQueue(await getPosDb(), sessionScope).mark(sale.clientSaleId, "enviando");
      vi.mocked(api.post).mockImplementation(async (url: string) => (url.endsWith("/sales") ? accepted : { data: { offlineSalesEnabled: true } }));
      await expect(posService.syncOffline()).resolves.toMatchObject({ accepted: 1, stopped: null });
      expect(await posService.offline.summary()).toMatchObject({ pending: 0 });
    });

    it("rede caída já no registro do aparelho: diz em quanto tempo tentar de novo", async () => {
      await prepareOfflineCashier();
      await posService.offline.enqueue(queuedSale());
      vi.mocked(api.post).mockRejectedValue(new ApiError({ code: "network", message: "Sem rede" }));
      const outcome = await posService.syncOffline();
      expect(outcome.stopped).toBe("rede");
      expect([5_000, 15_000, 60_000, 300_000]).toContain(outcome.retryInMs);
    });

    it("a rodada automática não cobre o caixa com o aviso geral de erro do servidor", async () => {
      await prepareOfflineCashier();
      await posService.offline.enqueue(queuedSale());
      vi.mocked(api.post).mockImplementation(async (url: string) => (url.endsWith("/sales") ? accepted : { data: { offlineSalesEnabled: true } }));
      await posService.syncOffline();
      expect(vi.mocked(api.post).mock.calls).toHaveLength(3);
      for (const [, , options] of vi.mocked(api.post).mock.calls) expect(options).toMatchObject({ skipGlobalErrorHandler: true });
    });

    it("a empresa foi trocada no meio da rodada: a venda da empresa anterior não sai com a sessão da nova", async () => {
      await prepareOfflineCashier();
      await posService.offline.enqueue(queuedSale());
      vi.mocked(api.post).mockImplementation(async (url: string) => {
        if (url === "/api/pos/v2/devices") useAuthStore.setState({ selectedCompanyId: "empresa-b" });
        return url.endsWith("/sales") ? accepted : { data: { offlineSalesEnabled: true } };
      });
      await expect(posService.syncOffline()).resolves.toMatchObject({ accepted: 0, rejected: 0, stopped: "permissao" });
      expect(submits()).toHaveLength(0);
      useAuthStore.setState({ selectedCompanyId: sessionScope.companyId });
      expect((await posService.offline.list())[0]).toMatchObject({ state: "na_fila" });
    });
  });

  describe("FUSO-3 (item 1 do console da JUNCAO-W6): o sinal só sai de aparelho registrado", () => {
    const beats = () => vi.mocked(api.post).mock.calls.filter(([url]) => String(url).endsWith("/heartbeat"));

    /** Respostas das leituras: a configuração do caixa e os aparelhos do terminal. */
    const answers = (offlineSalesEnabled: boolean, devices: Array<{ deviceId: string }> = []) => vi.mocked(api.get).mockImplementation(async (url: string) =>
      (String(url).endsWith("/settings") ? { data: { settings: { offlineSalesEnabled } } } : { data: { devices } }));
    const registrations = () => vi.mocked(api.post).mock.calls.filter(([url]) => url === "/api/pos/v2/devices");

    it("aparelho novo: não manda o sinal que o servidor recusaria com 404", async () => {
      await rememberOpenShift();
      answers(false);
      await expect(posService.offline.heartbeat()).resolves.toBeNull();
      expect(beats()).toHaveLength(0);
    });

    it("FIX-F6-FINAL (ponto 2): empresa SEM a venda offline ligada — nada é registrado e a venda sem internet continua recusada", async () => {
      await prepareOfflineCashier();
      answers(false);
      await posService.offline.heartbeat();
      expect(api.post).not.toHaveBeenCalled();
      await expect(posService.offline.enqueue(queuedSale())).rejects.toMatchObject({ code: "POS_OFFLINE_DISABLED" });
      expect(await posService.offline.summary()).toMatchObject({ pending: 0 });
    });

    it("FIX-F6-FINAL (ponto 2): empresa COM a venda offline ligada — o aparelho novo é registrado no primeiro sinal, com internet, e já pode vender sem ela", async () => {
      await rememberOpenShift();
      await posService.offline.saveCatalog([{ id: productId, name: "Produto", sku: null, gtin: null, priceCents: 2500, unit: "UN", tracksLots: false }]);
      await expect(posService.offline.enqueue(queuedSale())).rejects.toMatchObject({ code: "POS_OFFLINE_DISABLED" });
      answers(true);
      vi.mocked(api.post).mockResolvedValue({ data: { offlineSalesEnabled: true } });
      const deviceId = await posService.offline.deviceId();
      await expect(posService.offline.heartbeat()).resolves.toEqual({ offlineSalesEnabled: true });
      expect(registrations().map(([, body]) => body)).toEqual([{ deviceId, terminalId }]);
      await posService.offline.heartbeat();
      expect(registrations()).toHaveLength(1);
      expect(beats()).toHaveLength(2);
      await expect(posService.offline.enqueue(queuedSale())).resolves.toMatchObject({ state: "na_fila" });
    });

    it("SEG-13: sem assinatura em dia no sinal, o aparelho para de vender sem internet e só volta com a resposta nova do servidor", async () => {
      await prepareOfflineCashier();
      answers(true);
      const beat = (extra: Record<string, unknown>) => {
        vi.mocked(api.post).mockResolvedValue({ data: { offlineSalesEnabled: true, serverTime: new Date().toISOString(), ...extra } });
        return posService.offline.heartbeat();
      };
      await beat({ queueMaxCents: 1_000_000, sellUntil: null });
      await expect(posService.offline.enqueue(queuedSale())).resolves.toMatchObject({ state: "na_fila" });
      await beat({ queueMaxCents: 1_000_000, sellUntil: new Date(Date.now() - 1_000).toISOString() });
      await expect(posService.offline.enqueue(queuedSale())).rejects.toMatchObject({ code: "POS_OFFLINE_ACCESS_ENDED" });
      // Cobrança fora do ar: a resposta vem sem o prazo, e vale o que o aparelho já sabia.
      await beat({ queueMaxCents: 1_000_000 });
      await expect(posService.offline.enqueue(queuedSale())).rejects.toMatchObject({ code: "POS_OFFLINE_ACCESS_ENDED" });
      await beat({ queueMaxCents: 1_000_000, sellUntil: null });
      await expect(posService.offline.enqueue(queuedSale())).resolves.toMatchObject({ state: "na_fila" });
      expect(await posService.offline.summary()).toMatchObject({ pending: 2 });
    });

    it("FIX-F6-FINAL (ponto 2): o servidor recusa o registro (aparelho desativado) — o motivo chega a quem chamou e a venda offline não é liberada", async () => {
      await rememberOpenShift();
      answers(true);
      vi.mocked(api.post).mockRejectedValue(new ApiError({ code: "conflict", httpStatus: 409, message: "Este aparelho foi desativado.", details: { serverCode: "POS_DEVICE_DEACTIVATED" } }));
      await expect(posService.offline.heartbeat()).rejects.toMatchObject({ message: "Este aparelho foi desativado." });
      await expect(posService.offline.enqueue(queuedSale())).rejects.toMatchObject({ code: "POS_OFFLINE_DISABLED" });
    });

    it("FIX-F6-FINAL (ponto 2): venda offline desligada com venda ainda na fila deste aparelho — o sinal continua saindo, para o fechamento saber", async () => {
      await prepareOfflineCashier();
      await posService.offline.enqueue(queuedSale());
      const deviceId = await posService.offline.deviceId();
      answers(false, [{ deviceId }]);
      vi.mocked(api.post).mockResolvedValue({ data: { offlineSalesEnabled: false } });
      await posService.offline.heartbeat();
      expect(beats().at(-1)![1]).toMatchObject({ pendingCount: 1 });
      expect(registrations()).toHaveLength(0);
    });

    it("aparelho que o servidor já conhece: manda, e não pergunta de novo", async () => {
      await rememberOpenShift();
      const deviceId = await posService.offline.deviceId();
      answers(true, [{ deviceId }]);
      vi.mocked(api.post).mockResolvedValue({ data: { offlineSalesEnabled: true } });
      await posService.offline.heartbeat();
      await posService.offline.heartbeat();
      expect(beats()).toHaveLength(2);
      expect(api.get).toHaveBeenCalledTimes(1);
    });

    it("não deu para perguntar (sem acesso à lista): manda o sinal como antes, para o fechamento saber das pendências", async () => {
      await rememberOpenShift();
      vi.mocked(api.get).mockRejectedValue(new ApiError({ code: "forbidden", httpStatus: 403, message: "Sem acesso" }));
      vi.mocked(api.post).mockResolvedValue({ data: { offlineSalesEnabled: false } });
      await expect(posService.offline.heartbeat()).resolves.toEqual({ offlineSalesEnabled: false });
    });
  });

  describe("FIX-F6-FINAL (ponto 1): comprovante da venda sem internet", () => {
    const header = { timeZone: "America/Manaus", terminal: "Caixa 1", company: { name: "Padaria SINTETICO", legalName: null, unit: null, document: "11.222.333/0001-81", address: null, phone: null } };

    it("usa o cabeçalho guardado com internet e os dados da fila, no terminal e turno da venda; sem cabeçalho avisa em vez de inventar", async () => {
      await prepareOfflineCashier();
      const sale = await posService.offline.enqueue({ ...queuedSale(), payments: [{ method: "dinheiro", amountCents: 3000 }], changeCents: 500, observations: "CPF 529.982.247-25" });
      await expect(posService.offline.deviceReceipt(sale.clientSaleId)).rejects.toMatchObject({ code: "POS_RECEIPT_HEADER_UNKNOWN" });
      vi.mocked(api.get).mockResolvedValue({ data: { header } });
      await posService.offline.rememberReceiptHeader(terminalId);
      expect(vi.mocked(api.get).mock.calls.at(-1)![0]).toBe(`/api/pos/v2/terminals/${terminalId}/receipt-header`);
      const receipt = await posService.offline.deviceReceipt(sale.clientSaleId);
      expect(receipt).toMatchObject({
        ...header, pendingSend: true, soldAt: sale.soldAt, operator: "Caixa 1", totalCents: 2500, subtotalCents: 2500, discountCents: 0, changeCents: 500, prints: 0, client: null,
        items: [{ name: "Produto", qtyMilli: 1000, unitPriceCents: 2500, totalCents: 2500 }], payments: [{ method: "dinheiro", amountCents: 3000 }],
      });
      expect(JSON.stringify(receipt)).not.toContain("529.982.247-25");
      expect(await posService.offline.deviceReceipt("nao-existe")).toBeNull();
    });

    it("conta as vias no aparelho e manda cada uma para a trilha uma vez, depois que a venda é aceita, com a hora em que saiu", async () => {
      await prepareOfflineCashier();
      const sale = await posService.offline.enqueue(queuedSale());
      const [first, second] = [crypto.randomUUID(), crypto.randomUUID()];
      expect(await posService.offline.registerDevicePrint(sale.clientSaleId, first, "80mm")).toBe(1);
      expect(await posService.offline.registerDevicePrint(sale.clientSaleId, first, "80mm")).toBe(1);
      expect(await posService.offline.registerDevicePrint(sale.clientSaleId, second, "58mm")).toBe(2);
      let refuse = true;
      vi.mocked(api.post).mockImplementation(async (url: string) => {
        if (url === "/api/pos/v2/devices") return { data: {} };
        if (url.endsWith("/heartbeat")) return { data: { offlineSalesEnabled: true } };
        if (url.endsWith("/receipt/prints")) {
          if (refuse) { refuse = false; throw new ApiError({ code: "network", message: "Sem rede" }); }
          return { data: { copy: 1 } };
        }
        return { data: { result: { state: "aceita", saleId: "sale-server-1", offlineSaleId: "off-1" } } };
      });
      const sent = () => vi.mocked(api.post).mock.calls.filter(([url]) => String(url) === "/api/pos/v2/sales/sale-server-1/receipt/prints").map(([, body]) => (body as { printId: string }).printId);
      await posService.syncOffline();
      expect(sent()).toEqual([first]);
      await posService.syncOffline();
      expect(sent()).toEqual([first, first, second]);
      const body = vi.mocked(api.post).mock.calls.filter(([url]) => String(url).endsWith("/receipt/prints")).at(-1)![1];
      expect(body).toEqual({ printId: second, paper: "58mm", printedAt: expect.stringMatching(/^\d{4}-\d{2}-\d{2}T/u) });
      await posService.syncOffline();
      expect(sent()).toHaveLength(3);
      expect(vi.mocked(api.post).mock.calls.filter(([url]) => String(url).endsWith("/sales"))).toHaveLength(1);
    });
  });
});
