import { CatalogList } from "@/features/catalog/CatalogList";
import { ReceivedInvoiceImportButton } from "@/features/catalog/ReceivedInvoiceImport";
import { ImportEntryLink } from "@/features/imports/ImportEntry";
import { usePageTitle } from "@/hooks/usePageTitle";

/**
 * Catálogo (`/dashboard/produtos`). F2-G2: lê e grava no domínio novo (`/api/catalog`, F2-B4) com
 * produtos simples, com variação, serviços, kits, dados fiscais e reajuste de preço em lote.
 *
 * Saíram desta tela, com destino definido no plano da F2:
 *   - importar CSV de produtos gravava no recurso antigo (`products`) — volta pela importação (G7:
 *     "Importar planilha" no vazio e "Importar" no cabeçalho, que abrem o assistente; serviços se
 *     escolhem nele);
 *   - estoque e "estoque baixo": ficam na F5 (o catálogo novo não guarda saldo).
 *
 * F2-I2: "Importar nota fiscal" voltou ao cabeçalho — a importação da NF-e recebida grava no catálogo.
 */
export function ProductsPage() {
  usePageTitle("Catálogo");
  return (
    <CatalogList
      emptyActions={<><ImportEntryLink target="produtos" label="Importar planilha" /><ReceivedInvoiceImportButton /></>}
      headerActions={<><ImportEntryLink target="produtos" label="Importar" /><ReceivedInvoiceImportButton /></>}
    />
  );
}
