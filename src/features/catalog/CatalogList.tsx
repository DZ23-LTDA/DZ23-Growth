import { useEffect, useMemo, useRef, useState, type ReactNode } from "react";
import { useSearchParams } from "react-router";
import { toast } from "sonner";
import { Copy, Download, Layers, Loader2, Package, Pencil, Percent, Plus, Search, Tags, Trash2, Wrench } from "lucide-react";

import { DataTable, type DataTableColumn } from "@/components/ds/DataTable";
import { Field } from "@/components/ds/Field";
import { PageHeader } from "@/components/ds/PageHeader";
import { ScreenBody } from "@/components/ds/ScreenBody";
import { ScreenState } from "@/components/ds/ScreenState";
import { useWideLayout } from "@/components/ds/useWideLayout";
import {
  AlertDialog, AlertDialogAction, AlertDialogCancel, AlertDialogContent,
  AlertDialogDescription, AlertDialogFooter, AlertDialogHeader, AlertDialogTitle,
} from "@/components/ui/alert-dialog";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Tabs, TabsContent, TabsList, TabsTrigger } from "@/components/ui/tabs";
import { useAccess } from "@/features/access/useAccess";
import { NEW_RECORD_PARAM, NEW_RECORD_VARIANT_PARAM, RECORD_PARAM, useRecordFromUrl } from "@/features/search/useRecordFromUrl";
import { downloadCsv } from "@/lib/csv";
import { createIdempotencyKeeper } from "@/lib/idempotency";
import { formatBRL, fromCents } from "@/lib/money";

import { formatFiscalCode } from "../../../backend/shared/src/fiscal-codes";
import {
  CATALOG_PAGE_SIZE,
  catalogErrorInfo,
  getCatalogItem,
  listCatalogItems,
  type CatalogCategory,
  type CatalogItem,
  type CatalogItemType,
  type CatalogListParams,
} from "./api";
import { TYPE_NAMES } from "./catalog-form";
import { CatalogItemForm, type CatalogFormTarget } from "./CatalogItemForm";
import { NativeSelect } from "./fields";
import {
  useCatalogCategories,
  useCatalogItems,
  useCreateCatalogCategory,
  useDeleteCatalogCategory,
  useDeleteCatalogItem,
  useDuplicateCatalogItem,
} from "./hooks";
import { PriceAdjustmentDialog } from "./PriceAdjustmentDialog";

export interface CatalogListProps {
  /** Ações extras no catálogo vazio (G7: "Importar planilha"). */
  emptyActions?: ReactNode;
  /** Ações extras no cabeçalho (G7: "Importar"). */
  headerActions?: ReactNode;
}

type CatalogTab = CatalogItemType | "categorias";

const TAB_LABELS: Record<CatalogItemType, string> = { produto: "Produtos", servico: "Serviços", kit: "Kits" };
const SEARCH_DELAY_MS = 300;
const EXPORT_PAGE_SIZE = 200;
const EXPORT_MAX_ROWS = 5000;

function capitalize(text: string): string {
  return text.charAt(0).toUpperCase() + text.slice(1);
}

function tabFromVariant(variant: string | null): CatalogItemType {
  if (variant === "servico") return "servico";
  if (variant === "kit") return "kit";
  return "produto";
}

function formatLabel(row: CatalogItem): string | null {
  if (row.type === "kit") return row.kit?.pricing === "fixo" ? "Kit · preço fixo" : "Kit · soma dos itens";
  if (row.format === "com_variacao") return row.variants.length === 1 ? "1 variação" : `${row.variants.length} variações`;
  return null;
}

/**
 * F2-G2 — lista do catálogo no domínio novo (`/api/catalog`, F2-B4): produtos, serviços, kits e
 * categorias, com busca no servidor (nome, SKU, GTIN, NCM), filtros, paginação, cadastro em painel,
 * duplicar, excluir (em uso → inativar), exportar CSV e reajuste de preço em lote com prévia.
 */
export function CatalogList({ emptyActions, headerActions }: CatalogListProps) {
  const { can } = useAccess();
  const canCreate = can("products", "create");
  const canEdit = can("products", "edit");
  const canDelete = can("products", "delete");
  // Em telefone a linha vira cartão; os botões de ação ficam no cartão (botão dentro de botão não pode).
  const wide = useWideLayout();

  const [tab, setTab] = useState<CatalogTab>("produto");
  const [search, setSearch] = useState("");
  const [term, setTerm] = useState("");
  const [categoryId, setCategoryId] = useState("");
  const [status, setStatus] = useState<"todos" | "ativos" | "inativos">("todos");
  const [page, setPage] = useState(1);
  const [formTarget, setFormTarget] = useState<CatalogFormTarget | null>(null);
  const [formOpen, setFormOpen] = useState(false);
  const [confirmDelete, setConfirmDelete] = useState<CatalogItem | null>(null);
  const [adjustOpen, setAdjustOpen] = useState(false);
  const [exporting, setExporting] = useState(false);
  const duplicateKeeper = useRef(createIdempotencyKeeper("duplicar"));

  useEffect(() => {
    const timer = window.setTimeout(() => setTerm(search.trim()), SEARCH_DELAY_MS);
    return () => window.clearTimeout(timer);
  }, [search]);
  useEffect(() => setPage(1), [term, categoryId, status, tab]);

  const itemType: CatalogItemType = tab === "categorias" ? "produto" : tab;
  const params = useMemo<CatalogListParams>(() => ({
    type: itemType,
    ...(term ? { q: term } : {}),
    ...(categoryId ? { categoryId } : {}),
    ...(status === "todos" ? {} : { active: status === "ativos" }),
    page,
    pageSize: CATALOG_PAGE_SIZE,
  }), [itemType, term, categoryId, status, page]);
  const itemsQuery = useCatalogItems(params, { enabled: tab !== "categorias" });
  const categoriesQuery = useCatalogCategories();
  const categories = useMemo(() => categoriesQuery.data ?? [], [categoriesQuery.data]);
  const categoryName = useMemo(() => new Map(categories.map((category) => [category.id, category.name])), [categories]);

  const deleteItem = useDeleteCatalogItem();
  const duplicateItem = useDuplicateCatalogItem();

  const openNew = (type: CatalogItemType) => {
    setFormTarget({ kind: "new", type });
    setFormOpen(true);
  };
  const openEdit = (item: CatalogItem) => {
    setFormTarget({ kind: "edit", item });
    setFormOpen(true);
  };

  // `?novo=1&tipo=servico` (menu "Novo serviço", paleta): abre o formulário certo, se o perfil puder criar.
  useRecordFromUrl<CatalogItem>({
    records: [],
    // A lista é paginada: o item pedido em `?registro=` é buscado pelo id logo abaixo.
    ready: false,
    onOpen: () => {},
    onCreate: (variant) => {
      const type = tabFromVariant(variant);
      setTab(type);
      openNew(type);
    },
    createResource: "products",
  });

  // `?registro=<id>` (resultado da busca): abre o item pelo id, esteja ele em qualquer página.
  const [params_, setParams] = useSearchParams();
  const recordId = params_.get(RECORD_PARAM);
  const handledRecord = useRef<string | null>(null);
  useEffect(() => {
    if (!recordId || handledRecord.current === recordId) return;
    handledRecord.current = recordId;
    setParams((current) => {
      const next = new URLSearchParams(current);
      next.delete(RECORD_PARAM);
      return next;
    }, { replace: true });
    getCatalogItem(recordId)
      .then(({ item }) => {
        setTab(item.type);
        openEdit(item);
      })
      .catch(() => toast.error("Item não encontrado nesta empresa.", { description: "Ele pode ter sido excluído ou o seu perfil não permite ver." }));
  }, [recordId, setParams]);
  void NEW_RECORD_PARAM;
  void NEW_RECORD_VARIANT_PARAM;

  const hasFilters = Boolean(term || categoryId || status !== "todos");
  const label = tab === "categorias" ? "Categorias" : TAB_LABELS[tab];
  const typeName = TYPE_NAMES[itemType].one;
  const data = itemsQuery.data;
  const totalPages = data ? Math.max(1, Math.ceil(data.total / (data.pageSize || CATALOG_PAGE_SIZE))) : 1;

  const duplicate = async (item: CatalogItem) => {
    try {
      const result = await duplicateItem.mutateAsync({ id: item.id, idempotencyKey: duplicateKeeper.current.keyFor(item.id) });
      duplicateKeeper.current.reset();
      toast.success(`Cópia criada: ${result.item.name}.`, { description: "Revise o código e o código de barras antes de vender." });
      openEdit(result.item);
    } catch (error) {
      toast.error(catalogErrorInfo(error).message);
    }
  };

  const remove = async (item: CatalogItem) => {
    try {
      await deleteItem.mutateAsync(item.id);
      toast.success(`${item.name} excluído.`);
    } catch (error) {
      toast.error(catalogErrorInfo(error).message);
    }
  };

  const exportCsv = async () => {
    setExporting(true);
    try {
      const rows: CatalogItem[] = [];
      for (let next = 1; rows.length < EXPORT_MAX_ROWS; next += 1) {
        const result = await listCatalogItems({ ...params, page: next, pageSize: EXPORT_PAGE_SIZE });
        rows.push(...result.items);
        if (result.items.length < EXPORT_PAGE_SIZE || rows.length >= result.total) break;
      }
      if (rows.length === 0) {
        toast.error("Nada para exportar com estes filtros.");
        return;
      }
      downloadCsv(`catalogo-${itemType}.csv`, rows.slice(0, EXPORT_MAX_ROWS).map((row) => ({
        Tipo: capitalize(TYPE_NAMES[row.type].one),
        Nome: row.name,
        SKU: row.sku,
        Unidade: row.unit,
        "Preço de venda": fromCents(row.salePriceCents).toFixed(2).replace(".", ","),
        Custo: row.costPriceCents === undefined ? "" : fromCents(row.costPriceCents).toFixed(2).replace(".", ","),
        Categoria: row.categoryId ? categoryName.get(row.categoryId) ?? "" : "",
        NCM: row.fiscal.ncm ? formatFiscalCode("ncm", row.fiscal.ncm) : "",
        CEST: row.fiscal.cest ? formatFiscalCode("cest", row.fiscal.cest) : "",
        Variações: row.variants.length,
        Situação: row.active ? "Ativo" : "Inativo",
      })));
    } catch (error) {
      toast.error("Não foi possível exportar agora.", { description: catalogErrorInfo(error).message });
    } finally {
      setExporting(false);
    }
  };

  const columns: DataTableColumn<CatalogItem>[] = [
    {
      id: "nome",
      header: "Nome",
      cell: (row) => (
        <span className="block min-w-0">
          <span className="block font-medium">{row.name}</span>
          <span className="block text-xs text-muted-foreground">
            <span className="font-mono">{row.sku}</span>
            {formatLabel(row) ? <> · <span>{formatLabel(row)}</span></> : null}
          </span>
        </span>
      ),
    },
    { id: "categoria", header: "Categoria", cell: (row) => (row.categoryId ? categoryName.get(row.categoryId) ?? "—" : "—") },
    {
      id: "preco",
      header: "Preço",
      className: "text-right",
      cell: (row) => <span className="tabular-nums">{formatBRL(fromCents(row.salePriceCents))}</span>,
    },
    {
      id: "situacao",
      header: "Situação",
      cell: (row) => (
        <span className={row.active ? "rounded-full bg-success/10 px-2 py-0.5 text-xs font-medium text-success" : "rounded-full bg-muted px-2 py-0.5 text-xs text-muted-foreground"}>
          {row.active ? "Ativo" : "Inativo"}
        </span>
      ),
    },
    {
      id: "acoes",
      header: "Ações",
      className: "text-right",
      cell: (row) => (
        <span className="flex justify-end gap-1">
          {canEdit ? (
            <Button type="button" size="icon" variant="ghost" aria-label={`Editar ${row.name}`} onClick={() => openEdit(row)}>
              <Pencil className="size-4" aria-hidden="true" />
            </Button>
          ) : null}
          {canCreate ? (
            <Button type="button" size="icon" variant="ghost" aria-label={`Duplicar ${row.name}`} disabled={duplicateItem.isPending} onClick={() => void duplicate(row)}>
              <Copy className="size-4" aria-hidden="true" />
            </Button>
          ) : null}
          {canDelete ? (
            <Button type="button" size="icon" variant="ghost" aria-label={`Excluir ${row.name}`} onClick={() => setConfirmDelete(row)}>
              <Trash2 className="size-4 text-danger" aria-hidden="true" />
            </Button>
          ) : null}
        </span>
      ),
    },
  ];

  const clearFilters = () => {
    setSearch("");
    setTerm("");
    setCategoryId("");
    setStatus("todos");
  };

  const emptyState = hasFilters ? (
    <div className="space-y-3">
      <ScreenState kind="empty" headingLevel="h2" title={`Nenhum ${typeName} encontrado`} description="Nenhum item com estes filtros. Tente outra busca." />
      <div className="flex justify-center"><Button type="button" variant="outline" onClick={clearFilters}>Limpar filtros</Button></div>
    </div>
  ) : (
    <div className="space-y-3">
      <ScreenState
        kind="empty"
        headingLevel="h2"
        title={`Nenhum ${typeName} cadastrado`}
        description={itemType === "kit" ? "Monte um kit com produtos e serviços já cadastrados." : "Cadastre o primeiro item para vender, orçar e emitir nota."}
        action={canCreate ? { label: `Cadastrar ${typeName}`, onClick: () => openNew(itemType) } : undefined}
      />
      {emptyActions ? <div className="flex flex-wrap justify-center gap-2">{emptyActions}</div> : null}
    </div>
  );

  return (
    <div className="space-y-4">
      <PageHeader
        title="Catálogo"
        description="Produtos, serviços e kits com preço, variações e dados fiscais para a nota."
        actions={(
          <>
            {headerActions}
            {canEdit ? (
              <Button type="button" variant="outline" onClick={() => setAdjustOpen(true)}>
                <Percent className="mr-2 size-4" aria-hidden="true" />
                Reajustar preços
              </Button>
            ) : null}
            {tab !== "categorias" ? (
              <Button type="button" variant="outline" disabled={exporting || !data?.total} onClick={() => void exportCsv()}>
                {exporting ? <Loader2 className="mr-2 size-4 animate-spin motion-reduce:animate-none" aria-hidden="true" /> : <Download className="mr-2 size-4" aria-hidden="true" />}
                Exportar CSV
              </Button>
            ) : null}
            {canCreate && tab !== "categorias" ? (
              <Button type="button" onClick={() => openNew(itemType)}>
                <Plus className="mr-2 size-4" aria-hidden="true" />
                Novo {typeName}
              </Button>
            ) : null}
          </>
        )}
      />

      <Tabs value={tab} onValueChange={(value) => setTab(value as CatalogTab)}>
        {/* F2-J1: em tela estreita as abas quebram linha (rolagem lateral reprova o gate de 390 px). */}
        <div>
          <TabsList className="h-auto w-full flex-wrap justify-start rounded-none border-b bg-transparent p-0">
            {([
              ["produto", Package, "Produtos"],
              ["servico", Wrench, "Serviços"],
              ["kit", Layers, "Kits"],
              ["categorias", Tags, "Categorias"],
            ] as const).map(([value, Icon, text]) => (
              <TabsTrigger
                key={value}
                value={value}
                className="gap-2 rounded-none border-b-2 border-transparent px-3 py-3 data-[state=active]:border-primary data-[state=active]:shadow-none sm:px-4"
              >
                <Icon className="size-4" aria-hidden="true" />
                {text}
              </TabsTrigger>
            ))}
          </TabsList>
        </div>

      {/* F1-I2: as abas controlam o painel logo abaixo (aria-controls aponta para ele). */}
      <TabsContent value={tab} className="mt-4">
      {tab === "categorias" ? (
        <CategoriesPanel categories={categories} loading={categoriesQuery.isPending} failed={categoriesQuery.isError} onRetry={() => void categoriesQuery.refetch()} canCreate={canCreate} canDelete={canDelete} />
      ) : (
        <section aria-label={label} className="space-y-4">
          <div className="grid gap-2 sm:grid-cols-[minmax(0,1fr)_12rem_10rem]">
            <Field label="Buscar no catálogo" labelClassName="sr-only">
              <div className="relative">
                <Search className="pointer-events-none absolute left-3 top-1/2 size-4 -translate-y-1/2 text-muted-foreground" aria-hidden="true" />
                <Input className="pl-9" value={search} placeholder="Nome, SKU, código de barras ou NCM" onChange={(event) => setSearch(event.target.value)} />
              </div>
            </Field>
            <Field label="Categoria" labelClassName="sr-only">
              <NativeSelect value={categoryId} onChange={(event) => setCategoryId(event.target.value)}>
                <option value="">Todas as categorias</option>
                {categories.map((category) => <option key={category.id} value={category.id}>{category.name}</option>)}
              </NativeSelect>
            </Field>
            <Field label="Situação" labelClassName="sr-only">
              <NativeSelect value={status} onChange={(event) => setStatus(event.target.value as typeof status)}>
                <option value="todos">Ativos e inativos</option>
                <option value="ativos">Só ativos</option>
                <option value="inativos">Só inativos</option>
              </NativeSelect>
            </Field>
          </div>

          <ScreenBody query={itemsQuery} isEmpty={() => false} empty={{ title: "" }} loadingTitle="Carregando o catálogo…">
            <DataTable<CatalogItem>
              label={label}
              columns={columns}
              rows={data?.items ?? []}
              getRowId={(row) => row.id}
              state="ready"
              emptyState={emptyState}
              isDemo={(row) => row.isDemo}
              onRowClick={canEdit && wide ? openEdit : undefined}
            />
            {data && data.total > data.pageSize ? (
              <nav aria-label="Páginas do catálogo" className="flex items-center justify-between gap-2 text-sm">
                <span className="text-muted-foreground">Página {page} de {totalPages} · {data.total} itens</span>
                <span className="flex gap-2">
                  <Button type="button" variant="outline" size="sm" disabled={page <= 1} onClick={() => setPage((value) => value - 1)}>Anterior</Button>
                  <Button type="button" variant="outline" size="sm" disabled={page >= totalPages} onClick={() => setPage((value) => value + 1)}>Próxima</Button>
                </span>
              </nav>
            ) : null}
          </ScreenBody>
        </section>
      )}
      </TabsContent>
      </Tabs>

      {formTarget ? (
        <CatalogItemForm
          open={formOpen}
          onOpenChange={setFormOpen}
          target={formTarget}
          categories={categories}
        />
      ) : null}

      {canEdit ? <PriceAdjustmentDialog open={adjustOpen} onOpenChange={setAdjustOpen} categories={categories} /> : null}

      <AlertDialog open={confirmDelete !== null} onOpenChange={(open) => !open && setConfirmDelete(null)}>
        <AlertDialogContent>
          <AlertDialogHeader>
            <AlertDialogTitle>Excluir {confirmDelete ? TYPE_NAMES[confirmDelete.type].one : "item"}?</AlertDialogTitle>
            <AlertDialogDescription>
              {confirmDelete?.name} sai do catálogo. Se ele já foi usado em kit, venda, contrato ou tabela de preço, o DZ23 não exclui: inative em vez disso.
            </AlertDialogDescription>
          </AlertDialogHeader>
          <AlertDialogFooter>
            <AlertDialogCancel>Cancelar</AlertDialogCancel>
            <AlertDialogAction
              onClick={() => {
                if (confirmDelete) void remove(confirmDelete);
                setConfirmDelete(null);
              }}
            >
              Excluir
            </AlertDialogAction>
          </AlertDialogFooter>
        </AlertDialogContent>
      </AlertDialog>
    </div>
  );
}

interface CategoriesPanelProps {
  categories: readonly CatalogCategory[];
  loading: boolean;
  failed: boolean;
  onRetry: () => void;
  canCreate: boolean;
  canDelete: boolean;
}

/** Categorias do catálogo: criar e excluir (com itens dentro, o servidor recusa e explica). */
function CategoriesPanel({ categories, loading, failed, onRetry, canCreate, canDelete }: CategoriesPanelProps) {
  const [name, setName] = useState("");
  const create = useCreateCatalogCategory();
  const remove = useDeleteCatalogCategory();

  if (loading) return <ScreenState kind="loading" title="Carregando as categorias…" />;
  if (failed) return <ScreenState kind="error" headingLevel="h2" action={{ label: "Tentar de novo", onClick: onRetry }} />;

  const submit = async () => {
    const value = name.trim();
    if (!value) return;
    try {
      await create.mutateAsync(value);
      setName("");
      toast.success(`Categoria ${value} criada.`);
    } catch (error) {
      toast.error(catalogErrorInfo(error).message);
    }
  };

  return (
    <section aria-label="Categorias" className="space-y-4">
      {canCreate ? (
        <form
          className="flex flex-col gap-2 sm:flex-row sm:items-end"
          onSubmit={(event) => {
            event.preventDefault();
            void submit();
          }}
        >
          <Field label="Nova categoria" className="flex-1">
            <Input value={name} maxLength={80} placeholder="Ex.: Bebidas" onChange={(event) => setName(event.target.value)} />
          </Field>
          <Button type="submit" disabled={!name.trim() || create.isPending}>
            <Plus className="mr-2 size-4" aria-hidden="true" />
            Criar categoria
          </Button>
        </form>
      ) : null}
      {categories.length === 0 ? (
        <ScreenState kind="empty" headingLevel="h2" title="Nenhuma categoria" description="Categorias agrupam os itens no catálogo, no reajuste e nos relatórios." />
      ) : (
        <ul aria-label="Lista de categorias" className="divide-y divide-border rounded-lg border border-border">
          {categories.map((category) => (
            <li key={category.id} className="flex items-center justify-between gap-2 px-3 py-2">
              <span className="font-medium">{category.name}</span>
              {canDelete ? (
                <Button
                  type="button"
                  size="icon"
                  variant="ghost"
                  aria-label={`Excluir categoria ${category.name}`}
                  disabled={remove.isPending}
                  onClick={() => {
                    remove.mutate(category.id, {
                      onSuccess: () => toast.success(`Categoria ${category.name} excluída.`),
                      onError: (error) => toast.error(catalogErrorInfo(error).message),
                    });
                  }}
                >
                  <Trash2 className="size-4 text-danger" aria-hidden="true" />
                </Button>
              ) : null}
            </li>
          ))}
        </ul>
      )}
    </section>
  );
}
