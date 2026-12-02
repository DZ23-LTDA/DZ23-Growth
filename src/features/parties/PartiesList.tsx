import { Search, UserPlus } from "lucide-react";
import { useEffect, useId, useState, type ReactNode } from "react";
import { useSearchParams } from "react-router";

import { DataTable, type DataTableColumn } from "@/components/ds/DataTable";
import { PageHeader } from "@/components/ds/PageHeader";
import { ScreenState } from "@/components/ds/ScreenState";
import { useScreenState } from "@/components/ds/useScreenState";
import type { UseQueryResult } from "@tanstack/react-query";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { useAccess } from "@/features/access/useAccess";
import { RECORD_PARAM, useRecordFromUrl } from "@/features/search/useRecordFromUrl";

import { resourceOfRole, type Party, type PartyRole } from "./api";
import { CREDIT_STATUS_LABELS, formatPartyDocument, partyCity } from "./format";
import { useParties } from "./hooks";
import { PartyDetail } from "./PartyDetail";
import { PartyForm } from "./PartyForm";

export interface PartiesListProps {
  /** Cliente (tela Clientes) ou fornecedor (tela Fornecedores). */
  role: Extract<PartyRole, "customer" | "supplier">;
  /** Ações extras no estado vazio (ex.: "Importar planilha", F2-G7). */
  emptyActions?: ReactNode;
  /** Ações extras no cabeçalho, antes de "Novo" (ex.: "Importar", F2-G7). */
  headerActions?: ReactNode;
}

type ActiveFilter = "ativos" | "inativos" | "todos";

const PAGE_SIZE = 20;
const SEARCH_DELAY_MS = 300;

const COPY: Record<PartiesListProps["role"], { title: string; description: string; newLabel: string; emptyTitle: string; emptyText: string }> = {
  customer: {
    title: "Clientes",
    description: "Pessoas e empresas que compram de você. Abra um cadastro para ver vendas, financeiro e crédito.",
    newLabel: "Novo cliente",
    emptyTitle: "Nenhum cliente cadastrado ainda",
    emptyText: "Cadastre o primeiro cliente para fazer orçamentos e vendas para ele.",
  },
  supplier: {
    title: "Fornecedores",
    description: "Empresas e pessoas de quem você compra. Abra um cadastro para ver financeiro e crédito.",
    newLabel: "Novo fornecedor",
    emptyTitle: "Nenhum fornecedor cadastrado ainda",
    emptyText: "Cadastre o primeiro fornecedor para registrar compras e contas a pagar.",
  },
};

const SELECT_CLASS =
  "flex h-9 w-full rounded-md border border-input bg-transparent px-3 py-1 text-base shadow-sm focus-visible:outline-none focus-visible:ring-1 focus-visible:ring-ring md:text-sm";

/** Valor que só muda depois de `delay` ms sem digitação. */
function useDebounced<T>(value: T, delay: number): T {
  const [current, setCurrent] = useState(value);
  useEffect(() => {
    const id = window.setTimeout(() => setCurrent(value), delay);
    return () => window.clearTimeout(id);
  }, [value, delay]);
  return current;
}

function activeParam(filter: ActiveFilter): boolean | undefined {
  if (filter === "ativos") return true;
  if (filter === "inativos") return false;
  return undefined;
}

const COLUMNS: DataTableColumn<Party>[] = [
  {
    id: "nome",
    header: "Nome",
    cell: (party) => (
      <span className="block">
        <span className="font-medium text-foreground">{party.name}</span>
        {party.tradeName ? <span className="block text-xs text-muted-foreground">{party.tradeName}</span> : null}
      </span>
    ),
  },
  { id: "documento", header: "CPF/CNPJ", cell: (party) => <span className="tabular-nums">{formatPartyDocument(party.document)}</span> },
  {
    id: "contato",
    header: "Contato",
    cell: (party) => (
      <span className="block break-words">
        {party.email ?? party.phone ?? party.mobile ?? "—"}
        {party.email && (party.phone ?? party.mobile) ? <span className="block text-xs text-muted-foreground">{party.phone ?? party.mobile}</span> : null}
      </span>
    ),
  },
  { id: "cidade", header: "Cidade", cell: (party) => partyCity(party) },
  {
    id: "situacao",
    header: "Situação",
    cell: (party) => (
      <span className="block">
        {party.active ? "Ativo" : "Inativo"}
        {party.creditStatus !== "sem_consulta" ? (
          <span className="block text-xs text-muted-foreground">Crédito: {CREDIT_STATUS_LABELS[party.creditStatus]}</span>
        ) : null}
      </span>
    ),
  },
];

/**
 * F2-G1 — lista de clientes ou fornecedores (domínio novo `/api/parties`): busca por nome,
 * documento (com ou sem máscara), e-mail ou telefone; filtros de etiqueta e situação; tabela que
 * vira cartões abaixo de 640 px; ficha 360° e formulário em painel lateral. `?registro=<id>` abre
 * a ficha e `?novo=1` o formulário (quando o perfil pode criar).
 */
export function PartiesList({ role, emptyActions, headerActions }: PartiesListProps) {
  const copy = COPY[role];
  const resource = resourceOfRole(role);
  const { can } = useAccess();
  const canCreate = can(resource, "create");
  const searchId = useId();
  const tagId = useId();
  const activeId = useId();

  const [search, setSearch] = useState("");
  const [tag, setTag] = useState("");
  const [activeFilter, setActiveFilter] = useState<ActiveFilter>("ativos");
  const [page, setPage] = useState(1);
  const q = useDebounced(search, SEARCH_DELAY_MS);
  const tagFilter = useDebounced(tag, SEARCH_DELAY_MS);

  const [detailId, setDetailId] = useState<string | null>(null);
  const [formOpen, setFormOpen] = useState(false);
  const [editing, setEditing] = useState<Party | null>(null);
  const [searchParams] = useSearchParams();
  const urlRecordId = searchParams.get(RECORD_PARAM);

  // Filtro novo volta para a primeira página.
  useEffect(() => setPage(1), [q, tagFilter, activeFilter]);

  const active = activeParam(activeFilter);
  const query = useParties({
    role,
    page,
    pageSize: PAGE_SIZE,
    ...(q.trim() ? { q: q.trim() } : {}),
    ...(tagFilter.trim() ? { tag: tagFilter.trim() } : {}),
    ...(active !== undefined ? { active } : {}),
  });
  // Lista provisória VAZIA (filtro anterior sem resultado) não vira "nenhum cadastro" enquanto a nova
  // busca carrega; provisória com itens fica na tela até a resposta chegar (sem piscar).
  const placeholderEmpty = query.isPlaceholderData && (query.data?.items.length ?? 0) === 0;
  const screenKind = useScreenState(
    placeholderEmpty ? ({ ...query, data: undefined } as UseQueryResult<unknown>) : query,
    { isEmpty: (data) => (data as { items: Party[] }).items.length === 0 },
  );
  const filtered = Boolean(q.trim() || tagFilter.trim() || activeFilter !== "ativos");

  // A busca da paleta (F1-G1) e o atalho "Novo" (F1-F2) chegam pelo endereço.
  useRecordFromUrl<{ id: string }>({
    records: urlRecordId ? [{ id: urlRecordId }] : [],
    ready: true,
    onOpen: (record) => setDetailId(record.id),
    onCreate: () => {
      setEditing(null);
      setFormOpen(true);
    },
    createResource: resource,
  });

  const openNew = () => {
    setEditing(null);
    setFormOpen(true);
  };
  const clearFilters = () => {
    setSearch("");
    setTag("");
    setActiveFilter("ativos");
  };

  const data = query.data;
  const total = data?.total ?? 0;
  const pages = Math.max(1, Math.ceil(total / PAGE_SIZE));
  const newButton = canCreate ? (
    <Button type="button" onClick={openNew}>
      <UserPlus className="mr-1.5 size-4" aria-hidden="true" />
      {copy.newLabel}
    </Button>
  ) : null;

  let content: ReactNode;
  if (screenKind === "empty") {
    content = filtered ? (
      <ScreenState kind="empty" headingLevel="h2" title="Nenhum cadastro encontrado"
        description="Confira o que foi digitado ou limpe os filtros." action={{ label: "Limpar filtros", onClick: clearFilters }} />
    ) : (
      <div className="space-y-3">
        <ScreenState kind="empty" headingLevel="h2" title={copy.emptyTitle} description={copy.emptyText}
          action={canCreate ? { label: copy.newLabel, onClick: openNew } : undefined} />
        {emptyActions ? <div className="flex flex-wrap justify-center gap-2">{emptyActions}</div> : null}
      </div>
    );
  } else if (screenKind === "loading" || screenKind === "ready" || (screenKind === "stale" && data)) {
    content = (
      <div className="space-y-3">
        {screenKind === "stale" ? <ScreenState kind="stale" action={{ label: "Atualizar", onClick: () => void query.refetch() }} /> : null}
        <DataTable
          label={copy.title}
          columns={COLUMNS}
          rows={data?.items ?? []}
          getRowId={(party) => party.id}
          state={screenKind === "loading" ? "loading" : "ready"}
          emptyState={null}
          onRowClick={(party) => setDetailId(party.id)}
          isDemo={(party) => party.isDemo}
        />
        {data && total > 0 ? (
          <nav aria-label="Páginas" className="flex flex-wrap items-center justify-between gap-2 text-sm text-muted-foreground">
            <span>
              {total === 1 ? "1 cadastro" : `${total} cadastros`} · página {page} de {pages}
            </span>
            <span className="flex gap-2">
              <Button type="button" variant="outline" size="sm" disabled={page <= 1} onClick={() => setPage((current) => current - 1)}>
                Anterior
              </Button>
              <Button type="button" variant="outline" size="sm" disabled={page >= pages} onClick={() => setPage((current) => current + 1)}>
                Próxima
              </Button>
            </span>
          </nav>
        ) : null}
      </div>
    );
  } else {
    content = (
      <ScreenState
        kind={screenKind}
        headingLevel="h2"
        action={screenKind === "error" ? { label: "Tentar de novo", onClick: () => void query.refetch() } : undefined}
      />
    );
  }

  return (
    <div className="space-y-4">
      <PageHeader title={copy.title} description={copy.description} actions={headerActions || newButton ? <>{headerActions}{newButton}</> : null} />

      <div className="grid gap-3 sm:grid-cols-[minmax(0,2fr)_minmax(0,1fr)_minmax(0,1fr)]">
        <div className="space-y-1.5">
          <Label htmlFor={searchId}>Buscar</Label>
          <div className="relative">
            <Search className="pointer-events-none absolute left-2.5 top-2.5 size-4 text-muted-foreground" aria-hidden="true" />
            <Input
              id={searchId}
              type="search"
              className="pl-8"
              placeholder="Nome, CPF/CNPJ, e-mail ou telefone"
              value={search}
              onChange={(event) => setSearch(event.target.value)}
            />
          </div>
        </div>
        <div className="space-y-1.5">
          <Label htmlFor={tagId}>Etiqueta</Label>
          <Input id={tagId} value={tag} placeholder="Ex.: atacado" onChange={(event) => setTag(event.target.value)} />
        </div>
        <div className="space-y-1.5">
          <Label htmlFor={activeId}>Situação</Label>
          <select id={activeId} className={SELECT_CLASS} value={activeFilter} onChange={(event) => setActiveFilter(event.target.value as ActiveFilter)}>
            <option value="ativos">Ativos</option>
            <option value="inativos">Inativos</option>
            <option value="todos">Todos</option>
          </select>
        </div>
      </div>

      <div aria-live="polite" className="sr-only">
        {screenKind === "ready" && data ? `${total} ${total === 1 ? "cadastro encontrado" : "cadastros encontrados"}` : ""}
      </div>

      {content}

      <PartyDetail
        partyId={detailId}
        open={detailId !== null}
        onOpenChange={(open) => {
          if (!open) setDetailId(null);
        }}
        onEdit={(party) => {
          setEditing(party);
          setFormOpen(true);
        }}
        onDeleted={() => setDetailId(null)}
      />
      <PartyForm
        open={formOpen}
        onOpenChange={setFormOpen}
        role={role}
        party={editing}
        onSaved={(party) => {
          if (!editing) setDetailId(party.id);
        }}
        onOpenExisting={(id) => {
          setFormOpen(false);
          setEditing(null);
          setDetailId(id);
        }}
      />
    </div>
  );
}
