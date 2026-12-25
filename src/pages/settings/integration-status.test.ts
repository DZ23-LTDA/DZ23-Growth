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
  PROVIDER_INTEGRATION_CARDS,
  PROVIDER_INTEGRATION_MODE_LABELS,
  providerIntegrationCard,
  providerIntegrationMode,
  PROVIDER_HEALTH_LABELS,
  PROVIDER_STATUS_CARD_ORDER,
  describeCheckedAgo,
  providerHealthLabel,
  resolveProviderStatusCards,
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
    expect(describeLastTest(undefined, "America/Sao_Paulo")).toBe("Nunca testada");
    expect(describeLastTest({ source: "servidor", status: "pending_verification" }, "America/Sao_Paulo")).toBe("Aguardando verificação");
    expect(describeLastTest({ source: "servidor", status: "connected", lastTest: { at: "2026-12-01T10:00:00.000Z", ok: true } }, "America/Sao_Paulo"))
      .toMatch(/^\d{2}\/\d{2}\/2026,? \d{2}:\d{2} · sucesso$/);
    expect(describeLastTest({ source: "servidor", status: "error", lastTest: { at: "2026-12-01T10:00:00.000Z", ok: false } }, "America/Sao_Paulo"))
      .toMatch(/· falhou$/);
    expect(describeLastTest({ source: "servidor", status: "connected", lastTest: { at: "x", ok: true } }, "America/Sao_Paulo")).toBe("Data desconhecida · sucesso");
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

// F2-D2: cartões das integrações de provedor da plataforma (porta + adaptador + simulador). O estado
// vem só do servidor; sem informação, nada é anunciado como pronto.
describe("cartões de integração de provedor", () => {
  it("tem o cartão Índices de reajuste (Banco Central), público e sem credencial", () => {
    const card = providerIntegrationCard("indices-reajuste");
    expect(card).toMatchObject({
      id: "indices-reajuste",
      name: "Índices de reajuste (Banco Central)",
      requiresCredential: false,
    });
    expect(card?.description).toMatch(/IPCA, IGP-M e INPC/u);
    expect(PROVIDER_INTEGRATION_CARDS.map((item) => item.id)).toContain("indices-reajuste");
    expect(providerIntegrationCard("nao-existe")).toBeUndefined();
  });

  it("estado vem do servidor: real → Pronto; simulador → só teste; none → Desligado", () => {
    const card = providerIntegrationCard("indices-reajuste")!;
    expect(providerIntegrationMode(card, { id: "indices-reajuste", provider: "bcb", mode: "real" })).toBe("real");
    expect(providerIntegrationMode(card, { id: "indices-reajuste", provider: "simulador", mode: "simulador" })).toBe("simulador");
    expect(providerIntegrationMode(card, { id: "indices-reajuste", provider: "none", mode: "desligado" })).toBe("desligado");
    expect(PROVIDER_INTEGRATION_MODE_LABELS.real).toBe("Pronto");
    expect(PROVIDER_INTEGRATION_MODE_LABELS.sem_credencial).toBe("Pronto, aguardando credencial");
    expect(PROVIDER_INTEGRATION_MODE_LABELS.simulador).toBe("Simulador local (só teste)");
    expect(PROVIDER_INTEGRATION_MODE_LABELS.desligado).toBe("Desligado");
  });

  it("sem informação do servidor ou de outro cartão: não anuncia pronto", () => {
    const card = providerIntegrationCard("indices-reajuste")!;
    expect(providerIntegrationMode(card, undefined)).toBe("desligado");
    expect(providerIntegrationMode(card, { id: "consulta-credito", provider: "serasa", mode: "real" })).toBe("desligado");
    const paid = { ...card, id: "pago", requiresCredential: true };
    expect(providerIntegrationMode(paid, undefined)).toBe("sem_credencial");
  });
});

// F2-B5: consulta de crédito (Serasa) — provedor pago: sem credencial plugada, "Pronto, aguardando
// credencial"; o modo vem do servidor (backend/api/src/credit/index.ts → creditCheckIntegrationStatus).
describe("cartão Consulta de crédito (Serasa)", () => {
  it("existe, é pago (exige credencial) e diz que nada é cobrado sem confirmação", () => {
    const card = providerIntegrationCard("consulta-credito");
    expect(card).toMatchObject({
      id: "consulta-credito",
      name: "Consulta de crédito (Serasa)",
      requiresCredential: true,
    });
    expect(card?.provider).toMatch(/Serasa Experian/u);
    expect(card?.description).toMatch(/confirma/u);
    // F3-F1: a lista fixa virou reserva com todos os provedores do cartão de saúde.
    expect(PROVIDER_INTEGRATION_CARDS.map((item) => item.id)).toEqual(PROVIDER_STATUS_CARD_ORDER);
  });

  it("sem informação do servidor: \"Pronto, aguardando credencial\"; o servidor decide real e simulador", () => {
    const card = providerIntegrationCard("consulta-credito")!;
    expect(providerIntegrationMode(card, undefined)).toBe("sem_credencial");
    expect(PROVIDER_INTEGRATION_MODE_LABELS[providerIntegrationMode(card, undefined)]).toBe("Pronto, aguardando credencial");
    expect(providerIntegrationMode(card, { id: "consulta-credito", provider: "none", mode: "sem_credencial" })).toBe("sem_credencial");
    expect(providerIntegrationMode(card, { id: "consulta-credito", provider: "simulador", mode: "simulador" })).toBe("simulador");
    expect(providerIntegrationMode(card, { id: "consulta-credito", provider: "serasa", mode: "real" })).toBe("real");
    expect(providerIntegrationMode(card, { id: "indices-reajuste", provider: "bcb", mode: "real" })).toBe("sem_credencial");
  });
});

// F3-F1 (item 27 da F2): os cartões de provedor vêm do servidor (GET /api/integrations/providers);
// a lista fixa só serve de reserva quando o servidor não responde, marcada "não confirmado".
describe("F3-F1: cartão de saúde dos provedores", () => {
  const NOW = new Date("2026-12-03T15:00:00.000Z");

  it("reserva com os 10 provedores da seção Financeiro e cobrança", () => {
    expect(PROVIDER_STATUS_CARD_ORDER).toEqual([
      "open-finance", "pix-bcb", "parceiro-cobranca", "cartao-stripe", "email", "sms", "whatsapp",
      "indices-reajuste", "consulta-credito", "rotinas-financeiro",
    ]);
  });

  it("saúde em palavras; sem verificação: Ainda não verificado", () => {
    expect(PROVIDER_HEALTH_LABELS.ok).toBe("Funcionando");
    expect(PROVIDER_HEALTH_LABELS.degradado).toMatch(/^Lento/u);
    expect(PROVIDER_HEALTH_LABELS.falha).toBe("Fora do ar");
    expect(providerHealthLabel(null)).toBe("Ainda não verificado");
    expect(providerHealthLabel({ status: "ok", checkedAt: NOW.toISOString(), latencyMs: 1, message: "x" })).toBe("Funcionando");
  });

  it("última verificação há X", () => {
    expect(describeCheckedAgo(null, NOW)).toBe("Nunca verificado");
    expect(describeCheckedAgo("2026-12-03T14:59:40.000Z", NOW)).toBe("há menos de 1 minuto");
    expect(describeCheckedAgo("2026-12-03T14:55:00.000Z", NOW)).toBe("há 5 minutos");
    expect(describeCheckedAgo("2026-12-03T13:00:00.000Z", NOW)).toBe("há 2 horas");
    expect(describeCheckedAgo("2026-11-30T15:00:00.000Z", NOW)).toBe("há 3 dias");
    expect(describeCheckedAgo("data ruim", NOW)).toBe("Data desconhecida");
  });

  it("com o servidor: usa a lista dele (confirmada); sem ele: reserva não confirmada, sem anunciar pronto", () => {
    const server = [{ id: "pix-bcb", name: "Pix", group: "financeiro" as const, mode: "simulador" as const, health: null, lastSuccessAt: null, nextAction: null }];
    expect(resolveProviderStatusCards(server)).toEqual([{ ...server[0], confirmed: true }]);

    const fallback = resolveProviderStatusCards(null);
    expect(fallback.map((card) => card.id)).toEqual(PROVIDER_STATUS_CARD_ORDER);
    expect(fallback.every((card) => !card.confirmed && card.health === null)).toBe(true);
    expect(fallback.some((card) => card.mode === "real")).toBe(false);
  });
});
