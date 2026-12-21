import { afterEach, describe, expect, it, vi } from "vitest";

import { opportunitiesToColumns, type OpportunityOption } from "@/features/crm/lookups";
import type { Invoice } from "@/features/finance/invoice-view";
import type { Task } from "@/types/sofia";

import { computeSnapshot, DEFAULT_HEALTH_CONFIG } from "./healthScoreStore";

/** F2-I4: a Saúde do negócio reconhece a etapa ganha do funil novo mesmo com nome próprio. */
describe("computeSnapshot com o funil novo (F2-I4)", () => {
  const contact = { id: "p-1", name: "Padaria Sol", status: "Ativo", tags: [], createdAt: "2026-01-01T00:00:00.000Z" };
  const base = { tasks: [], invoices: [], threads: [] };
  const opportunity = (stageKind: "aberta" | "ganha", stageName: string) => ({
    id: `o-${stageName}`, title: "Plano anual", valueCents: 1000, partyId: "p-1", stageName, stageKind, probabilityBp: 5000,
    updatedAt: "2026-12-01T00:00:00.000Z",
  }) as OpportunityOption;

  it("etapa ganha com nome livre (\"Contrato assinado\") conta como venda ganha no engajamento", () => {
    const aberta = computeSnapshot(contact, DEFAULT_HEALTH_CONFIG, undefined, { ...base, columns: opportunitiesToColumns([opportunity("aberta", "Proposta")]) });
    const ganha = computeSnapshot(contact, DEFAULT_HEALTH_CONFIG, undefined, { ...base, columns: opportunitiesToColumns([opportunity("ganha", "Contrato assinado")]) });
    const engajamento = (snapshot: typeof aberta) => snapshot.factors.find((factor) => factor.key === "engajamento")?.score;
    expect(engajamento(ganha)).toBe((engajamento(aberta) ?? 0) + 15);
  });
});

/**
 * FIX-O17D (T-O16-05): "vencida" é decisão do servidor (`status === "vencida"`, que segue o dia útil).
 * O navegador não compara o instante UTC do vencimento: 20/12 às 22h em Brasília já é 21/12 01:00Z.
 */
describe("computeSnapshot: vencida vem do servidor, não do instante UTC (FIX-O17D, T-O16-05)", () => {
  const contact = { id: "p-1", name: "Padaria Sol", status: "Ativo", tags: [], createdAt: "2026-12-15T00:00:00.000Z" };
  const invoice = (status: Invoice["status"], dueAt: string): Invoice => ({
    id: `f-${status}`, customer: "Padaria Sol", description: "Mensalidade", amount: 150, amountCents: 15_000, openCents: 15_000,
    status, dueAt, createdAt: "2026-11-01T00:00:00.000Z", direction: "receber", clientId: "p-1",
  });
  const task = (dueAt: string): Task => ({ id: "t-1", title: "Ligar", owner: "Ana", priority: "Alta", status: "Pendente", clientId: "p-1", dueAt });
  const score = (ctx: { invoices?: Invoice[]; tasks?: Task[] }, key: "financeiro" | "recencia") =>
    computeSnapshot(contact, DEFAULT_HEALTH_CONFIG, undefined, { tasks: ctx.tasks ?? [], invoices: ctx.invoices ?? [], threads: [], columns: [] })
      .factors.find((factor) => factor.key === key)?.score;

  afterEach(() => vi.useRealTimers());

  it("fatura aberta com vencimento 21/12 não é vencida às 22h de 20/12 em Brasília", () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date("2026-12-21T01:00:00Z"));
    expect(score({ invoices: [invoice("aberta", "2026-12-21")] }, "financeiro")).toBe(80);
  });

  it("fatura marcada vencida pelo servidor continua descontando", () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date("2026-12-21T01:00:00Z"));
    expect(score({ invoices: [invoice("vencida", "2026-12-21")] }, "financeiro")).toBe(55);
  });

  it("fatura aberta com data passada, sem o servidor marcar vencida, não é recalculada no navegador", () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date("2026-12-23T15:00:00Z"));
    expect(score({ invoices: [invoice("aberta", "2026-12-21")] }, "financeiro")).toBe(80);
  });

  it("tarefa de data pura 21/12 não está atrasada às 22h de 20/12 em Brasília", () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date("2026-12-21T01:00:00Z"));
    const semTarefa = score({}, "recencia");
    expect(score({ tasks: [task("2026-12-21")] }, "recencia")).toBe(semTarefa);
  });

  it("tarefa de data pura 21/12 está atrasada a partir de 22/12 em Brasília", () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date("2026-12-22T15:00:00Z"));
    const semTarefa = score({}, "recencia") ?? 0;
    expect(score({ tasks: [task("2026-12-21")] }, "recencia")).toBe(semTarefa - 10);
  });

  it("tarefa com horário continua comparada pelo instante", () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date("2026-12-21T01:00:00Z"));
    const semTarefa = score({}, "recencia") ?? 0;
    expect(score({ tasks: [task("2026-12-21T00:30:00.000Z")] }, "recencia")).toBe(semTarefa - 10);
  });
});
