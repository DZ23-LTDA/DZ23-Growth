import { useQuery } from "@tanstack/react-query";

import { usePartiesCompanyId } from "@/features/parties/hooks";
import { InboxApiClient } from "@/services/inbox-api-client";

/** O contato da conversa vem do servidor (R-F7-55): a lista de conversas não diz qual é o cadastro ligado. */
export function useConversationContact(conversationId: string) {
  const companyId = usePartiesCompanyId();
  const queryKey = ["inbox-contact", companyId, conversationId] as const;
  const query = useQuery({ queryKey, queryFn: () => InboxApiClient.contactPanel(conversationId), retry: false, staleTime: 60_000 });
  const contact = query.data?.contact;
  return { query, queryKey, partyId: contact && !contact.restricted ? contact.party?.partyId : undefined };
}
