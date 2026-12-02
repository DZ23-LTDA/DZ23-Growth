import { ImportEntryLink } from "@/features/imports/ImportEntry";
import { PartiesList } from "@/features/parties/PartiesList";
import { usePageTitle } from "@/hooks/usePageTitle";

/**
 * Clientes (F2-G1): a tela passa a usar o domínio novo de pessoas (`/api/parties`, F2-B3) com a
 * ficha 360°. O cadastro antigo em JSON (`workspace_records.contacts`) é copiado com o mesmo id
 * (F2-E3) e deixa de ser lido por esta tela. F2-G7: "Importar planilha" no vazio e "Importar" no
 * cabeçalho levam ao assistente de importação (planilha ou outro ERP) com o destino "clientes".
 */
export function ContactsPage() {
  usePageTitle("Clientes");
  return (
    <PartiesList
      role="customer"
      emptyActions={<ImportEntryLink target="clientes" label="Importar planilha" />}
      headerActions={<ImportEntryLink target="clientes" label="Importar" />}
    />
  );
}

export default ContactsPage;
