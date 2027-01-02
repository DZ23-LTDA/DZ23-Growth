import { useEffect, useId, useRef, useState } from "react";
import { useMutation } from "@tanstack/react-query";
import { CheckCircle2, Loader2 } from "lucide-react";
import { Link } from "react-router";

import { BusinessDayNotice } from "@/components/ds/BusinessDayNotice";
import { Field } from "@/components/ds/Field";
import { Button } from "@/components/ui/button";
import { Dialog, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle } from "@/components/ui/dialog";
import { Input } from "@/components/ui/input";
import { describedBy } from "@/features/catalog/catalog-form";
import { FieldError } from "@/features/catalog/fields";
import { formatMoneyCents } from "@/features/pricing/api";
import { formatDateBR } from "@/features/pricing/pricing-hooks";
import { awaitingDay, useBusinessDayField } from "@/hooks/useBusinessDay";
import { createIdempotencyKeeper } from "@/lib/idempotency";

import {
  cancelPayout,
  commissionErrorInfo,
  createPayout,
  financeRecordPath,
  type CommissionPayout,
  type CommissionSummaryRow,
} from "./api";

export interface PayoutDialogProps {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  /** Linha do resumo do vendedor (prévia do valor liberado a pagar). */
  row: CommissionSummaryRow | null;
  /** Período do filtro: o mesmo do resumo, para a prévia bater com o que o servidor soma. */
  period: { from: string; to: string };
  /** Pagamento criado, recusado por "nada a pagar" ou desfeito: recarregar resumo e lista. */
  onChanged: () => void;
}

interface Problem {
  message: string;
}

/**
 * F2-G6 — "Pagar comissões": prévia do valor liberado do vendedor no período, vencimento do título
 * e confirmação humana (regra 0.8). O servidor soma de novo o liberado e cria UM título a pagar no
 * Financeiro; a mesma chave de idempotência volta em cada nova tentativa da mesma operação (rede
 * caiu depois de gravar ≠ 2 títulos). Depois de pago, dá para desfazer enquanto o título estiver
 * aberto (409 com baixa parcial/total explica e aponta o Financeiro).
 */
export function PayoutDialog({ open, onOpenChange, row, period, onChanged }: PayoutDialogProps) {
  const baseId = useId();
  const dueId = `${baseId}-vencimento`;
  const dayField = useBusinessDayField();
  const { reset: resetDay } = dayField;
  const [dueError, setDueError] = useState<string | null>(null);
  const [problem, setProblem] = useState<Problem | null>(null);
  const [nothingToPay, setNothingToPay] = useState(false);
  const [payout, setPayout] = useState<CommissionPayout | null>(null);
  const [undone, setUndone] = useState(false);
  const keeper = useRef(createIdempotencyKeeper("comissao-pagamento"));
  const dueRef = useRef<HTMLInputElement>(null);

  // Cada abertura começa do zero (outro vendedor, outro período).
  useEffect(() => {
    if (!open) return;
    resetDay();
    setDueError(null);
    setProblem(null);
    setNothingToPay(false);
    setPayout(null);
    setUndone(false);
    keeper.current.reset();
  }, [open, row?.salespersonId, period.from, period.to, resetDay]);

  const pay = useMutation({
    mutationFn: (input: { key: string; dueDate: string }) => {
      if (!row) throw new Error("sem vendedor");
      return createPayout({ salespersonId: row.salespersonId, from: period.from, to: period.to, dueDate: input.dueDate }, input.key);
    },
  });
  const undo = useMutation({ mutationFn: (id: string) => cancelPayout(id) });

  if (!row) return null;

  const confirm = async () => {
    setProblem(null);
    // FUSO-TELAS: sem escolha da pessoa, o vencimento é o dia da empresa neste instante (tela aberta desde ontem).
    const dueDate = dayField.current();
    if (!dueDate) {
      setDueError("Informe o vencimento do título.");
      dueRef.current?.focus();
      return;
    }
    setDueError(null);
    const key = keeper.current.keyFor(`${row.salespersonId}|${period.from}|${period.to}|${dueDate}`);
    try {
      const created = await pay.mutateAsync({ key, dueDate });
      keeper.current.reset();
      setPayout(created);
      onChanged();
    } catch (error) {
      const info = commissionErrorInfo(error);
      if (info.nothingToPay) {
        setNothingToPay(true);
        keeper.current.reset();
        onChanged();
      }
      setProblem({ message: info.message });
    }
  };

  const revert = async () => {
    if (!payout) return;
    setProblem(null);
    try {
      await undo.mutateAsync(payout.id);
      setUndone(true);
      onChanged();
    } catch (error) {
      const info = commissionErrorInfo(error);
      // Título com baixa (409): a mensagem manda estornar no Financeiro; o link do título fica logo abaixo.
      setProblem({ message: info.message });
    }
  };

  const periodText = `${formatDateBR(period.from)} a ${formatDateBR(period.to)}`;
  const busy = pay.isPending || undo.isPending;
  const financeLink = payout ? (
    <Link to={financeRecordPath(payout.payableRecordId)} className="text-sm font-medium text-primary underline underline-offset-4">
      Ver o título no Financeiro
    </Link>
  ) : null;

  return (
    <Dialog open={open} onOpenChange={(next) => (busy ? undefined : onOpenChange(next))}>
      <DialogContent className="max-h-[90vh] overflow-y-auto sm:max-w-lg">
        <DialogHeader>
          <DialogTitle>Pagar comissões de {row.salespersonName}</DialogTitle>
          <DialogDescription>
            Vendas de {periodText}. O pagamento cria um título a pagar no Financeiro com o valor liberado e ainda não pago.
          </DialogDescription>
        </DialogHeader>

        {problem ? (
          <div role="alert" className="space-y-2 rounded-md border border-danger/40 bg-danger/10 p-3 text-sm text-danger">
            <p>{problem.message}</p>
          </div>
        ) : null}

        {payout ? (
          <div className="space-y-3" aria-live="polite">
            {undone ? (
              <p className="text-sm text-foreground">Pagamento desfeito. O título foi cancelado no Financeiro e as comissões voltaram a ficar a pagar.</p>
            ) : (
              <>
                <p className="flex items-start gap-2 text-sm font-medium text-foreground">
                  <CheckCircle2 className="mt-0.5 size-4 shrink-0 text-success" aria-hidden="true" />
                  <span>Título a pagar criado no Financeiro.</span>
                </p>
                <dl className="grid grid-cols-[auto_1fr] gap-x-4 gap-y-1 text-sm">
                  <dt className="text-muted-foreground">Valor</dt>
                  <dd className="font-semibold tabular-nums text-foreground">{formatMoneyCents(payout.totalCents)}</dd>
                  <dt className="text-muted-foreground">Vencimento</dt>
                  <dd className="tabular-nums text-foreground">{formatDateBR(payout.dueDate)}</dd>
                  <dt className="text-muted-foreground">Comissões</dt>
                  <dd className="tabular-nums text-foreground">{payout.entryCount}</dd>
                </dl>
                {financeLink}
              </>
            )}
          </div>
        ) : (
          <div className="space-y-4">
            <div className="rounded-md border border-border bg-muted/40 p-3">
              <p className="text-sm text-muted-foreground">Valor liberado a pagar</p>
              <p className="text-2xl font-semibold tabular-nums text-foreground">{formatMoneyCents(row.payableCents)}</p>
              <p className="mt-1 text-xs text-muted-foreground">
                Liberado {formatMoneyCents(row.releasedCents)} · já pago {formatMoneyCents(row.paidCents)}. O valor final é conferido pelo servidor na hora do pagamento.
              </p>
            </div>
            <div className="space-y-1">
              <Field label="Vencimento do título" id={dueId}>
                <Input
                  ref={dueRef}
                  id={dueId}
                  type="date"
                  value={dayField.value}
                  disabled={busy}
                  aria-invalid={dueError ? true : undefined}
                  aria-describedby={describedBy(dueError && `${dueId}-erro`)}
                  onChange={(event) => dayField.set(event.target.value)}
                />
              </Field>
              <FieldError id={`${dueId}-erro`} message={dueError ?? undefined} />
              <BusinessDayNotice day={dayField.day} />
            </div>
          </div>
        )}

        <DialogFooter>
          {payout ? (
            <>
              {!undone ? (
                <Button type="button" variant="outline" disabled={busy} onClick={() => void revert()}>
                  {undo.isPending ? <Loader2 className="mr-2 size-4 animate-spin motion-reduce:animate-none" aria-hidden="true" /> : null}
                  Desfazer pagamento
                </Button>
              ) : null}
              <Button type="button" disabled={busy} onClick={() => onOpenChange(false)}>Fechar</Button>
            </>
          ) : (
            <>
              <Button type="button" variant="ghost" disabled={busy} onClick={() => onOpenChange(false)}>Cancelar</Button>
              <Button type="button" disabled={busy || nothingToPay || awaitingDay(dayField.day, dayField.value)} onClick={() => void confirm()}>
                {pay.isPending ? <Loader2 className="mr-2 size-4 animate-spin motion-reduce:animate-none" aria-hidden="true" /> : null}
                Confirmar pagamento
              </Button>
            </>
          )}
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}
