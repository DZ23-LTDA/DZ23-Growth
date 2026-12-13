import { useMutation, useQuery } from "@tanstack/react-query";

import { keepWithinCompany } from "@/features/keep-within-company";

import { useRefreshFiscalViews } from "../detail/hooks";
import { useFiscalCompanyId } from "../hooks";

import { createDceDeclaration, issueDce, listDceDeclarations, previewDce, replaceDceDeclaration, type DceDeclarationInput } from "./api";
import { dceKeys } from "./keys";

export function useDceDeclarations(enabled = true) {
  const companyId = useFiscalCompanyId();
  return useQuery({ queryKey: dceKeys.declarations(companyId), queryFn: listDceDeclarations, placeholderData: keepWithinCompany(companyId), enabled, retry: false });
}

/**
 * Prévia da DC-e. É uma leitura (nada é gravado), mas vai por POST: por isso nunca é refeita sozinha — só quando a pessoa pede (`nonce`
 * novo) — e a chave de cache some assim que a tela fecha. Fica fora de `["fiscal", empresa]`: a emissão que termina atualiza as listas,
 * mas nunca refaz a prévia que a pessoa está conferindo (o `previewHash` que ela confirma tem de ser o da prévia que ela viu).
 */
export function useDcePreview(declarationId: string, nonce: number) {
  const companyId = useFiscalCompanyId();
  return useQuery({
    queryKey: dceKeys.preview(companyId, declarationId, nonce),
    queryFn: () => previewDce(declarationId),
    staleTime: Infinity,
    gcTime: 0,
    retry: false,
    refetchOnWindowFocus: false,
    refetchOnReconnect: false,
  });
}

export type SaveDceInput = { id?: undefined; body: DceDeclarationInput } | { id: string; body: DceDeclarationInput };

/** Criar (sem `id`) ou trocar o conteúdo (com `id`): depois, as telas de notas e de declarações são lidas de novo. */
export function useSaveDceDeclaration() {
  const refresh = useRefreshFiscalViews();
  return useMutation({
    mutationFn: (input: SaveDceInput) => (input.id === undefined ? createDceDeclaration(input.body) : replaceDceDeclaration(input.id, input.body)),
    onSettled: refresh,
  });
}

export function useIssueDce() {
  const refresh = useRefreshFiscalViews();
  return useMutation({ mutationFn: issueDce, onSettled: refresh });
}
