import { toast } from "sonner";

import { doubtsText, type ResumedRequest } from "./api";

/** Diz o que aconteceu com o pedido depois de encerrar o processo ou de decidir seguir. */
export function announceResumed({ request, blockedBy }: ResumedRequest): void {
  if (blockedBy) toast.warning(`O pedido ${request.protocol} ainda não terminou`, { description: blockedBy });
  else if (request.legalHold) toast.warning(`O pedido ${request.protocol} continua aguardando`, { description: "Ainda há outro processo aberto ligado a esta pessoa." });
  else if (request.erasePending) toast.warning(`Apagamento do pedido ${request.protocol} incompleto`, { description: "O sistema tenta de novo sozinho e conclui o pedido quando terminar." });
  else if (request.pendingDoubts) toast.warning(`O pedido ${request.protocol} espera a sua decisão`, { description: `${doubtsText(request.pendingDoubts)}. Abra o pedido e decida um por um.` });
  else toast.success("Apagamento concluído", { description: `Pedido ${request.protocol} concluído.` });
}
