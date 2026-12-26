import { Search, X } from "lucide-react";
import { useEffect, useId, useMemo, useState, type ReactNode } from "react";
import { Link } from "react-router";
import type { UseQueryResult } from "@tanstack/react-query";

import { DataTable, type DataTableColumn } from "@/components/ds/DataTable";
import { ScreenState } from "@/components/ds/ScreenState";
import { useScreenState } from "@/components/ds/useScreenState";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { RESTRICTED } from "@/features/access/restricted-text";
import { RestrictedField } from "@/features/access/Restricted";
import { useAccess } from "@/features/access/useAccess";

import type { SalesDocument, SalesDocumentKind } from "../../../backend/shared/src/sales";
import type { SalesListParams } from "./api";
import { useCustomerSearch, usePartyNames, useSalesDocuments, useSalesLookupAccess, useSalespeople } from "./hooks";
import { salesFormHref } from "./openSalesForm";
import { StatusBadge } from "./SalesDocumentDetail";
import { brl } from "./sales-form.schema";
import { dateBr, statusOptions } from "./sales-status";
import { SearchPicker, type SearchPickerOption } from "./SearchPicker";
import { useDebounced } from "@/hooks/useDebounced";

export interface SalesListsProps {
  kind: SalesDocumentKind;
  onOpen: (id: string) => void;
}

export const SALES_PAGE_SIZE = 50;
const SEARCH_DELAY_MS = 300;

const SELECT_CLASS =
  "flex h-9 w-full cursor-pointer rounded-md border border-input bg-background px-3 py-1 text-base shadow-sm focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring md:text-sm";

const COPY: Record<SalesDocumentKind, { title: string; one: string; many: string; empty: string; emptyText: string }> = {
  orcamento: {
    title: "Orçamentos", one: "orçamento", many: "orçamentos", empty: "Nenhum orçamento ainda",
    emptyText: "Faça um orçamento e mande o link para o cliente aprovar. Aprovado, vira venda em 1 clique.",
  },
  pedido: {
    title: "Pedidos", one: "pedido", many: "pedidos", empty: "Nenhum pedido ainda",
    emptyText: "Pedido é a venda combinada que ainda vai ser faturada. Gere um a partir de um orçamento.",
  },
  venda: {
    title: "Vendas", one: "venda", many: "vendas", empty: "Nenhuma venda ainda",
    emptyText: "Registre a primeira venda: ela já gera as contas a receber e a comissão.",
  },
};

/** Os três caminhos do vazio (como a Conta Azul): orçamento, venda e contrato, conforme o perfil. */
export function NewSalesLinks({ variant = "default", align = "center" }: { variant?: "default" | "outline"; align?: "center" | "start" }) {
  const { can } = useAccess();
  const links: Array<{ label: string; href: string }> = [];
  if (can("sales", "create")) {
    links.push({ label: "Novo orçamento", href: salesFormHref("orcamento") });
    links.push({ label: "Nova venda", href: salesFormHref("venda") });
  }
  if (can("contracts", "create")) links.push({ label: "Novo contrato", href: salesFormHref("recorrente") });
  if (links.length === 0) return null;
  return (
    <div className={align === "center" ? "flex flex-wrap justify-center gap-2" : "flex flex-wrap gap-2"}>
      {links.map((link, index) => (
        <Button key={link.href} asChild variant={index === 1 && variant === "default" ? "default" : "outline"}>
          <Link to={link.href}>{link.label}</Link>
        </Button>
      ))}
    </div>
  );
}

/**
 * F2-G5 — lista de orçamentos, pedidos ou vendas com filtros (busca, período, situação, cliente,
 * vendedor) e a soma do filtro. A soma é dos documentos que a API devolveu nesta página; quando o
 * filtro tem mais que uma página, a tela diz isso em vez de fingir o total.
 */
export function SalesLists({ kind, onOpen }: SalesListsProps) {
  const copy = COPY[kind];
  const ids = { search: useId(), from: useId(), to: useId(), status: useId(), seller: useId() };
  const [search, setSearch] = useState("");
  const [from, setFrom] = useState("");
  const [to, setTo] = useState("");
  const [status, setStatus] = useState("");
  const [party, setParty] = useState<{ id: string; name: string } | null>(null);
  const [partyText, setPartyText] = useState("");
  const [salespersonId, setSalespersonId] = useState("");
  const [page, setPage] = useState(1);
  const q = useDebounced(search.trim(), SEARCH_DELAY_MS);
  const salespeople = useSalespeople();

  useEffect(() => setPage(1), [q, from, to, status, party, salespersonId, kind]);

  const params: SalesListParams = {
    kind,
    page,
    pageSize: SALES_PAGE_SIZE,
    ...(status ? { status: [status] } : {}),
    ...(from ? { from } : {}),
    ...(to ? { to } : {}),
    ...(q ? { q } : {}),
    ...(party ? { partyId: party.id } : {}),
    ...(salespersonId ? { salespersonId } : {}),
  };
  const query = useSalesDocuments(params);
  const data = query.data;
  const items = useMemo(() => data?.items ?? [], [data]);
  const names = usePartyNames(items.map((doc) => doc.partyId));
  const sees = useSalesLookupAccess();
  const sellerName = (id?: string) => (id ? salespeople.data?.find((person) => person.id === id)?.name : undefined);

  const placeholderEmpty = query.isPlaceholderData && items.length === 0;
  const screenKind = useScreenState(
    placeholderEmpty ? ({ ...query, data: undefined } as UseQueryResult<unknown>) : query,
    { isEmpty: (value) => (value as { items: SalesDocument[] }).items.length === 0 },
  );
  const filtered = Boolean(q || from || to || status || party || salespersonId);
  const clearFilters = () => {
    setSearch("");
    setFrom("");
    setTo("");
    setStatus("");
    setParty(null);
    setPartyText("");
    setSalespersonId("");
  };

  const useCustomerResults = (term: string) => {
    const result = useCustomerSearch(term);
    const options = useMemo(() => result.data?.map((customer): SearchPickerOption => ({ id: customer.id, label: customer.name, detail: customer.tradeName })), [result.data]);
    return { data: options, isFetching: result.isFetching, isError: result.isError, isSuccess: result.isSuccess };
  };

  const columns: DataTableColumn<SalesDocument>[] = [
    { id: "numero", header: "Nº", cell: (doc) => <span className="font-medium tabular-nums">{doc.number}</span> },
    { id: "cliente", header: "Cliente", cell: (doc) => <span className="break-words">{names.get(doc.partyId) ?? (sees.partyNames ? "Cliente" : RESTRICTED)}</span> },
    { id: "data", header: kind === "orcamento" ? "Data · validade" : "Data", cell: (doc) => (
      <span className="tabular-nums">
        {dateBr(doc.issueDate)}
        {kind === "orcamento" && doc.validUntil ? <span className="block text-xs text-muted-foreground">até {dateBr(doc.validUntil)}</span> : null}
      </span>
    ) },
    { id: "vendedor", header: "Vendedor", cell: (doc) => sellerName(doc.salespersonId) ?? "—" },
    { id: "situacao", header: "Situação", cell: (doc) => <StatusBadge status={doc.status} /> },
    { id: "total", header: "Total", className: "text-right", cell: (doc) => <span className="tabular-nums">{brl(doc.totals.totalCents)}</span> },
  ];

  const total = data?.total ?? 0;
  const sumCents = items.reduce((sum, doc) => sum + doc.totals.totalCents, 0);
  const pages = Math.max(1, Math.ceil(total / SALES_PAGE_SIZE));
  const countLabel = `${total} ${total === 1 ? copy.one : copy.many}`;

  let content: ReactNode;
  if (screenKind === "empty") {
    content = filtered ? (
      <ScreenState kind="empty" headingLevel="h2" title="Nada encontrado com esses filtros" description="Mude o período ou limpe os filtros."
        action={{ label: "Limpar filtros", onClick: clearFilters }} />
    ) : (
      <section role="status" className="space-y-3 rounded-lg border border-dashed border-border p-6 text-center">
        <h2 className="text-lg font-semibold">{copy.empty}</h2>
        <p className="mx-auto max-w-prose text-sm text-muted-foreground">{copy.emptyText}</p>
        <NewSalesLinks />
      </section>
    );
  } else if (screenKind === "loading" || screenKind === "ready" || (screenKind === "stale" && data)) {
    content = (
      <div className="space-y-3">
        {screenKind === "stale" ? <ScreenState kind="stale" action={{ label: "Atualizar", onClick: () => void query.refetch() }} /> : null}
        {data && screenKind !== "loading" ? (
          <section aria-label="Totais do filtro" className="flex flex-wrap items-baseline justify-between gap-2 rounded-md border border-border bg-muted/30 px-3 py-2 text-sm">
            <span>{countLabel}</span>
            <span className="tabular-nums">
              {total > items.length ? `Soma dos ${items.length} desta página: ` : "Soma: "}
              <span className="font-semibold">{brl(sumCents)}</span>
            </span>
          </section>
        ) : null}
        <DataTable label={copy.title} columns={columns} rows={items} getRowId={(doc) => doc.id}
          state={screenKind === "loading" ? "loading" : "ready"} emptyState={null} onRowClick={(doc) => onOpen(doc.id)} isDemo={(doc) => doc.isDemo} />
        {total > SALES_PAGE_SIZE ? (
          <nav aria-label="Páginas" className="flex flex-wrap items-center justify-between gap-2 text-sm text-muted-foreground">
            <span>Página {page} de {pages}</span>
            <span className="flex gap-2">
              <Button type="button" variant="outline" size="sm" disabled={page <= 1} onClick={() => setPage((value) => value - 1)}>Anterior</Button>
              <Button type="button" variant="outline" size="sm" disabled={page >= pages} onClick={() => setPage((value) => value + 1)}>Próxima</Button>
            </span>
          </nav>
        ) : null}
      </div>
    );
  } else {
    content = <ScreenState kind={screenKind} headingLevel="h2" action={screenKind === "error" ? { label: "Tentar de novo", onClick: () => void query.refetch() } : undefined} />;
  }

  return (
    <div className="space-y-4">
      <div className="grid grid-cols-2 gap-3 lg:grid-cols-6">
        <div className="col-span-2 space-y-1.5">
          <Label htmlFor={ids.search}>Buscar</Label>
          <div className="relative">
            <Search className="pointer-events-none absolute left-2.5 top-2.5 size-4 text-muted-foreground" aria-hidden="true" />
            <Input id={ids.search} type="search" className="pl-8" placeholder="Número ou cliente" value={search} onChange={(event) => setSearch(event.target.value)} />
          </div>
        </div>
        <div className="space-y-1.5">
          <Label htmlFor={ids.from}>De</Label>
          <Input id={ids.from} type="date" value={from} onChange={(event) => setFrom(event.target.value)} />
        </div>
        <div className="space-y-1.5">
          <Label htmlFor={ids.to}>Até</Label>
          <Input id={ids.to} type="date" value={to} onChange={(event) => setTo(event.target.value)} />
        </div>
        <div className="space-y-1.5">
          <Label htmlFor={ids.status}>Situação</Label>
          <select id={ids.status} className={SELECT_CLASS} value={status} onChange={(event) => setStatus(event.target.value)}>
            <option value="">Todas</option>
            {statusOptions(kind).map((option) => <option key={option.value} value={option.value}>{option.label}</option>)}
          </select>
        </div>
        <div className="space-y-1.5">
          <Label htmlFor={ids.seller}>Vendedor</Label>
          <select id={ids.seller} className={SELECT_CLASS} value={salespersonId} onChange={(event) => setSalespersonId(event.target.value)}>
            <option value="">Todos</option>
            {(salespeople.data ?? []).map((person) => <option key={person.id} value={person.id}>{person.name}</option>)}
          </select>
        </div>
        <div className="col-span-2 lg:col-span-3">
          {party ? (
            <div className="space-y-1.5">
              <p className="text-sm font-medium">Cliente</p>
              <p className="flex flex-wrap items-center gap-2 text-sm">
                <span className="rounded-md border border-border bg-muted/40 px-2 py-1">{party.name}</span>
                <Button type="button" variant="ghost" size="sm" onClick={() => { setParty(null); setPartyText(""); }}>
                  <X className="mr-1 size-4" aria-hidden="true" />
                  Tirar filtro de cliente
                </Button>
              </p>
            </div>
          ) : !sees.customers ? (
            <RestrictedField label="Cliente" what="você não vê os clientes, então não dá para filtrar por cliente" />
          ) : (
            <SearchPicker label="Cliente" value={partyText} chosen={false} placeholder="Nome, CPF ou CNPJ" listLabel="Clientes encontrados"
              useResults={useCustomerResults} onChange={setPartyText} onPick={(option) => setParty({ id: option.id, name: option.label })} />
          )}
        </div>
        {filtered ? (
          <div className="col-span-2 flex items-end lg:col-span-3 lg:justify-end">
            <Button type="button" variant="ghost" size="sm" onClick={clearFilters}>Limpar filtros</Button>
          </div>
        ) : null}
      </div>
      <div aria-live="polite" className="sr-only">{screenKind === "ready" && data ? `${countLabel} encontrad${kind === "venda" ? "as" : "os"}` : ""}</div>
      {content}
    </div>
  );
}
