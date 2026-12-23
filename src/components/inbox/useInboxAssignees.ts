import { useQuery } from "@tanstack/react-query";

import { runtime } from "@/config/runtime";
import { InboxApiClient } from "@/services/inbox-api-client";
import { useAuthStore } from "@/stores/authStore";
import { useTeamStore } from "@/stores/teamStore";

/** FIX-F7-W2B: quem pode receber esta conversa agora, segundo o servidor. Lida toda vez que o menu abre. */
export function useInboxAssignees(conversationId: string) {
  const companyId = useAuthStore((state) => state.selectedCompanyId);
  return useQuery({
    queryKey: ["inbox", companyId, "assignees", conversationId],
    queryFn: async () => (runtime.USE_REST_API
      ? InboxApiClient.listAssignees(conversationId)
      : useTeamStore.getState().members.filter((member) => member.status === "Ativo").map(({ id, name }) => ({ id, name }))),
    staleTime: 0,
  });
}
