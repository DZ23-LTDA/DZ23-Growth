/**
 * F2-H4 — apoio dos testes da LGPD do titular: pedido sintético no formato da fila da H3
 * (`GET /api/privacy/subject-requests`, com `daysToDue` e `dueSoon` já calculados pelo servidor).
 */
import type { SubjectRequest } from "@/features/privacy/api";

export function makeSubjectRequest(overrides: Partial<SubjectRequest> = {}): SubjectRequest {
  return {
    id: "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa",
    protocol: "LGPD-2026-000123",
    partyId: "11111111-1111-4111-8111-111111111111",
    requesterName: "Maria Souza",
    channel: "email",
    type: "acesso",
    status: "aberto",
    details: null,
    openedAt: "2026-11-25T12:00:00.000Z",
    dueAt: "2026-12-10T12:00:00.000Z",
    response: null,
    legalBasis: null,
    completedAt: null,
    completedBy: null,
    createdBy: "u1",
    createdAt: "2026-11-25T12:00:00.000Z",
    updatedAt: "2026-11-25T12:00:00.000Z",
    daysToDue: 8,
    dueSoon: false,
    ...overrides,
  };
}
