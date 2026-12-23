/**
 * PONTOS-W2 (item 6): o que o servidor manda em código, em palavras simples.
 * Código que a tela não conhece ganha um texto neutro: nunca aparece cru.
 */
export const labelFrom = (labels: Readonly<Record<string, string>>, fallback: string) => (code: string): string =>
  Object.hasOwn(labels, code) ? labels[code]! : fallback;

export const intentLabel = labelFrom({
  support: "Ajuda ou problema",
  sales: "Compra ou orçamento",
  finance: "Pagamento",
  fiscal: "Nota fiscal",
  operations: "Pedido ou entrega",
  human_handoff: "Quer falar com uma pessoa",
  unknown: "Assunto não identificado",
}, "Assunto não identificado");

export const urgencyLabel = labelFrom({ low: "Sem pressa", normal: "Urgência normal", high: "Urgente", critical: "Muito urgente" }, "Urgência não identificada");

export const sentimentLabel = labelFrom({ negative: "Cliente insatisfeito", neutral: "Tom neutro", positive: "Cliente satisfeito" }, "Tom não identificado");

export const availabilityLabel = labelFrom({ online: "disponível", busy: "ocupado", offline: "ausente" }, "situação não informada");

export const auditActionLabel = labelFrom({
  "business_hours.replaced": "Horário de atendimento alterado",
  "channel.message.dispatched": "Mensagem enviada ao canal",
  "channel.message.failed": "Mensagem não enviada",
  "channel.message.ingested": "Mensagem recebida",
  "contact.identity_review": "Contato em conferência",
  "contact.merged": "Contatos unidos",
  "contact.party_confirmed": "Contato ligado ao cadastro",
  "contact.party_matched": "Contato ligado sozinho pelo telefone",
  "contact.party_refused": "Contato deixado sem cadastro",
  "contact.party_unlinked": "Contato desligado do cadastro",
  "contact.phone_released": "Telefone liberado",
  "conversation.created": "Conversa criada",
  "conversation.link_created": "Registro ligado à conversa",
  "conversation.link_removed": "Registro desligado da conversa",
  "conversation.reopened": "Conversa reaberta",
  "conversation.updated": "Conversa alterada",
  "holiday.created": "Feriado criado",
  "holiday.deleted": "Feriado removido",
  "holiday.updated": "Feriado alterado",
  "label.created": "Etiqueta criada",
  "label.deleted": "Etiqueta removida",
  "label.updated": "Etiqueta alterada",
  "macro.created": "Resposta rápida criada",
  "macro.deleted": "Resposta rápida removida",
  "macro.updated": "Resposta rápida alterada",
  "member.deleted": "Pessoa tirada da equipe",
  "member.saved": "Pessoa da equipe salva",
  "message.created": "Mensagem escrita",
  "message.resent": "Mensagem reenviada",
  "note.created": "Nota interna escrita",
  "quality.survey_submitted": "Avaliação do cliente recebida",
  "queue.created": "Fila criada",
  "queue.deactivated": "Fila desativada",
  "queue.response_time_changed": "Prazo de resposta alterado",
  "queue.updated": "Fila alterada",
  "sofia.intelligence_decision": "Sugestão da Sofia",
  "team.created": "Equipe criada",
  "team.deactivated": "Equipe desativada",
  "team.updated": "Equipe alterada",
}, "Outra alteração");

const channelLabel = labelFrom({ meta_whatsapp: "WhatsApp oficial", evolution: "WhatsApp por QR Code" }, "Outro canal");

/** As etiquetas `provider:` e `wa:` são do sistema; as outras foram escritas pela equipe. */
export function tagLabel(tag: string): string {
  if (tag.startsWith("provider:")) return channelLabel(tag.slice("provider:".length));
  if (/^wa:\d+$/u.test(tag)) return `Telefone +${tag.slice(3)}`;
  return `#${tag}`;
}

/** Identificador: sem espaço e com número ou separador. E-mail e nome aparecem como estão. */
const looksLikeId = (value: string) => !/[\s@]/u.test(value) && /[\d\-_:|]/u.test(value);

/** O servidor guarda quem fez por identificador; a pessoa vê o nome, "Você" ou "Pessoa da equipe". */
export function personLabel(
  value: string | null | undefined,
  { people = [], currentUserId, empty = "Não atribuído" }: { people?: ReadonlyArray<{ id: string; name: string }>; currentUserId?: string | null; empty?: string } = {},
): string {
  if (!value) return empty;
  if (value === currentUserId) return "Você";
  if (value === "system") return "Sistema";
  // FIX-F7-W2B: versão antiga gravava a palavra "Você" no servidor; não dá para saber quem era.
  if (value === "Você") return "Pessoa da equipe";
  return people.find((person) => person.id === value)?.name ?? (looksLikeId(value) ? "Pessoa da equipe" : value);
}
