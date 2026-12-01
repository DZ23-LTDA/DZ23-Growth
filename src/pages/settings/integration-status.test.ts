import { describe, expect, it } from "vitest";

import {
  INTEGRATION_STATE_LABELS,
  INTEGRATION_STATES,
  integrationState,
  isIntegrationInUse,
  isIntegrationWorking,
  describeConnectedBy,
  describeLastTest,
  describeScope,
  localSnapshot,
  oauthSnapshot,
  selfServiceSnapshot,
  resolveIntegrationDetailStatus,
} from "./integration-status";

describe("resolveIntegrationDetailStatus", () => {
  it.each([
    ["connected", "connected"],
    ["pending_verification", "connecting"],
    ["error", "error"],
    [undefined, "not_connected"],
  ] as const)("maps self-service backend state %s to %s", (managedStatus, expected) => {
    expect(resolveIntegrationDetailStatus({
      selfService: true,
      oauthSelfService: false,
      managedStatus,
      legacyStatus: "not_connected",
    })).toBe(expected);
  });

  it.each([
    ["connected", "connected"],
    ["expired", "expired"],
    ["error", "error"],
    [undefined, "not_connected"],
  ] as const)("uses OAuth backend state %s instead of the legacy store", (oauthStatus, expected) => {
    expect(resolveIntegrationDetailStatus({
      selfService: false,
      oauthSelfService: true,
      oauthStatus,
      legacyStatus: "connected",
    })).toBe(expected);
  });

  it("preserves the legacy source only for catalog flows without a backend lifecycle", () => {
    expect(resolveIntegrationDetailStatus({
      selfService: false,
      oauthSelfService: false,
      legacyStatus: "advanced_mode",
    })).toBe("advanced_mode");
  });
});

describe("integrationState (F1-B6: nada anunciado sem funcionar)", () => {
  const now = new Date("2026-12-01T12:00:00.000Z");
  const recent = "2026-12-01T09:00:00.000Z";
  const stale = "2026-11-20T09:00:00.000Z";

  it("catalogo: sem conexão nenhuma ou explicitamente desconectada", () => {
    expect(integrationState(undefined, now)).toBe("catalogo");
    expect(integrationState(null, now)).toBe("catalogo");
    expect(integrationState({ source: "servidor", status: "not_connected" }, now)).toBe("catalogo");
  });

  it("sandbox: credencial salva aguardando verificação, ambiente de teste ou conexão só do navegador", () => {
    expect(integrationState({ source: "servidor", status: "pending_verification", lastTest: { at: recent, ok: true } }, now)).toBe("sandbox");
    expect(integrationState({ source: "servidor", status: "connected", environment: "sandbox", lastTest: { at: recent, ok: true } }, now)).toBe("sandbox");
    // Conexão que só existe no navegador (modo demonstração) nunca é "conectada".
    expect(integrationState({ source: "navegador", status: "connected", lastTest: { at: recent, ok: true } }, now)).toBe("sandbox");
    expect(integrationState({ source: "navegador", status: "advanced_mode" }, now)).toBe("sandbox");
  });

  it("conectada: o servidor confirma, mas não há teste recente com sucesso", () => {
    expect(integrationState({ source: "servidor", status: "connected" }, now)).toBe("conectada");
    expect(integrationState({ source: "servidor", status: "connected", lastTest: { at: stale, ok: true } }, now)).toBe("conectada");
    expect(integrationState({ source: "servidor", status: "connected", lastTest: { at: "data-invalida", ok: true } }, now)).toBe("conectada");
    // Data no futuro não prova nada.
    expect(integrationState({ source: "servidor", status: "connected", lastTest: { at: "2026-12-02T12:00:00.000Z", ok: true } }, now)).toBe("conectada");
  });

  it("saudavel: conectada pelo servidor com teste bem-sucedido nas últimas 24 horas", () => {
    expect(integrationState({ source: "servidor", status: "connected", lastTest: { at: recent, ok: true } }, now)).toBe("saudavel");
  });

  it("com_erro: erro, token expirado, reconexão pendente ou último teste falhou", () => {
    expect(integrationState({ source: "servidor", status: "error", lastTest: { at: recent, ok: false } }, now)).toBe("com_erro");
    expect(integrationState({ source: "servidor", status: "expired" }, now)).toBe("com_erro");
    expect(integrationState({ source: "servidor", status: "requires_reconnect" }, now)).toBe("com_erro");
    expect(integrationState({ source: "servidor", status: "connected", lastTest: { at: recent, ok: false } }, now)).toBe("com_erro");
  });

  it("homologada: só com registro de homologação e teste recente bem-sucedido", () => {
    expect(integrationState({ source: "servidor", status: "connected", homologatedAt: stale, lastTest: { at: recent, ok: true } }, now)).toBe("homologada");
    // Homologação antiga não basta sem teste recente.
    expect(integrationState({ source: "servidor", status: "connected", homologatedAt: stale, lastTest: { at: stale, ok: true } }, now)).toBe("conectada");
    expect(integrationState({ source: "navegador", status: "connected", homologatedAt: stale, lastTest: { at: recent, ok: true } }, now)).toBe("sandbox");
  });

  it("só saudavel e homologada contam como funcionando", () => {
    expect(INTEGRATION_STATES.filter(isIntegrationWorking)).toEqual(["saudavel", "homologada"]);
    expect(INTEGRATION_STATES.filter(isIntegrationInUse)).toEqual(["sandbox", "conectada", "saudavel", "com_erro", "homologada"]);
  });
});

describe("snapshots a partir das respostas do servidor", () => {
  const now = new Date("2026-12-01T12:00:00.000Z");

  it("integração própria: lastTestedAt vira último teste, com resultado pelo estado", () => {
    const base = { lastTestedAt: "2026-12-01T10:00:00.000Z" };
    expect(selfServiceSnapshot({ ...base, status: "connected" })).toEqual({
      source: "servidor", status: "connected", lastTest: { at: base.lastTestedAt, ok: true },
    });
    expect(selfServiceSnapshot({ ...base, status: "error" }).lastTest).toEqual({ at: base.lastTestedAt, ok: false });
    // Aguardando verificação: a data é de quando salvou, não de um teste.
    expect(selfServiceSnapshot({ ...base, status: "pending_verification" }).lastTest).toBeUndefined();
    expect(integrationState(selfServiceSnapshot({ ...base, status: "connected" }), now)).toBe("saudavel");
  });

  it("OAuth (FIX1): updatedAt não é teste; sem campo real de teste, conectada fica \"Conectada\"", () => {
    const dto = { status: "connected" as const, updatedAt: "2026-12-01T11:00:00.000Z", grantedScopes: ["a", "b"] };
    expect(oauthSnapshot(dto)).toEqual({ source: "servidor", status: "connected" });
    expect(integrationState(oauthSnapshot(dto), now)).toBe("conectada");
    expect(integrationState(oauthSnapshot({ ...dto, status: "expired" }), now)).toBe("com_erro");
  });

  it("OAuth (FIX1): com um teste real recente do servidor, aparece como funcionando", () => {
    const dto = { status: "connected" as const, updatedAt: "2026-12-01T11:00:00.000Z", lastTestedAt: "2026-12-01T11:30:00.000Z" };
    expect(oauthSnapshot(dto)).toEqual({
      source: "servidor", status: "connected", lastTest: { at: dto.lastTestedAt, ok: true },
    });
    expect(integrationState(oauthSnapshot(dto), now)).toBe("saudavel");
  });

  it("conexão do armazenamento local do navegador nunca sai como conectada", () => {
    expect(localSnapshot(undefined)).toBeUndefined();
    expect(integrationState(localSnapshot({ status: "connected", lastSyncAt: "2026-12-01T11:00:00.000Z" }), now)).toBe("sandbox");
    expect(integrationState(localSnapshot({ status: "not_connected" }), now)).toBe("catalogo");
  });

  it("cada estado tem um rótulo em português", () => {
    expect(INTEGRATION_STATES.map((state) => INTEGRATION_STATE_LABELS[state])).toEqual([
      "Disponível para conectar", "Em teste", "Conectada", "Funcionando", "Com erro", "Homologada",
    ]);
  });
});

describe("textos do cartão", () => {
  it("último teste mostra data e resultado, ou diz que nunca testou", () => {
    expect(describeLastTest(undefined)).toBe("Nunca testada");
    expect(describeLastTest({ source: "servidor", status: "pending_verification" })).toBe("Aguardando verificação");
    expect(describeLastTest({ source: "servidor", status: "connected", lastTest: { at: "2026-12-01T10:00:00.000Z", ok: true } }))
      .toMatch(/^\d{2}\/\d{2}\/2026,? \d{2}:\d{2} · sucesso$/);
    expect(describeLastTest({ source: "servidor", status: "error", lastTest: { at: "2026-12-01T10:00:00.000Z", ok: false } }))
      .toMatch(/· falhou$/);
    expect(describeLastTest({ source: "servidor", status: "connected", lastTest: { at: "x", ok: true } })).toBe("Data desconhecida · sucesso");
  });

  it("escopo em português, com padrão honesto", () => {
    expect(describeScope("company")).toBe("Esta empresa");
    expect(describeScope("tenant")).toBe("Todas as empresas da conta");
    expect(describeScope("platform")).toBe("Gerenciada pelo DZ23");
    expect(describeScope(undefined)).toBe("Não informado");
  });

  it("quem conectou só aparece quando o servidor informa", () => {
    expect(describeConnectedBy(undefined)).toBe("Sem registro");
    expect(describeConnectedBy("  ")).toBe("Sem registro");
    expect(describeConnectedBy("Maria")).toBe("Maria");
  });
});
