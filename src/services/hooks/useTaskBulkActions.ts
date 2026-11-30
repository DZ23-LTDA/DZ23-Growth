import { useMutation, useQueryClient } from "@tanstack/react-query";

import { useTenant } from "@/hooks/useTenant";
import { invalidationKeysFor } from "@/services/queryKeys";
import { mutateTasksBulk, type TaskBulkOperation } from "@/services/tasks.service";

export function useTaskBulkActions() {
  const queryClient = useQueryClient();
  const { tenant } = useTenant();

  return useMutation({
    mutationFn: ({ operation, ids }: { operation: TaskBulkOperation; ids: string[] }) => mutateTasksBulk(operation, ids),
    onSuccess: async () => {
      await Promise.all(invalidationKeysFor("tasks", tenant.company.id).map((queryKey) => queryClient.invalidateQueries({ queryKey })));
    },
  });
}
