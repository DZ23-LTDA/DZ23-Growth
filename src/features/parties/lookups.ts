import { useQuery } from "@tanstack/react-query";

import type { Client } from "@/types/sofia";

import { listParties, type Party, type PartyRole } from "./api";
import { usePartiesCompanyId } from "./hooks";
import { partiesKeys } from "./keys";

/**
 * F2-I4 — lista de pessoas para seletores e painéis que antes liam o recurso antigo `contacts`
 * (Agenda, Caixa, Notas fiscais, Compras, Atendimento, Saúde do negócio, Sofia, Financeiro).
 *
 * Lê `/api/parties` (B3) em páginas de 100 (o máximo da API), até {@link PARTY_LOOKUP_MAX_PAGES}
 * páginas. O servidor aplica o acesso ("só os seus", CPF mascarado); quem chama ainda passa
 * `enabled` com a permissão da tela para nem pedir quando não pode ver.
 */
export const PARTY_LOOKUP_PAGE_SIZE = 100;
export const PARTY_LOOKUP_MAX_PAGES = 5;

export async function listAllParties(role: PartyRole, maxPages = PARTY_LOOKUP_MAX_PAGES): Promise<Party[]> {
  const items: Party[] = [];
  for (let page = 1; page <= maxPages; page += 1) {
    const result = await listParties({ role, page, pageSize: PARTY_LOOKUP_PAGE_SIZE });
    items.push(...result.items);
    if (result.items.length < PARTY_LOOKUP_PAGE_SIZE || items.length >= result.total) break;
  }
  return items;
}

/**
 * Pessoa do domínio novo no formato `Client` que os painéis antigos já sabem mostrar. Não inventa
 * dado: o que a pessoa não tem fica vazio (sem "Lead" fictício: ativa → "Ativo", inativa → "Inativo").
 */
export function partyToClient(party: Party): Client {
  const address = party.addresses.find((item) => item.kind === "principal") ?? party.addresses[0];
  const city = [address?.city, address?.state].filter(Boolean).join("/");
  return {
    id: party.id,
    name: party.name,
    ...(party.tradeName ? { company: party.tradeName } : {}),
    ...(party.email ? { email: party.email } : {}),
    ...(party.mobile || party.phone ? { phone: party.mobile ?? party.phone } : {}),
    ...(party.document && !party.document.masked ? { document: party.document.value } : {}),
    ...(city ? { city } : {}),
    ...(party.notes ? { notes: party.notes } : {}),
    status: party.active ? "Ativo" : "Inativo",
    tags: party.tags,
    createdAt: party.createdAt,
    ...(address
      ? {
          skillFields: Object.fromEntries(
            Object.entries({
              logradouro: address.street,
              numero: address.number,
              complemento: address.complement,
              bairro: address.district,
              cidade: address.city,
              codigoMunicipio: address.cityIbge,
              uf: address.state,
              cep: address.postalCode,
            }).filter((entry): entry is [string, string] => typeof entry[1] === "string" && entry[1] !== ""),
          ),
        }
      : {}),
  };
}

/** Clientes (ou fornecedores) da empresa como `Client[]`, para seletores e painéis. */
export function usePartyClients(role: PartyRole = "customer", options: { enabled?: boolean } = {}) {
  const companyId = usePartiesCompanyId();
  const enabled = options.enabled ?? true;
  return useQuery({
    queryKey: [...partiesKeys.all(companyId), "lookup", role] as const,
    queryFn: async () => (await listAllParties(role)).map(partyToClient),
    enabled,
    staleTime: 60_000,
    select: (data: Client[]) => (enabled ? data : []),
  });
}
