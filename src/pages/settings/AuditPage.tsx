import { useMemo, useState, type FormEvent } from "react";
import { useCompanyZone } from "@/contexts/company-zone";
import { useInfiniteQuery } from "@tanstack/react-query";
import { Download, Filter, X } from "lucide-react";
import { Link, useSearchParams } from "react-router";

import { DataTable, type DataTableColumn } from "@/components/ds/DataTable";
import { PageHeader } from "@/components/ds/PageHeader";
import { ScreenState } from "@/components/ds/ScreenState";
import { SidePanel } from "@/components/ds/SidePanel";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { useAccess } from "@/features/access/useAccess";
import {
  AUDIT_RESOURCE_LABELS,
  REMOVED_USER_LABEL,
  actionLabel,
  auditAuthor,
  formatAuditDateTime,
  resourceLabel,
} from "@/features/audit/audit-format";
import { AUDIT_BLIND_COUNT_DETAILS, AUDIT_RESTRICTED_DETAILS, describeAuditChanges } from "@/features/audit/audit-details";
import { useAuditActorNames } from "@/features/audit/useAuditActorNames";
import { usePageTitle } from "@/hooks/usePageTitle";
import { useTenant } from "@/hooks/useTenant";
import { ApiError } from "@/lib/http/ApiError";
import {
  AUDIT_FILTER_KEYS,
  AuditApiClient,
  auditFiltersToQuery,
  type AuditEventDto,
  type AuditFilters,
} from "@/services/audit.service";

const FORBIDDEN_DESCRIPTION = "O seu perfil de acesso não inclui a auditoria. Peça acesso a quem administra a empresa: a liberação fica em Configurações › Usuários e perfis.";

const SELECT_CLASS =
  "flex h-10 w-full rounded-md border border-input bg-background px-3 py-2 text-sm text-foreground focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring";

/**
 * F1-D4 — Configurações › Auditoria: quem fez o quê, quando e onde, com filtros por período, pessoa
 * e área (todos na query string, para o link abrir a mesma consulta), "Carregar mais" pelo cursor
 * do servidor e "Exportar CSV" com os mesmos filtros. Tudo exige `audit.view` no servidor; sem ele,
 * a tela nem consulta.
 */
export function AuditPage() {
  usePageTitle("Auditoria");
  const { can } = useAccess();

  if (!can("audit", "view")) {
    return (
      <ScreenState
        kind="forbidden"
        title="Sem permissão para ver a auditoria"
        description={FORBIDDEN_DESCRIPTION}
        action={{ label: "Voltar ao Início", to: "/dashboard" }}
      />
    );
  }
  return <AuditTrailView />;
}

function filtersFromSearch(search: URLSearchParams): AuditFilters {
  const filters: AuditFilters = {};
  for (const key of AUDIT_FILTER_KEYS) {
    const value = search.get(key)?.trim();
    if (value) filters[key] = value;
  }
  return filters;
}

function saveBlob(blob: Blob, filename: string) {
  const url = URL.createObjectURL(blob);
  const anchor = document.createElement("a");
  anchor.href = url;
  anchor.download = filename;
  anchor.rel = "noopener";
  anchor.click();
  window.setTimeout(() => URL.revokeObjectURL(url), 0);
}

function exportErrorMessage(error: unknown): string {
  if (error instanceof ApiError) {
    if (error.code === "forbidden") return "O seu perfil não pode exportar a auditoria. Peça acesso a quem administra a empresa.";
    if (error.code === "validation" && error.message) return error.message;
  }
  return "Não foi possível gerar o arquivo agora. Confira a internet e tente de novo; se continuar, escolha um período menor.";
}

function AuditTrailView() {
  const companyZone = useCompanyZone();
  const { tenant } = useTenant();
  const companyId = tenant?.company?.id ?? "";
  const [searchParams, setSearchParams] = useSearchParams();
  const applied = useMemo(() => filtersFromSearch(searchParams), [searchParams]);
  const hasFilters = Object.keys(applied).length > 0;
  const [selected, setSelected] = useState<AuditEventDto | null>(null);
  const [notice, setNotice] = useState("");
  const [exportError, setExportError] = useState("");
  const [exporting, setExporting] = useState(false);

  const listQuery = useInfiniteQuery({
    queryKey: ["audit", companyId, "list", applied],
    queryFn: ({ pageParam }) => AuditApiClient.list(applied, pageParam),
    initialPageParam: undefined as string | undefined,
    getNextPageParam: (last) => last.nextCursor ?? undefined,
  });
  const { nameOf, members, ready: namesReady } = useAuditActorNames();

  const applyFilters = (next: AuditFilters) => {
    setNotice("");
    setExportError("");
    setSearchParams(auditFiltersToQuery(next));
  };

  const exportCsv = async () => {
    setExporting(true);
    setNotice("");
    setExportError("");
    try {
      const blob = await AuditApiClient.exportCsv(applied);
      const range = [applied.from, applied.to].filter(Boolean).join("-a-");
      saveBlob(blob, `auditoria${range ? `-${range}` : ""}.csv`);
      setNotice("Arquivo da auditoria baixado. Ele abre no Excel ou no Google Planilhas.");
    } catch (error) {
      setExportError(exportErrorMessage(error));
    } finally {
      setExporting(false);
    }
  };

  const columns: DataTableColumn<AuditEventDto>[] = [
    { id: "quando", header: "Quando", cell: (event) => formatAuditDateTime(event.occurredAt, companyZone), className: "whitespace-nowrap" },
    { id: "quem", header: "Quem", cell: (event) => auditAuthor(event, nameOf(event)) },
    { id: "oque", header: "O que aconteceu", cell: (event) => event.summary || actionLabel(event.action) },
    { id: "area", header: "Área", cell: (event) => resourceLabel(event.resource) },
  ];

  const header = (
    <PageHeader
      title="Auditoria"
      description="Quem fez o quê e quando nesta empresa. Ninguém consegue apagar nem alterar estes registros."
      actions={
        <Button type="button" variant="outline" onClick={() => void exportCsv()} disabled={exporting}>
          <Download className="mr-1.5 h-4 w-4" aria-hidden="true" />
          {exporting ? "Gerando arquivo…" : "Exportar CSV"}
        </Button>
      }
    />
  );

  let body;
  if (listQuery.isPending || !namesReady) {
    body = <ScreenState kind="loading" title="Carregando a auditoria…" />;
  } else if (listQuery.isError) {
    const forbidden = listQuery.error instanceof ApiError && listQuery.error.code === "forbidden";
    body = forbidden ? (
      <ScreenState
        kind="forbidden"
        headingLevel="h2"
        title="Sem permissão para ver a auditoria"
        description={FORBIDDEN_DESCRIPTION}
        action={{ label: "Voltar ao Início", to: "/dashboard" }}
      />
    ) : (
      <ScreenState
        kind="error"
        headingLevel="h2"
        title="Não foi possível carregar a auditoria"
        description="O servidor não respondeu. Confira a internet e tente de novo; se usou filtros de data, confira as datas."
        action={{ label: "Tentar de novo", onClick: () => void listQuery.refetch() }}
      />
    );
  } else {
    const rows = listQuery.data.pages.flatMap((page) => page.items);
    body = (
      <div className="space-y-4">
        <DataTable
          label="Eventos da auditoria"
          columns={columns}
          rows={rows}
          getRowId={(event) => event.id}
          state="ready"
          onRowClick={setSelected}
          emptyState={
            <ScreenState
              kind="empty"
              headingLevel="h2"
              title={hasFilters ? "Nada registrado com estes filtros" : "Nada registrado ainda"}
              description={
                hasFilters
                  ? "Amplie o período ou escolha outra pessoa ou área."
                  : "Quando alguém criar, alterar ou excluir algo nesta empresa, aparece aqui."
              }
              action={hasFilters ? { label: "Ver todos os eventos", onClick: () => applyFilters({}) } : { label: "Atualizar", onClick: () => void listQuery.refetch() }}
            />
          }
        />
        {listQuery.hasNextPage ? (
          <div className="flex justify-center">
            <Button
              type="button"
              variant="outline"
              onClick={() => void listQuery.fetchNextPage()}
              disabled={listQuery.isFetchingNextPage}
            >
              {listQuery.isFetchingNextPage ? "Carregando…" : "Carregar mais"}
            </Button>
          </div>
        ) : null}
      </div>
    );
  }

  return (
    <div className="space-y-6">
      {header}
      <AuditFiltersForm
        key={searchParams.toString()}
        initial={applied}
        members={members}
        hasFilters={hasFilters}
        onApply={applyFilters}
      />
      <p role="status" aria-live="polite" className={notice ? "rounded-md border border-border bg-secondary/40 px-3 py-2 text-sm" : "sr-only"}>
        {notice}
      </p>
      {exportError ? (
        <p role="alert" className="rounded-md border border-destructive/40 bg-destructive/10 px-3 py-2 text-sm text-foreground">
          {exportError}
        </p>
      ) : null}
      {body}
      <AuditEventPanel
        event={selected}
        who={selected ? auditAuthor(selected, nameOf(selected)) : ""}
        onClose={() => setSelected(null)}
      />
    </div>
  );
}

interface AuditFiltersFormProps {
  initial: AuditFilters;
  members: ReadonlyArray<{ id: string; name: string }>;
  hasFilters: boolean;
  onApply: (filters: AuditFilters) => void;
}

function AuditFiltersForm({ initial, members, hasFilters, onApply }: AuditFiltersFormProps) {
  const [draft, setDraft] = useState<AuditFilters>(initial);
  const [dateError, setDateError] = useState("");
  const set = (key: keyof AuditFilters) => (value: string) => {
    setDateError("");
    setDraft((current) => ({ ...current, [key]: value }));
  };

  const people = useMemo(() => {
    const list = [...members].sort((a, b) => a.name.localeCompare(b.name, "pt-BR"));
    // Link com uma pessoa que não está mais na empresa: a opção continua existindo.
    if (initial.actorId && !list.some((member) => member.id === initial.actorId)) {
      list.push({ id: initial.actorId, name: REMOVED_USER_LABEL });
    }
    return list;
  }, [members, initial.actorId]);

  const areas = useMemo(
    () => Object.entries(AUDIT_RESOURCE_LABELS).sort(([, a], [, b]) => a.localeCompare(b, "pt-BR")),
    [],
  );

  const submit = (event: FormEvent) => {
    event.preventDefault();
    if (draft.from && draft.to && draft.from > draft.to) {
      setDateError("A data de início vem depois da data final. Troque as datas e filtre de novo.");
      return;
    }
    // `recordId` só chega por link (histórico de um registro) e fica até limpar os filtros.
    onApply({ ...draft, recordId: initial.recordId });
  };

  return (
    <form onSubmit={submit} aria-label="Filtros da auditoria" className="grid gap-3 rounded-lg border border-border bg-card p-4 sm:grid-cols-2 lg:grid-cols-[repeat(4,minmax(0,1fr))_auto]">
      <div className="space-y-1.5">
        <Label htmlFor="auditoria-de">De</Label>
        <Input
          id="auditoria-de"
          type="date"
          value={draft.from ?? ""}
          onChange={(event) => set("from")(event.target.value)}
          aria-invalid={dateError ? true : undefined}
          aria-describedby={dateError ? "auditoria-datas-erro" : undefined}
        />
      </div>
      <div className="space-y-1.5">
        <Label htmlFor="auditoria-ate">Até</Label>
        <Input id="auditoria-ate" type="date" value={draft.to ?? ""} onChange={(event) => set("to")(event.target.value)} />
      </div>
      <div className="space-y-1.5">
        <Label htmlFor="auditoria-pessoa">Pessoa</Label>
        <select id="auditoria-pessoa" className={SELECT_CLASS} value={draft.actorId ?? ""} onChange={(event) => set("actorId")(event.target.value)}>
          <option value="">Todas as pessoas</option>
          {people.map((member) => (
            <option key={member.id} value={member.id}>{member.name}</option>
          ))}
        </select>
      </div>
      <div className="space-y-1.5">
        <Label htmlFor="auditoria-area">Área</Label>
        <select id="auditoria-area" className={SELECT_CLASS} value={draft.resource ?? ""} onChange={(event) => set("resource")(event.target.value)}>
          <option value="">Todas as áreas</option>
          {areas.map(([value, label]) => (
            <option key={value} value={value}>{label}</option>
          ))}
        </select>
      </div>
      <div className="flex flex-wrap items-end gap-2">
        <Button type="submit">
          <Filter className="mr-1.5 h-4 w-4" aria-hidden="true" />
          Filtrar
        </Button>
        {hasFilters ? (
          <Button type="button" variant="ghost" onClick={() => onApply({})}>
            <X className="mr-1.5 h-4 w-4" aria-hidden="true" />
            Limpar filtros
          </Button>
        ) : null}
      </div>
      {dateError ? (
        <p id="auditoria-datas-erro" role="alert" className="text-sm text-destructive sm:col-span-2 lg:col-span-5">
          {dateError}
        </p>
      ) : null}
      {initial.recordId ? (
        <p className="text-sm text-muted-foreground sm:col-span-2 lg:col-span-5">
          Mostrando só o histórico de um registro. Use “Limpar filtros” para ver tudo.
        </p>
      ) : null}
    </form>
  );
}

function AuditEventPanel({ event, who, onClose }: { event: AuditEventDto | null; who: string; onClose: () => void }) {
  const companyZone = useCompanyZone();
  // F1-FIX5: dado pessoal aparece como "alterado", sem valor; área que o perfil não vê vem sem detalhes.
  const changes = describeAuditChanges(event?.changes, companyZone);
  return (
    <SidePanel open={event !== null} onOpenChange={(open) => { if (!open) onClose(); }} title="Detalhe do evento">
      {event ? (
        <div className="space-y-4 text-sm">
          <dl className="grid grid-cols-[auto_minmax(0,1fr)] gap-x-4 gap-y-2">
            <dt className="text-muted-foreground">Quando</dt>
            <dd>{formatAuditDateTime(event.occurredAt, companyZone)}</dd>
            <dt className="text-muted-foreground">Quem</dt>
            <dd>{who}</dd>
            <dt className="text-muted-foreground">O que aconteceu</dt>
            <dd className="break-words">{event.summary || actionLabel(event.action)}</dd>
            <dt className="text-muted-foreground">Área</dt>
            <dd>{resourceLabel(event.resource)}</dd>
            {event.requestId ? (
              <>
                <dt className="text-muted-foreground">Código da requisição</dt>
                <dd className="break-all font-mono text-xs">{event.requestId}</dd>
              </>
            ) : null}
          </dl>
          {event.restricted ? (
            <p className="rounded-md bg-secondary/40 px-3 py-2 text-muted-foreground">{AUDIT_RESTRICTED_DETAILS}</p>
          ) : null}
          {!event.restricted && event.blindCount ? (
            <p className="rounded-md bg-secondary/40 px-3 py-2 text-muted-foreground">{AUDIT_BLIND_COUNT_DETAILS}</p>
          ) : null}
          {!event.restricted && changes.length > 0 ? (
            <section aria-labelledby="auditoria-mudancas" className="space-y-2">
              <h2 id="auditoria-mudancas" className="text-base font-semibold">O que mudou</h2>
              <ul className="space-y-1">
                {changes.map((line) => (
                  <li key={line} className="break-words rounded-md bg-secondary/40 px-3 py-2">{line}</li>
                ))}
              </ul>
            </section>
          ) : null}
          {event.recordId && !event.restricted ? (
            <Button asChild variant="outline" size="sm">
              <Link
                to={`?${new URLSearchParams({ resource: event.resource, recordId: event.recordId }).toString()}`}
                onClick={onClose}
              >
                Ver todo o histórico deste registro
              </Link>
            </Button>
          ) : null}
        </div>
      ) : null}
    </SidePanel>
  );
}
