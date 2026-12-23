import { useQuery } from "@tanstack/react-query";

import { usePartiesCompanyId } from "@/features/parties/hooks";
import { InboxApiClient } from "@/services/inbox-api-client";

/**
 * O contato (R-F7-55) e a oportunidade escolhida (PONTOS-W2) vêm do servidor: a lista de conversas não
 * diz quais são. A leitura se repete para a troca feita por um colega aparecer aqui.
 */
export function useConversationContact(conversationId: string) {
  const companyId = usePartiesCompanyId();
  const queryKey = ["inbox-contact", companyId, conversationId] as const;
  const query = useQuery({ queryKey, queryFn: () => InboxApiClient.contactPanel(conversationId), retry: false, staleTime: 15_000, refetchInterval: 60_000 });
  const contact = query.data?.contact;
  const opportunities = query.data?.opportunities;
  return {
    query,
    queryKey,
    partyId: contact && !contact.restricted ? contact.party?.partyId : undefined,
    opportunity: opportunities && !opportunities.restricted ? opportunities.items.find((item) => item.linked) : undefined,
  };
}
