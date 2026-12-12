import { describe, expect, it } from "vitest";

import { availableActions, deadlineView, todayCivil } from "./labels";
import { makeReceived } from "./received-test-support";

describe("prazo da manifestação (F4-I4)", () => {
  it("diz 'vence em N dias' e cresce em urgência perto do prazo", () => {
    expect(deadlineView("2026-12-13", "2026-12-10")).toEqual({ text: "vence em 3 dias", tone: "danger", days: 3 });
    expect(deadlineView("2026-12-17", "2026-12-10")).toMatchObject({ text: "vence em 7 dias", tone: "warning" });
    expect(deadlineView("2026-12-31", "2026-12-10")).toMatchObject({ text: "vence em 21 dias", tone: "neutral" });
    expect(deadlineView("2026-12-11", "2026-12-10")).toMatchObject({ text: "vence em 1 dia", tone: "danger" });
  });

  it("hoje e prazo vencido têm texto próprio", () => {
    expect(deadlineView("2026-12-10", "2026-12-10")).toMatchObject({ text: "vence hoje", tone: "danger" });
    expect(deadlineView("2026-12-08", "2026-12-10")).toMatchObject({ text: "prazo vencido há 2 dias", tone: "danger" });
    expect(deadlineView("2026-12-09", "2026-12-10")).toMatchObject({ text: "prazo vencido há 1 dia" });
  });

  it("sem prazo informado não inventa data", () => {
    expect(deadlineView(null, "2026-12-10")).toBeNull();
    expect(deadlineView("não é data", "2026-12-10")).toBeNull();
  });

  it("FIX-O9 (25): data que não existe (31/02, 30/02, 13º mês) é recusada, não vira março", () => {
    expect(deadlineView("2026-02-31", "2026-02-20")).toBeNull();
    expect(deadlineView("2026-02-30", "2026-02-20")).toBeNull();
    expect(deadlineView("2026-13-01", "2026-02-20")).toBeNull();
    expect(deadlineView("2026-03-01", "2026-02-31")).toBeNull();
    // Bissexto: 29/02/2028 existe; 29/02/2026 não.
    expect(deadlineView("2028-02-29", "2028-02-28")).toMatchObject({ days: 1 });
    expect(deadlineView("2026-02-29", "2026-02-28")).toBeNull();
  });

  it("a data civil de hoje vem do fuso de São Paulo, não do relógio da máquina", () => {
    expect(todayCivil(new Date("2026-12-10T01:30:00.000Z"))).toBe("2026-12-09");
    expect(todayCivil(new Date("2026-12-10T15:00:00.000Z"))).toBe("2026-12-10");
  });
});

describe("ações que a nota recebida aceita (F4-I4)", () => {
  it("NF-e autorizada sem manifestação: ciência, confirmar, desconhecer e não realizada", () => {
    expect(availableActions(makeReceived()).manifest).toEqual(["ciencia", "confirmacao", "desconhecimento", "nao_realizada"]);
  });

  it("depois da ciência a ciência não repete; depois de uma conclusiva nada mais a manifestar", () => {
    expect(availableActions(makeReceived({ manifestationStatus: "ciencia" })).manifest).toEqual(["confirmacao", "desconhecimento", "nao_realizada"]);
    expect(availableActions(makeReceived({ manifestationStatus: "confirmacao" })).manifest).toEqual([]);
  });

  it("CT-e, NFS-e Nacional e nota que não está autorizada não têm manifestação", () => {
    expect(availableActions(makeReceived({ model: "cte" })).manifest).toEqual([]);
    expect(availableActions(makeReceived({ model: "nfse_nacional" })).manifest).toEqual([]);
    expect(availableActions(makeReceived({ providerStatus: "cancelada" })).manifest).toEqual([]);
  });

  it("conta a pagar: some depois de lançada e não vale para nota desconhecida, cancelada, denegada ou sem valor", () => {
    expect(availableActions(makeReceived()).payable).toBe(true);
    expect(availableActions(makeReceived({ payableDocumentId: "dddddddd-0000-4000-8000-000000000009" })).payable).toBe(false);
    expect(availableActions(makeReceived({ manifestationStatus: "desconhecimento" })).payable).toBe(false);
    expect(availableActions(makeReceived({ manifestationStatus: "nao_realizada" })).payable).toBe(false);
    expect(availableActions(makeReceived({ model: "cte", manifestationStatus: "sem_manifestacao" })).payable).toBe(true);
    expect(availableActions(makeReceived({ providerStatus: "cancelada" })).payable).toBe(false);
    expect(availableActions(makeReceived({ providerStatus: "denegada" })).payable).toBe(false);
    expect(availableActions(makeReceived({ totalCents: null })).payable).toBe(false);
    expect(availableActions(makeReceived({ totalCents: 0 })).payable).toBe(false);
    // R-F4-18: só simulação e produção geram efeito financeiro; nota de homologação não vira conta a pagar.
    expect(availableActions(makeReceived({ environment: "homologacao" })).payable).toBe(false);
    expect(availableActions(makeReceived({ environment: "simulacao" })).payable).toBe(true);
    expect(availableActions(makeReceived({ environment: "producao" })).payable).toBe(true);
  });

  it("importar produtos: só NF-e autorizada, não recusada, com XML guardado e sem importação feita", () => {
    expect(availableActions(makeReceived()).importProducts).toBe(true);
    expect(availableActions(makeReceived({ productImportId: "99999999-0000-4000-8000-000000000001" })).importProducts).toBe(false);
    expect(availableActions(makeReceived({ xmlDownloaded: false })).importProducts).toBe(false);
    expect(availableActions(makeReceived({ model: "cte" })).importProducts).toBe(false);
    expect(availableActions(makeReceived({ model: "nfse_nacional" })).importProducts).toBe(false);
    expect(availableActions(makeReceived({ providerStatus: "cancelada" })).importProducts).toBe(false);
    expect(availableActions(makeReceived({ providerStatus: "denegada" })).importProducts).toBe(false);
    expect(availableActions(makeReceived({ manifestationStatus: "desconhecimento" })).importProducts).toBe(false);
    expect(availableActions(makeReceived({ manifestationStatus: "nao_realizada" })).importProducts).toBe(false);
    expect(availableActions(makeReceived({ manifestationStatus: "confirmacao" })).importProducts).toBe(true);
  });

  it("FIX-O10 (e): importar produtos não vale para nota de homologação (dado de teste não entra no catálogo); simulação e produção valem", () => {
    expect(availableActions(makeReceived({ environment: "homologacao" })).importProducts).toBe(false);
    expect(availableActions(makeReceived({ environment: "simulacao" })).importProducts).toBe(true);
    expect(availableActions(makeReceived({ environment: "producao" })).importProducts).toBe(true);
  });

  it("baixar o XML só quando ele já está guardado", () => {
    expect(availableActions(makeReceived({ xmlDownloaded: true })).xml).toBe(true);
    expect(availableActions(makeReceived({ xmlDownloaded: false })).xml).toBe(false);
  });
});
