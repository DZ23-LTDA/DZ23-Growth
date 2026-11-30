import { DataProvider } from "@/services/providers";
import { api } from "@/lib/api";

export const tasksService = DataProvider.tasks;

export type TaskBulkOperation = "complete" | "delete";

export interface TaskBulkResult {
  operation: TaskBulkOperation;
  requested: number;
  affected: number;
}

export async function mutateTasksBulk(operation: TaskBulkOperation, ids: string[]): Promise<TaskBulkResult> {
  const response = await api.post<{ data: TaskBulkResult }>(
    "/api/tasks/bulk",
    { operation, ids },
    { retry: 1, idempotencyKey: crypto.randomUUID() },
  );
  return response.data;
}
