import { useMutation, useQueryClient } from "@tanstack/react-query";
import { ExternalLink, User } from "lucide-react";
import { Link } from "react-router";
import { toast } from "sonner";

import { Button } from "@/components/ui/button";
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from "@/components/ui/select";
import { RECORD_PARAM } from "@/features/search/useRecordFromUrl";
import { ApiError } from "@/lib/api";
import { InboxApiClient, type InboxContact, type InboxContactPanel, type InboxContactStatus } from "@/services/inbox-api-client";
import type { useConversationContact } from "@/components/inbox/useConversationContact";
import type { Client } from "@/types/sofia";

const STATUS_TEXT: Record<InboxContactStatus, string> = {
  automatico: "Ligado sozinho, porque o telefone é o mesmo do cadastro.",
  confirmado: "Cadastro confirmado por uma pessoa da equipe.",
  sugerido: "Achamos um cadastro parecido. Confirme se é ele.",
  ambiguo: "Mais de um cadastro tem este telefone. Confirme qual é.",
  recusado: "Contato sem cadastro por decisão da equipe.",
  sem_vinculo: "Nenhum cadastro tem este telefone. Escolha um na lista.",
};
const PARTY_STATE_TEXT = { ativo: null, arquivado: "Este cadastro está arquivado.", anonimizado: "Os dados deste cadastro foram apagados.", excluido: "Este cadastro foi excluído." } as const;

type Change = { action: "confirm" | "link"; partyId: string } | { action: "refuse" };

export function ConversationContactSection({ conversationId, clients, state }: { conversationId: string; clients: Client[]; state: ReturnType<typeof useConversationContact> }) {
  const { query, queryKey } = state;
  const queryClient = useQueryClient();
  const change = useMutation({
    mutationFn: (input: Change): Promise<InboxContact> => (input.action === "refuse" ? InboxApiClient.refuseContact(conversationId) : InboxApiClient.setContact(conversationId, input.action, input.partyId)),
    onSuccess: (contact) => queryClient.setQueryData<InboxContactPanel>(queryKey, (current) => ({ canEditContact: current?.canEditContact ?? true, contact })),
    onError: (error) => {
      toast.error(ApiError.from(error).message || "Não foi possível salvar o contato da conversa.");
      void queryClient.invalidateQueries({ queryKey });
    },
  });

  return (
    <section aria-busy={query.isPending || change.isPending}>
      <p className="mb-1 flex items-center gap-1.5 text-xs font-medium text-muted-foreground">
        <User className="h-3.5 w-3.5" aria-hidden="true" /> Contato vinculado
      </p>
      {query.data ? (
        <ContactBody panel={query.data} clients={clients} saving={change.isPending} onChange={(input) => change.mutate(input)} />
      ) : query.isError ? (
        <div role="alert" className="space-y-2 text-xs">
          <p>Não foi possível carregar o contato desta conversa.</p>
          <Button size="sm" variant="outline" onClick={() => void query.refetch()}>Tentar de novo</Button>
        </div>
      ) : (
        <p role="status" className="text-xs text-muted-foreground">Carregando o contato…</p>
      )}
    </section>
  );
}

function ContactBody({ panel, clients, saving, onChange }: { panel: InboxContactPanel; clients: Client[]; saving: boolean; onChange: (input: Change) => void }) {
  const { contact, canEditContact } = panel;
  if (!contact) return <p className="text-xs text-muted-foreground">Esta conversa ainda não tem um contato identificado.</p>;
  if (contact.restricted) return <p className="text-xs text-muted-foreground">Você não tem acesso ao cadastro deste contato.</p>;

  const { party, suggestions } = contact;
  const known = party ? clients.find((client) => client.id === party.partyId) : undefined;
  const name = party?.name ?? known?.name ?? "Cadastro sem nome";
  const stateText = party ? PARTY_STATE_TEXT[party.state] : null;
  return (
    <div className="space-y-2">
      <Select
        disabled={saving || !canEditContact}
        value={party?.partyId ?? "none"}
        onValueChange={(value) => onChange(value === "none" ? { action: "refuse" } : { action: "link", partyId: value })}
      >
        <SelectTrigger className="h-8 text-xs" aria-label="Contato vinculado"><SelectValue placeholder="Vincular contato" /></SelectTrigger>
        <SelectContent>
          <SelectItem value="none">— Não vinculado —</SelectItem>
          {/* O cadastro ligado pode ser um fornecedor ou estar fora da lista carregada. */}
          {party && !known ? <SelectItem value={party.partyId}>{name}</SelectItem> : null}
          {clients.map((client) => <SelectItem key={client.id} value={client.id}>{client.name}</SelectItem>)}
        </SelectContent>
      </Select>
      <p className="text-xs text-muted-foreground">{STATUS_TEXT[contact.status]}</p>
      {party ? (
        <div className="rounded-md border border-border p-2 text-xs">
          <p className="break-words font-medium">{name}</p>
          {known ? <p className="break-words text-muted-foreground">{known.email ?? "—"}</p> : null}
          {known ? <p className="text-muted-foreground">{known.phone ?? "—"}</p> : null}
          {stateText ? <p className="text-muted-foreground">{stateText}</p> : null}
          <Link to={`/dashboard/contatos?${new URLSearchParams({ [RECORD_PARAM]: party.partyId }).toString()}`} className="mt-1 inline-flex items-center gap-1 text-primary hover:underline">
            Abrir ficha do cliente <ExternalLink className="h-3 w-3" aria-hidden="true" />
          </Link>
        </div>
      ) : null}
      {!party && suggestions.length > 0 ? (
        <div className="space-y-2 rounded-md border border-border p-2 text-xs">
          <ul className="space-y-2">
            {suggestions.map((item) => (
              <li key={item.partyId} className="flex flex-wrap items-center justify-between gap-2">
                <span className="min-w-0 break-words">{item.name}{item.documentMasked ? ` · ${item.documentMasked}` : ""}</span>
                {canEditContact ? (
                  <Button size="sm" variant="outline" className="h-7 px-2 text-xs" disabled={saving} aria-label={`Confirmar ${item.name}`} onClick={() => onChange({ action: "confirm", partyId: item.partyId })}>Confirmar</Button>
                ) : null}
              </li>
            ))}
          </ul>
          {canEditContact ? <Button size="sm" variant="ghost" className="h-7 px-2 text-xs" disabled={saving} onClick={() => onChange({ action: "refuse" })}>Não é nenhum destes</Button> : null}
        </div>
      ) : null}
    </div>
  );
}
