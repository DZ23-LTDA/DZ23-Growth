import { DataProvider } from "@/services/providers";
import { api } from "@/lib/api";

import type { TaskCharge } from "@/types/sofia";

export const tasksService = DataProvider.tasks;

export type TaskBulkOperation = "complete" | "delete";

export interface TaskBulkResult {
  operation: TaskBulkOperation;
  requested: number;
  affected: number;
}

/** A cobrança feita à mão é a do contrato neste mês, ou é outra coisa e o contrato cobra. */
export async function answerHandCharge({ contractId, ...body }: { contractId: string; competence: string; charge: TaskCharge; thisMonth: boolean }): Promise<void> {
  await api.post(`/api/sales/contracts/${encodeURIComponent(contractId)}/hand-charge`, body);
}

export async function mutateTasksBulk(operation: TaskBulkOperation, ids: string[]): Promise<TaskBulkResult> {
  const response = await api.post<{ data: TaskBulkResult }>(
    "/api/tasks/bulk",
    { operation, ids },
    { retry: 1, idempotencyKey: crypto.randomUUID() },
  );
  return response.data;
}
