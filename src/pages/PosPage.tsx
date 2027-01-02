import { useEffect, useRef, useState, type ReactNode } from "react";
import { useQueryClient } from "@tanstack/react-query";
import { useSearchParams } from "react-router";
import { LogOut } from "lucide-react";

import { useCompanyZone } from "@/contexts/company-zone";
import { PageHeader } from "@/components/ds/PageHeader";
import { ScreenState } from "@/components/ds/ScreenState";
import { PosAdvancedTab } from "@/components/pos/PosAdvancedTab";
import { PosFiscalTab } from "@/components/pos/PosFiscalTab";
import {
  AlertDialog,
  AlertDialogCancel,
  AlertDialogContent,
  AlertDialogDescription,
  AlertDialogFooter,
  AlertDialogHeader,
  AlertDialogTitle,
} from "@/components/ui/alert-dialog";
import { Button } from "@/components/ui/button";
import { Tabs, TabsContent, TabsList, TabsTrigger } from "@/components/ui/tabs";
import { runtime } from "@/config/runtime";
import { useAccess } from "@/features/access/useAccess";
import { CardReconciliationPanel } from "@/features/card-reconciliation/CardReconciliationPanel";
import { ModuleOffGate } from "@/features/modules/ModuleOffGate";
import { AcceptDivergenceDialog } from "@/features/pos/AcceptDivergenceDialog";
import { posErrorInfo, type Shift, type ShiftDetail } from "@/features/pos/api";
import { startAutoSync, type AutoSync } from "@/features/pos/auto-sync";
import type { CartLine } from "@/features/pos/CartPanel";
import { CashMovementDialog } from "@/features/pos/CashMovementDialog";
import { ClosingDialog } from "@/features/pos/ClosingDialog";
import { useOffline } from "@/features/pos/connection-state";
import { DailyPaymentNotice } from "@/features/pos/DailyPaymentNotice";
import { formatCents, formatDateTimeBR, formatSignedCents, METHOD_LABEL, SHIFT_STATUS_LABEL } from "@/features/pos/format";
import {
  useCancelClosing,
  useCurrentShift,
  useLocalQueue,
  usePosCompanyId,
  usePosSettings,
  useShiftDetail,
  useStartClosing,
  useTerminals,
} from "@/features/pos/hooks";
import { posKeys } from "@/features/pos/keys";
import { legacyItemsToCart } from "@/features/pos/legacy-cart";
import { unsentWarning } from "@/features/pos/offline/device";
import { OfflineBadge } from "@/features/pos/OfflineBadge";
import { OpenShiftDialog } from "@/features/pos/OpenShiftDialog";
import { PendingSyncPanel } from "@/features/pos/PendingSyncPanel";
import { ReopenDialog } from "@/features/pos/ReopenDialog";
import type { SaleDetails } from "@/features/pos/sale-details";
import { SaleScreen, type SaleOrigin } from "@/features/pos/SaleScreen";
import { ShiftBar } from "@/features/pos/ShiftBar";
import { ShiftHistory } from "@/features/pos/ShiftHistory";
import { ShiftSalesList } from "@/features/pos/ShiftSalesList";
import { posLastShiftStorageKey, posTerminalStorageKey } from "@/features/pos/storage-keys";
import { buildPosTabs, isPosTabId, type PosTabId } from "@/features/pos/tabs";
import { TerminalsSettings } from "@/features/pos/TerminalsSettings";
import { usePageTitle } from "@/hooks/usePageTitle";
import { createIdempotencyKeeper } from "@/lib/idempotency";
import { formatBRL } from "@/lib/money";
import { posService } from "@/services/pos.service";
import { posAdvancedService } from "@/services/posAdvanced.service";
import { useAuthStore } from "@/stores/authStore";
import { usePosAdvancedStore } from "@/stores/posAdvancedStore";

/* ------------------------------------------------------------------------------------------------
 * Tela nova do Caixa (F5-D7)
 * ---------------------------------------------------------------------------------------------- */

const TAB_PARAM = "aba";
const terminalKey = posTerminalStorageKey;
const lastShiftKey = posLastShiftStorageKey;

function readLocal(key: string): string | null {
  try {
    return window.localStorage.getItem(key);
  } catch {
    return null;
  }
}

function writeLocal(key: string, value: string): void {
  try {
    window.localStorage.setItem(key, value);
  } catch {
    // Armazenamento indisponível (modo privado): o caixa só não lembra a escolha.
  }
}

/** Marca o orçamento levado ao carrinho como convertido (serviço antigo da aba Avançado; a L1 troca). */
async function markQuoteConverted(quoteId: string, saleId: string): Promise<void> {
  const patch = { status: "convertido" as const, convertedSaleId: saleId };
  if (runtime.USE_REST_API) await posAdvancedService.updateQuote(quoteId, patch);
  else usePosAdvancedStore.getState().updateQuote(quoteId, patch);
}

/** F1-FIX16: com o módulo PDV desligado na empresa, o servidor nega o caixa; a tela não é oferecida. */
export function PosPage() {
  return (
    <ModuleOffGate moduleId="pos">
      <PosScreen />
    </ModuleOffGate>
  );
}

function PosScreen() {
  usePageTitle("Caixa");
  const { can, status } = useAccess();
  if (status === "loading") return <ScreenState kind="loading" />;
  if (!can("pos", "view")) {
    return (
      <div className="space-y-6">
        <PageHeader title="Caixa" />
        <ScreenState kind="forbidden" />
      </div>
    );
  }
  return <PosWorkspace />;
}

/** Carrinho trazido da aba Avançado (orçamento ou venda suspensa), com cliente, vendedor, observações e o vínculo (G-03, G-04). */
interface Incoming {
  key: number;
  lines: Array<Omit<CartLine, "key">>;
  discountText: string;
  details: Partial<SaleDetails>;
  origin: SaleOrigin | null;
  notice: string | null;
}

const EMPTY_INCOMING: Incoming = { key: 0, lines: [], discountText: "", details: {}, origin: null, notice: null };
const SHIFT_NOT_SAVED = "Este aparelho não conseguiu guardar o turno: a venda sem internet não vai funcionar nele.";
const QUEUE_NOT_SENT = "A fila deste aparelho não foi enviada agora. O sistema tenta de novo sozinho; se preferir, use \"Enviar agora\" em Pendências.";

function legacyDiscountText(discount: number): string {
  return discount > 0 ? formatBRL(discount).replace(/[^\d,]/gu, "") : "";
}

/**
 * F5-D7 — o Caixa: barra do turno, venda rápida por teclado com a prévia do servidor, fechamento por forma (cego quando a empresa
 * usa), sangria/suprimento, TEF com estado, pendências da venda offline e conciliação de cartões (abas, sem item novo no menu).
 * Tudo em centavos pela API v2 (o adaptador antigo em reais sai da tela). "Sem internet" é detectado (não há interruptor).
 */
function PosWorkspace() {
  const { can } = useAccess();
  const canCreate = can("pos", "create");
  const canEdit = can("pos", "edit");
  const canApprove = can("pos", "approve");
  const companyId = usePosCompanyId();
  const client = useQueryClient();
  const user = useAuthStore((state) => state.user);
  const offline = useOffline();
  const [params, setParams] = useSearchParams();
  const tabs = buildPosTabs(can);
  const wanted = params.get(TAB_PARAM);
  const activeTab: PosTabId = isPosTabId(wanted) && tabs.some((tab) => tab.id === wanted) ? wanted : (tabs[0]?.id ?? "venda");
  const setTab = (id: string) => setParams((current) => {
    const next = new URLSearchParams(current);
    next.set(TAB_PARAM, id);
    return next;
  }, { replace: true });

  const terminalsQuery = useTerminals();
  const active = (terminalsQuery.data ?? []).filter((terminal) => terminal.active);
  const [chosenTerminalId, setChosenTerminalId] = useState<string | null>(() => readLocal(terminalKey(companyId)));
  const terminal = active.find((entry) => entry.id === chosenTerminalId) ?? active[0] ?? null;
  const currentQuery = useCurrentShift(terminal?.id ?? null);
  const shift = currentQuery.data ?? null;
  const [storageTick, setStorageTick] = useState(0);
  const lastShiftId = !shift && terminal && storageTick >= 0 ? readLocal(lastShiftKey(companyId, terminal.id)) : null;
  const lastDetail = useShiftDetail(currentQuery.isSuccess ? lastShiftId : null);
  const queue = useLocalQueue();
  // P-D7-c: o formato da etiqueta de balança salvo em Configurações › Caixa (sem ele, o padrão do leitor).
  const settings = usePosSettings(canCreate);
  const scaleFormat = settings.data?.scaleLabelFormat ?? undefined;
  const summary = queue.data?.summary;

  const [closingShift, setClosingShift] = useState<Shift | null>(null);
  const [movement, setMovement] = useState<"sangria" | "suprimento" | null>(null);
  const [approval, setApproval] = useState<{ kind: "reabrir" | "divergencia"; detail: ShiftDetail } | null>(null);
  const [leaving, setLeaving] = useState(false);
  const [notice, setNotice] = useState<string | null>(null);
  const [incoming, setIncoming] = useState<Incoming>(EMPTY_INCOMING);
  const [deviceNotice, setDeviceNotice] = useState<string | null>(null);
  /** Aviso próprio da fila: guardar o turno não pode apagá-lo, nem ele apagar o aviso do turno. */
  const [queueNotSent, setQueueNotSent] = useState(false);
  /** O turno que já está guardado no aparelho: o sinal lê de lá, então só sai depois. */
  const [storedShiftId, setStoredShiftId] = useState<string | null>(null);
  const [deviceRefusal, setDeviceRefusal] = useState<string | null>(null);
  const startClosing = useStartClosing();
  const cancelClosing = useCancelClosing();
  const keys = useRef(createIdempotencyKeeper("turno")).current;

  // O turno aberto fica guardado no aparelho (venda offline entra NESTE turno) e como "último turno" do terminal.
  useEffect(() => {
    if (!shift || !terminal) return;
    writeLocal(lastShiftKey(companyId, terminal.id), shift.id);
    let alive = true;
    void posService.offline.rememberShift({
      terminalId: shift.terminalId ?? terminal.id, shiftId: shift.id, openedAt: shift.openedAt,
      operatorUserId: shift.ownerId ?? user?.id ?? "", operatorName: shift.operator,
    }).then(
      () => { if (alive) { setDeviceNotice(null); setStoredShiftId(shift.id); } },
      // G-11: cota do aparelho, modo privado… avisa agora (a venda sem internet não acharia o turno), não na hora da venda.
      () => { if (alive) setDeviceNotice(SHIFT_NOT_SAVED); },
    );
    return () => { alive = false; };
  }, [shift, terminal, companyId, user?.id]);

  // Sinal a cada 60 s com o caixa aberto e com internet (a guarda do fechamento lê as pendências deste aparelho). FIX-F6-FINAL: o primeiro,
  // ao abrir o caixa, também registra o aparelho na empresa que vende sem internet; recusa do servidor aparece agora, não na hora da queda.
  const shiftId = shift?.id ?? null;
  useEffect(() => {
    if (!shiftId || storedShiftId !== shiftId || offline) return undefined;
    const beat = () => void posService.offline.heartbeat().then(() => setDeviceRefusal(null), (failure: unknown) => {
      const info = posErrorInfo(failure);
      if (info.serverCode?.startsWith("POS_DEVICE_")) setDeviceRefusal(info.message);
    });
    beat();
    const timer = window.setInterval(beat, 60_000);
    return () => window.clearInterval(timer);
  }, [shiftId, storedShiftId, offline]);

  // FIX-F6-FINAL: o cabeçalho do comprovante (empresa, endereço, fuso) fica no aparelho para a venda feita sem internet. Falhar aqui não
  // atrapalha a venda: sem ele, o comprovante da venda offline espera a internet, e a tela diz isso.
  const receiptTerminalId = shift ? (shift.terminalId ?? terminal?.id ?? null) : null;
  useEffect(() => {
    if (!receiptTerminalId || offline) return;
    void posService.offline.rememberReceiptHeader(receiptTerminalId).catch(() => null);
  }, [receiptTerminalId, offline]);

  // A fila do aparelho sobe sozinha (uma por vez, em ordem de soldAt — D6): ao abrir o caixa, ao reconectar e de novo na hora marcada
  // quando a rede cai no meio (J2-D16: antes só subia se esta página estivesse aberta na volta da internet).
  const autoSync = useRef<AutoSync | null>(null);
  useEffect(() => {
    const sync = startAutoSync({
      onRound: (round) => {
        setQueueNotSent(false);
        if (round.stopped === null || round.synced > 0) void client.invalidateQueries({ queryKey: posKeys.all(companyId) });
      },
      onFailure: () => setQueueNotSent(true),
    });
    autoSync.current = sync;
    return () => sync.stop();
  }, [client, companyId]);
  const wasOffline = useRef(offline);
  useEffect(() => {
    if (wasOffline.current && !offline) autoSync.current?.wake();
    wasOffline.current = offline;
  }, [offline]);
  const waitingSales = summary?.pending ?? 0;
  useEffect(() => {
    if (waitingSales > 0) autoSync.current?.wake();
  }, [waitingSales]);

  const runShiftAction = (action: "iniciar" | "cancelar") => {
    if (!shift) return;
    setNotice(null);
    const mutation = action === "iniciar" ? startClosing : cancelClosing;
    mutation.mutate({ shiftId: shift.id, idempotencyKey: keys.keyFor(`${action}:${shift.id}:${shift.version}`) }, {
      onSuccess: () => keys.reset(),
      onError: (failure) => setNotice(posErrorInfo(failure).message),
    });
  };

  const afterClosing = () => {
    setClosingShift(null);
    setStorageTick((value) => value + 1);
    void client.invalidateQueries({ queryKey: posKeys.all(companyId) });
  };

  const historyShiftId = shift?.id ?? lastShiftId;

  return (
    <div className="space-y-4 pb-20 sm:pb-0">
      <PageHeader
        title="Caixa"
        description={(
          <span className="flex flex-wrap items-center gap-2">
            <OfflineBadge offline={offline} pending={summary?.pending ?? 0} problems={summary?.problems ?? 0} />
            {active.length > 1 ? (
              <label className="flex items-center gap-2 text-sm">
                <span>Terminal</span>
                <select aria-label="Terminal" className="h-9 rounded-md border bg-background px-2" value={terminal?.id ?? ""}
                  onChange={(event) => { setChosenTerminalId(event.target.value); writeLocal(terminalKey(companyId), event.target.value); }}>
                  {active.map((entry) => <option key={entry.id} value={entry.id}>{entry.name}</option>)}
                </select>
              </label>
            ) : null}
          </span>
        )}
        actions={(
          <Button type="button" variant="outline" className="h-11" onClick={() => setLeaving(true)}>
            <LogOut className="mr-1 h-4 w-4" aria-hidden="true" /> Sair deste aparelho
          </Button>
        )}
      />

      {terminal && shift ? (
        <ShiftBar
          terminal={terminal}
          shift={shift}
          offline={offline}
          canCreate={canCreate}
          canEdit={canEdit}
          busy={startClosing.isPending || cancelClosing.isPending}
          onStartClosing={() => runShiftAction("iniciar")}
          onCancelClosing={() => runShiftAction("cancelar")}
          onCountAndClose={() => setClosingShift(shift)}
          onMovement={setMovement}
        />
      ) : null}
      {notice ? <p role="alert" className="text-sm text-destructive">{notice}</p> : null}
      <DailyPaymentNotice companyId={companyId} notices={settings.data?.paymentNotices ?? []} />
      {deviceRefusal ? <p role="status" className="rounded-md border border-amber-300 bg-amber-50 p-2 text-xs text-amber-900">{`Este aparelho não vende sem internet: ${deviceRefusal}`}</p> : null}
      {deviceNotice ? <p className="rounded-md border border-amber-300 bg-amber-50 p-2 text-xs text-amber-900">{deviceNotice}</p> : null}
      {queueNotSent && waitingSales > 0 ? <p role="status" className="rounded-md border border-amber-300 bg-amber-50 p-2 text-xs text-amber-900">{QUEUE_NOT_SENT}</p> : null}

      <Tabs value={activeTab} onValueChange={setTab}>
        <TabsList aria-label="Abas do caixa" className="flex h-auto flex-wrap justify-start gap-1">
          {tabs.map((tab) => <TabsTrigger key={tab.id} value={tab.id} className="min-h-11">{tab.label}</TabsTrigger>)}
        </TabsList>

        <TabsContent value="venda" className="mt-4">
          <SaleTab
            terminalReady={terminal !== null}
            terminalsLoading={terminalsQuery.isLoading}
            terminalsError={terminalsQuery.isError ? posErrorInfo(terminalsQuery.error).message : null}
            terminalsForbidden={terminalsQuery.isError && posErrorInfo(terminalsQuery.error).forbidden}
            onRetryTerminals={() => void terminalsQuery.refetch()}
            shiftLoading={terminal !== null && currentQuery.isLoading}
            shiftError={currentQuery.isError ? posErrorInfo(currentQuery.error).message : null}
            onGoTerminals={() => setTab("terminais")}
          >
            {terminal && shift?.status === "aberto" ? (
              <SaleScreen
                key={incoming.key}
                terminalId={terminal.id}
                shift={shift}
                initialLines={incoming.lines}
                initialDiscountText={incoming.discountText}
                initialDetails={incoming.details}
                origin={incoming.origin}
                initialNotice={incoming.notice}
                scaleFormat={scaleFormat}
                onSold={(saleId, quoteId) => {
                  // G-04: só a venda DO orçamento (carrinho igual ao que veio dele) o marca como convertido.
                  if (quoteId && saleId) {
                    void markQuoteConverted(quoteId, saleId).catch(() => setNotice("A venda foi feita, mas o orçamento não foi marcado como convertido. Confira a aba Avançado."));
                  }
                }}
              />
            ) : null}
            {terminal && shift?.status === "fechando" ? (
              <p className="rounded-md border p-4 text-sm text-muted-foreground">As vendas voltam quando o fechamento for cancelado.</p>
            ) : null}
            {terminal && !shift && currentQuery.isSuccess ? (
              <div className="space-y-4">
                {lastDetail.data ? (
                  <LastShiftCard
                    detail={lastDetail.data}
                    canApprove={canApprove}
                    offline={offline}
                    onReopen={() => setApproval({ kind: "reabrir", detail: lastDetail.data! })}
                    onAccept={() => setApproval({ kind: "divergencia", detail: lastDetail.data! })}
                    onHistory={() => setTab("turno")}
                  />
                ) : null}
                {offline ? (
                  <p className="rounded-md border p-4 text-sm">Abrir turno exige internet. Conecte e tente de novo.</p>
                ) : canCreate ? (
                  <OpenShiftDialog terminal={terminal} defaultOperator={user?.name ?? ""} onOpened={() => void client.invalidateQueries({ queryKey: posKeys.all(companyId) })} />
                ) : (
                  <p className="rounded-md border p-4 text-sm text-muted-foreground">Seu perfil não abre turno no caixa.</p>
                )}
              </div>
            ) : null}
          </SaleTab>
        </TabsContent>

        <TabsContent value="vendas" className="mt-4">
          {historyShiftId ? <ShiftSalesList shiftId={historyShiftId} closing={shift?.status === "fechando"} /> : <p className="text-sm text-muted-foreground">Abra um turno para ver as vendas dele.</p>}
        </TabsContent>

        <TabsContent value="turno" className="mt-4">
          {historyShiftId ? <ShiftHistory shiftId={historyShiftId} /> : <p className="text-sm text-muted-foreground">Nenhum turno neste caixa ainda.</p>}
        </TabsContent>

        <TabsContent value="pendencias" className="mt-4">
          <PendingSyncPanel />
        </TabsContent>

        <TabsContent value="cartoes" className="mt-4">
          <CardReconciliationPanel />
        </TabsContent>

        <TabsContent value="fiscal" className="mt-4">
          {/* F4-L1: emissor e últimas notas do caminho novo. */}
          <PosFiscalTab />
        </TabsContent>

        <TabsContent value="avancado" className="mt-4">
          <PosAdvancedTab
            currentShiftId={shift?.id ?? null}
            onResumeSale={(items, discount, vendor) => {
              const cart = legacyItemsToCart(items);
              setIncoming((current) => ({
                key: current.key + 1, lines: cart.lines, discountText: legacyDiscountText(discount), notice: cart.warning,
                details: { vendor: vendor ?? "" }, origin: { quoteId: null, label: "Venda suspensa retomada" },
              }));
              setTab("venda");
            }}
            onConvertQuote={(quote) => {
              const cart = legacyItemsToCart(quote.items);
              setIncoming((current) => ({
                key: current.key + 1, lines: cart.lines, discountText: legacyDiscountText(quote.discount), notice: cart.warning,
                details: { clientId: quote.clientId ?? null, clientName: quote.clientName ?? "", vendor: quote.vendor ?? "", observations: quote.notes ?? "" },
                origin: { quoteId: quote.id, label: `Orçamento ${quote.number}` },
              }));
              setTab("venda");
            }}
          />
        </TabsContent>

        <TabsContent value="terminais" className="mt-4">
          <TerminalsSettings />
        </TabsContent>
      </Tabs>

      {closingShift ? (
        <ClosingDialog open onOpenChange={(value) => { if (!value) afterClosing(); }} shift={closingShift} canApprove={canApprove} onDone={() => undefined} />
      ) : null}
      {movement && shift ? <CashMovementDialog open onOpenChange={(value) => { if (!value) setMovement(null); }} shift={shift} type={movement} /> : null}
      {approval?.kind === "reabrir" ? (
        <ReopenDialog open onOpenChange={(value) => { if (!value) setApproval(null); }} detail={approval.detail} onDone={() => { setApproval(null); void client.invalidateQueries({ queryKey: posKeys.all(companyId) }); }} />
      ) : null}
      {approval?.kind === "divergencia" ? (
        <AcceptDivergenceDialog open onOpenChange={(value) => { if (!value) setApproval(null); }} detail={approval.detail} onDone={() => { setApproval(null); void client.invalidateQueries({ queryKey: posKeys.all(companyId) }); }} />
      ) : null}
      <LeaveDeviceDialog open={leaving} pending={summary?.pending ?? 0} onClose={() => setLeaving(false)}
        onLeave={async () => {
          // Um erro aqui volta para o diálogo, que mostra o motivo (G-11).
          const result = await posService.offline.logout();
          setLeaving(false);
          setNotice(result.warning ?? "Catálogo e turno apagados deste aparelho.");
          void client.invalidateQueries({ queryKey: posKeys.queue(companyId) });
        }} />
    </div>
  );
}

function SaleTab(props: {
  terminalReady: boolean;
  terminalsLoading: boolean;
  terminalsError: string | null;
  terminalsForbidden: boolean;
  onRetryTerminals: () => void;
  shiftLoading: boolean;
  shiftError: string | null;
  onGoTerminals: () => void;
  children: ReactNode;
}) {
  if (props.terminalsForbidden) return <ScreenState kind="forbidden" headingLevel="h2" />;
  if (props.terminalsError) {
    return <ScreenState kind="error" headingLevel="h2" description={props.terminalsError} action={{ label: "Tentar de novo", onClick: props.onRetryTerminals }} />;
  }
  if (props.terminalsLoading) return <ScreenState kind="loading" headingLevel="h2" />;
  if (!props.terminalReady) {
    return <ScreenState kind="empty" headingLevel="h2" title="Nenhum terminal ativo" description="Cadastre ou reative um terminal do caixa na aba Terminais." action={{ label: "Ir para Terminais", onClick: props.onGoTerminals }} />;
  }
  if (props.shiftError) return <ScreenState kind="error" headingLevel="h2" description={props.shiftError} />;
  if (props.shiftLoading) return <ScreenState kind="loading" headingLevel="h2" />;
  return <>{props.children}</>;
}

function LastShiftCard({ detail, canApprove, offline, onReopen, onAccept, onHistory }: {
  detail: ShiftDetail; canApprove: boolean; offline: boolean; onReopen: () => void; onAccept: () => void; onHistory: () => void;
}) {
  const companyZone = useCompanyZone();
  const { shift, closing } = detail;
  const canReopen = canApprove && detail.reopenPreviewHash !== null;
  const canAccept = canApprove && shift.status === "divergente" && !detail.divergenceAccepted && detail.acceptDivergencePreviewHash !== null;
  return (
    <section aria-label="Último turno deste caixa" className="space-y-2 rounded-lg border p-3 text-sm">
      <h2 className="text-base font-semibold">Último turno deste caixa</h2>
      <p>{`${shift.operator} · ${SHIFT_STATUS_LABEL[shift.status]} · fechado em ${formatDateTimeBR(shift.closedAt, companyZone)}`}</p>
      {closing ? (
        <ul aria-label="Fechamento vigente" className="space-y-1 text-xs">
          {closing.lines.map((line) => (
            <li key={line.method}>{`${METHOD_LABEL[line.method]}: esperado ${formatCents(line.expectedCents)} · contado ${formatCents(line.informedCents)} · diferença ${formatSignedCents(line.differenceCents)}`}</li>
          ))}
        </ul>
      ) : null}
      {detail.divergenceAccepted ? <p className="text-xs text-emerald-700">Divergência aceita por quem aprova.</p> : null}
      <div className="flex flex-wrap gap-2">
        <Button type="button" variant="outline" size="sm" onClick={onHistory}>Ver histórico</Button>
        {canReopen ? <Button type="button" variant="outline" size="sm" disabled={offline} onClick={onReopen}>Reabrir o turno</Button> : null}
        {canAccept ? <Button type="button" variant="outline" size="sm" disabled={offline} onClick={onAccept}>Aceitar a divergência</Button> : null}
      </div>
    </section>
  );
}

function LeaveDeviceDialog({ open, pending, onClose, onLeave }: { open: boolean; pending: number; onClose: () => void; onLeave: () => Promise<void> }) {
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const warning = unsentWarning(pending);
  const leave = () => {
    setBusy(true);
    setError(null);
    void onLeave().catch((failure: unknown) => setError(posErrorInfo(failure, "Não foi possível sair deste aparelho agora. Tente de novo.").message)).finally(() => setBusy(false));
  };
  return (
    <AlertDialog open={open} onOpenChange={(value) => { if (!value) onClose(); }}>
      <AlertDialogContent>
        <AlertDialogHeader>
          <AlertDialogTitle>Sair deste aparelho</AlertDialogTitle>
          <AlertDialogDescription>
            {warning ?? "O catálogo e o turno guardados neste aparelho são apagados. Nenhuma venda fica para trás."}
          </AlertDialogDescription>
        </AlertDialogHeader>
        {warning ? <p className="text-sm">As vendas da fila não são apagadas: o catálogo e o turno guardados, sim.</p> : null}
        {error ? <p role="alert" className="text-sm text-destructive">{error}</p> : null}
        <AlertDialogFooter>
          <AlertDialogCancel>Voltar</AlertDialogCancel>
          <Button type="button" variant={warning ? "destructive" : "default"} disabled={busy} aria-busy={busy} onClick={leave}>
            Sair assim mesmo
          </Button>
        </AlertDialogFooter>
      </AlertDialogContent>
    </AlertDialog>
  );
}
