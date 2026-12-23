import { useCompanyZone } from "@/contexts/company-zone";
import type { InstantZone } from "@/lib/instante";

/** Documento fiscal como o servidor devolve: o fuso do estabelecimento dele vem junto. */
type WithZone = { timeZone?: string | null } | null | undefined;

/**
 * FUSO-3: a hora de um documento fiscal é a do ESTABELECIMENTO dele (o emitente na nota da empresa, o destinatário na recebida), a mesma
 * que o servidor usa no fato gerador, no prazo e na competência. Só é diferente da empresa quando a filial fica em outro fuso.
 *
 * FIX-F6-FINAL (R-F6-45, ponto 4): o fuso vem na própria nota. Antes a tela procurava na lista de estabelecimentos, que é de quem vê as
 * configurações fiscais; sem essa permissão a hora saía no fuso da empresa. Nota sem fuso (enquanto carrega) usa o da empresa.
 */
export function useEstablishmentZones(): (document: WithZone) => InstantZone {
  const companyZone = useCompanyZone();
  return (document) => document?.timeZone ?? companyZone;
}

export function useEstablishmentZone(document: WithZone): InstantZone {
  return useEstablishmentZones()(document);
}
