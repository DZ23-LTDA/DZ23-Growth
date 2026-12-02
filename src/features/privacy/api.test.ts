import { beforeEach, describe, expect, it, vi } from "vitest";

import { api } from "@/lib/api";
import { apiError, apiMock, ok } from "@/test/parties";

import {
  anonymizeParty,
  completeSubjectRequest,
  dueLabel,
  isAnonymizingRequest,
  listSubjectRequests,
  openSubjectRequest,
  privacyErrorMessage,
  refuseSubjectRequest,
} from "./api";
import { makeSubjectRequest } from "@/test/privacy";

vi.mock("@/lib/api", () => ({ api: { get: vi.fn(), post: vi.fn(), patch: vi.fn(), delete: vi.fn() } }));
const mockedApi = apiMock(api);

describe("privacy/api — contrato da H3 (F2-H4)", () => {
  beforeEach(() => {
    for (const fn of Object.values(mockedApi)) fn.mockReset();
  });

  it("lista com filtros e paginação, desembrulhando { success, data }", async () => {
    mockedApi.get.mockResolvedValue(ok({ items: [makeSubjectRequest()], total: 1, page: 1, pageSize: 50 }));
    const result = await listSubjectRequests({ status: "aberto", partyId: "p1", dueWithinDays: 3, page: 2, pageSize: 50 });
    expect(mockedApi.get).toHaveBeenCalledWith("/api/privacy/subject-requests", expect.objectContaining({
      query: { status: "aberto", partyId: "p1", dueWithinDays: 3, page: 2, pageSize: 50 },
    }));
    expect(result.total).toBe(1);
    expect(result.items[0]?.protocol).toBe("LGPD-2026-000123");
  });

  it("lista sem filtros não manda chaves vazias", async () => {
    mockedApi.get.mockResolvedValue(ok({ items: [], total: 0, page: 1, pageSize: 50 }));
    await listSubjectRequests({ page: 1, pageSize: 50 });
    expect(mockedApi.get).toHaveBeenCalledWith("/api/privacy/subject-requests", expect.objectContaining({ query: { page: 1, pageSize: 50 } }));
  });

  it("registrar leva a chave de idempotência e só os campos preenchidos", async () => {
    mockedApi.post.mockResolvedValue(ok(makeSubjectRequest()));
    await openSubjectRequest({ requesterName: "Maria", channel: "email", type: "acesso", partyId: "p1", details: "", idempotencyKey: "lgpd_chave-1" });
    expect(mockedApi.post).toHaveBeenCalledWith(
      "/api/privacy/subject-requests",
      { requesterName: "Maria", channel: "email", type: "acesso", partyId: "p1", idempotencyKey: "lgpd_chave-1" },
      expect.anything(),
    );
  });

  it("concluir manda { response }; recusar manda { reason }", async () => {
    mockedApi.post.mockResolvedValue(ok(makeSubjectRequest({ status: "concluido" })));
    await completeSubjectRequest("r 1", "Dados enviados por e-mail.");
    await refuseSubjectRequest("r1", "Pedido sem identificação.");
    expect(mockedApi.post).toHaveBeenNthCalledWith(1, "/api/privacy/subject-requests/r%201/complete", { response: "Dados enviados por e-mail." }, expect.anything());
    expect(mockedApi.post).toHaveBeenNthCalledWith(2, "/api/privacy/subject-requests/r1/refuse", { reason: "Pedido sem identificação." }, expect.anything());
  });

  it("anonimizar sempre manda confirm: true com o pedido", async () => {
    mockedApi.post.mockResolvedValue(ok({ party: { id: "p1" }, erased: [], retained: [] }));
    await anonymizeParty("p1", "r1");
    expect(mockedApi.post).toHaveBeenCalledWith("/api/parties/p1/anonymize", { requestId: "r1", confirm: true }, expect.anything());
  });

  it("prazo em palavras: vencido, hoje, amanhã, faltam N", () => {
    expect(dueLabel(makeSubjectRequest({ daysToDue: -2 }))).toBe("Vencido há 2 dias");
    expect(dueLabel(makeSubjectRequest({ daysToDue: -1 }))).toBe("Vencido há 1 dia");
    expect(dueLabel(makeSubjectRequest({ daysToDue: 0 }))).toBe("Vence hoje");
    expect(dueLabel(makeSubjectRequest({ daysToDue: 1 }))).toBe("Vence amanhã");
    expect(dueLabel(makeSubjectRequest({ daysToDue: 9 }))).toBe("Faltam 9 dias");
    expect(dueLabel(makeSubjectRequest({ status: "concluido", daysToDue: -4 }))).toBe("Respondido");
    expect(dueLabel(makeSubjectRequest({ status: "recusado", daysToDue: 3 }))).toBe("Recusado");
  });

  it("só pedido aberto de anonimização ou eliminação autoriza anonimizar", () => {
    expect(isAnonymizingRequest(makeSubjectRequest({ type: "anonimizacao" }))).toBe(true);
    expect(isAnonymizingRequest(makeSubjectRequest({ type: "eliminacao", status: "em_andamento" }))).toBe(true);
    expect(isAnonymizingRequest(makeSubjectRequest({ type: "acesso" }))).toBe(false);
    expect(isAnonymizingRequest(makeSubjectRequest({ type: "anonimizacao", status: "concluido" }))).toBe(false);
  });

  it("erros em português simples, com a próxima ação", () => {
    expect(privacyErrorMessage(apiError(409, "PARTY_HAS_OPEN_RECEIVABLES", "x", { openReceivables: 2 }), "falhou"))
      .toBe("Há valores em aberto. Quite ou cancele antes.");
    expect(privacyErrorMessage(apiError(409, "PARTY_ALREADY_ANONYMIZED", "x"), "falhou")).toBe("Este cadastro já foi anonimizado.");
    // F2-FIX12: contrato recorrente ativo ou suspenso bloqueia, com os números (ou sem, se não vierem).
    expect(privacyErrorMessage(apiError(409, "PARTY_HAS_ACTIVE_CONTRACTS", "x", { contracts: [12, 15] }), "falhou"))
      .toBe("Há contratos recorrentes ativos deste cliente (nº 12 e 15). Encerre os contratos antes de anonimizar.");
    expect(privacyErrorMessage(apiError(409, "PARTY_HAS_ACTIVE_CONTRACTS", "x", { contracts: [7] }), "falhou"))
      .toBe("Há contratos recorrentes ativos deste cliente (nº 7). Encerre os contratos antes de anonimizar.");
    expect(privacyErrorMessage(apiError(409, "PARTY_HAS_ACTIVE_CONTRACTS", "x", { contracts: [3, 4, 9] }), "falhou"))
      .toBe("Há contratos recorrentes ativos deste cliente (nº 3, 4 e 9). Encerre os contratos antes de anonimizar.");
    expect(privacyErrorMessage(apiError(409, "PARTY_HAS_ACTIVE_CONTRACTS", "x", { contracts: "lixo" }), "falhou"))
      .toBe("Há contratos recorrentes ativos deste cliente. Encerre os contratos antes de anonimizar.");
    expect(privacyErrorMessage(apiError(403, "ACCESS_ACTION_DENIED", "x"), "falhou")).toMatch(/Seu perfil não permite/u);
    expect(privacyErrorMessage(apiError(422, "PRIVACY_REQUEST_TYPE_MISMATCH", "Só um pedido de anonimização autoriza."), "falhou"))
      .toBe("Só um pedido de anonimização autoriza.");
    expect(privacyErrorMessage(new Error("boom"), "Tente de novo.")).toBe("Tente de novo.");
  });
});
