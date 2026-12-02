import { useMemo, useRef, useState } from "react";
import { toast } from "sonner";
import { Camera, Download, Eye, Loader2, Package, Pencil, Plus, QrCode, Search, Tags, Trash2, Upload, Wrench } from "lucide-react";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from "@/components/ui/select";
import {
  AlertDialog, AlertDialogAction, AlertDialogCancel, AlertDialogContent,
  AlertDialogDescription, AlertDialogFooter, AlertDialogHeader, AlertDialogTitle,
} from "@/components/ui/alert-dialog";
import { Dialog, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle } from "@/components/ui/dialog";
import { Label } from "@/components/ui/label";
import { ProductFormDialog } from "@/components/forms/ProductFormDialog";
import { useCreateProduct, useProducts, useDeleteProduct } from "@/services/hooks/useProducts";
import { downloadCsv, parseCsvFile } from "@/lib/csv";
import { useLowStock } from "@/services/hooks/useInventory";
import { usePageTitle } from "@/hooks/usePageTitle";
import { useRecordFromUrl } from "@/features/search/useRecordFromUrl";
import type { Product } from "@/types/sofia";
import { extractNfeAccessKey, fiscalService } from "@/services/fiscal.service";
import { Tabs, TabsContent, TabsList, TabsTrigger } from "@/components/ui/tabs";
import { effectiveProductPrice, hasActivePromotion } from "@/lib/product-pricing";
import { PageHeader } from "@/components/ds/PageHeader";
import { RecordHistory } from "@/components/ds/RecordHistory";
import { ScreenBody } from "@/components/ds/ScreenBody";
import { SidePanel } from "@/components/ds/SidePanel";
import { useAccess } from "@/features/access/useAccess";
import { parseBrazilianNumber } from "@/lib/money";

const EMPTY_PRODUCTS: Product[] = [];

const formatPrice = (v: number) =>
  new Intl.NumberFormat("pt-BR", { style: "currency", currency: "BRL" }).format(v);

export function ProductMobileList({ products, onEdit, onDelete, onView }: {
  products: Product[];
  onEdit: (product: Product) => void;
  onDelete: (product: Product) => void;
  /** F1-B7: abre o painel de detalhe (com o histórico do registro). */
  onView?: (product: Product) => void;
}) {
  return (
    <div className="space-y-3 md:hidden" data-testid="products-mobile-list">
      {products.map((product) => (
        <article key={product.id} className="rounded-lg border bg-card p-4">
          <div className="flex items-start justify-between gap-3">
            {product.imageUrl ? <img src={product.imageUrl} alt="" referrerPolicy="no-referrer" className="h-12 w-12 shrink-0 rounded-md border object-cover" /> : null}<div className="min-w-0">
              <p className="truncate font-medium">{product.name}</p>
              <p className="text-xs text-muted-foreground">SKU {product.sku} · {product.category}</p>
            </div>
            <span className={`shrink-0 rounded-full px-2 py-0.5 text-xs ${product.active ? "bg-emerald-50 text-emerald-700" : "bg-muted text-muted-foreground"}`}>
              {product.active ? "Ativo" : "Inativo"}
            </span>
          </div>
          <dl className="mt-3 grid grid-cols-2 gap-3 text-sm">
            <div><dt className="text-muted-foreground">Preço</dt><dd className="font-medium">{hasActivePromotion(product) ? <><span className="mr-1 text-xs text-muted-foreground line-through">{formatPrice(product.price)}</span>{formatPrice(effectiveProductPrice(product))}</> : formatPrice(product.price)}</dd></div>
            <div><dt className="text-muted-foreground">{(product.catalogType ?? "product") === "service" ? "Tipo" : "Estoque"}</dt><dd className="font-medium">{(product.catalogType ?? "product") === "service" ? "Serviço" : product.stock}</dd></div>
          </dl>
          <div className={`mt-4 grid gap-2 ${onView ? "grid-cols-3" : "grid-cols-2"}`}>
            {onView ? <Button size="sm" variant="outline" onClick={() => onView(product)}><Eye className="mr-1 h-4 w-4" />Ver</Button> : null}
            <Button size="sm" variant="outline" onClick={() => onEdit(product)}><Pencil className="mr-1 h-4 w-4" />Editar</Button>
            <Button size="sm" variant="outline" onClick={() => onDelete(product)}><Trash2 className="mr-1 h-4 w-4" />Excluir</Button>
          </div>
        </article>
      ))}
    </div>
  );
}

export function ProductsPage() {
  usePageTitle("Catálogo");
  const productsQuery = useProducts();
  const products = productsQuery.data ?? EMPTY_PRODUCTS;
  const deleteProduct = useDeleteProduct();
  const createProduct = useCreateProduct();
  const importRef = useRef<HTMLInputElement>(null);
  const qrImageRef = useRef<HTMLInputElement>(null);
  const { data: lowStockData = [] } = useLowStock();
  const lowStockIds = useMemo(
    () => new Set(lowStockData.map((r) => r.product.id)),
    [lowStockData],
  );

  const [search, setSearch] = useState("");
  const [catalogTab, setCatalogTab] = useState<"product" | "service" | "categories">("product");
  const [category, setCategory] = useState("all");
  const [status, setStatus] = useState("all");
  const [formOpen, setFormOpen] = useState(false);
  const [editing, setEditing] = useState<Product | null>(null);
  const [confirmDelete, setConfirmDelete] = useState<Product | null>(null);
  const [viewing, setViewing] = useState<Product | null>(null);
  const { can } = useAccess();
  const canCreate = can("products", "create");
  const [invoiceDialogOpen, setInvoiceDialogOpen] = useState(false);
  const [invoiceAccessKey, setInvoiceAccessKey] = useState("");
  const [readingQr, setReadingQr] = useState(false);
  const [importingInvoice, setImportingInvoice] = useState(false);

  const importInvoice = async () => {
    const key = extractNfeAccessKey(invoiceAccessKey);
    if (!key) {
      toast.error("Informe uma chave de acesso válida com 44 números.");
      return;
    }
    setImportingInvoice(true);
    try {
      const result = await fiscalService.importReceivedInvoice(key);
      await productsQuery.refetch();
      setInvoiceDialogOpen(false);
      setInvoiceAccessKey("");
      toast.success(result.replayed ? "Esta nota já tinha sido importada." : "Produtos da nota importados.", {
        description: `${result.created} criado(s) e ${result.updated} atualizado(s).`,
      });
    } catch (error) {
      toast.error(error instanceof Error ? error.message : "Não foi possível consultar e importar esta nota.");
    } finally {
      setImportingInvoice(false);
    }
  };

  const readQrImage = async (file: File) => {
    const Detector = (window as unknown as {
      BarcodeDetector?: new (options: { formats: string[] }) => { detect(source: ImageBitmap): Promise<Array<{ rawValue: string }>> };
    }).BarcodeDetector;
    if (!Detector) {
      toast.error("A leitura automática não está disponível neste navegador.", { description: "Cole a chave de 44 números impressa na nota." });
      return;
    }
    setReadingQr(true);
    try {
      const bitmap = await createImageBitmap(file);
      const result = await new Detector({ formats: ["qr_code"] }).detect(bitmap);
      bitmap.close();
      const key = result.map((item) => extractNfeAccessKey(item.rawValue)).find(Boolean);
      if (!key) throw new Error("QR Code sem chave de NF-e");
      setInvoiceAccessKey(key);
      toast.success("Chave da nota lida. Confira e importe os produtos.");
    } catch {
      toast.error("Não consegui ler a chave neste QR Code.", { description: "Tire outra foto com boa luz ou cole os 44 números." });
    } finally {
      setReadingQr(false);
    }
  };

  const categories = useMemo(
    () => Array.from(new Set(products.map((p) => p.category))).sort(),
    [products],
  );

  const filtered = useMemo(() => {
    const q = search.trim().toLowerCase();
    return products.filter((p) => {
      const itemType = p.catalogType ?? "product";
      if (catalogTab !== "categories" && itemType !== catalogTab) return false;
      const matchesQ = !q || p.name.toLowerCase().includes(q) || p.sku.toLowerCase().includes(q);
      const matchesC = category === "all" || p.category === category;
      const matchesS =
        status === "all"
          ? true
          : status === "active"
            ? p.active
            : status === "inactive"
              ? !p.active
              : status === "low"
                ? itemType === "product" && lowStockIds.has(p.id)
                : true;
      return matchesQ && matchesC && matchesS;
    });
  }, [products, search, category, status, lowStockIds, catalogTab]);

  const openNewItem = () => {
    setEditing(null);
    setFormOpen(true);
  };

  /** `?novo=1&tipo=servico` (menu "Novo serviço", F1-G3) abre o formulário já na aba de serviços. */
  const openNewFromUrl = (variant: string | null) => {
    if (variant === "servico") setCatalogTab("service");
    else if (variant === "produto") setCatalogTab("product");
    openNewItem();
  };

  // F1-G2: a paleta abre o item achado (`?registro=`) ou o formulário de novo item (`?novo=1`).
  useRecordFromUrl({
    records: products,
    ready: !productsQuery.isLoading,
    onOpen: (product) => {
      setCatalogTab(product.catalogType === "service" ? "service" : "product");
      setEditing(product);
      setFormOpen(true);
    },
    onCreate: openNewFromUrl,
    createResource: "products",
  });

  return (
    <div className="space-y-6">
      <PageHeader
        title="Catálogo"
        description="Produtos, serviços, categorias e variações em um só lugar."
        actions={<>
          {canCreate ? <><input ref={importRef} type="file" accept=".csv,text/csv" className="hidden" onChange={async (event) => {
            const file = event.target.files?.[0]; event.target.value = ""; if (!file) return;
            try {
              const rows = await parseCsvFile(file); let imported = 0; const failures: number[] = [];
              for (const [index, row] of rows.entries()) {
                const name = row.nome || row.name; const sku = row.sku || row.codigo;
                const price = parseBrazilianNumber(row.preco || row.price || "0"); const stock = parseBrazilianNumber(row.estoque || row.stock || "0");
                if (!name || !sku || !Number.isFinite(price) || price < 0 || !Number.isFinite(stock)) { failures.push(index + 2); continue; }
                try { await createProduct.mutateAsync({ name, sku, category: row.categoria || row.category || "Geral", price, stock, description: row.descricao || row.description, active: !["não", "nao", "false", "0", "inativo"].includes((row.ativo || row.active || "sim").toLowerCase()) }); imported += 1; }
                catch { failures.push(index + 2); }
              }
              toast.success(`${imported} produto(s) importado(s)`, failures.length ? { description: `Linhas com erro: ${failures.slice(0, 20).join(", ")}` } : undefined);
            } catch { toast.error("CSV inválido", { description: "Use até 5.000 linhas e 5 MB, com cabeçalhos nome e sku." }); }
          }} />
          <Button variant="outline" onClick={() => importRef.current?.click()} disabled={createProduct.isPending}><Upload className="mr-2 h-4 w-4" /> Importar CSV</Button>
          <Button variant="outline" onClick={() => setInvoiceDialogOpen(true)}><QrCode className="mr-2 h-4 w-4" /> Importar nota fiscal</Button></> : null}
          <Button variant="outline" disabled={!products.length} onClick={() => downloadCsv("produtos.csv", products.map(({ id: _id, ...product }) => product))}><Download className="mr-2 h-4 w-4" /> Exportar CSV</Button>
          {canCreate ? <Button onClick={openNewItem} className="gap-2"><Plus className="h-4 w-4" /> Novo {catalogTab === "service" ? "serviço" : "produto"}</Button> : null}
        </>}
      />

      {/* F1-I2: as abas controlam o painel do catálogo logo abaixo (aria-controls aponta para ele). */}
      <Tabs value={catalogTab} onValueChange={(value) => { setCatalogTab(value as typeof catalogTab); setCategory("all"); setStatus("all"); }}>
        <div className="overflow-x-auto">
        <TabsList className="h-auto min-w-max justify-start rounded-none border-b bg-transparent p-0">
          <TabsTrigger value="product" className="gap-2 rounded-none border-b-2 border-transparent px-4 py-3 data-[state=active]:border-primary data-[state=active]:shadow-none"><Package className="h-4 w-4" />Produtos</TabsTrigger>
          <TabsTrigger value="service" className="gap-2 rounded-none border-b-2 border-transparent px-4 py-3 data-[state=active]:border-primary data-[state=active]:shadow-none"><Wrench className="h-4 w-4" />Serviços</TabsTrigger>
          <TabsTrigger value="categories" className="gap-2 rounded-none border-b-2 border-transparent px-4 py-3 data-[state=active]:border-primary data-[state=active]:shadow-none"><Tags className="h-4 w-4" />Categorias</TabsTrigger>
        </TabsList>
        </div>

      <TabsContent value={catalogTab} className="mt-6">
      <ScreenBody
        query={productsQuery}
        loadingTitle="Carregando catálogo…"
        isEmpty={(data) => Array.isArray(data) && data.length === 0}
        empty={{
          title: "Nenhum produto ou serviço cadastrado",
          description: "Cadastre o primeiro item, importe uma planilha CSV ou os produtos de uma nota fiscal.",
          action: canCreate ? { label: "Cadastrar item", onClick: openNewItem } : undefined,
        }}
      >
      <div className="sofia-surface p-4">
        {catalogTab === "categories" ? (
          <div>
            <div className="mb-4 flex items-center justify-between gap-3">
              <div><h2 className="font-medium">Categorias do catálogo</h2><p className="text-sm text-muted-foreground">As categorias são criadas ao cadastrar ou editar um produto ou serviço.</p></div>
              {canCreate ? <Button onClick={() => { setCatalogTab("product"); openNewItem(); }}><Plus className="mr-2 h-4 w-4" />Cadastrar item</Button> : null}
            </div>
            {categories.length ? <div className="grid gap-3 sm:grid-cols-2 lg:grid-cols-3">{categories.map((item) => {
              const categoryItems = products.filter((product) => product.category === item);
              const productCount = categoryItems.filter((product) => (product.catalogType ?? "product") === "product").length;
              const serviceCount = categoryItems.filter((product) => product.catalogType === "service").length;
              return <article key={item} className="rounded-lg border p-4"><p className="font-medium">{item}</p><p className="mt-1 text-sm text-muted-foreground">{productCount} produto(s) · {serviceCount} serviço(s)</p><div className="mt-3 flex flex-wrap gap-2">{productCount ? <Button size="sm" variant="outline" onClick={() => { setCategory(item); setCatalogTab("product"); }}>Ver produtos</Button> : null}{serviceCount ? <Button size="sm" variant="outline" onClick={() => { setCategory(item); setCatalogTab("service"); }}>Ver serviços</Button> : null}</div></article>;
            })}</div> : <div className="py-12 text-center text-sm text-muted-foreground">Nenhuma categoria cadastrada.</div>}
          </div>
        ) : <>
        <div className="mb-4 flex flex-wrap items-center gap-2">
          <div className="relative max-w-sm flex-1">
            <Search className="pointer-events-none absolute left-3 top-1/2 h-4 w-4 -translate-y-1/2 text-muted-foreground" />
            <Input className="pl-9" placeholder={`Buscar ${catalogTab === "service" ? "serviço" : "produto"}...`}
              value={search} onChange={(e) => setSearch(e.target.value)} />
          </div>
          <Select value={category} onValueChange={setCategory}>
            <SelectTrigger className="w-44"><SelectValue placeholder="Categoria" /></SelectTrigger>
            <SelectContent>
              <SelectItem value="all">Todas categorias</SelectItem>
              {categories.map((c) => <SelectItem key={c} value={c}>{c}</SelectItem>)}
            </SelectContent>
          </Select>
          <Select value={status} onValueChange={setStatus}>
            <SelectTrigger className="w-40"><SelectValue /></SelectTrigger>
            <SelectContent>
              <SelectItem value="all">Todos</SelectItem>
              <SelectItem value="active">Ativos</SelectItem>
              <SelectItem value="inactive">Inativos</SelectItem>
              <SelectItem value="low">Estoque baixo</SelectItem>
            </SelectContent>
          </Select>
        </div>

        {filtered.length === 0 ? (
          <div className="flex flex-col items-center gap-3 py-12 text-center">
            <div className="flex h-12 w-12 items-center justify-center rounded-full bg-muted">
              <Package className="h-6 w-6 text-muted-foreground" />
            </div>
            <p className="font-medium">Nenhum {catalogTab === "service" ? "serviço" : "produto"} encontrado</p>
            {canCreate ? <Button onClick={openNewItem} className="gap-2">
              <Plus className="h-4 w-4" /> Cadastrar {catalogTab === "service" ? "serviço" : "produto"}
            </Button> : null}
          </div>
        ) : (
          <>
          <div className="hidden overflow-x-auto md:block" data-testid="products-desktop-table">
            <table className="w-full text-sm">
              <thead>
                <tr className="border-b text-left text-xs uppercase tracking-wide text-muted-foreground">
                  <th className="py-2 font-medium">Foto</th><th className="py-2 font-medium">SKU</th>
                  <th className="py-2 font-medium">Nome</th>
                  <th className="py-2 font-medium">Categoria</th>
                  <th className="py-2 font-medium">Preço</th>
                  <th className="py-2 font-medium">Estoque</th>
                  <th className="py-2 font-medium">Status</th>
                  <th className="py-2 text-right font-medium">Ações</th>
                </tr>
              </thead>
              <tbody>
                {filtered.map((p) => (
                  <tr key={p.id} className="border-b last:border-0">
                    <td className="py-3">{p.imageUrl ? <img src={p.imageUrl} alt="" referrerPolicy="no-referrer" className="h-10 w-10 rounded-md border object-cover" /> : <span className="text-xs text-muted-foreground">—</span>}</td>
                    <td className="py-3 font-mono text-xs text-muted-foreground">{p.sku}</td>
                    <td className="py-3 font-medium">{p.name}</td>
                    <td className="py-3 text-muted-foreground">{p.category}</td>
                    <td className="py-3">{hasActivePromotion(p) ? <div><span className="mr-2 text-xs text-muted-foreground line-through">{formatPrice(p.price)}</span><span className="font-medium text-emerald-700">{formatPrice(effectiveProductPrice(p))}</span></div> : formatPrice(p.price)}</td>
                    <td className="py-3 text-muted-foreground">{(p.catalogType ?? "product") === "service" ? "—" : p.stock}</td>
                    <td className="py-3">
                      <span className={`rounded-full px-2 py-0.5 text-xs ${p.active ? "bg-emerald-50 text-emerald-700" : "bg-muted text-muted-foreground"}`}>
                        {p.active ? "Ativo" : "Inativo"}
                      </span>
                    </td>
                    <td className="py-3 text-right">
                      <div className="flex justify-end gap-1">
 <Button size="icon" variant="ghost" aria-label={`Ver detalhes de ${p.name}`} onClick={() => setViewing(p)} >
                          <Eye className="h-4 w-4" />
                        </Button>
 <Button size="icon" variant="ghost" aria-label="Editar" onClick={() => { setEditing(p); setFormOpen(true); }} >
                          <Pencil className="h-4 w-4" />
                        </Button>
 <Button size="icon" variant="ghost" aria-label="Excluir" onClick={() => setConfirmDelete(p)} >
                          <Trash2 className="h-4 w-4 text-destructive" />
                        </Button>
                      </div>
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
          <ProductMobileList
            products={filtered}
            onEdit={(product) => { setEditing(product); setFormOpen(true); }}
            onDelete={setConfirmDelete}
            onView={setViewing}
          />
          </>
        )}</>}
      </div>
      </ScreenBody>
      </TabsContent>
      </Tabs>

      {/* F1-B7 (pendência da D4): detalhe do item com a aba Histórico (trilha de auditoria). */}
      <SidePanel open={!!viewing} onOpenChange={(o) => !o && setViewing(null)} title={viewing?.name ?? "Item do catálogo"}>
        {viewing ? (
          <Tabs defaultValue="dados">
            <TabsList>
              <TabsTrigger value="dados">Dados</TabsTrigger>
              <TabsTrigger value="historico">Histórico</TabsTrigger>
            </TabsList>
            <TabsContent value="dados">
              <dl className="mt-3 space-y-3 text-sm">
                <DetailRow label="Tipo" value={(viewing.catalogType ?? "product") === "service" ? "Serviço" : "Produto"} />
                <DetailRow label="SKU" value={viewing.sku} />
                <DetailRow label="Categoria" value={viewing.category} />
                <DetailRow label="Preço" value={formatPrice(effectiveProductPrice(viewing))} />
                {(viewing.catalogType ?? "product") === "product" ? <DetailRow label="Estoque" value={String(viewing.stock)} /> : null}
                <DetailRow label="Situação" value={viewing.active ? "Ativo" : "Inativo"} />
              </dl>
              <Button className="mt-4" size="sm" variant="outline" onClick={() => { setEditing(viewing); setFormOpen(true); setViewing(null); }}>
                <Pencil className="mr-1 h-4 w-4" /> Editar
              </Button>
            </TabsContent>
            <TabsContent value="historico">
              <RecordHistory resource="products" recordId={viewing.id} />
            </TabsContent>
          </Tabs>
        ) : null}
      </SidePanel>

      <ProductFormDialog open={formOpen} onOpenChange={setFormOpen} product={editing} products={products} initialCatalogType={catalogTab === "service" ? "service" : "product"} />

      <Dialog open={invoiceDialogOpen} onOpenChange={setInvoiceDialogOpen}>
        <DialogContent>
          <DialogHeader>
            <DialogTitle>Adicionar produtos pela nota fiscal</DialogTitle>
            <DialogDescription>
              Leia o QR Code ou cole a chave de 44 números. O DZ23 consulta a NF-e recebida da sua empresa e não importa a mesma nota duas vezes.
            </DialogDescription>
          </DialogHeader>
          <div className="space-y-4">
            <input
              ref={qrImageRef}
              type="file"
              accept="image/*"
              capture="environment"
              className="hidden"
              onChange={(event) => {
                const file = event.target.files?.[0];
                event.target.value = "";
                if (file) void readQrImage(file);
              }}
            />
            <Button type="button" variant="outline" className="w-full" disabled={readingQr || importingInvoice} onClick={() => qrImageRef.current?.click()}>
              {readingQr ? <Loader2 className="mr-2 h-4 w-4 animate-spin" /> : <Camera className="mr-2 h-4 w-4" />}
              Fotografar ou escolher QR Code
            </Button>
            <div className="space-y-1.5">
              <Label htmlFor="invoice-access-key">Chave de acesso da NF-e</Label>
              <Input
                id="invoice-access-key"
                inputMode="numeric"
                autoComplete="off"
                maxLength={80}
                placeholder="44 números"
                value={invoiceAccessKey}
                onChange={(event) => setInvoiceAccessKey(event.target.value)}
              />
              <p className="text-xs text-muted-foreground">Também aceitamos o endereço completo copiado do QR Code.</p>
            </div>
          </div>
          <DialogFooter>
            <Button variant="ghost" disabled={importingInvoice} onClick={() => setInvoiceDialogOpen(false)}>Cancelar</Button>
            <Button disabled={!extractNfeAccessKey(invoiceAccessKey) || importingInvoice} onClick={() => void importInvoice()}>
              {importingInvoice ? <Loader2 className="mr-2 h-4 w-4 animate-spin" /> : <Upload className="mr-2 h-4 w-4" />}
              Consultar e importar
            </Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>

      <AlertDialog open={!!confirmDelete} onOpenChange={(o) => !o && setConfirmDelete(null)}>
        <AlertDialogContent>
          <AlertDialogHeader>
            <AlertDialogTitle>Excluir {(confirmDelete?.catalogType ?? "product") === "service" ? "serviço" : "produto"}?</AlertDialogTitle>
            <AlertDialogDescription>
              {confirmDelete?.name} será removido permanentemente do catálogo.
            </AlertDialogDescription>
          </AlertDialogHeader>
          <AlertDialogFooter>
            <AlertDialogCancel>Cancelar</AlertDialogCancel>
            <AlertDialogAction onClick={() => {
              if (confirmDelete) {
                deleteProduct.mutate(confirmDelete.id, {
                  onSuccess: () => toast.success(`${(confirmDelete.catalogType ?? "product") === "service" ? "Serviço" : "Produto"} removido`),
                });
              }
              setConfirmDelete(null);
            }}>Excluir</AlertDialogAction>
          </AlertDialogFooter>
        </AlertDialogContent>
      </AlertDialog>
    </div>
  );
}

function DetailRow({ label, value }: { label: string; value: string }) {
  return (
    <div className="flex items-center justify-between gap-3 border-b border-border pb-2 last:border-0">
      <dt className="text-xs font-medium text-muted-foreground">{label}</dt>
      <dd>{value}</dd>
    </div>
  );
}
