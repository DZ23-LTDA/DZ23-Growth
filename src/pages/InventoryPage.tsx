import { useMemo, useState } from "react";
import { toast } from "sonner";
import {
  AlertTriangle,
  ArrowDownLeft,
  ArrowUpRight,
  Boxes,
  History,
  Package,
  Search,
  Settings2,
  TrendingUp,
} from "lucide-react";
import { Card, CardContent, CardHeader, CardTitle } from "@/components/ui/card";
import { Button } from "@/components/ui/button";
import { Badge } from "@/components/ui/badge";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { Textarea } from "@/components/ui/textarea";
import { Skeleton } from "@/components/ui/skeleton";
import { Alert, AlertDescription, AlertTitle } from "@/components/ui/alert";
import { EmptyState } from "@/components/common/EmptyState";
import { PageHeader } from "@/components/ds/PageHeader";
import { ScreenBody } from "@/components/ds/ScreenBody";
import {
  Dialog,
  DialogContent,
  DialogHeader,
  DialogTitle,
  DialogFooter,
} from "@/components/ui/dialog";
import { Sheet, SheetContent, SheetHeader, SheetTitle } from "@/components/ui/sheet";
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from "@/components/ui/select";
import {
  Table,
  TableBody,
  TableCell,
  TableHead,
  TableHeader,
  TableRow,
} from "@/components/ui/table";
import { useCatalogProducts } from "@/features/catalog/lookups";
import {
  useInventoryMovements,
  useInventoryMeta,
  useLowStock,
  useEntry,
  useOutput,
  useAdjust,
  useSetProductMeta,
} from "@/services/hooks/useInventory";
import {
  INVENTORY_META_MOVED_MESSAGE,
  STOCKED_CATALOG_TYPES,
  stockBalancesFromMovements,
  type InventoryMeta,
  type InventoryMovement,
  type MovementType,
} from "@/services/inventory.service";
import { usePageTitle } from "@/hooks/usePageTitle";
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
  return (
    <div className="space-y-3 md:hidden" data-testid="inventory-movements-mobile-list">
      {movements.slice(0, 50).map((movement) => (
        <article key={movement.id} className="rounded-lg border bg-card p-4">
          <div className="flex items-start justify-between gap-3">
            <div><p className="font-medium">{productName(movement.productId)}</p><p className="text-xs text-muted-foreground">{new Date(movement.createdAt).toLocaleString("pt-BR")}</p></div>
            <Badge variant="outline">{movement.type}</Badge>
          </div>
          <p className="mt-3 text-sm"><span className="text-muted-foreground">Quantidade:</span> <strong>{movement.quantity}</strong></p>
          {movement.reason && <p className="mt-1 text-sm text-muted-foreground">{movement.reason}</p>}
        </article>
      ))}
    </div>
  );
}

export function InventoryPage() {
  usePageTitle("Estoque");
  // F2-I4: os itens vêm do catálogo novo (produtos e kits) e o saldo é o da movimentação mais
  // recente de cada um (`resultingStock`). O recurso antigo `products` responde 410 depois da I3.
  const productsQuery = useCatalogProducts({ type: [...STOCKED_CATALOG_TYPES] });
  const { data: movements = [], isLoading: loadingMovs } = useInventoryMovements();
  const balances = useMemo(() => stockBalancesFromMovements(movements), [movements]);
  const products = useMemo(
    () => (productsQuery.data ?? []).map((product) => ({ ...product, stock: balances[product.id] ?? 0 })),
    [productsQuery.data, balances],
  );
  const loadingProducts = productsQuery.isLoading;
  const lowStockQuery = useLowStock();
  const metaQuery = useInventoryMeta();
  const lowStockData = useMemo(() => lowStockQuery.data ?? [], [lowStockQuery.data]);
  const meta = useMemo(() => metaQuery.data ?? {}, [metaQuery.data]);
  // F2-I4: estoque mínimo e fornecedor não estão no catálogo (voltam com o estoque novo, F5); a
  // configuração fica travada com o motivo na tela, em vez de um formulário que não grava.
  const inventoryMetaBlocked = true;
  const inventoryMetaError = metaQuery.isError || lowStockQuery.isError;
  const entryM = useEntry();
  const outputM = useOutput();
  const adjustM = useAdjust();
  const setMetaM = useSetProductMeta();

  const [search, setSearch] = useState("");
  const [category, setCategory] = useState("all");
  const [status, setStatus] = useState<"all" | "low" | "ok">("all");
  const [open, setOpen] = useState<null | { productId: string; type: MovementType }>(null);
  const [metaOpen, setMetaOpen] = useState<null | string>(null);
  const [timelineProduct, setTimelineProduct] = useState<null | string>(null);
  const [form, setForm] = useState({ quantity: 1, reason: "" });

  const categories = useMemo(
    () => Array.from(new Set(products.map((p) => p.category))).sort(),
    [products],
  );

  const lowStockIds = useMemo(
    () => new Set(lowStockData.map((r) => r.product.id)),
    [lowStockData],
  );

  const filtered = useMemo(() => {
    const q = search.trim().toLowerCase();
    return products.filter((p) => {
      const matchesQ = !q || p.name.toLowerCase().includes(q) || p.sku.toLowerCase().includes(q);
      const matchesC = category === "all" || p.category === category;
      const isLow = lowStockIds.has(p.id);
      const matchesS = status === "all" || (status === "low" ? isLow : !isLow);
      return matchesQ && matchesC && matchesS;
    });
  }, [products, search, category, status, lowStockIds]);

  const todayStart = useMemo(() => {
    const d = new Date();
    d.setHours(0, 0, 0, 0);
    return d.getTime();
  }, []);

  const kpis = useMemo(() => {
    const inventoryValue = products.reduce(
      (acc, p) => acc + (p.stock ?? 0) * (meta[p.id]?.cost ?? 0),
      0,
    );
    const movementsToday = movements.filter(
      (m) => new Date(m.createdAt).getTime() >= todayStart,
    ).length;
    return {
      skus: products.length,
      lowCount: lowStockIds.size,
      movementsToday,
      inventoryValue,
    };
  }, [products, meta, movements, lowStockIds, todayStart]);

  const timelineData = useMemo(() => {
    if (!timelineProduct) return [];
    return movements.filter((m) => m.productId === timelineProduct);
  }, [movements, timelineProduct]);

  const submit = () => {
    if (!open) return;
    const qty = Number(form.quantity);
    if (!qty || qty <= 0) {
      toast.error("Quantidade inválida");
      return;
    }
    const reason = form.reason.trim();
    const payload = { productId: open.productId, quantity: qty, reason: reason || undefined };
    const onSuccess = () => {
      toast.success(`Movimentação registrada: ${open.type}`);
      setOpen(null);
      setForm({ quantity: 1, reason: "" });
    };
    if (open.type === "entrada") entryM.mutate(payload, { onSuccess });
    else if (open.type === "saida") outputM.mutate(payload, { onSuccess });
    else adjustM.mutate(payload, { onSuccess });
  };

  return (
    <div className="space-y-6">
      <PageHeader title="Estoque" description="Controle entradas, saídas e ajustes do seu catálogo." />

      {/* F1-B7: o estoque é dos produtos do catálogo — sem produto, não há o que movimentar. */}
      <ScreenBody
        query={productsQuery}
        loadingTitle="Carregando o estoque…"
        isEmpty={(data) => Array.isArray(data) && data.length === 0}
        empty={{
          title: "Nenhum produto no estoque",
          description: "O estoque é dos produtos do catálogo. Cadastre o primeiro produto para controlar entradas e saídas.",
          action: { label: "Ir para Produtos", to: "/dashboard/produtos" },
        }}
      >
      <Alert>
        <Settings2 className="h-4 w-4" />
        <AlertTitle>Configuração do estoque</AlertTitle>
        <AlertDescription>{INVENTORY_META_MOVED_MESSAGE}</AlertDescription>
      </Alert>
      {inventoryMetaError && (
        <Alert className="border-amber-200 bg-amber-50 text-amber-900">
          <AlertTriangle className="h-4 w-4" />
          <AlertTitle>Não foi possível carregar as configurações de estoque</AlertTitle>
          <AlertDescription>
            Tente atualizar a página antes de alterar estoque mínimo, custo ou fornecedor. Entradas, saídas e ajustes
            continuam disponíveis.
          </AlertDescription>
        </Alert>
      )}

      <div className="grid grid-cols-2 gap-4 md:grid-cols-4">
        <KpiCard icon={Package} label="SKUs cadastrados" value={String(kpis.skus)} />
        <KpiCard
          icon={AlertTriangle}
          label="Estoque baixo"
          value={String(kpis.lowCount)}
          tone={kpis.lowCount > 0 ? "warn" : "default"}
        />
        <KpiCard
          icon={History}
          label="Movimentações hoje"
          value={String(kpis.movementsToday)}
        />
        <KpiCard
          icon={TrendingUp}
          label="Valor em estoque (custo)"
          value={brl(kpis.inventoryValue)}
        />
      </div>

      {kpis.lowCount > 0 && (
        <Card className="border-amber-300 bg-amber-50">
          <CardContent className="flex items-center justify-between gap-3 py-4">
            <div className="flex items-center gap-3">
              <AlertTriangle className="h-5 w-5 text-amber-600" />
              <div className="text-sm">
                <p className="font-medium text-amber-900">Estoque baixo</p>
                <p className="text-amber-700">
                  {kpis.lowCount} produto(s) atingiram o estoque mínimo.
                </p>
              </div>
            </div>
            <Button size="sm" variant="outline" onClick={() => setStatus("low")}>
              Ver produtos
            </Button>
          </CardContent>
        </Card>
      )}

      <Card>
        <CardHeader className="flex-row items-center justify-between gap-3 space-y-0">
          <CardTitle className="text-base">Produtos</CardTitle>
          <div className="flex flex-wrap items-center gap-2">
            <div className="relative">
              <Search className="pointer-events-none absolute left-2.5 top-1/2 h-4 w-4 -translate-y-1/2 text-muted-foreground" />
              <Input
                className="h-9 w-56 pl-8"
                placeholder="Buscar por nome ou SKU"
                value={search}
                onChange={(e) => setSearch(e.target.value)}
              />
            </div>
            <Select value={category} onValueChange={setCategory}>
              <SelectTrigger className="h-9 w-40" aria-label="Filtrar por categoria">
                <SelectValue placeholder="Categoria" />
              </SelectTrigger>
              <SelectContent>
                <SelectItem value="all">Todas categorias</SelectItem>
                {categories.map((c) => (
                  <SelectItem key={c} value={c}>
                    {c}
                  </SelectItem>
                ))}
              </SelectContent>
            </Select>
            <Select value={status} onValueChange={(v) => setStatus(v as typeof status)}>
              <SelectTrigger className="h-9 w-40" aria-label="Filtrar por situação do estoque">
                <SelectValue />
              </SelectTrigger>
              <SelectContent>
                <SelectItem value="all">Todos</SelectItem>
                <SelectItem value="low">Estoque baixo</SelectItem>
                <SelectItem value="ok">Estoque OK</SelectItem>
              </SelectContent>
            </Select>
          </div>
        </CardHeader>
        <CardContent>
          {loadingProducts ? (
            <div className="space-y-2">
              {Array.from({ length: 5 }).map((_, i) => (
                <Skeleton key={i} className="h-10 w-full" />
              ))}
            </div>
          ) : filtered.length === 0 ? (
            <EmptyState
              icon={Boxes}
              title="Nenhum produto encontrado"
              description="Ajuste os filtros ou cadastre novos produtos em Produtos."
            />
          ) : (
            <><div className="hidden md:block" data-testid="inventory-products-desktop-table"><Table>
              <TableHeader>
                <TableRow>
                  <TableHead>Produto</TableHead>
                  <TableHead>SKU</TableHead>
                  <TableHead>Categoria</TableHead>
                  <TableHead className="text-right">Estoque</TableHead>
                  <TableHead className="text-right">Mínimo</TableHead>
                  <TableHead className="text-right">Custo</TableHead>
                  <TableHead className="text-right">Preço</TableHead>
                  <TableHead className="text-right">Margem</TableHead>
                  <TableHead className="text-right">Ações</TableHead>
                </TableRow>
              </TableHeader>
              <TableBody>
                {filtered.map((p) => {
                  const m = meta[p.id];
                  const cost = m?.cost ?? 0;
                  const margin =
                    cost > 0 && p.price > 0
                      ? (((p.price - cost) / p.price) * 100).toFixed(0)
                      : "—";
                  const low = lowStockIds.has(p.id);
                  return (
                    <TableRow key={p.id}>
                      <TableCell className="font-medium">{p.name}</TableCell>
                      <TableCell className="text-muted-foreground">{p.sku}</TableCell>
                      <TableCell className="text-muted-foreground">{p.category}</TableCell>
                      <TableCell className="text-right">
                        <span className={low ? "font-semibold text-amber-700" : ""}>
                          {p.stock}
                        </span>
                      </TableCell>
                      <TableCell className="text-right text-muted-foreground">
                        {m?.minStock ?? 0}
                      </TableCell>
                      <TableCell className="text-right text-muted-foreground">
                        {brl(cost)}
                      </TableCell>
                      <TableCell className="text-right">{brl(p.price)}</TableCell>
                      <TableCell className="text-right text-muted-foreground">
                        {margin === "—" ? "—" : `${margin}%`}
                      </TableCell>
                      <TableCell className="text-right">
                        <div className="flex justify-end gap-1">
                          <Button
                            size="sm"
                            variant="ghost"
                            aria-label="Entrada" title="Entrada"
                            onClick={() => setOpen({ productId: p.id, type: "entrada" })}
                          >
                            <ArrowDownLeft className="h-4 w-4" />
                          </Button>
                          <Button
                            size="sm"
                            variant="ghost"
                            aria-label="Saída" title="Saída"
                            onClick={() => setOpen({ productId: p.id, type: "saida" })}
                          >
                            <ArrowUpRight className="h-4 w-4" />
                          </Button>
                          <Button
                            size="sm"
                            variant="ghost"
                            aria-label="Movimentações" title="Movimentações"
                            onClick={() => setTimelineProduct(p.id)}
                          >
                            <History className="h-4 w-4" />
                          </Button>
                          <Button
                            size="sm"
                            variant="ghost"
                            disabled={inventoryMetaBlocked}
                            aria-label="Configurações" title="Configurações"
                            onClick={() => setMetaOpen(p.id)}
                          >
                            <Settings2 className="h-4 w-4" />
                          </Button>
                        </div>
                      </TableCell>
                    </TableRow>
                  );
                })}
              </TableBody>
            </Table></div><InventoryProductMobileList products={filtered} meta={meta} lowStockIds={lowStockIds} metaBlocked={inventoryMetaBlocked} onMove={(productId, type) => setOpen({ productId, type })} onHistory={setTimelineProduct} onSettings={setMetaOpen} /></>
          )}
        </CardContent>
      </Card>

      <Card>
        <CardHeader>
          <CardTitle className="text-base">Histórico de movimentações</CardTitle>
        </CardHeader>
        <CardContent>
          {loadingMovs ? (
            <div className="space-y-2">
              {Array.from({ length: 4 }).map((_, i) => (
                <Skeleton key={i} className="h-8 w-full" />
              ))}
            </div>
          ) : movements.length === 0 ? (
            <EmptyState
              icon={History}
              title="Nenhuma movimentação ainda"
              description="Registre entradas, saídas ou ajustes para acompanhar o giro."
            />
          ) : (
            <><div className="hidden md:block" data-testid="inventory-movements-desktop-table"><Table>
              <TableHeader>
                <TableRow>
                  <TableHead>Data</TableHead>
                  <TableHead>Produto</TableHead>
                  <TableHead>Tipo</TableHead>
                  <TableHead className="text-right">Qtd</TableHead>
                  <TableHead>Motivo</TableHead>
                </TableRow>
              </TableHeader>
              <TableBody>
                {movements.slice(0, 50).map((m) => {
                  const p = products.find((x) => x.id === m.productId);
                  return (
                    <TableRow key={m.id}>
                      <TableCell className="text-muted-foreground text-sm">
                        {new Date(m.createdAt).toLocaleString("pt-BR")}
                      </TableCell>
                      <TableCell>{p?.name ?? "—"}</TableCell>
                      <TableCell>
                        <Badge variant="outline">{m.type}</Badge>
                      </TableCell>
                      <TableCell className="text-right">{m.quantity}</TableCell>
                      <TableCell className="text-muted-foreground">
                        {m.reason || "—"}
                      </TableCell>
                    </TableRow>
                  );
                })}
              </TableBody>
            </Table></div><InventoryMovementMobileList movements={movements} productName={(productId) => products.find((product) => product.id === productId)?.name ?? "—"} /></>
          )}
        </CardContent>
      </Card>
      </ScreenBody>

      <Dialog open={!!open} onOpenChange={(o) => !o && setOpen(null)}>
        <DialogContent>
          <DialogHeader>
            <DialogTitle>
              {open?.type === "entrada" && "Entrada de estoque"}
              {open?.type === "saida" && "Saída de estoque"}
              {open?.type === "ajuste" && "Ajuste de estoque"}
            </DialogTitle>
          </DialogHeader>
          <div className="space-y-3">
            <div>
              <Label>Tipo</Label>
              <Select
                value={open?.type}
                onValueChange={(v) => open && setOpen({ ...open, type: v as MovementType })}
              >
                <SelectTrigger>
                  <SelectValue />
                </SelectTrigger>
                <SelectContent>
                  <SelectItem value="entrada">Entrada</SelectItem>
                  <SelectItem value="saida">Saída</SelectItem>
                  <SelectItem value="ajuste">Ajuste (define o estoque)</SelectItem>
                </SelectContent>
              </Select>
            </div>
            <div>
              <Label htmlFor="inventorypage-campo-1">Quantidade</Label>
              <Input id="inventorypage-campo-1"
                type="number"
                min={1}
                value={form.quantity}
                onChange={(e) => setForm({ ...form, quantity: Number(e.target.value) })}
              />
            </div>
            <div>
              <Label htmlFor="inventorypage-campo-2">Motivo (opcional)</Label>
              <Textarea id="inventorypage-campo-2"
                value={form.reason}
                onChange={(e) => setForm({ ...form, reason: e.target.value })}
              />
            </div>
          </div>
          <DialogFooter>
            <Button variant="ghost" onClick={() => setOpen(null)}>
              Cancelar
            </Button>
            <Button onClick={submit}>Registrar</Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>

      <Dialog open={!!metaOpen} onOpenChange={(o) => !o && setMetaOpen(null)}>
        <DialogContent>
          <DialogHeader>
            <DialogTitle>Configurações do produto</DialogTitle>
          </DialogHeader>
          {metaOpen && (
            <MetaForm
              productId={metaOpen}
              initial={meta[metaOpen] ?? { minStock: 0, cost: 0 }}
              onSave={(patch) => {
                setMetaM.mutate({ productId: metaOpen, patch }, {
                  onError: () => toast.error("Não foi possível salvar as configurações do produto."),
                  onSuccess: () => toast.success("Configuração salva"),
                });
                setMetaOpen(null);
              }}
            />
          )}
        </DialogContent>
      </Dialog>

      <Sheet open={!!timelineProduct} onOpenChange={(o) => !o && setTimelineProduct(null)}>
        <SheetContent className="w-full sm:max-w-lg">
          <SheetHeader>
            <SheetTitle>
              Movimentações — {products.find((p) => p.id === timelineProduct)?.name ?? "Produto"}
            </SheetTitle>
          </SheetHeader>
          <div className="mt-4 space-y-2">
            {timelineData.length === 0 ? (
              <EmptyState
                icon={History}
                title="Sem movimentações"
                description="Este produto ainda não teve entradas, saídas ou ajustes."
              />
            ) : (
              timelineData.map((m) => (
                <div
                  key={m.id}
                  className="flex items-start justify-between rounded-md border border-border bg-card p-3"
                >
                  <div>
                    <div className="flex items-center gap-2">
                      <Badge variant="outline">{m.type}</Badge>
                      <span className="text-sm font-medium">Qtd: {m.quantity}</span>
                    </div>
                    {m.reason && (
                      <p className="mt-1 text-xs text-muted-foreground">{m.reason}</p>
                    )}
                    {m.reference && (
                      <p className="mt-0.5 text-[10px] text-muted-foreground">
                        ref: {m.reference}
                      </p>
                    )}
                  </div>
                  <span className="text-xs text-muted-foreground">
                    {new Date(m.createdAt).toLocaleString("pt-BR")}
                  </span>
                </div>
              ))
            )}
          </div>
        </SheetContent>
      </Sheet>
    </div>
  );
}

function KpiCard({
  icon: Icon,
  label,
  value,
  tone = "default",
}: {
  icon: typeof Package;
  label: string;
  value: string;
  tone?: "default" | "warn";
}) {
  return (
    <Card>
      <CardContent className="flex items-center gap-3 py-4">
        <div
          className={`flex h-9 w-9 items-center justify-center rounded-md ${
            tone === "warn" ? "bg-amber-100 text-amber-700" : "bg-muted text-muted-foreground"
          }`}
        >
          <Icon className="h-4 w-4" />
        </div>
        <div>
          <p className="text-xs text-muted-foreground">{label}</p>
          <p className="text-lg font-semibold tracking-tight">{value}</p>
        </div>
      </CardContent>
    </Card>
  );
}

function MetaForm({
  initial,
  onSave,
}: {
  productId: string;
  initial: { minStock: number; cost: number; supplier?: string };
  onSave: (patch: { minStock: number; cost: number; supplier?: string }) => void;
}) {
  const [data, setData] = useState({
    minStock: initial.minStock,
    cost: initial.cost,
    supplier: initial.supplier ?? "",
  });
  return (
    <div className="space-y-3">
      <div>
        <Label htmlFor="inventorypage-campo-3">Estoque mínimo</Label>
        <Input id="inventorypage-campo-3"
          type="number"
          min={0}
          value={data.minStock}
          onChange={(e) => setData({ ...data, minStock: Number(e.target.value) })}
        />
      </div>
      <div>
        <Label htmlFor="inventorypage-campo-4">Custo</Label>
        <Input id="inventorypage-campo-4"
          type="number"
          min={0}
          step="0.01"
          value={data.cost}
          onChange={(e) => setData({ ...data, cost: Number(e.target.value) })}
        />
      </div>
      <div>
        <Label htmlFor="inventorypage-campo-5">Fornecedor</Label>
        <Input id="inventorypage-campo-5"
          value={data.supplier}
          onChange={(e) => setData({ ...data, supplier: e.target.value })}
        />
      </div>
      <DialogFooter>
        <Button onClick={() => onSave(data)}>Salvar</Button>
      </DialogFooter>
    </div>
  );
}

export default InventoryPage;
