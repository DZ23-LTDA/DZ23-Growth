import { AccessGate } from "@/features/access/AccessGate";
import { InventoryView } from "@/features/inventory/InventoryView";
import { usePageTitle } from "@/hooks/usePageTitle";

// As duas listas de cartões da tela ANTIGA seguem exportadas só porque `responsive-business-lists.test.tsx` as importa daqui;
// a L1 as apaga junto com o módulo legado (ver `features/inventory/LegacyMobileLists.tsx`).
export { InventoryMovementMobileList, InventoryProductMobileList } from "@/features/inventory/LegacyMobileLists";

/**
 * F5-F2 — Estoque. A tela fica em `src/features/inventory`; aqui só a guarda de acesso (`inventory.view`) e o título da aba do
 * navegador. Rota: `/dashboard/estoque` (já no registro de módulos).
 */
export function InventoryPage() {
  usePageTitle("Estoque");
  return (
    <AccessGate resource="inventory" action="view">
      <InventoryView />
    </AccessGate>
  );
}

export default InventoryPage;
