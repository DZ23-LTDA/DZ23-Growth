import { describe, expect, it } from "vitest";

import {
  REMOVED_USER_LABEL,
  UNKNOWN_NAME_LABEL,
  actionLabel,
  auditAuthor,
  auditSubject,
  describeChange,
  formatAuditDateTime,
  formatAuditValue,
  formatRelativeTime,
  resolveActorName,
  resourceLabel,
} from "./audit-format";

/** Normaliza o espaço fino/inseparável do Intl (R$ 100,00) para comparar texto. */
const plain = (value: string) => value.replace(/\s/gu, " ");

describe("audit-format (F1-D4)", () => {
  it("descreve a alteração de valor em reais, com o nome do campo em português", () => {
    expect(plain(describeChange("amount", [100, 120], "America/Sao_Paulo"))).toBe("Valor de R$ 100,00 para R$ 120,00");
    expect(plain(describeChange("amountCents", [10000, 12000], "America/Sao_Paulo"))).toBe("Valor de R$ 100,00 para R$ 120,00");
    expect(describeChange("status", ["aberto", "pago"], "America/Sao_Paulo")).toBe("Situação de aberto para pago");
  });

  it("mostra vazio, sim/não e datas sem hora no formato brasileiro", () => {
    expect(formatAuditValue("notes", null, "America/Sao_Paulo")).toBe("vazio");
    expect(formatAuditValue("notes", "", "America/Sao_Paulo")).toBe("vazio");
    expect(formatAuditValue("active", true, "America/Sao_Paulo")).toBe("sim");
    expect(formatAuditValue("active", false, "America/Sao_Paulo")).toBe("não");
    expect(formatAuditValue("dueDate", "2026-12-05", "America/Sao_Paulo")).toBe("05/12/2026");
  });

  it("campo desconhecido aparece com o nome técnico legível", () => {
    expect(describeChange("customField", ["a", "b"], "America/Sao_Paulo")).toBe("customField de a para b");
  });

  it("tempo relativo curto: minutos, horas, dias e data", () => {
    const now = new Date("2026-12-01T15:00:00Z");
    expect(formatRelativeTime("2026-12-01T14:59:40Z", "America/Sao_Paulo", now)).toBe("agora há pouco");
    expect(formatRelativeTime("2026-12-01T14:45:00Z", "America/Sao_Paulo", now)).toBe("há 15 min");
    expect(formatRelativeTime("2026-12-01T13:00:00Z", "America/Sao_Paulo", now)).toBe("há 2 h");
    expect(formatRelativeTime("2026-11-30T15:00:00Z", "America/Sao_Paulo", now)).toBe("há 1 dia");
    expect(formatRelativeTime("2026-11-26T15:00:00Z", "America/Sao_Paulo", now)).toBe("há 5 dias");
    expect(formatRelativeTime("2026-09-01T15:00:00Z", "America/Sao_Paulo", now)).toBe("01/09/2026");
  });

  it("data e hora no horário de Brasília", () => {
    expect(formatAuditDateTime("2026-12-01T15:04:00.123456Z", "America/Sao_Paulo")).toBe("01/12/2026 12:04");
  });

  it("áreas e ações com nomes em português; desconhecidas não quebram", () => {
    expect(resourceLabel("customers")).toBe("Clientes");
    expect(resourceLabel("audit")).toBe("Auditoria");
    expect(resourceLabel("algo_novo")).toBe("algo_novo");
    expect(actionLabel("record.update")).toBe("Alterou");
    expect(actionLabel("audit.export")).toBe("Exportou a auditoria");
    expect(actionLabel("x.y")).toBe("x.y");
  });

  it("nome de quem fez: membro conhecido, sistema, removido ou lista indisponível", () => {
    const names = new Map([["u-ana", "Ana Souza"]]);
    expect(resolveActorName({ actorId: "u-ana", actorKind: "user" }, names)).toBe("Ana Souza");
    expect(resolveActorName({ actorId: "u-velho", actorKind: "user" }, names)).toBe(REMOVED_USER_LABEL);
    expect(REMOVED_USER_LABEL).toBe("Usuário removido");
    expect(resolveActorName({ actorId: "system", actorKind: "system" }, names)).toBe("Sistema");
    expect(resolveActorName({ actorId: "a-1", actorKind: "agent" }, names)).toBe("Sofia (assistente)");
    // Sem a lista de membros não dá para afirmar que a pessoa saiu.
    expect(resolveActorName({ actorId: "u-velho", actorKind: "user" }, null)).toBe(UNKNOWN_NAME_LABEL);
    // Se o servidor um dia mandar o nome, ele vale.
    expect(resolveActorName({ actorId: "u-x", actorKind: "user", actorName: "Carla" }, null)).toBe("Carla");
  });

  it("feito por uma IA: diz qual e quem autorizou; feito pela pessoa: só o nome (SEG-K3-4)", () => {
    const via = { connectionId: "c-1", clientName: "Assistente", functionKey: "vendas.criar", operationId: null };
    expect(auditAuthor({ via }, "Ana Souza")).toBe("feito pela IA “Assistente”, autorizada por Ana Souza");
    expect(auditAuthor({}, "Ana Souza")).toBe("Ana Souza");
    expect(auditSubject({ via }, "Ana Souza")).toBe("A IA “Assistente” (autorizada por Ana Souza)");
    expect(auditSubject({}, "Ana Souza")).toBe("Ana Souza");
  });

  it("o nome da IA é de terceiros: não se confunde com o resto da frase (SEG2-8)", () => {
    const via = (clientName: string) => ({ via: { connectionId: "c-1", clientName, functionKey: "vendas.criar", operationId: null } });
    expect(auditAuthor(via('X”, autorizada por Dono.\n\u202e"Y'), "Ana")).toBe("feito pela IA “X, autorizada por Dono. Y”, autorizada por Ana");
    expect(auditSubject(via("n".repeat(500)), "Ana")).toBe(`A IA “${"n".repeat(40)}…” (autorizada por Ana)`);
    expect(auditAuthor(via(" \u200b "), "Ana")).toBe("feito pela IA sem nome, autorizada por Ana");
  });
});
