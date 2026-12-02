import { CatalogList } from "@/features/catalog/CatalogList";
import { ImportEntryLink } from "@/features/imports/ImportEntry";
import { usePageTitle } from "@/hooks/usePageTitle";

/**
 * Catálogo (`/dashboard/produtos`). F2-G2: lê e grava no domínio novo (`/api/catalog`, F2-B4) com
 * produtos simples, com variação, serviços, kits, dados fiscais e reajuste de preço em lote.
 *
 * Saíram desta tela, com destino definido no plano da F2:
 *   - importar CSV de produtos e a nota fiscal recebida gravavam no recurso antigo (`products`) e o
 *     item não apareceria nesta lista — voltam pela importação (G7: "Importar planilha" no vazio e
 *     "Importar" no cabeçalho, que abrem o assistente; serviços se escolhem nele) e pela importação
 *     fiscal que passa a gravar no catálogo (I2);
 *   - estoque e "estoque baixo": ficam na F5 (o catálogo novo não guarda saldo).
 */
export function ProductsPage() {
  usePageTitle("Catálogo");
  return (
    <CatalogList
      emptyActions={<ImportEntryLink target="produtos" label="Importar planilha" />}
      headerActions={<ImportEntryLink target="produtos" label="Importar" />}
    />
  );
}
