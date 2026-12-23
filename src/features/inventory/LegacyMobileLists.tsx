/**
 * Listas de cartões da tela ANTIGA de estoque (saldo e movimento do módulo legado). A tela nova (F5-F2) não as usa; ficam
 * aqui, sem mudança, só porque `src/pages/responsive-business-lists.test.tsx` ainda as importa de `InventoryPage`.
 * A L1 (varredura do legado) apaga este arquivo junto com o teste e o `inventory.service`.
 */
import { ArrowDownLeft, ArrowUpRight, History, Settings2 } from "lucide-react";

import { useCompanyZone } from "@/contexts/company-zone";
import { formatInstant } from "@/lib/instante";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import type { InventoryMeta, InventoryMovement, MovementType } from "@/services/inventory.service";

import { legacyMovementQuantity } from "./format";
import type { Product } from "@/types/sofia";

const brl = (v: number) =>
  new Intl.NumberFormat("pt-BR", { style: "currency", currency: "BRL" }).format(v);

export function InventoryProductMobileList({ products, meta, lowStockIds, metaBlocked, onMove, onHistory, onSettings }: {
  products: Product[];
  meta: Record<string, InventoryMeta>;
  lowStockIds: Set<string>;
  metaBlocked: boolean;
  onMove: (productId: string, type: MovementType) => void;
  onHistory: (productId: string) => void;
  onSettings: (productId: string) => void;
}) {
  return (
    <div className="space-y-3 md:hidden" data-testid="inventory-products-mobile-list">
      {products.map((product) => {
        const productMeta = meta[product.id];
        const cost = productMeta?.cost ?? 0;
        const margin = cost > 0 && product.price > 0 ? `${(((product.price - cost) / product.price) * 100).toFixed(0)}%` : "—";
        const low = lowStockIds.has(product.id);
        return (
          <article key={product.id} className="rounded-lg border bg-card p-4">
            <div className="flex items-start justify-between gap-3">
              <div><p className="font-medium">{product.name}</p><p className="text-xs text-muted-foreground">{product.sku} · {product.category}</p></div>
              <Badge variant={low ? "destructive" : "outline"}>{product.stock} em estoque</Badge>
            </div>
            <dl className="mt-3 grid grid-cols-2 gap-3 text-sm">
              <div><dt className="text-muted-foreground">Mínimo</dt><dd>{productMeta?.minStock ?? 0}</dd></div>
              <div><dt className="text-muted-foreground">Custo</dt><dd>{brl(cost)}</dd></div>
              <div><dt className="text-muted-foreground">Preço</dt><dd>{brl(product.price)}</dd></div>
              <div><dt className="text-muted-foreground">Margem</dt><dd>{margin}</dd></div>
            </dl>
            <div className="mt-4 grid grid-cols-2 gap-2">
              <Button size="sm" variant="outline" onClick={() => onMove(product.id, "entrada")}><ArrowDownLeft className="mr-1 h-4 w-4" />Entrada</Button>
              <Button size="sm" variant="outline" onClick={() => onMove(product.id, "saida")}><ArrowUpRight className="mr-1 h-4 w-4" />Saída</Button>
              <Button size="sm" variant="outline" onClick={() => onHistory(product.id)}><History className="mr-1 h-4 w-4" />Histórico</Button>
              <Button size="sm" variant="outline" disabled={metaBlocked} onClick={() => onSettings(product.id)}><Settings2 className="mr-1 h-4 w-4" />Configurar</Button>
            </div>
          </article>
        );
      })}
    </div>
  );
}

export function InventoryMovementMobileList({ movements, productName }: {
  movements: InventoryMovement[];
  productName: (productId: string) => string;
}) {
  const companyZone = useCompanyZone();
  return (
    <div className="space-y-3 md:hidden" data-testid="inventory-movements-mobile-list">
      {movements.slice(0, 50).map((movement) => (
        <article key={movement.id} className="rounded-lg border bg-card p-4">
          <div className="flex items-start justify-between gap-3">
            <div><p className="font-medium">{productName(movement.productId)}</p><p className="text-xs text-muted-foreground">{formatInstant(movement.createdAt, companyZone, "completo")}</p></div>
            <Badge variant="outline">{movement.type}</Badge>
          </div>
          <p className="mt-3 text-sm"><span className="text-muted-foreground">Quantidade:</span> <strong>{legacyMovementQuantity(movement) ?? "—"}</strong></p>
          {movement.reason && <p className="mt-1 text-sm text-muted-foreground">{movement.reason}</p>}
        </article>
      ))}
    </div>
  );
}
