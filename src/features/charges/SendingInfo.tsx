import { useActorNames } from "@/features/fiscal/settings/actor-names";
import { cn } from "@/lib/utils";

import type { ChargeSending } from "./api";
import { SENDING_LABEL } from "./format";

const TONE: Record<ChargeSending["state"], string> = {
  enviando: "border-border bg-muted text-foreground",
  enviado: "border-success/40 bg-success/10 text-foreground",
  nao_saiu: "border-danger/40 bg-danger/10 text-foreground",
  incerto: "border-warning/40 bg-warning/10 text-foreground",
};

/** Selo do último envio ao banco. O texto diz a situação; a cor só ajuda. */
export function SendingBadge({ state }: { state: ChargeSending["state"] }) {
  return <span className={cn("inline-flex items-center rounded-md border px-2 py-0.5 text-xs font-medium", TONE[state])}>{SENDING_LABEL[state]}</span>;
}

/** Quem pediu e precisa resolver. Os nomes só são pedidos ao servidor quando há pendência na tela. */
export function ResponsibleLine({ id }: { id: string }) {
  const { nameOf } = useActorNames();
  const name = id.startsWith("sistema") ? "rotina automática" : nameOf(id);
  return <span className="block text-xs text-muted-foreground">Responsável: {name ?? "quem fez o pedido"}</span>;
}
