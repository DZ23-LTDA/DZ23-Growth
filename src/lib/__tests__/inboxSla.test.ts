import { describe, it, expect } from "vitest";
import { computeSlaDueAt, pickAssignee, isWithinBusinessHours } from "@/lib/inboxSla";
import { serviceSlaKey } from "@/stores/serviceSettingsStore";
import type { BusinessHours, SlaMatrix } from "@/stores/serviceSettingsStore";
import type { TeamMember } from "@/stores/teamStore";
import type { InboxThread } from "@/stores/inboxStore";

const matrix: SlaMatrix = {
  [serviceSlaKey("WhatsApp", "Alta")]: 15,
  [serviceSlaKey("Chat", "Baixa")]: 240,
};

describe("computeSlaDueAt", () => {
  it("uses matrix minutes to compute due date", () => {
    const created = new Date("2025-01-01T10:00:00Z");
    const due = new Date(computeSlaDueAt("WhatsApp", "Alta", matrix, created));
    expect(due.getTime() - created.getTime()).toBe(15 * 60_000);
  });

  // F0-B7 (auditoria da B6): canal fora da v1 (removido) vindo de dado antigo cai no padrão, sem lançar.
  // F0-B8: valor sintético; o teste vale para qualquer canal desconhecido.
  it("falls back to 60min for an unknown or removed channel", () => {
    const created = new Date("2025-01-01T10:00:00Z");
    const removido = "canal-desconhecido-sintetico" as unknown as Parameters<typeof computeSlaDueAt>[0];
    const due = new Date(computeSlaDueAt(removido, "Alta", matrix, created));
    expect(due.getTime() - created.getTime()).toBe(60 * 60_000);
  });

  // FIX-F7-W2D: regra salva antes de existir "Urgente" não pode dar à urgente um prazo maior que o da alta.
  it("urgente sem prazo próprio usa o da alta; com prazo próprio, usa o dela", () => {
    const created = new Date("2025-01-01T10:00:00Z");
    const minutes = (rules: SlaMatrix) => (new Date(computeSlaDueAt("WhatsApp", "Urgente", rules, created)).getTime() - created.getTime()) / 60_000;
    expect(minutes(matrix)).toBe(15);
    expect(minutes({ ...matrix, [serviceSlaKey("WhatsApp", "Urgente")]: 5 })).toBe(5);
  });

  it("falls back to 60min when key missing", () => {
    const created = new Date("2025-01-01T10:00:00Z");
    const due = new Date(computeSlaDueAt("Chat", "Média", matrix, created));
    expect(due.getTime() - created.getTime()).toBe(60 * 60_000);
  });
});

describe("isWithinBusinessHours", () => {
  it("returns false when day is disabled", () => {
    const hours = {
      0: { enabled: false, from: "09:00", to: "18:00" },
      1: { enabled: true, from: "09:00", to: "18:00" },
      2: { enabled: true, from: "09:00", to: "18:00" },
      3: { enabled: true, from: "09:00", to: "18:00" },
      4: { enabled: true, from: "09:00", to: "18:00" },
      5: { enabled: true, from: "09:00", to: "18:00" },
      6: { enabled: false, from: "09:00", to: "18:00" },
    } as unknown as BusinessHours;
    const sunday = new Date("2025-01-05T15:00:00Z");
    expect(isWithinBusinessHours(hours, "America/Sao_Paulo", sunday)).toBe(false);
  });
});

describe("pickAssignee", () => {
  const members: TeamMember[] = [
    { id: "1", name: "Ana", role: "Atendente", status: "Ativo", email: "a@a" },
    { id: "2", name: "Bruno", role: "Atendente", status: "Ativo", email: "b@b" },
    { id: "3", name: "Carlos", role: "Atendente", status: "Bloqueado", email: "c@c" },
  ];

  it("returns null when strategy is off", () => {
    const r = pickAssignee({
      strategy: "off",
      members,
      threads: [],
      channel: "WhatsApp",
      rrCursor: 0,
      sectors: [],
      sectorId: null,
    });
    expect(r).toBeNull();
  });

  it("least-busy picks the agent with fewer open threads", () => {
    const threads = [
      { assignee: "Ana", status: "Aberta" },
      { assignee: "Ana", status: "Aberta" },
      { assignee: "Bruno", status: "Aberta" },
    ] as InboxThread[];
    const r = pickAssignee({
      strategy: "least-busy",
      members,
      threads,
      channel: "WhatsApp",
      rrCursor: 0,
      sectors: [],
      sectorId: null,
    });
    expect(r).toBe("Bruno");
  });

  it("round-robin advances with cursor and ignores inactive agents", () => {
    const a = pickAssignee({
      strategy: "round-robin",
      members,
      threads: [],
      channel: "WhatsApp",
      rrCursor: 0,
      sectors: [],
      sectorId: null,
    });
    const b = pickAssignee({
      strategy: "round-robin",
      members,
      threads: [],
      channel: "WhatsApp",
      rrCursor: 1,
      sectors: [],
      sectorId: null,
    });
    expect([a, b].sort()).toEqual(["Ana", "Bruno"]);
  });

  // F0-B8: setor vindo de configuração antiga/corrompida sem memberIds válido não derruba a atribuição.
  it("sector strategy tolerates a sector whose memberIds is missing or not an array", () => {
    for (const memberIds of [undefined, null, "1", { 0: "1" }]) {
      const sectors = [{ id: "s1", name: "Vendas", memberIds, channels: ["WhatsApp"] }] as unknown as Parameters<typeof pickAssignee>[0]["sectors"];
      const pick = () => pickAssignee({ strategy: "sector", members, threads: [], channel: "WhatsApp", rrCursor: 0, sectors, sectorId: "s1" });
      expect(pick).not.toThrow();
      expect(pick()).toBe("Ana");
    }
  });

  it("sector strategy restricts the pool to the sector members", () => {
    const sectors = [{ id: "s1", name: "Vendas", memberIds: ["2"], channels: ["WhatsApp"] }] as Parameters<typeof pickAssignee>[0]["sectors"];
    expect(pickAssignee({ strategy: "sector", members, threads: [], channel: "WhatsApp", rrCursor: 0, sectors, sectorId: "s1" })).toBe("Bruno");
  });
});
