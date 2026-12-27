import { describe, expect, it } from "vitest";

import { buildOperationsAlerts, type OperationsAlertInput } from "./operationsAlerts";

/*
 * F5-H3 (REQ-F5-110) — alertas do sino da F5: estoque abaixo do mínimo, lote vencendo, pedido aguardando aprovação, nota recebida sem
 * entrada há 3 dias, turno aberto há mais de 14 h, venda offline com pendência e custo que subiu. Só escreve o que o servidor contou:
 * cada alerta tem id estável e aparece UMA vez; contagem zero ou ausente não gera aviso.
 */
const NONE: OperationsAlertInput = {
  belowMinimum: null, expiringLots: null, pendingApproval: null, staleNotes: null, longShifts: null, offlinePending: null, costAlerts: null,
};

describe("alertas do sino da F5 (F5-H3)", () => {
  it("sem nada do servidor (ou tudo zero): nenhum aviso", () => {
    expect(buildOperationsAlerts(NONE)).toEqual([]);
    expect(buildOperationsAlerts({
      belowMinimum: 0, expiringLots: { count: 0, first: null }, pendingApproval: 0, staleNotes: 0, longShifts: { count: 0, thresholdHours: 14, oldest: null },
      offlinePending: 0, costAlerts: { count: 0, first: null },
    })).toEqual([]);
  });

  it("SEG-13: venda offline abaixo do limite de desconto avisa quem pode aprovar, com o lugar onde se resolve", () => {
    const [alert, ...others] = buildOperationsAlerts({ ...NONE, offlineApprovals: 2 });
    expect(others).toEqual([]);
    expect(alert).toMatchObject({ id: "vendas-offline-aprovacao", title: "2 vendas offline precisam de aprovação do gerente", to: "/dashboard/caixa" });
    expect(buildOperationsAlerts({ ...NONE, offlineApprovals: 1 }).map((item) => item.title)).toEqual(["1 venda offline precisa de aprovação do gerente"]);
  });

  it("SEG-13: venda sem internet fora do normal vira aviso para quem responde pelas vendas", () => {
    const [alert, ...others] = buildOperationsAlerts({ ...NONE, offlineUnusual: 3 });
    expect(others).toEqual([]);
    expect(alert).toMatchObject({ id: "vendas-fora-do-normal", title: "3 vendas sem internet fora do normal", to: "/dashboard/caixa", actionLabel: "Conferir as vendas" });
    expect(buildOperationsAlerts({ ...NONE, offlineUnusual: 1 })[0]?.title).toBe("1 venda sem internet fora do normal");
    expect(buildOperationsAlerts({ ...NONE, offlineUnusual: 0 })).toEqual([]);
  });

  it("SEG-13: número que mudou de dono avisa quem aprova, com o prazo para desfazer", () => {
    const [alert, ...others] = buildOperationsAlerts({ ...NONE, numberChanges: 2 });
    expect(others).toEqual([]);
    expect(alert).toMatchObject({ id: "numero-mudou-de-dono", title: "2 números de telefone mudaram de dono", to: "/dashboard/mensagens", detail: expect.stringContaining("30 dias") });
    expect(buildOperationsAlerts({ ...NONE, numberChanges: 1 })[0]?.title).toBe("1 número de telefone mudou de dono");
    expect(buildOperationsAlerts({ ...NONE, numberChanges: 0 })).toEqual([]);
  });

  it("os sete avisos, na ordem do sino, com texto no plural certo, o que fazer e o lugar onde se resolve", () => {
    const alerts = buildOperationsAlerts({
      belowMinimum: 7,
      expiringLots: { count: 3, first: "Lote L-JAN de Iogurte natural vence em 4 dias" },
      pendingApproval: 2,
      staleNotes: 5,
      longShifts: { count: 1, thresholdHours: 14, oldest: { terminalName: "Caixa 1", operator: "Ana", hoursOpen: 15 } },
      offlinePending: 4,
      costAlerts: { count: 2, first: "Custo de Farinha subiu 12,5%" },
    });
    expect(alerts.map((alert) => alert.id)).toEqual([
      "estoque-minimo", "lotes-vencendo", "pedidos-aprovacao", "notas-sem-entrada", "custo-subiu", "turno-longo", "vendas-offline",
    ]);
    expect(alerts.map((alert) => alert.title)).toEqual([
      "7 produtos abaixo do mínimo",
      "3 lotes vencendo",
      "2 pedidos de compra aguardando aprovação",
      "5 notas recebidas sem entrada há 3 dias ou mais",
      "2 produtos com o custo de compra em alta",
      "1 turno aberto há mais de 14 h",
      "4 vendas offline com pendência",
    ]);
    expect(alerts.map((alert) => alert.to)).toEqual([
      "/dashboard/estoque?aba=indicadores",
      "/dashboard/estoque?aba=lotes",
      "/dashboard/compras?aba=pedidos",
      "/dashboard/compras?aba=notas",
      "/dashboard/compras?aba=recebimentos",
      "/dashboard/caixa",
      "/dashboard/caixa",
    ]);
    for (const alert of alerts) {
      expect(alert.actionLabel.length, alert.id).toBeGreaterThan(3);
      expect(alert.detail.length, alert.id).toBeGreaterThan(10);
    }
    expect(alerts[1]!.detail).toContain("Lote L-JAN de Iogurte natural vence em 4 dias");
    expect(alerts[4]!.detail).toContain("Custo de Farinha subiu 12,5%");
    expect(alerts[5]!.detail).toContain("O mais antigo: Caixa 1, de Ana, aberto há 15 h");
  });

  it("singular: um produto, um lote, um pedido, uma nota, uma venda", () => {
    const titles = buildOperationsAlerts({
      belowMinimum: 1, expiringLots: { count: 1, first: null }, pendingApproval: 1, staleNotes: 1, longShifts: { count: 1, thresholdHours: 14, oldest: null },
      offlinePending: 1, costAlerts: { count: 1, first: null },
    }).map((alert) => alert.title);
    expect(titles).toEqual([
      "1 produto abaixo do mínimo",
      "1 lote vencendo",
      "1 pedido de compra aguardando aprovação",
      "1 nota recebida sem entrada há 3 dias ou mais",
      "1 produto com o custo de compra em alta",
      "1 turno aberto há mais de 14 h",
      "1 venda offline com pendência",
    ]);
  });

  it("o limite de horas é o do servidor, não um número fixo do navegador", () => {
    const [alert] = buildOperationsAlerts({ ...NONE, longShifts: { count: 2, thresholdHours: 10, oldest: null } });
    expect(alert!.title).toBe("2 turnos abertos há mais de 10 h");
  });

  it("cada aviso aparece uma vez só, mesmo se a entrada se repetir; ids nunca colidem com os avisos fiscais", () => {
    const input: OperationsAlertInput = { ...NONE, belowMinimum: 2, offlinePending: 2 };
    const ids = [...buildOperationsAlerts(input), ...buildOperationsAlerts(input)].map((alert) => alert.id);
    expect(new Set(buildOperationsAlerts(input).map((alert) => alert.id)).size).toBe(2);
    expect(ids).toHaveLength(4);
    for (const fiscal of ["certificado", "rejeitadas", "manifestar", "emissao-automatica", "vendas-sem-nota"]) expect(ids).not.toContain(fiscal);
  });
});
