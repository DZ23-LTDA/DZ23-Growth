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

/**
 * T-O18-03: "atrasada" por data pura usa o dia da empresa. Empresa em Manaus, 23h30 de 21/12 (= 22/12 03:30Z):
 * a tarefa com prazo 21/12 ainda não atrasou, embora em Brasília já seja 22/12.
 */
describe("computeSnapshot: tarefa atrasada pelo dia da empresa (T-O18-03)", () => {
  const contact = { id: "p-1", name: "Padaria Sol", status: "Ativo", tags: [], createdAt: "2026-12-15T00:00:00.000Z" };
  const task = (dueAt: string): Task => ({ id: "t-1", title: "Ligar", owner: "Ana", priority: "Alta", status: "Pendente", clientId: "p-1", dueAt });
  const recencia = (tasks: Task[], extra: { timeZone?: string; timeZonePending?: boolean } = {}) =>
    computeSnapshot(contact, DEFAULT_HEALTH_CONFIG, undefined, { tasks, invoices: [], threads: [], columns: [], ...extra })
      .factors.find((factor) => factor.key === "recencia")?.score ?? 0;

  afterEach(() => vi.useRealTimers());

  it("Manaus, 23h30 de 21/12: prazo 21/12 não atrasa (Brasília já atrasaria)", () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date("2026-12-22T03:30:00Z"));
    const semTarefa = recencia([]);
    expect(recencia([task("2026-12-21")], { timeZone: "America/Manaus" })).toBe(semTarefa);
    expect(recencia([task("2026-12-21")], { timeZone: "America/Sao_Paulo" })).toBe(semTarefa - 10);
  });

  it("Manaus: prazo 21/12 atrasa a partir de 22/12 no relógio de Manaus", () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date("2026-12-22T04:30:00Z"));
    const semTarefa = recencia([]);
    expect(recencia([task("2026-12-21")], { timeZone: "America/Manaus" })).toBe(semTarefa - 10);
  });

  it("sem fuso no contexto (sem permissão de configurações): mantém o dia de Brasília", () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date("2026-12-22T03:30:00Z"));
    const semTarefa = recencia([]);
    expect(recencia([task("2026-12-21")])).toBe(semTarefa - 10);
  });

  it("fuso ainda carregando: tarefa de data pura não conta; a de horário no passado conta", () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date("2026-12-22T03:30:00Z"));
    const semTarefa = recencia([]);
    expect(recencia([task("2026-12-21")], { timeZonePending: true })).toBe(semTarefa);
    expect(recencia([task("2026-12-21T10:00:00.000Z")], { timeZonePending: true })).toBe(semTarefa - 10);
  });

  it("T-O18-06: data impossível importada nunca atrasa", () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date("2027-03-05T15:00:00Z"));
    const semTarefa = recencia([]);
    expect(recencia([task("2026-02-30")])).toBe(semTarefa);
    expect(recencia([task("2026-13-45")])).toBe(semTarefa);
  });
});
