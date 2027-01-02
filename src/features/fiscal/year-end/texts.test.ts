import { describe, expect, it } from "vitest";

import { buildFiscalAlerts, type FiscalAlertInput } from "../alerts";
import { makeYearEnd, makeYearEndSale } from "../test-utils";

/** R27-AVISO (R-27-33): o aviso do sino. Dados SINTETICOS. */
const base: FiscalAlertInput = { rejected: 0, environment: "producao", toManifest: 0, dueIn7Days: 0, certificates: [] };
const general = { count: 7, items: [{ number: "9", partyName: null, issueDate: "2026-12-10" }] };
const plain = (text: string) => text.replace(/\u00a0/gu, " ");

describe("aviso do sino: vendas de antes da virada sem nota", () => {
  it("um aviso só, com quantidade, valor, prazo e link para a lista filtrada; o aviso geral de venda sem nota não repete o assunto", () => {
    const yearEnd = makeYearEnd({ sales: [makeYearEndSale(1), makeYearEndSale(2, { situation: "rejeitada", missingCents: 5 })] });
    const alerts = buildFiscalAlerts({ ...base, yearEnd, salesWithoutDocument: general });
    expect(alerts).toHaveLength(1);
    expect(alerts[0]).toMatchObject({ id: "vendas-antes-da-virada", title: "2 vendas de 2026 ainda sem nota", to: "/dashboard/fiscal?pendencia=vendas-sem-nota", actionLabel: "Ver as vendas sem nota" });
    expect(plain(alerts[0]!.detail)).toBe("Valor: R$ 100,05. Emita até 31/12/2026: a data da nota deve ser a da venda. Depois dessa data, confirme com o contador antes de emitir.");
  });

  it("no último dia diz que é hoje; uma venda é singular", () => {
    const alert = buildFiscalAlerts({ ...base, yearEnd: makeYearEnd({ sales: [makeYearEndSale(1)], today: "2026-12-31" }) })[0]!;
    expect(alert.title).toBe("1 venda de 2026 ainda sem nota");
    expect(plain(alert.detail)).toContain("Emita hoje, 31/12/2026");
  });

  it("depois da virada o texto muda para a situação travada, e o aviso geral volta a contar as vendas novas", () => {
    const alerts = buildFiscalAlerts({ ...base, yearEnd: makeYearEnd({ sales: [makeYearEndSale(1)], today: "2027-01-01", phase: "travada" }), salesWithoutDocument: general });
    expect(alerts.map((alert) => alert.id)).toEqual(["vendas-antes-da-virada", "vendas-sem-nota"]);
    expect(alerts[0]!.title).toBe("1 venda de 2026 ficou sem nota");
    expect(plain(alerts[0]!.detail)).toBe("Valor: R$ 100,00. A emissão está travada: a nota de venda de 2026 não está liberada nesta data. Fale com o contador sobre o que fazer.");
  });

  it("com a nota tardia liberada pela trava, pede para confirmar com o contador antes de emitir", () => {
    const alert = buildFiscalAlerts({ ...base, yearEnd: makeYearEnd({ sales: [makeYearEndSale(1)], today: "2027-01-10", phase: "liberada" }) })[0]!;
    expect(plain(alert.detail)).toBe("Valor: R$ 100,00. Confirme com o contador e emita a nota. A nota de serviço (NFS-e) de 2026 ainda não sai pelo DZ23.");
  });

  it("servidor diz para não avisar (antes de dezembro ou sem pendência): nada muda no aviso geral", () => {
    const alerts = buildFiscalAlerts({ ...base, yearEnd: makeYearEnd({ sales: [makeYearEndSale(1)], notify: false }), salesWithoutDocument: general });
    expect(alerts.map((alert) => alert.id)).toEqual(["vendas-sem-nota"]);
  });
});