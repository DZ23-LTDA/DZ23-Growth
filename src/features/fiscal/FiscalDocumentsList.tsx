import { useEffect, useMemo, useState } from "react";
import { Link } from "react-router";

import { ScreenState } from "@/components/ds/ScreenState";
import { useWideLayout } from "@/components/ds/useWideLayout";
import { Button } from "@/components/ui/button";
import { useAccess } from "@/features/access/useAccess";
import { usePartyClients } from "@/features/parties/lookups";
import { useRecordFromUrl } from "@/features/search/useRecordFromUrl";

import { MAX_SELECTION_DOCUMENTS, fiscalErrorInfo, type FiscalDocument, type FiscalDocumentModel, type FiscalListParams } from "./api";
import { FiscalCounters } from "./FiscalCounters";
import { FiscalFilters } from "./FiscalFilters";
import { NO_FISCAL_FILTERS, type FiscalFilterValues } from "./filter-values";
import { FiscalEnvironmentSeal, FiscalStatusBadge } from "./FiscalStatusBadge";
import { brl, dateBr, shortReason } from "./format";
import { useFiscalDocuments, useFiscalEstablishments, useFiscalSetupGaps, useSelectionDownload } from "./hooks";
import { FISCAL_SETUP_PATH, SALES_PATH, fiscalDocumentPath } from "./paths";
import { modelLabel } from "./tabs";

export const FISCAL_PAGE_SIZE = 50;
const NO_NOTES: readonly FiscalDocument[] = [];

/** Situações em que a nota pode ser corrigida e reenviada (o servidor aceita a tentativa nova só nestas). */
const CAN_RETRY = ["rejeitada", "denegada", "erro_envio"] as const;

function useDebounced<T>(value: T, delay: number): T {
  const [debounced, setDebounced] = useState(value);
  useEffect(() => {
    // Junção F5 O8: sem relógio quando nada mudou (na montagem o valor já é o atrasado); o `setState` inútil 300 ms depois
    // chegava no meio da análise de acessibilidade sob carga e gerava aviso de act intermitente na suíte inteira.
    if (Object.is(value, debounced)) return undefined;
    const timer = window.setTimeout(() => setDebounced(value), delay);
    return () => window.clearTimeout(timer);
  }, [value, delay, debounced]);
  return debounced;
}

/** "Série-Nº" da nota; sem número ainda (processando), diz que está aguardando. */
function numberLabel(note: FiscalDocument): string {
  if (!note.number) return "Aguardando número";
  return note.series ? `${note.series}-${note.number}` : note.number;
}

export interface FiscalDocumentsListProps {
  /** Modelo da aba; sem ele, todas as notas. Cada aba monta a própria lista (filtros, página e seleção começam do zero). */
  type?: FiscalDocumentModel | undefined;
  /** Vários modelos na mesma aba ("Serviço (NFS-e)" = NFS-e municipal e Nacional); o servidor filtra. */
  types?: readonly FiscalDocumentModel[] | undefined;
}

/**
 * F4-I1 — notas fiscais emitidas: totalizadores do período, filtros, lista (tabela larga; cartões em 390 px), seleção
 * para baixar XML/PDF e os estados de carregando, vazio (com o próximo passo), erro (com a próxima ação) e sem permissão.
 * Estado, número, valor e totais vêm do servidor; a tela só mostra.
 */
export function FiscalDocumentsList({ type, types }: FiscalDocumentsListProps) {
  const { can } = useAccess();
  const wide = useWideLayout();
  const canCreate = can("fiscal", "create");
  const canSetup = can("fiscal_setup", "view");
  const canSeeCustomers = can("customers");

  const [filters, setFilters] = useState<FiscalFilterValues>(NO_FISCAL_FILTERS);
  const [page, setPage] = useState(1);
  const [selected, setSelected] = useState<Map<string, FiscalDocument>>(new Map());
  const [highlightedId, setHighlightedId] = useState<string | null>(null);
  const q = useDebounced(filters.q.trim(), 300);


  const params: FiscalListParams = {
    limit: FISCAL_PAGE_SIZE,
    offset: (page - 1) * FISCAL_PAGE_SIZE,
    ...(types && types.length > 1 ? { types: [...types] } : type ? { type } : {}),
    ...(filters.status ? { status: filters.status } : {}),
    ...(filters.from ? { from: filters.from } : {}),
    ...(filters.to ? { to: filters.to } : {}),
    ...(filters.establishmentId ? { establishmentId: filters.establishmentId } : {}),
    ...(filters.partyId ? { recipientPartyId: filters.partyId } : {}),
    ...(q ? { search: q } : {}),
  };
  const query = useFiscalDocuments(params);
  const establishments = useFiscalEstablishments(canSetup);
  // F1-FIX9: a lista de clientes só é pedida para quem vê clientes (um 403 abria o aviso global "Acesso restrito").
  const customers = usePartyClients("customer", { enabled: canSeeCustomers });
  const customerNames = useMemo(() => new Map((customers.data ?? []).map((client) => [client.id, client.name])), [customers.data]);
  const batch = useSelectionDownload();

  const items = useMemo(() => query.data?.items ?? NO_NOTES, [query.data]);
  const filtered = JSON.stringify({ ...filters, q }) !== JSON.stringify(NO_FISCAL_FILTERS);
  const emptyAndClean = query.isSuccess && items.length === 0 && !filtered && page === 1;
  const setup = useFiscalSetupGaps({ enabled: emptyAndClean, canSetup });

  const patch = (next: Partial<FiscalFilterValues>) => {
    setFilters((current) => ({ ...current, ...next }));
    setPage(1);
    setSelected(new Map());
  };

  // F1-G3: a paleta leva à nota achada (`?registro=`): destaca a linha e rola até ela.
  useRecordFromUrl({ records: items, ready: query.isSuccess, onOpen: (note) => setHighlightedId(note.id) });
  useEffect(() => {
    if (!highlightedId) return;
    // Uma cópia na tabela (tela larga) e outra na lista (celular): rola até a que está visível.
    const targets = window.document.querySelectorAll<HTMLElement>(`[data-fiscal-document-id="${CSS.escape(highlightedId)}"]`);
    [...targets].find((element) => element.getClientRects().length > 0)?.scrollIntoView?.({ block: "center" });
  }, [highlightedId, items]);

  const toggle = (note: FiscalDocument) => setSelected((current) => {
    const next = new Map(current);
    if (next.has(note.id)) next.delete(note.id);
    else next.set(note.id, note);
    return next;
  });
  const allChosen = items.length > 0 && items.every((note) => selected.has(note.id));
  const toggleAll = () => setSelected(allChosen ? new Map() : new Map(items.map((note) => [note.id, note])));

  const clientName = (note: FiscalDocument): string => {
    if (note.recipientPartyId === null) return "Consumidor não identificado";
    return customerNames.get(note.recipientPartyId) ?? "Cliente cadastrado";
  };

  const chosen = [...selected.values()];
  const tooMany = chosen.length > MAX_SELECTION_DOCUMENTS;
  const download = () => batch.mutate(chosen.map((note) => note.id));
  const batchResult = batch.data;
  const batchMessage = batch.isError
    ? fiscalErrorInfo(batch.error, "Não foi possível preparar o arquivo. Tente de novo.").message
    : batchResult
      ? [
          `Arquivo .zip com ${batchResult.files} ${batchResult.files === 1 ? "arquivo" : "arquivos"} de ${batchResult.documents} ${batchResult.documents === 1 ? "nota" : "notas"} enviado para download.`,
          batchResult.missing.length > 0 ? `${batchResult.missing.length} ${batchResult.missing.length === 1 ? "nota ainda sem arquivo guardado" : "notas ainda sem arquivo guardado"}.` : "",
        ].filter(Boolean).join(" ")
      : "";

  const retryLink = (note: FiscalDocument) => (
    canCreate && (CAN_RETRY as readonly string[]).includes(note.status) ? (
      <Link
        to={fiscalDocumentPath(note.id)}
        aria-label={`Corrigir e reenviar a nota ${numberLabel(note)}`}
        className="text-sm font-medium text-primary underline underline-offset-4"
      >
        Corrigir e reenviar
      </Link>
    ) : null
  );
  const situation = (note: FiscalDocument) => (
    <div className="space-y-1">
      <div className="flex flex-wrap items-center gap-1.5">
        <FiscalStatusBadge status={note.status} />
        <FiscalEnvironmentSeal environment={note.environment} />
      </div>
      {note.rejection ? <p className="text-xs text-muted-foreground">{shortReason(note.rejection.message)}</p> : null}
      {retryLink(note)}
    </div>
  );
  const openLink = (note: FiscalDocument) => (
    <Link
      to={fiscalDocumentPath(note.id)}
      aria-label={`Abrir a nota ${numberLabel(note)}`}
      className="font-medium underline-offset-4 hover:underline focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
    >
      {numberLabel(note)}
    </Link>
  );

  const body = () => {
    if (query.isPending) return <ScreenState kind="loading" title="Carregando as notas fiscais…" />;
    if (query.isError) {
      const info = fiscalErrorInfo(query.error);
      return info.forbidden ? (
        <ScreenState kind="forbidden" headingLevel="h2" description="O seu perfil de acesso não inclui as notas fiscais. Peça acesso a quem administra a empresa." />
      ) : (
        <ScreenState kind="error" headingLevel="h2" title="Não foi possível carregar as notas fiscais" description={info.message} action={{ label: "Tentar de novo", onClick: () => void query.refetch() }} />
      );
    }
    if (items.length === 0) {
      if (filtered) {
        return (
          <ScreenState
            kind="empty"
            headingLevel="h2"
            title="Nenhuma nota com estes filtros"
            description="Tente outro período ou limpe a busca."
            action={{ label: "Limpar filtros", onClick: () => patch(NO_FISCAL_FILTERS) }}
          />
        );
      }
      return (
        <div className="space-y-4">
          <ScreenState
            kind="empty"
            headingLevel="h2"
            title="Nenhuma nota fiscal emitida ainda"
            description={canCreate ? "Quando a primeira nota for emitida, ela aparece aqui com o estado e os totais do período." : "Quando houver notas emitidas, elas aparecem aqui."}
            {...(canCreate ? { action: { label: "Emita a primeira nota a partir de uma venda", to: SALES_PATH } } : {})}
          />
          {setup.ready && setup.gaps.length > 0 ? (
            <section aria-labelledby="fiscal-setup-title" className="space-y-2 rounded-lg border border-warning/40 bg-warning/5 p-4">
              <h2 id="fiscal-setup-title" className="text-sm font-semibold">Falta configurar a emissão</h2>
              <ul className="list-disc space-y-1 pl-5 text-sm">
                {setup.gaps.map((gap) => (
                  <li key={gap.id}>{canSetup ? <Link to={gap.to} className="underline underline-offset-2 focus-visible:rounded-sm focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring">{gap.text}</Link> : gap.text}</li>
                ))}
              </ul>
              {canSetup ? (
                <Button asChild size="sm" variant="outline"><Link to={FISCAL_SETUP_PATH}>Configure a emissão</Link></Button>
              ) : (
                <p className="text-sm text-muted-foreground">Peça a quem administra a empresa para configurar a emissão.</p>
              )}
            </section>
          ) : null}
        </div>
      );
    }
    if (!wide) {
      return (
        <ul data-testid="fiscal-mobile-list" aria-label="Notas fiscais" className="space-y-3">
          {items.map((note) => (
            <li key={note.id}>
              <article
                aria-label={`Nota ${numberLabel(note)}`}
                data-fiscal-document-id={note.id}
                aria-current={highlightedId === note.id ? "true" : undefined}
                className={highlightedId === note.id ? "space-y-2 rounded-lg border border-primary bg-primary/10 p-3" : "space-y-2 rounded-lg border border-border p-3"}
              >
                <div className="flex items-start gap-3">
                  <label className="ux-caixa-alvo"><input type="checkbox" className="size-5 accent-primary" aria-label={`Selecionar a nota ${numberLabel(note)}`} checked={selected.has(note.id)} onChange={() => toggle(note)} /></label>
                  <div className="min-w-0 flex-1 space-y-1">
                    <p className="break-words text-sm font-semibold">{openLink(note)}</p>
                    <p className="text-sm text-muted-foreground">{clientName(note)}</p>
                    <p className="text-xs text-muted-foreground">{`${modelLabel(note.type)} · Emissão ${dateBr(note.factDate)}`}</p>
                  </div>
                  <p className="shrink-0 text-sm font-semibold tabular-nums">{brl(note.totals.documentCents)}</p>
                </div>
                {situation(note)}
              </article>
            </li>
          ))}
        </ul>
      );
    }
    return (
      <div className="rounded-lg border border-border">
        <table data-testid="fiscal-desktop-table" aria-label="Notas fiscais" className="w-full text-sm">
          <thead className="bg-muted/50 text-left text-xs uppercase tracking-wide text-muted-foreground">
            <tr>
              <th scope="col" className="w-10 px-3 py-2">
                <label className="ux-caixa-alvo"><input type="checkbox" className="size-4 accent-primary" aria-label="Selecionar todas as notas desta página" checked={allChosen} onChange={toggleAll} /></label>
              </th>
              <th scope="col" className="px-3 py-2">Série-Nº</th>
              <th scope="col" className="px-3 py-2">Emissão</th>
              <th scope="col" className="px-3 py-2">Cliente</th>
              <th scope="col" className="px-3 py-2">Tipo</th>
              <th scope="col" className="px-3 py-2">Situação</th>
              <th scope="col" className="px-3 py-2 text-right">Valor</th>
            </tr>
          </thead>
          <tbody className="divide-y divide-border">
            {items.map((note) => (
              <tr
                key={note.id}
                data-fiscal-document-id={note.id}
                aria-current={highlightedId === note.id ? "true" : undefined}
                className={highlightedId === note.id ? "bg-primary/10" : selected.has(note.id) ? "bg-primary/5" : undefined}
              >
                <td className="px-3 py-2 align-top">
                  <label className="ux-caixa-alvo"><input type="checkbox" className="size-4 accent-primary" aria-label={`Selecionar a nota ${numberLabel(note)}`} checked={selected.has(note.id)} onChange={() => toggle(note)} /></label>
                </td>
                <td className="whitespace-nowrap px-3 py-2 align-top">{openLink(note)}</td>
                <td className="whitespace-nowrap px-3 py-2 align-top">{dateBr(note.factDate)}</td>
                <td className="max-w-[16rem] px-3 py-2 align-top"><span className="block truncate" title={clientName(note)}>{clientName(note)}</span></td>
                <td className="whitespace-nowrap px-3 py-2 align-top">{modelLabel(note.type)}</td>
                <td className="px-3 py-2 align-top">{situation(note)}</td>
                <td className="whitespace-nowrap px-3 py-2 text-right align-top tabular-nums">{brl(note.totals.documentCents)}</td>
              </tr>
            ))}
          </tbody>
        </table>
      </div>
    );
  };

  const total = query.data?.total ?? 0;
  const lastPage = Math.max(1, Math.ceil(total / FISCAL_PAGE_SIZE));

  return (
    <div className="space-y-4">
      {query.data ? <FiscalCounters counters={query.data.counters} total={total} statusFiltered={Boolean(filters.status)} /> : null}
      <FiscalFilters
        values={filters}
        onChange={patch}
        onClear={() => patch(NO_FISCAL_FILTERS)}
        filtered={filtered}
        establishments={establishments.data ?? []}
        canPickCustomer={canSeeCustomers}
      />

      {chosen.length > 0 ? (
        <div role="region" aria-label="Ações em lote" className="flex flex-wrap items-center gap-2 rounded-lg border border-border bg-muted/40 p-3">
          <p className="text-sm font-medium">{chosen.length === 1 ? "1 nota selecionada" : `${chosen.length} notas selecionadas`}</p>
          <Button type="button" size="sm" variant="outline" disabled={tooMany || batch.isPending} onClick={download}>Baixar XML e PDF (.zip)</Button>
          <Button type="button" size="sm" variant="ghost" onClick={() => setSelected(new Map())}>Limpar seleção</Button>
          {tooMany ? <p className="w-full text-xs text-muted-foreground">{`Escolha até ${MAX_SELECTION_DOCUMENTS} notas por vez; para o mês inteiro, use a exportação por competência.`}</p> : null}
        </div>
      ) : null}
      <p role="status" className="text-sm text-muted-foreground empty:hidden">{batch.isPending ? "Preparando os arquivos…" : batchMessage}</p>

      {body()}

      {query.isSuccess && total > FISCAL_PAGE_SIZE ? (
        <nav aria-label="Páginas" className="flex items-center justify-between gap-2">
          <Button type="button" size="sm" variant="outline" disabled={page <= 1} onClick={() => setPage((current) => current - 1)}>Anterior</Button>
          <p className="text-sm text-muted-foreground">{`Página ${page} de ${lastPage}`}</p>
          <Button type="button" size="sm" variant="outline" disabled={page >= lastPage} onClick={() => setPage((current) => current + 1)}>Próxima</Button>
        </nav>
      ) : null}
    </div>
  );
}
