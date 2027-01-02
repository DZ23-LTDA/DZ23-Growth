import { RECORD_PARAM } from "@/features/search/useRecordFromUrl";

/** R27: o cadastro do cliente, em outra aba, para responder o tipo de comprador sem perder a venda que está na tela. */
export function BuyerRecordLink({ partyId }: { partyId: string }) {
  return (
    <a href={`/dashboard/contatos?${RECORD_PARAM}=${encodeURIComponent(partyId)}`} target="_blank" rel="noreferrer" className="font-medium text-foreground underline underline-offset-2">
      Abrir o cadastro do cliente (nova aba)
    </a>
  );
}
