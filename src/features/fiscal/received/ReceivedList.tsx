import { useMemo, useRef, useState } from "react";
import { Link, useSearchParams } from "react-router";

import { useEstablishmentZones } from "../establishment-zone";
import { ScreenState } from "@/components/ds/ScreenState";
import { useWideLayout } from "@/components/ds/useWideLayout";
import { Button } from "@/components/ui/button";
import { useAccess } from "@/features/access/useAccess";
import { useBusinessDay } from "@/hooks/useBusinessDay";

import { EventSendingInfo } from "../EventSendingInfo";
import { FiscalEnvironmentSeal } from "../FiscalStatusBadge";
import { brl, dateBr } from "../format";
import { useFiscalEstablishments } from "../hooks";

import { payableLink, receivedErrorInfo, type ManifestKind, type ReceivedAlert, type ReceivedListParams, type ReceivedNote } from "./api";
import { CreatePayableDialog } from "./CreatePayableDialog";
import { useCaptureReceived, useCaptureTargets, useDownloadReceivedXml, useReceivedAlerts, useReceivedList } from "./hooks";
import {
  MANIFESTATION_STATUS_LABELS,
  MANIFEST_BUTTONS,
  PROVIDER_STATUS_LABELS,
  availableActions,
  awaitsConclusion,
  cnpjText,
  deadlineView,
  issuedOn,
  type DeadlineTone,
} from "./labels";
import { ManifestDialog } from "./ManifestDialog";
import { ProductImportDialog } from "./ProductImportDialog";

export const RECEIVED_PAGE_SIZE = 50;
const NO_NOTES: readonly ReceivedNote[] = [];
const NO_ESTABLISHMENTS: readonly { id: string; name: string; active: boolean }[] = [];

type Filter = "a_manifestar" | "vence_7_dias";
type OpenDialog = { type: "manifest"; note: ReceivedNote; kind: ManifestKind } | { type: "payable"; note: ReceivedNote } | { type: "products"; note: ReceivedNote } | null;
type Notice = { tone: "info" | "error"; text: string } | null;

/** Valor da nota: o que o fornecedor cobra (nota de 2027 em diante, com CBS e IBS) ou o total da nota. FIX-CUSTO-2027. */
function amountText(note: ReceivedNote): string {
  const cents = note.amountDue?.cents ?? note.totalCents;
  return cents === null ? "—" : brl(cents);
}

/** O link do Início e do sino abre a aba já filtrada (`?filtro=a_manifestar` ou `vence_7_dias`; `sem_conta` liga o outro filtro). */
function filtersFromUrl(raw: string | null): { filter: Filter | null; withoutPayable: boolean } {
  if (raw === "a_manifestar" || raw === "vence_7_dias") return { filter: raw, withoutPayable: false };
  return { filter: null, withoutPayable: raw === "sem_conta" };
}

const TONE_CLASSES: Record<DeadlineTone, string> = {
  danger: "bg-danger/10 text-danger",
  warning: "bg-warning/10 text-warning",
  neutral: "text-muted-foreground",
};
const TONE_RANK: Record<DeadlineTone, number> = { neutral: 0, warning: 1, danger: 2 };
const ALERT_TONE: Record<ReceivedAlert["thresholdDays"], DeadlineTone> = { 7: "warning", 3: "danger", 1: "danger" };

/**
 * F4-I4 — notas fiscais recebidas (distribuição DF-e): emitente, valor, emissão, situação da manifestação e o PRAZO em destaque
 * ("vence em 3 dias"), com os filtros "a manifestar", "vence em 7 dias" e "sem conta a pagar". Por nota: ciência, confirmar,
 * desconhecer, operação não realizada, baixar o XML guardado e lançar a conta a pagar sugerida. "Buscar agora" consulta a fonte.
 * Tabela em tela larga e cartões em 390 px. Estado, prazo, contadores e o que cabe vêm do servidor; a tela só mostra.
 */
export function ReceivedList() {
  const zoneOf = useEstablishmentZones();
  const { can } = useAccess();
  const wide = useWideLayout();
  const [search] = useSearchParams();
  const canView = can("fiscal_received", "view");
  const canManifest = can("fiscal_received", "edit");
  const canLaunch = can("fiscal_received", "create") && can("finance_payables", "create");
  // Importar os produtos cria produtos no catálogo: pede criar notas recebidas E produtos (o servidor confere os dois).
  const canImport = can("fiscal_received", "create") && can("products", "create");
  const canSetup = can("fiscal_setup", "view");

  const initial = useMemo(() => filtersFromUrl(search.get("filtro")), [search]);
  const [filter, setFilter] = useState<Filter | null>(initial.filter);
  const [withoutPayable, setWithoutPayable] = useState(initial.withoutPayable);
  const [page, setPage] = useState(1);
  const [dialog, setDialog] = useState<OpenDialog>(null);
  const [notice, setNotice] = useState<Notice>(null);
  const captureBusy = useRef(false);
  const downloadBusy = useRef(false);

  const params: ReceivedListParams = {
    limit: RECEIVED_PAGE_SIZE,
    offset: (page - 1) * RECEIVED_PAGE_SIZE,
    ...(filter ? { manifestation: filter } : {}),
    ...(withoutPayable ? { payable: "sem" } : {}),
  };
  const query = useReceivedList(params, canView);
  const alerts = useReceivedAlerts(canView);
  const establishments = useFiscalEstablishments(canView && canSetup);
  const targets = useCaptureTargets(canView && canManifest);
  const capture = useCaptureReceived();
  const download = useDownloadReceivedXml();

  const items = query.data?.items ?? NO_NOTES;
  const filtered = filter !== null || withoutPayable;
  const today = useBusinessDay().today; // FUSO-TELAS (J3): o dia da EMPRESA; sem o fuso lido o prazo não aparece.
  const alertByNote = useMemo(() => {
    // Vale o aviso mais urgente de cada nota (7, 3, 1 dia: o menor limiar é o mais perto do prazo).
    const map = new Map<string, ReceivedAlert>();
    for (const alert of alerts.data?.alerts ?? []) {
      const current = map.get(alert.receivedId);
      if (!current || alert.thresholdDays < current.thresholdDays) map.set(alert.receivedId, alert);
    }
    return map;
  }, [alerts.data]);

  const activeEstablishments = (establishments.data ?? NO_ESTABLISHMENTS).filter((item) => item.active);
  const establishmentName = (id: string): string | null => (establishments.data ?? NO_ESTABLISHMENTS).find((item) => item.id === id)?.name ?? null;
  // FIX-O13 (item 4): os estabelecimentos vêm da própria captura (quem manifesta, como o comprador, não vê as configurações
  // fiscais); se essa leitura falhar, os ativos da configuração ou, por fim, os que as notas já mostram.
  const fromServer = (targets.data ?? []).map((item) => item.id);
  const captureTargets = fromServer.length > 0 ? fromServer
    : activeEstablishments.length > 0 ? activeEstablishments.map((item) => item.id) : [...new Set(items.map((note) => note.establishmentId))];

  const choose = (next: Filter) => {
    setFilter((current) => (current === next ? null : next));
    setPage(1);
  };
  const clearFilters = () => {
    setFilter(null);
    setWithoutPayable(false);
    setPage(1);
  };

  const searchNow = async () => {
    if (captureBusy.current || captureTargets.length === 0) return;
    captureBusy.current = true;
    setNotice(null);
    try {
      const summary = await capture.mutateAsync(captureTargets);
      const news = summary.inserted === 1 ? "1 nota nova" : `${summary.inserted} notas novas`;
      const failed = summary.failures.length > 0 ? ` Um estabelecimento não respondeu: ${summary.failures[0]!.message}` : "";
      setNotice({ tone: "info", text: `Busca concluída: ${news}.${failed}` });
    } catch (error) {
      setNotice({ tone: "error", text: receivedErrorInfo(error, "Não foi possível buscar as notas agora. Tente de novo em instantes.").message });
    } finally {
      captureBusy.current = false;
    }
  };

  const downloadXml = async (note: ReceivedNote) => {
    if (downloadBusy.current) return;
    downloadBusy.current = true;
    setNotice(null);
    try {
      await download.mutateAsync({ id: note.id, accessKey: note.accessKey });
    } catch (error) {
      setNotice({ tone: "error", text: receivedErrorInfo(error, "Não foi possível baixar o XML. Tente de novo.").message });
    } finally {
      downloadBusy.current = false;
    }
  };

  if (!canView) {
    return <ScreenState kind="forbidden" headingLevel="h2" description="O seu perfil de acesso não inclui as notas recebidas. Peça acesso a quem administra a empresa." />;
  }

  const issuerOf = (note: ReceivedNote): string => note.issuerName ?? cnpjText(note.issuerCnpj);

  const issuerBlock = (note: ReceivedNote) => (
    <div className="min-w-0 space-y-0.5">
      <p className="break-words font-medium">{issuerOf(note)}</p>
      {note.issuerName ? <p className="text-xs text-muted-foreground">{cnpjText(note.issuerCnpj)}</p> : null}
    </div>
  );

  const situationBlock = (note: ReceivedNote) => (
    <div className="space-y-1">
      <p>{MANIFESTATION_STATUS_LABELS[note.manifestationStatus]}</p>
      {note.providerStatus !== "autorizada" ? <p className="text-xs text-muted-foreground">{PROVIDER_STATUS_LABELS[note.providerStatus]}</p> : null}
      <FiscalEnvironmentSeal environment={note.environment} />
      <EventSendingInfo sending={note.sending} />
    </div>
  );

  const deadlineBlock = (note: ReceivedNote) => {
    if (!awaitsConclusion(note)) return <span className="text-muted-foreground">—</span>;
    const view = deadlineView(note.manifestationDeadline, today);
    if (!view) return <span className="text-muted-foreground">Sem prazo conferido</span>;
    const alert = alertByNote.get(note.id);
    // O alerta que o servidor gravou só reforça: nunca baixa a urgência que o prazo da própria nota já mostra.
    const tone = alert && TONE_RANK[ALERT_TONE[alert.thresholdDays]] > TONE_RANK[view.tone] ? ALERT_TONE[alert.thresholdDays] : view.tone;
    return (
      <div className="space-y-0.5">
        <span data-tone={tone} className={`inline-flex items-center rounded-full px-2 py-0.5 text-xs font-semibold ${TONE_CLASSES[tone]}`}>{view.text}</span>
        <p className="text-xs text-muted-foreground">{`até ${dateBr(note.manifestationDeadline ?? "")}`}</p>
        {alert ? <p className="text-xs text-muted-foreground">{`Aviso de ${alert.thresholdDays === 1 ? "1 dia" : `${alert.thresholdDays} dias`} enviado`}</p> : null}
      </div>
    );
  };

  const actionsBlock = (note: ReceivedNote) => {
    const actions = availableActions(note);
    const issuer = issuerOf(note);
    const small = "min-h-9";
    return (
      <div className="flex flex-wrap gap-1.5">
        {canManifest ? actions.manifest.map((kind) => (
          <Button key={kind} type="button" size="sm" variant="outline" className={small} aria-label={`${MANIFEST_BUTTONS[kind]} — ${issuer}`} onClick={() => setDialog({ type: "manifest", note, kind })}>
            {MANIFEST_BUTTONS[kind]}
          </Button>
        )) : null}
        {actions.xml ? (
          <Button type="button" size="sm" variant="outline" className={small} aria-label={`Baixar XML — ${issuer}`} disabled={download.isPending} onClick={() => void downloadXml(note)}>Baixar XML</Button>
        ) : null}
        {canLaunch && actions.payable ? (
          <Button type="button" size="sm" variant="outline" className={small} aria-label={`Lançar conta a pagar — ${issuer}`} onClick={() => setDialog({ type: "payable", note })}>Lançar conta a pagar</Button>
        ) : null}
        {canImport && actions.importProducts ? (
          <Button type="button" size="sm" variant="outline" className={small} aria-label={`Importar produtos — ${issuer}`} onClick={() => setDialog({ type: "products", note })}>Importar produtos</Button>
        ) : null}
        {note.productImportId ? <span className="inline-flex min-h-9 items-center text-xs text-muted-foreground">Produtos importados</span> : null}
        {note.payableDocumentId ? (
          <Link to={payableLink(note.payableDocumentId)} aria-label={`Ver conta a pagar — ${issuer}`} className="inline-flex min-h-9 items-center text-sm font-medium text-primary underline underline-offset-4 focus-visible:rounded-sm focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring">
            Ver conta a pagar
          </Link>
        ) : null}
      </div>
    );
  };

  const body = () => {
    if (query.isPending) return <ScreenState kind="loading" title="Carregando as notas recebidas…" />;
    if (query.isError) {
      const info = receivedErrorInfo(query.error);
      return info.forbidden ? (
        <ScreenState kind="forbidden" headingLevel="h2" description="O seu perfil de acesso não inclui as notas recebidas. Peça acesso a quem administra a empresa." />
      ) : (
        <ScreenState kind="error" headingLevel="h2" title="Não foi possível carregar as notas recebidas" description={info.message} action={{ label: "Tentar de novo", onClick: () => void query.refetch() }} />
      );
    }
    if (items.length === 0) {
      return filtered ? (
        <ScreenState kind="empty" headingLevel="h2" title="Nenhuma nota com estes filtros" description="Tire um filtro ou busque notas novas." action={{ label: "Limpar filtros", onClick: clearFilters }} />
      ) : (
        <ScreenState
          kind="empty"
          headingLevel="h2"
          title="Nenhuma nota recebida ainda"
          description={canManifest
            ? "As notas que os fornecedores emitirem contra a empresa aparecem aqui. Use Buscar agora para consultar a fonte."
            : 'Quando houver notas recebidas, elas aparecem aqui. Quem manifesta as notas recebidas (como o comprador, o financeiro ou o contador) busca as notas novas em "Buscar agora".'}
          {...(canManifest && captureTargets.length > 0 ? { action: { label: "Buscar agora", onClick: () => void searchNow() } } : {})}
        />
      );
    }
    if (!wide) {
      return (
        <ul aria-label="Notas recebidas" data-testid="fiscal-received-mobile-list" className="space-y-3">
          {items.map((note) => (
            <li key={note.id}>
              <article aria-label={`Nota de ${issuerOf(note)}`} data-received-id={note.id} className="space-y-3 rounded-lg border border-border p-3">
                <div className="flex items-start justify-between gap-3">
                  {issuerBlock(note)}
                  <p className="shrink-0 text-sm font-semibold tabular-nums">{amountText(note)}</p>
                </div>
                <p className="text-xs text-muted-foreground">{`${note.model === "nfe" ? "NF-e" : note.model === "cte" ? "CT-e" : "NFS-e Nacional"} · Emissão ${issuedOn(note.issuedAt, zoneOf(note))}`}</p>
                {situationBlock(note)}
                {deadlineBlock(note)}
                {actionsBlock(note)}
              </article>
            </li>
          ))}
        </ul>
      );
    }
    return (
      <div className="rounded-lg border border-border">
        <table aria-label="Notas recebidas" data-testid="fiscal-received-table" className="w-full text-sm">
          <thead className="bg-muted/50 text-left text-xs uppercase tracking-wide text-muted-foreground">
            <tr>
              <th scope="col" className="px-3 py-2">Emitente</th>
              <th scope="col" className="px-3 py-2">Emissão</th>
              <th scope="col" className="px-3 py-2 text-right">Valor</th>
              <th scope="col" className="px-3 py-2">Manifestação</th>
              <th scope="col" className="px-3 py-2">Prazo</th>
              <th scope="col" className="px-3 py-2">Ações</th>
            </tr>
          </thead>
          <tbody className="divide-y divide-border">
            {items.map((note) => (
              <tr key={note.id} data-received-id={note.id}>
                <td className="max-w-[16rem] px-3 py-2 align-top">{issuerBlock(note)}</td>
                <td className="whitespace-nowrap px-3 py-2 align-top tabular-nums">{issuedOn(note.issuedAt, zoneOf(note))}</td>
                <td className="whitespace-nowrap px-3 py-2 text-right align-top tabular-nums">{amountText(note)}</td>
                <td className="px-3 py-2 align-top">{situationBlock(note)}</td>
                <td className="px-3 py-2 align-top">{deadlineBlock(note)}</td>
                <td className="px-3 py-2 align-top">{actionsBlock(note)}</td>
              </tr>
            ))}
          </tbody>
        </table>
      </div>
    );
  };

  const total = query.data?.total ?? 0;
  const lastPage = Math.max(1, Math.ceil(total / RECEIVED_PAGE_SIZE));
  const counters = query.data?.counters;
  const pressed = (on: boolean) => (on ? "default" : "outline");

  return (
    <div className="space-y-4">
      <div className="flex flex-wrap items-center justify-between gap-3">
        <p className="text-sm text-muted-foreground">As notas que os fornecedores emitiram contra a empresa: manifeste, baixe o XML e lance a conta a pagar.</p>
        {canManifest ? (
          <Button type="button" variant="outline" disabled={capture.isPending || captureTargets.length === 0} aria-busy={capture.isPending} onClick={() => void searchNow()}>
            {capture.isPending ? "Buscando…" : "Buscar agora"}
          </Button>
        ) : null}
      </div>

      {counters ? (
        <div role="group" aria-label="Resumo das notas recebidas" className="grid grid-cols-2 gap-3">
          <div className="rounded-lg border border-border p-3">
            <p className="text-xs text-muted-foreground">A manifestar</p>
            <p className="text-2xl font-semibold tabular-nums">{counters.toManifest}</p>
          </div>
          <div className="rounded-lg border border-border p-3">
            <p className="text-xs text-muted-foreground">Vencem em 7 dias</p>
            <p className="text-2xl font-semibold tabular-nums">{counters.dueIn7Days}</p>
          </div>
        </div>
      ) : null}

      <div role="group" aria-label="Filtros" className="flex flex-wrap items-center gap-2">
        <Button type="button" size="sm" variant={pressed(filter === "a_manifestar")} aria-pressed={filter === "a_manifestar"} onClick={() => choose("a_manifestar")}>A manifestar</Button>
        <Button type="button" size="sm" variant={pressed(filter === "vence_7_dias")} aria-pressed={filter === "vence_7_dias"} onClick={() => choose("vence_7_dias")}>Vence em 7 dias</Button>
        <Button type="button" size="sm" variant={pressed(withoutPayable)} aria-pressed={withoutPayable} onClick={() => { setWithoutPayable((current) => !current); setPage(1); }}>Sem conta a pagar</Button>
        {filtered ? <Button type="button" size="sm" variant="ghost" onClick={clearFilters}>Limpar filtros</Button> : null}
      </div>

      {alerts.data && alerts.data.count > 0 ? (
        <p role="status" className="text-sm font-medium">
          {alerts.data.count === 1 ? "1 nota com aviso de prazo ativo" : `${alerts.data.count} notas com aviso de prazo ativo`}
        </p>
      ) : null}
      {notice?.tone === "info" ? <p role="status" className="text-sm font-medium">{notice.text}</p> : null}
      {notice?.tone === "error" ? <p role="alert" className="rounded-md border border-danger/40 bg-danger/5 p-3 text-sm font-medium text-danger">{notice.text}</p> : null}

      {body()}

      {query.isSuccess && total > RECEIVED_PAGE_SIZE ? (
        <nav aria-label="Páginas" className="flex items-center justify-between gap-2">
          <Button type="button" size="sm" variant="outline" disabled={page <= 1} onClick={() => setPage((current) => current - 1)}>Anterior</Button>
          <p className="text-sm text-muted-foreground">{`Página ${page} de ${lastPage}`}</p>
          <Button type="button" size="sm" variant="outline" disabled={page >= lastPage} onClick={() => setPage((current) => current + 1)}>Próxima</Button>
        </nav>
      ) : null}

      {dialog?.type === "manifest" ? (
        <ManifestDialog open onOpenChange={(open) => { if (!open) setDialog(null); }} note={dialog.note} kind={dialog.kind} establishmentName={establishmentName(dialog.note.establishmentId)} />
      ) : null}
      {dialog?.type === "products" ? (
        <ProductImportDialog open onOpenChange={(open) => { if (!open) setDialog(null); }} note={dialog.note} />
      ) : null}
      {dialog?.type === "payable" ? (
        <CreatePayableDialog open onOpenChange={(open) => { if (!open) setDialog(null); }} note={dialog.note} establishmentName={establishmentName(dialog.note.establishmentId)} />
      ) : null}
    </div>
  );
}
