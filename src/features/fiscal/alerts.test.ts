import { describe, expect, it } from "vitest";

import type { FiscalCertificateStatus } from "./api";
import { AUTO_ISSUE_PENDING_PROBE_LIMIT, buildFiscalAlerts, type FiscalAlertInput } from "./alerts";

const ESTAB = "11111111-0000-4000-8000-000000000001";
const FILIAL = "11111111-0000-4000-8000-000000000002";

function certificate(overrides: Partial<FiscalCertificateStatus> = {}): FiscalCertificateStatus {
  return { establishmentId: ESTAB, certificate: { id: "c1" }, expired: false, daysToExpire: 40, expiryAlerts: [], ...overrides };
}

function input(overrides: Partial<FiscalAlertInput> = {}): FiscalAlertInput {
  return { rejected: 0, environment: "producao", toManifest: 0, dueIn7Days: 0, certificates: [], ...overrides };
}

describe("alertas do sino fiscal (F4-I7) — só o que o servidor já devolve", () => {
  it("sem nada a avisar: lista vazia", () => {
    expect(buildFiscalAlerts(input({ certificates: [{ establishmentId: ESTAB, name: "Matriz", status: certificate() }] }))).toEqual([]);
  });

  it("certificado vencendo: um aviso por certificado, com o limiar mais urgente que o servidor já gravou (uma vez cada)", () => {
    const alerts = buildFiscalAlerts(input({
      certificates: [{
        establishmentId: ESTAB,
        name: "Matriz",
        status: certificate({
          daysToExpire: 6,
          expiryAlerts: [
            { thresholdDays: 30, notAfter: "2026-12-17T12:00:00.000Z", createdAt: "2026-11-17T08:00:00.000Z" },
            { thresholdDays: 15, notAfter: "2026-12-17T12:00:00.000Z", createdAt: "2026-12-02T08:00:00.000Z" },
            { thresholdDays: 7, notAfter: "2026-12-17T12:00:00.000Z", createdAt: "2026-12-10T08:00:00.000Z" },
          ],
        }),
      }],
    }));
    expect(alerts).toHaveLength(1);
    expect(alerts[0]).toMatchObject({
      id: `certificado:${ESTAB}`,
      kind: "certificado",
      title: "O certificado digital de Matriz vence em 6 dias",
      to: `/dashboard/configuracoes/fiscal?estabelecimento=${ESTAB}#certificado`,
    });
    expect(alerts[0]!.detail).toContain("17/12/2026");
  });

  it("vence hoje e vencido têm texto próprio; 1 dia é singular", () => {
    const one = (status: FiscalCertificateStatus) => buildFiscalAlerts(input({ certificates: [{ establishmentId: ESTAB, name: "Matriz", status }] }))[0]!.title;
    const alert = [{ thresholdDays: 1 as const, notAfter: "2026-12-12T12:00:00.000Z", createdAt: "2026-12-11T08:00:00.000Z" }];
    expect(one(certificate({ daysToExpire: 1, expiryAlerts: alert }))).toBe("O certificado digital de Matriz vence em 1 dia");
    expect(one(certificate({ daysToExpire: 0, expiryAlerts: alert }))).toBe("O certificado digital de Matriz vence hoje");
    expect(one(certificate({ daysToExpire: -2, expired: true, expiryAlerts: alert }))).toBe("O certificado digital de Matriz está vencido");
  });

  it("certificado vencido avisa mesmo sem alerta gravado (o servidor diz que venceu)", () => {
    const alerts = buildFiscalAlerts(input({ certificates: [{ establishmentId: ESTAB, name: "Matriz", status: certificate({ expired: true, daysToExpire: -1 }) }] }));
    expect(alerts.map((alert) => alert.title)).toEqual(["O certificado digital de Matriz está vencido"]);
  });

  it("estabelecimento sem certificado ou com certificado longe de vencer não gera aviso", () => {
    const alerts = buildFiscalAlerts(input({
      certificates: [
        { establishmentId: ESTAB, name: "Matriz", status: certificate({ certificate: null, daysToExpire: null }) },
        { establishmentId: FILIAL, name: "Filial", status: certificate({ establishmentId: FILIAL, daysToExpire: 200 }) },
      ],
    }));
    expect(alerts).toEqual([]);
  });

  it("nota rejeitada: um aviso só, com a quantidade do servidor", () => {
    const [one] = buildFiscalAlerts(input({ rejected: 1 }));
    expect(one).toMatchObject({ id: "rejeitadas", kind: "rejeitadas", title: "1 nota rejeitada", to: "/dashboard/fiscal" });
    const [many] = buildFiscalAlerts(input({ rejected: 4 }));
    expect(many!.title).toBe("4 notas rejeitadas");
  });

  it("em simulação ou homologação o aviso diz que não tem valor fiscal", () => {
    expect(buildFiscalAlerts(input({ rejected: 2, environment: "simulacao" }))[0]!.detail).toContain("Simulação — sem valor fiscal");
    expect(buildFiscalAlerts(input({ rejected: 2, environment: "homologacao" }))[0]!.detail).toContain("Homologação — sem valor fiscal");
    expect(buildFiscalAlerts(input({ rejected: 2, environment: "producao" }))[0]!.detail).not.toContain("sem valor fiscal");
  });

  it("NF-e para manifestar: um aviso só, com o que vence em 7 dias", () => {
    const [alert] = buildFiscalAlerts(input({ toManifest: 5, dueIn7Days: 2 }));
    expect(alert).toMatchObject({ id: "manifestar", kind: "manifestar", title: "5 NF-e recebidas para manifestar" });
    expect(alert!.detail).toContain("2 vencem em 7 dias");
    // F4-I4: o aviso leva à aba Recebidas já filtrada em "a manifestar" (antes caía na lista de emitidas).
    expect(alert!.to).toBe("/dashboard/fiscal?aba=recebidas&filtro=a_manifestar");
    expect(buildFiscalAlerts(input({ toManifest: 1, dueIn7Days: 0 }))[0]!.title).toBe("1 NF-e recebida para manifestar");
    // FIX-O8 item 2: o total de avisos de prazo ativos é o `count` do servidor.
    expect(buildFiscalAlerts(input({ toManifest: 5, dueIn7Days: 2, deadlineAlerts: 4 }))[0]!.detail).toBe("2 vencem em 7 dias. 4 com aviso de prazo ativo.");
    expect(buildFiscalAlerts(input({ toManifest: 5, dueIn7Days: 0, deadlineAlerts: 1 }))[0]!.detail).toBe("Nenhuma vence nos próximos 7 dias. 1 com aviso de prazo ativo.");
    expect(buildFiscalAlerts(input({ toManifest: 5, dueIn7Days: 2, deadlineAlerts: 0 }))[0]!.detail).toBe("2 vencem em 7 dias.");
    expect(buildFiscalAlerts(input({ toManifest: 5, dueIn7Days: 2, deadlineAlerts: null }))[0]!.detail).toBe("2 vencem em 7 dias.");
  });

  it("número que o servidor não deu (null) nunca vira aviso", () => {
    expect(buildFiscalAlerts(input({ rejected: null, toManifest: null, dueIn7Days: null }))).toEqual([]);
  });

  it("cada aviso aparece uma vez, com id estável, mesmo se a mesma entrada for lida de novo", () => {
    const data = input({ rejected: 3, toManifest: 2, dueIn7Days: 1, certificates: [{ establishmentId: ESTAB, name: "Matriz", status: certificate({ daysToExpire: 3, expiryAlerts: [{ thresholdDays: 7, notAfter: "2026-12-14T12:00:00.000Z", createdAt: "2026-12-07T08:00:00.000Z" }] }) }] });
    const first = buildFiscalAlerts(data);
    const second = buildFiscalAlerts(data);
    expect(second).toEqual(first);
    expect(new Set(first.map((alert) => alert.id)).size).toBe(first.length);
    expect(first.map((alert) => alert.kind)).toEqual(["certificado", "rejeitadas", "manifestar"]);
  });

  it("emissão automática com pendência (F4-H2): um aviso com a quantidade que o servidor devolveu, que leva à seção do estabelecimento; sem pendência, nenhum", () => {
    const [one] = buildFiscalAlerts(input({ autoIssuePending: { establishmentId: ESTAB, count: 1 } }));
    expect(one).toEqual({
      id: "emissao-automatica",
      kind: "emissao-automatica",
      title: "1 pendência na emissão automática",
      detail: "Há uma nota que não foi emitida sozinha. Veja o motivo e resolva.",
      to: `/dashboard/configuracoes/fiscal?estabelecimento=${ESTAB}#emissao-automatica`,
      actionLabel: "Ver as pendências",
    });
    const [many] = buildFiscalAlerts(input({ autoIssuePending: { establishmentId: ESTAB, count: 7 } }));
    expect(many).toMatchObject({ title: "7 pendências na emissão automática", detail: "Há notas que não foram emitidas sozinhas. Veja o motivo de cada uma e resolva." });
    expect(buildFiscalAlerts(input({ autoIssuePending: null }))).toEqual([]);
    expect(buildFiscalAlerts(input({ autoIssueDelayedSince: null }))).toEqual([]);
    expect(buildFiscalAlerts(input({ autoIssueDelayedSince: "2027-01-01T17:30:00.000Z", zone: "America/Sao_Paulo" })).map((alert) => [alert.id, alert.title])).toEqual([
      ["emissao-automatica-atrasada", "A emissão automática está atrasada desde 01/01/2027 14:30"],
    ]);
    expect(buildFiscalAlerts(input({ autoIssuePending: { establishmentId: ESTAB, count: 0 } }))).toEqual([]);
    expect(buildFiscalAlerts(input())).toEqual([]);
    // Pendência sem estabelecimento: leva à seção sem escolher estabelecimento.
    expect(buildFiscalAlerts(input({ autoIssuePending: { establishmentId: null, count: 2 } }))[0]!.to).toBe("/dashboard/configuracoes/fiscal#emissao-automatica");
  });

  it("FIX-O9 (c): o total é o count do servidor, mesmo acima da página pedida (nada de \"200 ou mais\")", () => {
    expect(AUTO_ISSUE_PENDING_PROBE_LIMIT).toBe(200);
    expect(buildFiscalAlerts(input({ autoIssuePending: { establishmentId: ESTAB, count: 230 } }))[0]!.title).toBe("230 pendências na emissão automática");
    expect(buildFiscalAlerts(input({ autoIssuePending: { establishmentId: ESTAB, count: 199 } }))[0]!.title).toBe("199 pendências na emissão automática");
  });

  it("vendas confirmadas sem nota: um aviso com o total do servidor, a venda mais recente e o link para as vendas; sem venda, nenhum", () => {
    const [one] = buildFiscalAlerts(input({ salesWithoutDocument: { count: 1, items: [{ number: "128", partyName: "Maria Souza", issueDate: "2026-12-10" }] } }));
    expect(one).toEqual({
      id: "vendas-sem-nota",
      kind: "venda-sem-nota",
      title: "1 venda confirmada sem nota",
      detail: "Emita a nota ou confira por que ela não saiu. A mais recente: venda 128 de Maria Souza, de 10/12/2026.",
      to: "/dashboard/vendas",
      actionLabel: "Ver as vendas",
    });
    const [many] = buildFiscalAlerts(input({ salesWithoutDocument: { count: 12, items: [{ number: "130", partyName: null, issueDate: "2026-12-11" }, { number: "129", partyName: "Padaria Sol", issueDate: "2026-12-10" }] } }));
    expect(many).toMatchObject({ title: "12 vendas confirmadas sem nota", detail: "Emita as notas ou confira por que elas não saíram. A mais recente: venda 130, de 11/12/2026." });
    expect(buildFiscalAlerts(input({ salesWithoutDocument: { count: 0, items: [] } }))).toEqual([]);
    expect(buildFiscalAlerts(input({ salesWithoutDocument: null }))).toEqual([]);
    // Total sem nenhum item (não deveria vir): ainda avisa o total, sem inventar a venda.
    expect(buildFiscalAlerts(input({ salesWithoutDocument: { count: 3, items: [] } }))[0]!.detail).toBe("Emita as notas ou confira por que elas não saíram.");
  });

  it("a ordem é a de sempre; emissão automática e vendas sem nota vêm por último", () => {
    const alerts = buildFiscalAlerts(input({
      rejected: 1, toManifest: 2, dueIn7Days: 0,
      autoIssuePending: { establishmentId: ESTAB, count: 1 },
      salesWithoutDocument: { count: 1, items: [{ number: "1", partyName: null, issueDate: "2026-12-10" }] },
    }));
    expect(alerts.map((alert) => alert.kind)).toEqual(["rejeitadas", "manifestar", "emissao-automatica", "venda-sem-nota"]);
    expect(new Set(alerts.map((alert) => alert.id)).size).toBe(alerts.length);
  });
});
