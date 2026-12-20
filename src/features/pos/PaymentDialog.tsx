import { useRef, useState, type FormEvent, type KeyboardEvent } from "react";
import { Plus, Trash2 } from "lucide-react";

import { Button } from "@/components/ui/button";
import { Dialog, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle } from "@/components/ui/dialog";
import { Input } from "@/components/ui/input";
import { makeIdempotencyKey } from "@/lib/idempotency";

import { checkCardCharge, PAYMENT_METHODS, posErrorInfo, startCardCharge, type CardTransaction, type PaymentMethod, type SalePaymentInput } from "./api";
import { centsToInput, formatCents, METHOD_LABEL, parseMoneyToCents } from "./format";
import { useTefConnection } from "./hooks";
import { isOpenCharge } from "./tef-status";
import { TefStatus } from "./TefStatus";
import { paymentSituation } from "./troco";

/** Sem internet só dinheiro e Pix (ADR-0008 §2.7): o cartão precisa da maquininha e as outras formas criam recebível. */
const OFFLINE_METHODS: ReadonlySet<PaymentMethod> = new Set<PaymentMethod>(["dinheiro", "pix"]);
const CARD_METHODS: ReadonlySet<PaymentMethod> = new Set<PaymentMethod>(["debito", "credito"]);
export const OFFLINE_PAYMENT_REASON = "Sem internet só vale dinheiro e Pix: o cartão precisa da maquininha e fiado, crediário, vale, voucher e link esperam a conexão.";

interface PaymentLine {
  key: string;
  method: PaymentMethod;
  amountText: string;
  installments: number;
  transaction: CardTransaction | null;
  /** Chave da cobrança no cartão: a mesma em toda nova tentativa do mesmo valor/forma/parcelas. */
  chargeKey: { fingerprint: string; key: string } | null;
}

export interface PaymentDialogProps {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  /** Total da prévia do servidor (ou o estimado sem internet). `null` enquanto a prévia não chegou. */
  totalCents: number | null;
  estimated: boolean;
  offline: boolean;
  terminalId: string;
  shiftId: string;
  /** Referência do carrinho na maquininha (o `clientSaleId` da venda). */
  cartRef: string;
  submitting: boolean;
  error?: string | null;
  /**
   * Cobranças no cartão já feitas para ESTE carrinho (aprovadas ou ainda em aberto), guardadas pela tela da venda: o pagamento
   * reabre com elas e não deixa cobrar o cliente de novo (G-01).
   */
  charges?: CardTransaction[];
  /** Avisa a tela da venda de cada cobrança criada ou consultada, para ela não se perder se o pagamento fechar. */
  onChargeChange?: (transaction: CardTransaction) => void;
  onConfirm: (payments: SalePaymentInput[], changeCents: number) => void;
}

let lineSeq = 0;
const newLine = (method: PaymentMethod, cents: number | null): PaymentLine => ({
  key: `forma-${++lineSeq}`, method, amountText: cents === null ? "" : centsToInput(cents), installments: 1, transaction: null, chargeKey: null,
});

/** Cobrança que não pode sumir da tela: aprovada (o cliente já pagou) ou ainda em aberto na maquininha. */
const keepsCharge = (transaction: CardTransaction) => transaction.status === "aprovada" || isOpenCharge(transaction);

/** Formas iniciais: as cobranças já feitas deste carrinho e, se faltar, o resto em dinheiro (o troco/falta é a conta de `troco.ts`). */
function initialLines(totalCents: number | null, charges: CardTransaction[]): PaymentLine[] {
  const kept = charges.filter(keepsCharge);
  if (kept.length === 0) return [newLine("dinheiro", totalCents)];
  const lines: PaymentLine[] = kept.map((transaction) => ({
    key: `forma-${++lineSeq}`, method: transaction.method, amountText: centsToInput(transaction.amountCents), installments: transaction.installments,
    transaction, chargeKey: null,
  }));
  const missing = paymentSituation(totalCents ?? 0, kept.map((transaction) => ({ method: transaction.method, amountCents: transaction.amountCents }))).missingCents;
  return missing > 0 ? [...lines, newLine("dinheiro", missing)] : lines;
}

/**
 * F5-D7 — pagamento com várias formas. O total é o do servidor; o TROCO é a única conta local (`troco.ts`) e o servidor confere.
 * Cartão com maquininha (TEF): "Cobrar no cartão" cria a cobrança no servidor e mostra o estado ("Aguardando cartão…",
 * "Aprovada — NSU", "Negada — motivo", "Situação incerta — consultando, não cobre de novo"); cobrança incerta ou pendente
 * bloqueia nova cobrança e o fechamento da venda. Sem maquininha ligada, o cartão é só registrado (relatório da maquininha).
 * Enter confirma; Esc volta. Nunca pede número, validade ou CVV do cartão.
 */
export function PaymentDialog({ open, onOpenChange, totalCents, estimated, offline, terminalId, shiftId, cartRef, submitting, error, charges, onChargeChange, onConfirm }: PaymentDialogProps) {
  const [lines, setLines] = useState<PaymentLine[]>(() => initialLines(totalCents, charges ?? []));
  const [tefBusy, setTefBusy] = useState<string | null>(null);
  const [tefError, setTefError] = useState<string | null>(null);
  const firstAmount = useRef<HTMLInputElement>(null);
  const tef = useTefConnection(open && !offline);
  const tefConnected = tef.data?.connected === true;

  const parsed = lines.map((line) => ({ method: line.method, amountCents: parseMoneyToCents(line.amountText) ?? 0 }));
  const situation = paymentSituation(totalCents ?? 0, parsed);
  const openCharge = lines.some((line) => isOpenCharge(line.transaction));
  const hasUnchargedCard = lines.some((line) => CARD_METHODS.has(line.method) && line.transaction?.status !== "aprovada");
  // G-07: enquanto a consulta da maquininha carrega (ou falhou), o cartão NÃO vira "só registrado": a maquininha pode estar ligada.
  const tefChecking = !offline && tef.isPending;
  const tefFailed = !offline && tef.isError;
  const cardNeedsTef = hasUnchargedCard && (tefConnected || tefChecking || tefFailed);
  const offlineBlocked = offline && lines.some((line) => !OFFLINE_METHODS.has(line.method));
  const canConfirm = totalCents !== null && situation.valid && !openCharge && !cardNeedsTef && !offlineBlocked && !submitting;

  const update = (key: string, patch: Partial<PaymentLine>) => setLines((current) => current.map((line) => (line.key === key ? { ...line, ...patch } : line)));

  const confirm = () => {
    if (!canConfirm) return;
    const payments: SalePaymentInput[] = lines.map((line, index) => {
      const amountCents = parsed[index]!.amountCents;
      if (!CARD_METHODS.has(line.method)) return { method: line.method, amountCents };
      // F5-J2-FIX: parcela só no crédito (o servidor recusa `installments` em qualquer outra forma, FIX-F5-O4); no débito, nada.
      return {
        method: line.method, amountCents, ...(line.method === "credito" ? { installments: line.installments } : {}),
        ...(line.transaction?.status === "aprovada" ? { tefTransactionId: line.transaction.id } : {}),
      };
    });
    onConfirm(payments, situation.changeCents);
  };

  const charge = async (line: PaymentLine, index: number) => {
    const amountCents = parsed[index]!.amountCents;
    if (!(amountCents > 0) || !CARD_METHODS.has(line.method)) return;
    const installments = line.method === "credito" ? line.installments : 1;
    const fingerprint = `${line.method}:${installments}:${amountCents}`;
    const chargeKey = line.chargeKey?.fingerprint === fingerprint && line.transaction?.status !== "negada" ? line.chargeKey : { fingerprint, key: makeIdempotencyKey("tef") };
    setTefBusy(line.key);
    setTefError(null);
    try {
      const transaction = await startCardCharge({ idempotencyKey: chargeKey.key, terminalId, shiftId, cartRef, method: line.method as "debito" | "credito", installments, amountCents });
      update(line.key, { transaction, chargeKey });
      onChargeChange?.(transaction);
    } catch (failure) {
      update(line.key, { chargeKey });
      setTefError(posErrorInfo(failure).message);
    } finally {
      setTefBusy(null);
    }
  };

  const check = async (line: PaymentLine) => {
    if (!line.transaction) return;
    setTefBusy(line.key);
    setTefError(null);
    try {
      const transaction = await checkCardCharge(line.transaction.id);
      update(line.key, { transaction });
      onChargeChange?.(transaction);
    } catch (failure) {
      setTefError(posErrorInfo(failure).message);
    } finally {
      setTefBusy(null);
    }
  };

  const onSubmit = (event: FormEvent) => {
    event.preventDefault();
    confirm();
  };

  /** Enter confirma de qualquer campo (o leitor de código manda Enter; o `select` não envia o formulário sozinho). */
  const onKeyDown = (event: KeyboardEvent<HTMLFormElement>) => {
    if (event.key !== "Enter" || event.defaultPrevented) return;
    const target = event.target as HTMLElement;
    if (target.tagName === "BUTTON" || target.tagName === "TEXTAREA") return;
    event.preventDefault();
    confirm();
  };

  return (
    <Dialog open={open} onOpenChange={onOpenChange}>
      <DialogContent className="max-w-lg" onOpenAutoFocus={(event) => { event.preventDefault(); firstAmount.current?.focus(); firstAmount.current?.select(); }}
        onCloseAutoFocus={(event) => event.preventDefault()}>
        <DialogHeader>
          <DialogTitle>Pagamento</DialogTitle>
          <DialogDescription>Enter finaliza a venda; Esc volta ao carrinho.</DialogDescription>
        </DialogHeader>
        <form className="space-y-3" onSubmit={onSubmit} onKeyDown={onKeyDown} aria-label="Formas de pagamento">
          <div className="space-y-1 rounded-md bg-muted p-3 text-sm">
            <div className="flex justify-between gap-2">
              <span>{estimated ? "Total estimado" : "Total"}</span>
              <span className="font-semibold">{totalCents === null ? "Calculando…" : formatCents(totalCents)}</span>
            </div>
            <div className="flex justify-between gap-2 text-muted-foreground"><span>Pago</span><span>{formatCents(situation.paidCents)}</span></div>
            {situation.missingCents > 0 ? (
              <div className="flex justify-between gap-2 text-destructive"><span>Falta</span><span>{formatCents(situation.missingCents)}</span></div>
            ) : null}
            {situation.changeCents > 0 ? (
              <div className="flex justify-between gap-2 font-semibold text-emerald-700"><span>Troco</span><span>{formatCents(situation.changeCents)}</span></div>
            ) : null}
            {situation.reason && situation.missingCents === 0 ? <p className="text-xs text-destructive">{situation.reason}</p> : null}
          </div>
          {offline ? <p className="text-xs text-muted-foreground">{OFFLINE_PAYMENT_REASON}</p> : null}

          <ul className="space-y-3" aria-label="Formas lançadas">
            {lines.map((line, index) => {
              const position = index + 1;
              const locked = line.transaction?.status === "aprovada" || isOpenCharge(line.transaction);
              const isCard = CARD_METHODS.has(line.method);
              return (
                <li key={line.key} className="space-y-2 rounded-md border p-2">
                  <div className="grid grid-cols-1 gap-2 sm:grid-cols-[1fr_8rem_auto]">
                    <select
                      aria-label={`Forma ${position}`}
                      className="h-11 rounded-md border bg-background px-2 text-sm"
                      value={line.method}
                      disabled={locked}
                      onChange={(event) => update(line.key, { method: event.target.value as PaymentMethod, transaction: null, chargeKey: null })}
                    >
                      {PAYMENT_METHODS.map((method) => {
                        const blocked = offline && !OFFLINE_METHODS.has(method);
                        return <option key={method} value={method} disabled={blocked}>{blocked ? `${METHOD_LABEL[method]} (só com internet)` : METHOD_LABEL[method]}</option>;
                      })}
                    </select>
                    <Input
                      ref={index === 0 ? firstAmount : undefined}
                      aria-label={`Valor da forma ${position}`}
                      inputMode="decimal"
                      className="h-11"
                      value={line.amountText}
                      disabled={locked}
                      onChange={(event) => update(line.key, { amountText: event.target.value })}
                    />
                    <Button type="button" variant="ghost" size="icon" className="h-11 w-11" aria-label={`Remover a forma ${position}`} disabled={lines.length === 1 || locked}
                      onClick={() => setLines((current) => current.filter((entry) => entry.key !== line.key))}>
                      <Trash2 className="h-4 w-4" aria-hidden="true" />
                    </Button>
                  </div>
                  {line.method === "credito" ? (
                    <label className="flex items-center gap-2 text-sm">
                      <span>Parcelas</span>
                      <select aria-label={`Parcelas da forma ${position}`} className="h-9 rounded-md border bg-background px-2" value={line.installments} disabled={locked}
                        onChange={(event) => update(line.key, { installments: Number(event.target.value), transaction: null, chargeKey: null })}>
                        {Array.from({ length: 12 }, (_, value) => value + 1).map((value) => <option key={value} value={value}>{`${value}x`}</option>)}
                      </select>
                    </label>
                  ) : null}
                  {isCard && (!offline || line.transaction) ? (
                    tefConnected || line.transaction ? (
                      <div className="space-y-2">
                        <Button type="button" variant="outline" className="h-11 w-full sm:w-auto" aria-label={`Cobrar no cartão a forma ${position}`}
                          disabled={offline || !tefConnected || openCharge || line.transaction?.status === "aprovada" || tefBusy !== null || !(parsed[index]!.amountCents > 0)}
                          onClick={() => void charge(line, index)}>
                          Cobrar no cartão
                        </Button>
                        {line.transaction ? <TefStatus transaction={line.transaction} checking={tefBusy === line.key} onCheck={() => void check(line)} /> : null}
                      </div>
                    ) : tef.data ? (
                      <p className="text-xs text-muted-foreground">{tef.data.message} O cartão fica só registrado: confira pelo relatório da maquininha no fechamento.</p>
                    ) : tefFailed ? (
                      <div role="alert" className="space-y-2 text-xs text-destructive">
                        <p>{`Não foi possível consultar a maquininha: ${posErrorInfo(tef.error).message} O cartão não é registrado sem saber se a maquininha está ligada.`}</p>
                        <Button type="button" size="sm" variant="outline" onClick={() => void tef.refetch()}>Tentar de novo</Button>
                      </div>
                    ) : (
                      <p role="status" className="text-xs text-muted-foreground">Verificando a maquininha…</p>
                    )
                  ) : null}
                </li>
              );
            })}
          </ul>
          <Button type="button" variant="outline" size="sm" onClick={() => setLines((current) => [...current, newLine("dinheiro", situation.missingCents > 0 ? situation.missingCents : null)])}>
            <Plus className="mr-1 h-3.5 w-3.5" aria-hidden="true" /> Adicionar forma
          </Button>
          {tefError ? <p role="alert" className="text-sm text-destructive">{tefError}</p> : null}
          {error ? <p role="alert" className="text-sm text-destructive">{error}</p> : null}
          <DialogFooter className="gap-2">
            <Button type="button" variant="ghost" className="h-11" onClick={() => onOpenChange(false)}>Voltar</Button>
            <Button type="submit" className="h-11" disabled={!canConfirm} aria-busy={submitting}>Finalizar venda</Button>
          </DialogFooter>
        </form>
      </DialogContent>
    </Dialog>
  );
}
