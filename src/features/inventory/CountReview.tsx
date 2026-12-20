import { useState } from "react";
import { toast } from "sonner";

import {
  AlertDialog,
  AlertDialogContent,
  AlertDialogDescription,
  AlertDialogFooter,
  AlertDialogHeader,
  AlertDialogTitle,
} from "@/components/ui/alert-dialog";
import { Button } from "@/components/ui/button";
import { useAccess } from "@/features/access/useAccess";

import { inventoryErrorInfo, type CountApproved, type CountReviewLine } from "./api";
import { formatMoney, formatQty } from "./format";
import { useApproveCount, useCountReview, useLotCode, useProductNames, useProductUnits } from "./hooks";
import { useAttemptKey } from "./idempotency";
import { InlineError } from "./parts";

function differenceText(line: CountReviewLine, unit: string | undefined): string {
  if (line.differenceMilli === null) return "Não contado";
  if (line.differenceMilli === 0) return "Sem diferença";
  return `Diferença: ${formatQty(line.differenceMilli, unit)} (${line.differenceMilli < 0 ? "falta" : "sobra"})`;
}

/**
 * F5-F3 — revisão do inventário e aprovação do ajuste. Esperado, contado e diferença vêm do servidor (a diferença considera
 * o que entrou e saiu durante a contagem). O valor da falta e da sobra é ESTIMADO ao custo médio (fora do `previewHash`); a
 * aprovação manda o `previewHash` da prévia que a pessoa está vendo e o resultado mostra o valor REAL que o razão gravou.
 * Prévia velha (409) recarrega e pede nova confirmação. Só quem aprova inventário vê a prévia e o botão.
 */
export function CountReview({ countId }: { countId: string }) {
  const { can } = useAccess();
  const canApprove = can("inventory", "approve");
  const review = useCountReview(canApprove ? countId : null);
  const approve = useApproveCount();
  const key = useAttemptKey("inventario-aprovacao");
  const productName = useProductNames();
  const unitOf = useProductUnits();
  const lotCode = useLotCode();
  const [confirming, setConfirming] = useState(false);
  const [problem, setProblem] = useState<string | null>(null);
  const [refreshing, setRefreshing] = useState(false);
  const [result, setResult] = useState<CountApproved | null>(null);

  if (!canApprove) {
    return (
      <p className="rounded-md border border-border p-3 text-sm">
        Contagem encerrada. Aguardando quem aprova o inventário: a diferença só entra no estoque depois da aprovação.
      </p>
    );
  }

  const data = review.data;
  // FIX-O10C (1B-M-02): falta sobre reserva → o servidor recusaria; a tela avisa antes e não deixa aprovar.
  const reservedLines = data?.reservedShortageLineIds?.length ?? 0;
  const blocked = !data || review.isError || review.isFetching || refreshing || approve.isPending || reservedLines > 0;

  function confirm() {
    if (!data || approve.isPending) return;
    setProblem(null);
    approve.mutate({ id: countId, previewHash: data.previewHash, idempotencyKey: key.keyFor(`${countId}:${data.previewHash}`) }, {
      onSuccess: (done) => { key.reset(); setConfirming(false); setResult(done); toast.success("Inventário aprovado. O estoque foi ajustado."); },
      onError: (error) => {
        const info = inventoryErrorInfo(error);
        setConfirming(false);
        setProblem(info.message);
        if (info.stale) {
          setRefreshing(true);
          void review.refetch().then(() => setRefreshing(false));
        }
      },
    });
  }

  if (result) {
    return (
      <div role="status" className="space-y-2 text-sm">
        <p className="font-medium">Inventário aprovado</p>
        <p>O estoque do depósito agora é o que foi contado.</p>
        {result.costVisible ? (
          <>
            <p data-testid="falta-real" className="tabular-nums">{`Falta lançada (valor real): ${formatMoney(result.shortageCents ?? 0)}`}</p>
            <p data-testid="sobra-real" className="tabular-nums">{`Sobra lançada (valor real): ${formatMoney(result.surplusCents ?? 0)}`}</p>
          </>
        ) : <p className="text-muted-foreground">Custo: sem permissão para ver.</p>}
      </div>
    );
  }

  const withDifference = data ? data.lines.filter((line) => line.differenceMilli !== null && line.differenceMilli !== 0).length : 0;

  return (
    <div className="space-y-4">
      {review.isPending ? <p role="status" className="text-sm text-muted-foreground">Carregando a prévia do ajuste…</p> : null}
      {review.isError ? <InlineError>{inventoryErrorInfo(review.error).message}</InlineError> : null}
      {data ? (
        <>
          <ul aria-label="Diferenças do inventário" className="space-y-3">
            {data.lines.map((line) => {
              const unit = unitOf(line.productId);
              const name = productName(line.productId);
              return (
                <li key={line.lineId} aria-label={name} className="space-y-1 rounded-md border border-border p-3 text-sm">
                  <p className="font-medium">{name}</p>
                  {line.lotId || line.newLot ? <p className="text-muted-foreground">{`Lote ${line.newLot?.code ?? lotCode(line.lotId)}`}</p> : null}
                  <p>{`Esperado: ${formatQty(line.expectedQtyMilli, unit)}`}</p>
                  <p>{line.countedQtyMilli === null ? "Contado: —" : `Contado: ${formatQty(line.countedQtyMilli, unit)}`}</p>
                  <p className={line.differenceMilli ? "font-medium" : undefined}>{differenceText(line, unit)}</p>
                  {data.costVisible && typeof line.estimatedValueCents === "number" ? (
                    <p className="tabular-nums">{`Valor estimado: ${formatMoney(line.estimatedValueCents)}`}</p>
                  ) : null}
                  {data.costVisible && line.costUnknown ? <p className="text-muted-foreground">Custo desconhecido: a sobra entra sem custo.</p> : null}
                  {line.holds && line.holds.shortageOnReservedQtyMilli > 0 ? (
                    <p className="font-medium text-destructive">
                      {`A falta cai em mercadoria reservada para venda ou OS (Reservado: ${formatQty(line.holds.reservedQtyMilli, unit)}; livre: ${formatQty(line.holds.availableQtyMilli, unit)}). Libere a reserva antes de aprovar.`}
                    </p>
                  ) : null}
                  {line.holds && line.holds.releasesBlockedQtyMilli > 0 && line.holds.shortageOnReservedQtyMilli === 0 ? (
                    <p className="text-muted-foreground">{`Aprovar libera ${formatQty(line.holds.releasesBlockedQtyMilli, unit)} bloqueado e lança a falta junto (mercadoria bloqueada descartada).`}</p>
                  ) : null}
                </li>
              );
            })}
          </ul>
          {reservedLines > 0 ? (
            <p role="alert" aria-label="Reserva impede a aprovação" className="text-sm font-medium text-destructive">
              {`${reservedLines === 1 ? "1 item tem" : `${reservedLines} itens têm`} falta sobre mercadoria reservada. Peça para liberar a reserva (ou ajustar a venda ou a OS) e abra a revisão de novo.`}
            </p>
          ) : null}
          {data.uncountedLines > 0 ? (
            <p role="alert" className="text-sm font-medium">{`${data.uncountedLines === 1 ? "1 item ficou" : `${data.uncountedLines} itens ficaram`} sem contagem.`}</p>
          ) : null}
          {data.costVisible ? (
            <div className="space-y-1 text-sm tabular-nums">
              <p data-testid="falta-estimada">{`Falta estimada: ${formatMoney(data.estimatedShortageCents ?? 0)} `}<span className="text-muted-foreground">(estimado ao custo médio; o valor real aparece depois de aprovar)</span></p>
              <p data-testid="sobra-estimada">{`Sobra estimada: ${formatMoney(data.estimatedSurplusCents ?? 0)} `}<span className="text-muted-foreground">(estimado ao custo médio; o valor real aparece depois de aprovar)</span></p>
            </div>
          ) : <p className="text-sm text-muted-foreground">Custo: sem permissão para ver.</p>}
        </>
      ) : null}
      <InlineError>{problem}</InlineError>
      <Button type="button" disabled={blocked} aria-busy={approve.isPending || refreshing} onClick={() => { setProblem(null); setConfirming(true); }}>
        Aprovar ajuste
      </Button>

      <AlertDialog open={confirming} onOpenChange={(next) => { if (!approve.isPending) setConfirming(next); }}>
        <AlertDialogContent>
          <AlertDialogHeader>
            <AlertDialogTitle>Aprovar o ajuste do inventário?</AlertDialogTitle>
            <AlertDialogDescription>
              {`O estoque do depósito passa a ser o que foi contado (${withDifference === 1 ? "1 item com diferença" : `${withDifference} itens com diferença`}). Não dá para desfazer: para corrigir, faça um novo inventário.`}
            </AlertDialogDescription>
          </AlertDialogHeader>
          <AlertDialogFooter>
            <Button type="button" variant="outline" disabled={approve.isPending} onClick={() => setConfirming(false)}>Voltar</Button>
            <Button type="button" disabled={approve.isPending} aria-busy={approve.isPending} onClick={confirm}>{approve.isPending ? "Aprovando…" : "Sim, aprovar"}</Button>
          </AlertDialogFooter>
        </AlertDialogContent>
      </AlertDialog>
    </div>
  );
}
