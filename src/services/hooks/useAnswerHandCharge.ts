import { useMutation, useQueryClient } from "@tanstack/react-query";

import { useTenant } from "@/hooks/useTenant";
import { invalidationKeysFor } from "@/services/queryKeys";
import { answerHandCharge } from "@/services/tasks.service";

/** A resposta a "É a cobrança deste mês?". Recusada ou aceita, a tarefa mudou: a lista é lida de novo. */
export function useAnswerHandCharge() {
  const queryClient = useQueryClient();
  const { tenant } = useTenant();

  return useMutation({
    mutationFn: answerHandCharge,
    onSettled: async () => {
      await Promise.all(invalidationKeysFor("tasks", tenant.company.id).map((queryKey) => queryClient.invalidateQueries({ queryKey })));
    },
  });
}
