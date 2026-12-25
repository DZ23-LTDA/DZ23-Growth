import { describe, expect, it } from "vitest";

import {
  getTaskDetailLines,
  getTaskDisplayMeta,
  isSofiaTask,
  nextTaskStatus,
} from "./tasks-page.helpers";
import type { Task } from "@/types/sofia";

describe("tasks page helpers", () => {
  it("normalizes Sofia sales follow-up tasks from workspace records", () => {
    const task: Task = {
      id: "task_1",
      title: "Follow-up comercial Sofia - Maria",
      status: "open",
      priority: "normal",
      owner: "",
      source: "sofia",
      type: "sofia_sales_follow_up",
      createdByAgent: "sofia",
      contactName: "Maria",
      nextAction: "review_and_follow_up",
    };

    expect(isSofiaTask(task)).toBe(true);
    expect(getTaskDisplayMeta(task)).toMatchObject({
      statusBucket: "open",
      statusLabel: "Pendente",
      priorityLabel: "Média",
      ownerLabel: "sofia",
      sourceLabel: "Sofia · comercial",
    });
    expect(getTaskDetailLines(task, "America/Sao_Paulo")).toContain("Contato: Maria");
    expect(getTaskDetailLines(task, "America/Sao_Paulo")).toContain("Proxima acao: review and follow up");
  });

  it("normalizes human handoff tasks as high-priority Sofia work", () => {
    const task: Task = {
      id: "task_2",
      title: "Atendimento Sofia - Cliente",
      status: "open",
      priority: "high",
      owner: "",
      source: "sofia",
      type: "sofia_human_handoff",
      reason: "requested_human",
      createdByAgent: "sofia",
    };

    expect(getTaskDisplayMeta(task)).toMatchObject({
      priorityLabel: "Alta",
      sourceLabel: "Sofia · humano",
    });
    expect(getTaskDetailLines(task, "America/Sao_Paulo")).toContain("Motivo: requested human");
  });

  it("keeps manual task toggle semantics compatible with local labels", () => {
    const task: Task = {
      id: "task_3",
      title: "Revisar contrato",
      status: "Concluída",
      priority: "Baixa",
      owner: "Ana",
    };

    expect(getTaskDisplayMeta(task).done).toBe(true);
    expect(nextTaskStatus(task)).toBe("Pendente");
    expect(nextTaskStatus({ ...task, status: "open" })).toBe("Concluída");
  });
});
