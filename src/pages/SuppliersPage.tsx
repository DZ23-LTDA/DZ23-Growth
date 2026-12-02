import { ImportEntryLink } from "@/features/imports/ImportEntry";
import { PartiesList } from "@/features/parties/PartiesList";
import { usePageTitle } from "@/hooks/usePageTitle";

/**
 * F2-G1 — Fornecedores (e transportadoras com papel de fornecedor): domínio novo de pessoas.
 * F2-G7: entradas do assistente de importação com o destino "fornecedores".
 */
export function SuppliersPage() {
  usePageTitle("Fornecedores");
  return (
    <PartiesList
      role="supplier"
      emptyActions={<ImportEntryLink target="fornecedores" label="Importar planilha" />}
      headerActions={<ImportEntryLink target="fornecedores" label="Importar" />}
    />
  );
}

export default SuppliersPage;
