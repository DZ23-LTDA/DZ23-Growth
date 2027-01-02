import { useState } from "react";

import { useCompanyZone } from "@/contexts/company-zone";
import type { InstantZone } from "@/lib/instante";
import { ReceiptDialog } from "@/components/pos/ReceiptDialog";
import { Button } from "@/components/ui/button";
import { Dialog, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle } from "@/components/ui/dialog";
import { useAccess } from "@/features/access/useAccess";

import { posErrorInfo, type OfflineConflict, type OfflineSaleApproval, type OfflineSaleView } from "./api";
import { formatCents, formatDateTimeBR, plural } from "./format";
import { useDecideOfflineApproval, useLocalQueue, useOfflineApprovals, useOfflineResolvePreview, useOfflineSales, useOfflineUnusual, useReverseOfflineSale, useStockNow, useSyncNow, type ReceiptSource } from "./hooks";
import { isUnsyncedRejected, type QueuedSale, type QueueState } from "./offline/offline-queue";
import { ReasonDialog } from "./ReasonDialog";

const QUEUE_LABEL: Record<QueueState, string> = {
  na_fila: "Na fila",
  enviando: "Enviando",
  aceita: "Aceita",
  pendencia_estoque: "Pendência de estoque",
  recusada: "Recusada",
};

const SERVER_LABEL: Record<OfflineSaleView["state"], string> = {
  aceita: "Aceita",
  pendencia_estoque: "Pendência de estoque",
  recusada: "Recusada",
};

const APPROVAL_LABEL: Record<OfflineSaleApproval["state"], string> = {
  pendente: "Precisa de aprovação do gerente",
  aprovada: "Desconto aprovado",
  contestada: "Desconto contestado",
};
/** Sem diferença de preço: a venda foge do costume ou tem item que o servidor não conhece. */
const CHECK_LABEL: Record<OfflineSaleApproval["state"], string> = {
  pendente: "A conferir",
  aprovada: "Conferida e aprovada",
  contestada: "Conferida e contestada",
};

function approvalText(approval: OfflineSaleApproval): string {
  const reason = approval.reason ? ` Motivo: ${approval.reason}` : "";
  if (approval.diffCents === 0) return `${CHECK_LABEL[approval.state]}.${reason}`;
  return `${APPROVAL_LABEL[approval.state]}: ${formatCents(approval.diffCents)} abaixo do catálogo.${reason}`;
}

/** SEG-13: por que a venda sem internet chamou a atenção. Motivo que esta tela ainda não conhece vira um texto geral. */
const UNUSUAL_LABEL: Record<string, string> = {
  muitas_vendas: "muitas vendas do mesmo aparelho em um dia",
  soma_do_dia: "soma das vendas do aparelho em um dia muito acima do costume",
  valor_alto: "valor muito acima do costume",
  data_no_futuro: "data da venda no futuro",
  venda_antiga: "chegou mais de um dia depois de feita",
  fora_do_turno: "data fora do horário do turno",
  aparelho_nao_liberado: "aparelho não registrado ou desativado",
  aparelho_parado: "aparelho estava parado há dias",
  sem_assinatura: "chegou com a assinatura vencida",
  dia_da_virada: "pela hora do aparelho foi feita antes da mudança do imposto, mas o sistema só confirmou depois: a nota sai com o dia em que a venda chegou, e quem confere isso é o contador",
};

function unusualText(reasons: string[]): string {
  return `Fora do normal: ${[...new Set(reasons.map((reason) => UNUSUAL_LABEL[reason] ?? "venda diferente do costume"))].join("; ")}.`;
}

function conflictText(conflict: OfflineConflict, zone: InstantZone): string {
  switch (conflict.kind) {
    case "preco":
      return `Preço cobrado ${formatCents(conflict.chargedCents)} diferente do catálogo ${formatCents(conflict.catalogCents)} (vale o cobrado).`;
    case "estoque":
      return `Sem saldo no estoque para ${plural(conflict.productIds.length, "produto", "produtos")}: nada foi baixado.`;
    case "catalogo_ausente":
      return `${plural(conflict.productIds.length, "produto saiu", "produtos saíram")} do catálogo: entrou com o nome gravado no aparelho, sem baixa.`;
    case "relogio_divergente":
      return `Relógio do aparelho fora do turno: a venda ficou com a data ${formatDateTimeBR(conflict.businessSoldAt, zone)}.`;
    case "cliente_removido":
      return "O cliente informado não existe mais nesta empresa: a venda entrou sem cliente (o dinheiro já tinha sido recebido).";
    case "fora_do_normal":
      return unusualText(conflict.reasons);
    case "comprador_publico":
      return `${conflict.message} A venda entrou porque o dinheiro já tinha sido recebido, mas a nota dela não sai assim. O que fazer: ${conflict.nextStep}`;
  }
}

/**
 * FIX-O13C (R2-B-01): a recusa que só existe neste aparelho segura o fechamento SÓ do turno em que a venda foi feita (o
 * heartbeat conta só as dele). Para fechar esse turno, quem aprova o caixa força o fechamento com motivo (trilha no servidor);
 * depois, a venda fica aqui como aviso, sem prender os turnos seguintes.
 */
function localRejectionNote(sale: QueuedSale, currentShiftId: string | null): string {
  if (currentShiftId !== null && sale.shiftId.toLowerCase() === currentShiftId.toLowerCase()) {
    return "O servidor não guardou esta venda: ela segura o fechamento deste turno. Para fechar, quem aprova o caixa força o fechamento com o motivo.";
  }
  return "Recusada só neste aparelho, de um turno anterior: não segura mais o fechamento. Fica aqui como aviso; confira o dinheiro dela no fechamento daquele turno.";
}

/**
 * F5-D7 (ADR-0008 §2.8–§2.10) — "Pendências do caixa": a fila deste aparelho (IndexedDB, da D6: na fila, enviando, aceita,
 * pendência de estoque, recusada com o motivo) e o que chegou ao servidor da venda offline. Pendência de estoque: "Baixar agora"
 * (`pos.edit`, custo médio do momento, prévia + hash) ou "Estornar" (`pos.delete`, motivo, prévia do cancelamento). Recusada
 * nunca some: fica guardada no servidor com o motivo. SEG-13: a venda abaixo da alçada de desconto já aconteceu; quem pode aprovar
 * vendas (e não vendeu) aprova ou contesta aqui.
 */
export function PendingSyncPanel() {
  const companyZone = useCompanyZone();
  const { can } = useAccess();
  const canEdit = can("pos", "edit");
  const canDelete = can("pos", "delete");
  const canApprove = can("sales", "approve");
  const local = useLocalQueue();
  const remote = useOfflineSales();
  const sync = useSyncNow();
  const [syncMessage, setSyncMessage] = useState<string | null>(null);
  const [stockTarget, setStockTarget] = useState<OfflineSaleView | null>(null);
  const [reverseTarget, setReverseTarget] = useState<OfflineSaleView | null>(null);

  const [receiptOf, setReceiptOf] = useState<ReceiptSource | null>(null);

  const runSync = () => {
    setSyncMessage(null);
    sync.mutate(undefined, {
      onSuccess: (outcome) => setSyncMessage(outcome.stopped === "rede"
        ? "Sem internet: as vendas continuam na fila e o envio tenta de novo sozinho."
        : outcome.stopped === "sessao" ? "Sessão vencida: entre de novo para enviar a fila."
          : outcome.stopped === "permissao" ? "Seu perfil não envia a fila: peça a alguém com acesso ao caixa."
          : outcome.stopped === "licenca" ? "A assinatura do DZ23 está vencida: as vendas continuam guardadas na fila e serão enviadas quando ela for regularizada."
            : `${plural(outcome.synced, "venda enviada", "vendas enviadas")}.`),
      onError: (failure) => setSyncMessage(posErrorInfo(failure).message),
    });
  };

  const arrived = remote.data?.pages.flatMap((page) => page.items) ?? [];
  const items = (local.data?.items ?? []) as QueuedSale[];
  const foreign = local.data?.summary.foreign ?? 0;
  const currentShiftId = local.data?.summary.shiftId ?? null;

  return (
    <div className="space-y-6">
      <section aria-label="Fila deste aparelho" className="space-y-2">
        <div className="flex flex-wrap items-center justify-between gap-2">
          <h2 className="text-base font-semibold">Fila deste aparelho</h2>
          <Button type="button" className="h-11" onClick={runSync} disabled={sync.isPending} aria-busy={sync.isPending}>Enviar agora</Button>
        </div>
        {syncMessage ? <p role="status" className="text-sm">{syncMessage}</p> : null}
        {local.data?.summary.limits.message ? <p role="alert" className="text-sm text-amber-800">{local.data.summary.limits.message}</p> : null}
        {foreign > 0 ? <p className="text-xs text-muted-foreground">{`${plural(foreign, "venda de outra empresa fica", "vendas de outra empresa ficam")} neste aparelho até alguém dela entrar e enviar.`}</p> : null}
        {local.isLoading ? <p role="status" className="text-sm text-muted-foreground">Lendo a fila…</p> : items.length === 0 ? (
          <p className="text-sm text-muted-foreground">Nenhuma venda guardada neste aparelho.</p>
        ) : (
          <ul aria-label="Vendas na fila deste aparelho" className="space-y-2">
            {items.map((sale) => (
              <li key={sale.id} className="rounded-md border p-2 text-sm">
                <div className="flex flex-wrap items-center justify-between gap-2">
                  <span>{`${formatDateTimeBR(sale.soldAt, companyZone)} · ${sale.items.map((item) => item.name).join(", ")}`}</span>
                  <span className="rounded-full border px-2 py-0.5 text-xs">{QUEUE_LABEL[sale.state]}</span>
                </div>
                {sale.reason ? <p className="text-xs text-muted-foreground">{sale.reason}</p> : null}
                {sale.state !== "recusada" ? (
                  <Button type="button" size="sm" variant="outline" className="mt-1" aria-label={`Comprovante da venda das ${formatDateTimeBR(sale.soldAt, companyZone)}`}
                    onClick={() => setReceiptOf(sale.saleId ? { kind: "venda", saleId: sale.saleId } : { kind: "aparelho", clientSaleId: sale.clientSaleId })}>
                    Comprovante
                  </Button>
                ) : null}
                {isUnsyncedRejected(sale) ? <p className="text-xs text-amber-800">{localRejectionNote(sale, currentShiftId)}</p> : null}
              </li>
            ))}
          </ul>
        )}
      </section>

      {canApprove ? <OfflineApprovals /> : null}
      {canApprove ? <OfflineUnusual /> : null}

      <section aria-label="Pendências no servidor" className="space-y-2">
        <h2 className="text-base font-semibold">Vendas que chegaram da fila</h2>
        {remote.isError ? <p role="alert" className="text-sm text-destructive">{posErrorInfo(remote.error).message}</p> : null}
        {remote.isLoading ? <p role="status" className="text-sm text-muted-foreground">Carregando as pendências…</p> : arrived.length === 0 ? (
          <p className="text-sm text-muted-foreground">Nenhuma venda da fila com pendência.</p>
        ) : (
          <ul aria-label="Vendas que chegaram da fila" className="space-y-2">
            {arrived.map((sale) => (
              <li key={sale.id} className="space-y-1 rounded-md border p-2 text-sm">
                <div className="flex flex-wrap items-center justify-between gap-2">
                  <span>{`Vendida em ${formatDateTimeBR(sale.soldAt, companyZone)} · recebida em ${formatDateTimeBR(sale.receivedAt, companyZone)}`}</span>
                  <span className="rounded-full border px-2 py-0.5 text-xs">{SERVER_LABEL[sale.state]}</span>
                </div>
                {sale.reasonMessage ? <p className="text-xs text-destructive">{sale.reasonMessage}</p> : null}
                {sale.conflicts.map((conflict, index) => <p key={index} className="text-xs text-muted-foreground">{conflictText(conflict, companyZone)}</p>)}
                {sale.approval ? <p className="text-xs text-amber-800">{approvalText(sale.approval)}</p> : null}
                {sale.lateSync ? <p className="text-xs text-muted-foreground">Chegou depois do fechamento do turno: o fechamento gravado não mudou.</p> : null}
                {sale.resolution ? <p className="text-xs">{sale.resolution === "baixada" ? "Estoque baixado." : "Venda estornada."}</p> : null}
                {sale.state === "pendencia_estoque" && !sale.resolution ? (
                  <div className="flex flex-wrap gap-2">
                    {canEdit ? <Button type="button" size="sm" variant="outline" onClick={() => setStockTarget(sale)}>Baixar agora</Button> : null}
                    {canDelete ? <Button type="button" size="sm" variant="outline" onClick={() => setReverseTarget(sale)}>Estornar</Button> : null}
                  </div>
                ) : null}
              </li>
            ))}
          </ul>
        )}
        <MoreButton label="Mostrar mais vendas da fila" list={remote} />
      </section>

      {receiptOf ? <ReceiptDialog source={receiptOf} onClose={() => setReceiptOf(null)} /> : null}
      {stockTarget ? <StockNowDialog sale={stockTarget} onClose={() => setStockTarget(null)} /> : null}
      {reverseTarget ? <ReverseDialog sale={reverseTarget} onClose={() => setReverseTarget(null)} /> : null}
    </div>
  );
}

/** A lista vem em páginas: enquanto houver venda fora da tela, o botão fica à vista. */
function MoreButton({ label, list }: { label: string; list: { hasNextPage: boolean; isFetchingNextPage: boolean; fetchNextPage: () => unknown } }) {
  if (!list.hasNextPage) return null;
  return (
    <Button type="button" variant="outline" className="h-11" aria-label={label} disabled={list.isFetchingNextPage} aria-busy={list.isFetchingNextPage} onClick={() => void list.fetchNextPage()}>
      Mostrar mais
    </Button>
  );
}

/** Só aparece quando há venda esperando: quem não aprova, ou empresa sem pendência, não vê nada a mais. */
function OfflineApprovals() {
  const companyZone = useCompanyZone();
  const waiting = useOfflineApprovals(true);
  const decide = useDecideOfflineApproval();
  const [contested, setContested] = useState<OfflineSaleView | null>(null);
  const [error, setError] = useState<string | null>(null);
  const items = waiting.data?.pages.flatMap((page) => page.items) ?? [];
  if (!waiting.isError && items.length === 0) return null;
  const send = (sale: OfflineSaleView, reason: string | null) => {
    setError(null);
    decide.mutate({ id: sale.id, reason }, { onSuccess: () => setContested(null), onError: (failure) => setError(posErrorInfo(failure).message) });
  };
  return (
    <section aria-label="Precisa de aprovação do gerente" className="space-y-2">
      <h2 className="text-base font-semibold">Precisa de aprovação do gerente</h2>
      <p className="text-xs text-muted-foreground">Vendas feitas sem internet por menos do que o limite de desconto permite ou fora do normal da empresa. A venda já aconteceu e não muda.</p>
      {waiting.isError ? <p role="alert" className="text-sm text-destructive">{posErrorInfo(waiting.error).message}</p> : null}
      {error && !contested ? <p role="alert" className="text-sm text-destructive">{error}</p> : null}
      <ul aria-label="Vendas esperando aprovação" className="space-y-2">
        {items.map((sale) => {
          const when = formatDateTimeBR(sale.soldAt, companyZone);
          return (
            <li key={sale.id} className="space-y-1 rounded-md border p-2 text-sm">
              <p>{`Vendida em ${when} por ${sale.operatorName ?? "operador não informado"} · aparelho ${sale.deviceId.slice(0, 8)}`}</p>
              {sale.approval ? <p className="text-amber-800">{sale.approval.diffCents === 0 ? "A conferir: confira com quem vendeu antes de aprovar." : `${formatCents(sale.approval.diffCents)} abaixo do catálogo.`}</p> : null}
              {sale.conflicts.map((conflict, index) => <p key={index} className="text-xs text-muted-foreground">{conflictText(conflict, companyZone)}</p>)}
              <div className="flex flex-wrap gap-2">
                <Button type="button" size="sm" disabled={decide.isPending} aria-label={`Aprovar a venda das ${when}`} onClick={() => send(sale, null)}>Aprovar</Button>
                <Button type="button" size="sm" variant="outline" disabled={decide.isPending} aria-label={`Contestar a venda das ${when}`}
                  onClick={() => { setError(null); setContested(sale); }}>
                  Contestar
                </Button>
              </div>
            </li>
          );
        })}
      </ul>
      <MoreButton label="Mostrar mais vendas esperando aprovação" list={waiting} />
      {contested ? (
        <ReasonDialog
          open
          onOpenChange={(open) => { if (!open) setContested(null); }}
          title="Contestar a venda"
          description="Registra que o desconto não foi aceito. A venda, o caixa e o estoque não mudam."
          confirmLabel="Contestar a venda"
          busy={decide.isPending}
          error={error}
          onConfirm={(reason) => send(contested, reason)}
        />
      ) : null}
    </section>
  );
}

/** SEG-13: só aparece quando há aviso. Nada para decidir aqui: a venda não muda; a pessoa confere com quem estava no caixa. */
function OfflineUnusual() {
  const companyZone = useCompanyZone();
  const unusual = useOfflineUnusual(true);
  const items = unusual.data?.pages.flatMap((page) => page.items) ?? [];
  if (!unusual.isError && items.length === 0) return null;
  return (
    <section aria-label="Vendas fora do normal" className="space-y-2">
      <h2 className="text-base font-semibold">Vendas fora do normal</h2>
      <p className="text-xs text-muted-foreground">Vendas sem internet dos últimos 7 dias que fogem do costume. É só um aviso: a venda não mudou. Confira com quem estava no caixa.</p>
      {unusual.isError ? <p role="alert" className="text-sm text-destructive">{posErrorInfo(unusual.error).message}</p> : null}
      <ul aria-label="Vendas fora do normal" className="space-y-2">
        {items.map((sale) => (
          <li key={sale.id} className="space-y-1 rounded-md border p-2 text-sm">
            <p>{`Vendida em ${formatDateTimeBR(sale.soldAt, companyZone)} por ${sale.operatorName ?? "operador não informado"} · aparelho ${sale.deviceId.slice(0, 8)} · ${SERVER_LABEL[sale.state]}`}</p>
            {sale.conflicts.map((conflict, index) => (conflict.kind === "fora_do_normal"
              ? <p key={index} className="text-amber-800">{conflictText(conflict, companyZone)}</p>
              : null))}
          </li>
        ))}
      </ul>
      <MoreButton label="Mostrar mais vendas fora do normal" list={unusual} />
    </section>
  );
}

function StockNowDialog({ sale, onClose }: { sale: OfflineSaleView; onClose: () => void }) {
  const [nonce, setNonce] = useState(0);
  const preview = useOfflineResolvePreview(sale.id, nonce);
  const mutation = useStockNow();
  const [error, setError] = useState<string | null>(null);
  const hash = preview.data?.stockNowPreviewHash ?? null;
  return (
    <Dialog open onOpenChange={(open) => { if (!open) onClose(); }}>
      <DialogContent>
        <DialogHeader>
          <DialogTitle>Baixar agora</DialogTitle>
          <DialogDescription>Baixa do estoque a venda que chegou sem saldo, agora que o saldo chegou.</DialogDescription>
        </DialogHeader>
        <div className="space-y-2 text-sm">
          <p>{`Sai do estoque: ${plural(sale.productIds.length, "produto", "produtos")} da venda, pelo custo médio do momento (o servidor calcula).`}</p>
          <p className="text-xs text-muted-foreground">Para desfazer depois, estorne a venda. Sem saldo ainda, o servidor recusa e nada muda.</p>
          {preview.isLoading ? <p role="status">Carregando a prévia…</p> : null}
          {preview.isError ? <p role="alert" className="text-destructive">{posErrorInfo(preview.error).message}</p> : null}
          {error ? <p role="alert" className="text-destructive">{error}</p> : null}
        </div>
        <DialogFooter className="gap-2">
          <Button type="button" variant="ghost" onClick={onClose}>Voltar</Button>
          <Button type="button" disabled={!hash || mutation.isPending} aria-busy={mutation.isPending}
            onClick={() => hash && mutation.mutate({ id: sale.id, previewHash: hash }, {
              onSuccess: onClose,
              onError: (failure) => {
                const info = posErrorInfo(failure);
                setError(info.message);
                if (info.serverCode?.endsWith("_PREVIEW_STALE")) setNonce((value) => value + 1);
              },
            })}>
            Confirmar a baixa
          </Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}

function ReverseDialog({ sale, onClose }: { sale: OfflineSaleView; onClose: () => void }) {
  // G-08: a prévia velha (409 *_PREVIEW_STALE) é refeita, como no "Baixar agora".
  const [nonce, setNonce] = useState(0);
  const preview = useOfflineResolvePreview(sale.id, nonce);
  const mutation = useReverseOfflineSale();
  const [error, setError] = useState<string | null>(null);
  const cancel = preview.data?.cancelPreview ?? null;
  return (
    <ReasonDialog
      open
      onOpenChange={(open) => { if (!open) onClose(); }}
      title="Estornar a venda"
      description="Cancela a venda que chegou da fila com pendência de estoque."
      confirmLabel="Estornar a venda"
      destructive
      busy={mutation.isPending}
      error={error}
      blockedReason={preview.isError ? posErrorInfo(preview.error).message : null}
      waiting={!cancel}
      onConfirm={(reason) => {
        if (!cancel) return;
        setError(null);
        mutation.mutate({ id: sale.id, previewHash: cancel.previewHash, reason }, {
          onSuccess: onClose,
          onError: (failure) => {
            const info = posErrorInfo(failure);
            setError(info.message);
            if (info.serverCode?.endsWith("_PREVIEW_STALE")) setNonce((value) => value + 1);
          },
        });
      }}
    >
      <div className="space-y-1 rounded-md bg-muted p-3">
        {cancel ? (
          <>
            <p>{`Venda de ${formatCents(cancel.sale.totalCents)}.`}</p>
            {cancel.refundCashCents > 0 ? <p>{`Devolver ${formatCents(cancel.refundCashCents)} em dinheiro (sai da gaveta do turno aberto).`}</p> : null}
            {cancel.cardTransactionIds.length > 0 ? <p>{`${plural(cancel.cardTransactionIds.length, "cobrança no cartão será desfeita", "cobranças no cartão serão desfeitas")} na maquininha.`}</p> : null}
          </>
        ) : <p role="status">Carregando a prévia…</p>}
        <p className="text-xs text-muted-foreground">O estorno não se desfaz: para vender de novo, faça outra venda.</p>
      </div>
    </ReasonDialog>
  );
}
