/**
 * POS service: REST boundary for cash register, sales and cash movements.
 * Pages MUST NOT import usePosStore directly.
 */
import { api } from "@/lib/api";
import { ApiError } from "@/lib/http/ApiError";
import { makeIdempotencyKey } from "@/lib/idempotency";
import { usePosStore } from "@/stores/posStore";
import type {
  CashMovement,
  CashMovementType,
  CashRegister,
  PaymentMethod,
  RegisterStatus,
  Sale,
  SaleItem,
  SalePayment,
  SaleStatus,
} from "@/stores/posStore";

type ApiEnvelope<T> = {
  data?: T;
  success?: boolean;
};

function unwrap<T>(payload: T | ApiEnvelope<T>): T {
  if (payload && typeof payload === "object" && "data" in payload) {
    return (payload as ApiEnvelope<T>).data as T;
  }

  return payload as T;
}


function isOffline(): boolean {
  return usePosStore.getState().offlineMode;
}

function offlineUnavailable(action: string): never {
  throw new ApiError({
    code: "network",
    message: `${action} exige conexão. As vendas continuam disponíveis no modo offline.`,
  });
}

function cacheRegister(register: CashRegister | null): CashRegister | null {
  usePosStore.setState({ register });
  return register;
}

function cacheSales(remote: Sale[]): Sale[] {
  const pending = usePosStore.getState().sales.filter((sale) => !sale.synced);
  const ids = new Set(remote.map((sale) => sale.id));
  const merged = [...pending.filter((sale) => !ids.has(sale.id)), ...remote];
  usePosStore.setState({ sales: merged });
  return merged;
}

function cacheMovements(movements: CashMovement[]): CashMovement[] {
  usePosStore.setState({ movements });
  return movements;
}

function expectedCashFor(register: CashRegister, sales: Sale[], movements: CashMovement[]) {
  let total = register.initialAmount;

  for (const sale of sales) {
    if (sale.registerId !== register.id || sale.status !== "concluida") continue;
    for (const payment of sale.payments) {
      if (payment.method === "dinheiro") total += payment.amount;
    }
  }

  for (const movement of movements) {
    if (movement.registerId !== register.id) continue;
    total += movement.type === "suprimento" ? movement.amount : -movement.amount;
  }

  return Number(total.toFixed(2));
}

export const posService = {
  async getRegister() {
    if (isOffline()) return usePosStore.getState().register;
    return cacheRegister(unwrap<CashRegister | null>(await api.get("/api/pos/register/current")));
  },
  async getSales() {
    if (isOffline()) return usePosStore.getState().sales;
    return cacheSales(unwrap<Sale[]>(await api.get("/api/pos/sales")));
  },
  async getMovements() {
    if (isOffline()) return usePosStore.getState().movements;
    return cacheMovements(unwrap<CashMovement[]>(await api.get("/api/pos/cash-movements")));
  },
  async getOfflineMode() {
    return usePosStore.getState().offlineMode;
  },
  async setOfflineMode(value: boolean) {
    if (!value) await posService.syncOffline();
    usePosStore.getState().setOfflineMode(value);
    return value;
  },
  async openRegister(operator: string, initial: number) {
    if (isOffline()) return offlineUnavailable("Abrir o caixa");
    return unwrap<CashRegister>(await api.post("/api/pos/registers/open", {
      operator,
      initialAmount: initial,
    }));
  },
  async closeRegister(payload: { informedAmount: number; notes?: string }) {
    if (isOffline()) return offlineUnavailable("Fechar o caixa");
    const register = await posService.getRegister();
    if (!register) return null;

    return unwrap<CashRegister>(await api.post(
      `/api/pos/registers/${encodeURIComponent(register.id)}/close`,
      payload,
    ));
  },
  async reopenRegister() {
    if (isOffline()) return offlineUnavailable("Reabrir o caixa");
    const register = await posService.getRegister();
    if (!register) return null;

    return unwrap<CashRegister>(await api.post(
      `/api/pos/registers/${encodeURIComponent(register.id)}/reopen`,
    ));
  },
  async getExpectedCash() {
    const register = await posService.getRegister();
    if (!register) return 0;

    const [sales, movements] = await Promise.all([
      posService.getSales(),
      posService.getMovements(),
    ]);

    return expectedCashFor(register, sales, movements);
  },
  async registerCashMovement(input: {
    type: CashMovementType;
    amount: number;
    reason?: string;
    operator: string;
  }, options: { idempotencyKey?: string } = {}) {
    if (isOffline()) return offlineUnavailable("Registrar sangria ou suprimento");
    // F2-FIX5: chave estável por diálogo aberto. `retry: false` porque o servidor ainda não
    // deduplica movimentos por essa chave; um reenvio automático do cliente HTTP lançaria em dobro.
    return unwrap<CashMovement>(await api.post("/api/pos/cash-movements", input, {
      idempotencyKey: options.idempotencyKey ?? makeIdempotencyKey("cash"),
      retry: false,
    }));
  },
  async finalizeSale(payload: {
    items: SaleItem[];
    payments: SalePayment[];
    discount: number;
    subtotal: number;
    total: number;
    clientId?: string;
    vendor?: string;
    observations?: string;
  }, options: { idempotencyKey?: string } = {}) {
    if (isOffline()) {
      const sale = usePosStore.getState().recordSale(payload);
      if (!sale) return offlineUnavailable("Registrar a venda");
      return sale;
    }
    // F2-FIX5: a tela passa a chave do carrinho; uma nova tentativa reusa a mesma chave e o
    // servidor devolve a venda já gravada em vez de duplicar estoque e financeiro.
    return unwrap<Sale>(await api.post("/api/pos/sales/finalize", payload, {
      idempotencyKey: options.idempotencyKey ?? makeIdempotencyKey("sale"),
    }));
  },
  async cancelSale(input: { id: string; reason: string; operator: string }) {
    if (isOffline()) return offlineUnavailable("Cancelar uma venda");
    return unwrap<Sale>(await api.post(
      `/api/pos/sales/${encodeURIComponent(input.id)}/cancel`,
      { reason: input.reason, operator: input.operator },
    ));
  },
  async syncOffline() {
    const state = usePosStore.getState();
    const pending = state.sales.filter((sale) => !sale.synced);
    let synced = 0;

    for (const sale of [...pending].reverse()) {
      const saved = unwrap<Sale>(await api.post("/api/pos/sales/finalize", {
        items: sale.items,
        payments: sale.payments,
        discount: sale.discount,
        subtotal: sale.subtotal,
        total: sale.total,
        clientId: sale.clientId,
        vendor: sale.vendor,
        observations: sale.observations,
      }, { idempotencyKey: `pos-offline:${sale.id}` }));
      usePosStore.setState((current) => ({
        sales: current.sales.map((item) => item.id === sale.id ? { ...saved, synced: true } : item),
      }));
      synced += 1;
    }

    return { synced, at: new Date().toISOString() };
  },
  async dashboard() {
    const [register, sales, movements, offlineMode] = await Promise.all([
      posService.getRegister(),
      posService.getSales(),
      posService.getMovements(),
      posService.getOfflineMode(),
    ]);
    const today = new Date();
    today.setHours(0, 0, 0, 0);
    const todays = sales.filter((sale) => new Date(sale.createdAt).getTime() >= today.getTime());
    const concluded = todays.filter((sale) => sale.status === "concluida");
    const totalSold = concluded.reduce((acc, sale) => acc + sale.total, 0);
    const itemsSold = concluded.reduce(
      (acc, sale) => acc + sale.items.reduce((itemAcc, item) => itemAcc + item.quantity, 0),
      0,
    );
    const byMethod: Record<string, number> = {};

    for (const sale of concluded) {
      for (const payment of sale.payments) {
        byMethod[payment.method] = (byMethod[payment.method] ?? 0) + payment.amount;
      }
    }

    return {
      register,
      salesToday: concluded.length,
      totalSold,
      averageTicket: concluded.length ? totalSold / concluded.length : 0,
      itemsSold,
      cancellations: todays.filter((sale) => sale.status === "cancelada").length,
      byMethod,
      pendingSync: 0,
      offlineMode,
      expectedCash: register ? expectedCashFor(register, sales, movements) : 0,
    };
  },
};

export type {
  PaymentMethod,
  SaleItem,
  SalePayment,
  Sale,
  CashRegister,
  CashMovement,
  CashMovementType,
  SaleStatus,
  RegisterStatus,
};
