import { Loader2 } from "lucide-react";
import { useMemo, useState } from "react";
import { Link } from "react-router";

import { Field } from "@/components/ds/Field";
import { Button } from "@/components/ui/button";
import { Dialog, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle } from "@/components/ui/dialog";
import { Input } from "@/components/ui/input";
import { PAYMENT_METHOD_LABELS } from "@/features/sales/sales-form.schema";
import { createIdempotencyKeeper } from "@/lib/idempotency";

import { totalDifferenceLabel } from "../../../backend/shared/src/price-tax";
import { PAYMENT_METHODS } from "../../../backend/shared/src/sales";

import { serviceOrderErrorInfo, type BillResult, type PaymentMethod, type PaymentTerms, type ServiceOrder, type ServiceOrderErrorInfo } from "./api";
import { brl, dateBr, qtyText } from "./format";
import { useBillServiceOrder, useBillingPreview } from "./hooks";
import { ErrorNote } from "./ErrorNote";
import { saleLink } from "./labels";

export interface BillDialogProps {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  order: Pick<ServiceOrder, "id" | "number">;
}

interface TermsForm {
  installments: string;
  intervalDays: string;
  method: PaymentMethod;
  firstDueDate: string;
  /** Natureza da operação da peça escolhida ("" = nenhuma; o servidor pré-escolhe a única regra). */
  fiscalOperationRuleId: string;
}

const DEFAULT_FORM: TermsForm = { installments: "1", intervalDays: "30", method: "a_combinar", firstDueDate: "", fiscalOperationRuleId: "" };

function termsOf(form: TermsForm): PaymentTerms | null {
  if (!/^\d{1,3}$/u.test(form.installments.trim()) || !/^\d{1,3}$/u.test(form.intervalDays.trim())) return null;
  return {
    installments: Number(form.installments.trim()), intervalDays: Number(form.intervalDays.trim()), method: form.method,
    ...(form.firstDueDate ? { firstDueDate: form.firstDueDate } : {}),
  };
}

/**
 * F5-E5 — faturar a OS: a prévia do servidor (linhas da venda, total da OS, parcelas estimadas e o `previewHash`) e a confirmação
 * vinculada a ela. O servidor cria a venda confirmada (a conta a receber nasce no financeiro; a nota sai pela venda). Prévia velha
 * → 409 e "Ver a prévia de novo"; serviço sem catálogo → 422 com a mensagem do servidor; OS cancelada → "Abra outra OS". A chave
 * de repetição nasce com a prévia: faturar duas vezes devolve a mesma venda.
 * F5-J2-FIX: OS com peça mostra "Natureza da operação da peça" com as regras de NF-e que a PRÉVIA do servidor oferece (sem
 * pedir `fiscal_setup: ver` a quem fatura); a escolha volta para a prévia (outro previewHash) e vai no faturar. Com mais de uma
 * regra e sem escolha, "Confirmar faturamento" fica bloqueado com a próxima ação.
 */
export function BillDialog({ open, onOpenChange, order }: BillDialogProps) {
  if (!open) return null;
  return (
    <Dialog open onOpenChange={onOpenChange}>
      <DialogContent className="max-h-[92vh] max-w-xl overflow-y-auto">
        <DialogHeader>
          <DialogTitle>Faturar a ordem de serviço</DialogTitle>
          <DialogDescription>{`Confira o que vai para a venda da ${order.number}. Nada é faturado até você confirmar.`}</DialogDescription>
        </DialogHeader>
        <BillBody order={order} onClose={() => onOpenChange(false)} />
      </DialogContent>
    </Dialog>
  );
}

function BillBody({ order, onClose }: { order: BillDialogProps["order"]; onClose: () => void }) {
  const [nonce, setNonce] = useState(0);
  const [form, setForm] = useState<TermsForm>(DEFAULT_FORM);
  const [applied, setApplied] = useState<{ form: TermsForm; terms: PaymentTerms }>({ form: DEFAULT_FORM, terms: {} });
  const preview = useBillingPreview(order.id, applied.terms, nonce, true, applied.form.fiscalOperationRuleId);
  const bill = useBillServiceOrder(order.id);
  const [keeper] = useState(() => createIdempotencyKeeper("faturar-os"));
  const [problem, setProblem] = useState<ServiceOrderErrorInfo | null>(null);
  const [result, setResult] = useState<BillResult | null>(null);
  /** R27: o motivo que a pessoa disse ter lido; outro motivo pede outra confirmação. */
  const [awareOf, setAwareOf] = useState<string | null>(null);

  const formTerms = useMemo(() => termsOf(form), [form]);
  const dirty = JSON.stringify(form) !== JSON.stringify(applied.form);
  const data = preview.data;
  const previewProblem = preview.isError ? serviceOrderErrorInfo(preview.error, "Não foi possível montar a prévia do faturamento. Tente de novo.") : null;
  // Natureza da operação da peça: o servidor diz as opções, a escolhida e se a escolha é obrigatória.
  const fiscal = data?.productFiscalOperation ?? null;
  const fiscalMissing = fiscal !== null && fiscal.required && fiscal.chosen === null;
  const appliedRule = applied.form.fiscalOperationRuleId;
  const showFiscalHelp = fiscalMissing && !dirty;
  const block = data?.fiscalBlock ?? null;
  const unaware = block !== null && awareOf !== block.readinessHash;

  const refresh = () => {
    if (formTerms === null) return;
    setProblem(null);
    setApplied({ form, terms: formTerms });
  };

  const confirm = async () => {
    if (!data || dirty || fiscalMissing || unaware || bill.isPending) return;
    setProblem(null);
    try {
      const done = await bill.mutateAsync({
        previewHash: data.previewHash,
        idempotencyKey: keeper.keyFor(`${data.previewHash}|${JSON.stringify(applied.terms)}|${appliedRule}|${block?.readinessHash ?? ""}`),
        ...(Object.keys(applied.terms).length > 0 ? { paymentTerms: applied.terms } : {}),
        ...(appliedRule ? { fiscalOperationRuleId: appliedRule } : {}),
        ...(block ? { acknowledgeFiscalBlock: { readinessHash: block.readinessHash } } : {}),
      });
      setResult(done);
    } catch (error) {
      setProblem(serviceOrderErrorInfo(error, "Não foi possível faturar a ordem de serviço. Tente de novo."));
    }
  };

  if (result) {
    return (
      <>
        <p role="status" className="rounded-md border border-border bg-muted/40 p-3 text-sm">{`OS faturada. A venda ${result.sale.number} foi criada com a conta a receber; a nota sai pelo botão "Emitir nota" da venda.`}</p>
        <DialogFooter>
          <Button asChild variant="outline"><Link to={saleLink(result.sale.id)}>{`Ver a venda ${result.sale.number} e a nota`}</Link></Button>
          <Button type="button" onClick={onClose}>Fechar</Button>
        </DialogFooter>
      </>
    );
  }

  if (previewProblem) {
    return (
      <>
        <ErrorNote>
          <p>{previewProblem.message}</p>
          {previewProblem.serverCode === "SERVICE_ORDER_NOT_BILLABLE" ? <p className="font-normal text-foreground">Abra outra OS para continuar o atendimento.</p> : null}
        </ErrorNote>
        <DialogFooter>
          <Button type="button" variant="outline" onClick={onClose}>Fechar</Button>
          {previewProblem.serverCode === "SERVICE_ORDER_NOT_BILLABLE" ? null : <Button type="button" onClick={() => setNonce((value) => value + 1)}>Tentar de novo</Button>}
        </DialogFooter>
      </>
    );
  }

  if (data?.billedSale) {
    return (
      <>
        <p role="status" className="rounded-md border border-border bg-muted/40 p-3 text-sm">{`Esta OS já foi faturada: venda ${data.billedSale.number}.`}</p>
        <DialogFooter>
          <Button asChild variant="outline"><Link to={saleLink(data.billedSale.id)}>{`Ver a venda ${data.billedSale.number} e a nota`}</Link></Button>
          <Button type="button" onClick={onClose}>Fechar</Button>
        </DialogFooter>
      </>
    );
  }

  return (
    <>
      <div className="space-y-4 text-sm">
        {preview.isPending ? <p role="status" className="text-muted-foreground">Montando a prévia no servidor…</p> : null}
        {data ? (
          <>
            <div role="group" aria-label="Linhas da venda" className="space-y-2 rounded-md border border-border p-3">
              <ul className="divide-y divide-border">
                {data.lines.map((line) => (
                  <li key={line.serviceOrderItemId} className="flex items-start justify-between gap-3 py-1.5">
                    <span className="min-w-0 break-words">{`${line.description} × ${qtyText(line.qtyMilli)}`}<span className="block text-xs text-muted-foreground">{line.saleItemType === "produto" ? "Produto (nota de produto)" : "Serviço (nota de serviço)"}</span>{line.returnedQtyMilli ? <span className="block text-xs text-muted-foreground">{`Devolvida ao estoque: ${qtyText(line.returnedQtyMilli)} (não cobrada)`}</span> : null}</span>
                    <span className="shrink-0 tabular-nums">{brl(line.totalCents)}</span>
                  </li>
                ))}
              </ul>
              {data.agreedCents !== undefined && (data.taxesOnTopCents ?? 0) !== 0 ? (
                <>
                  <p className="flex justify-between gap-3"><span>Preço combinado</span><span className="tabular-nums">{brl(data.agreedCents)}</span></p>
                  <p className="flex justify-between gap-3"><span>{totalDifferenceLabel(data.taxesOnTopCents!)}</span><span className="tabular-nums">{brl(data.taxesOnTopCents!)}</span></p>
                </>
              ) : null}
              <p className="flex justify-between gap-3 font-semibold"><span>{data.totalPending ? "Total (ainda pode mudar)" : "Cliente paga"}</span><span className="tabular-nums">{brl(data.totalCents)}</span></p>
            </div>
            <div className="space-y-1">
              <h3 className="font-medium">Parcelas estimadas</h3>
              <ul aria-label="Parcelas" className="space-y-0.5">
                {data.installments.map((item) => (
                  <li key={String(item.number)} className="flex justify-between gap-3"><span>{`${item.number}ª · vence em ${dateBr(item.dueDate)}`}</span><span className="tabular-nums">{brl(item.amountCents)}</span></li>
                ))}
              </ul>
              <p className="text-xs text-muted-foreground">As datas são recalculadas pelo servidor no momento de faturar.</p>
            </div>
          </>
        ) : null}

        {fiscal !== null ? (
          <fieldset className="space-y-2 rounded-md border border-border p-3">
            <legend className="px-1 font-medium">Nota da peça (NF-e)</legend>
            {fiscal.options.length === 0 ? (
              <p className="text-xs text-muted-foreground">Não há regra de operação de NF-e vigente. O faturamento segue; a nota da peça vai pedir uma regra em Configurações fiscais › Regras de operação.</p>
            ) : (
              <>
                <Field label="Natureza da operação da peça" id="os-bill-natureza">
                  <select
                    id="os-bill-natureza"
                    className="h-11 w-full rounded-md border border-input bg-background px-3 text-sm"
                    value={form.fiscalOperationRuleId || (fiscal.required ? "" : (fiscal.chosen?.id ?? ""))}
                    aria-describedby={showFiscalHelp ? "os-bill-natureza-ajuda" : undefined}
                    onChange={(event) => setForm({ ...form, fiscalOperationRuleId: event.target.value })}
                  >
                    {fiscal.required ? <option value="">Escolha a natureza da operação</option> : null}
                    {fiscal.options.map((option) => <option key={option.id} value={option.id}>{option.name}</option>)}
                  </select>
                </Field>
                {showFiscalHelp ? (
                  <p id="os-bill-natureza-ajuda" className="text-xs text-danger">A empresa tem mais de uma regra de NF-e: escolha a natureza da operação da peça e atualize a prévia para confirmar.</p>
                ) : null}
              </>
            )}
          </fieldset>
        ) : null}

        <fieldset className="space-y-3 rounded-md border border-border p-3">
          <legend className="px-1 font-medium">Condição de pagamento</legend>
          <div className="grid gap-3 sm:grid-cols-2">
            <Field label="Parcelas"><Input inputMode="numeric" value={form.installments} maxLength={3} onChange={(event) => setForm({ ...form, installments: event.target.value })} /></Field>
            <Field label="Dias entre parcelas"><Input inputMode="numeric" value={form.intervalDays} maxLength={3} onChange={(event) => setForm({ ...form, intervalDays: event.target.value })} /></Field>
            <Field label="Forma de pagamento" id="os-bill-metodo">
              <select id="os-bill-metodo" className="h-11 w-full rounded-md border border-input bg-background px-3 text-sm" value={form.method} onChange={(event) => setForm({ ...form, method: event.target.value as PaymentMethod })}>
                {PAYMENT_METHODS.map((method) => <option key={method} value={method}>{PAYMENT_METHOD_LABELS[method]}</option>)}
              </select>
            </Field>
            <Field label="Primeiro vencimento"><Input type="date" value={form.firstDueDate} onChange={(event) => setForm({ ...form, firstDueDate: event.target.value })} /></Field>
          </div>
          {formTerms === null ? <p className="text-xs text-danger">Parcelas e dias entre parcelas aceitam só números.</p> : null}
          {dirty ? (
            <div className="flex flex-wrap items-center gap-2">
              <Button type="button" size="sm" variant="outline" disabled={formTerms === null} onClick={refresh}>Atualizar a prévia</Button>
              <span className="text-xs text-muted-foreground">Atualize a prévia para conferir as parcelas e a natureza da operação antes de confirmar.</span>
            </div>
          ) : null}
        </fieldset>

        {data?.totalPending ? <p className="text-foreground">O total ainda pode mudar com os impostos da nota. O DZ23 mostra o valor final antes de criar a venda.</p> : null}
        {block ? (
          <div className="space-y-2 rounded-md border border-border bg-muted/40 p-3">
            {block.reasons.map((reason) => <p key={`${reason.code}-${reason.model ?? "venda"}`}>{reason.message} {reason.nextStep}</p>)}
            <label className="flex cursor-pointer items-start gap-2">
              <input type="checkbox" className="mt-0.5 size-4 shrink-0 cursor-pointer accent-primary" checked={!unaware} onChange={(event) => setAwareOf(event.target.checked ? block.readinessHash : null)} />
              Entendi: faturar sem emitir a nota pelo DZ23
            </label>
          </div>
        ) : null}

        {problem ? (
          <ErrorNote>
            <p>{problem.message}</p>
            {problem.serverCode === "SERVICE_ORDER_BILLING_ITEM_WITHOUT_PRODUCT" ? <p className="font-normal text-foreground">Edite a OS, escolha o serviço no catálogo e volte a faturar.</p> : null}
            {problem.serverCode === "SERVICE_ORDER_NOT_BILLABLE" ? <p className="font-normal text-foreground">Abra outra OS para continuar o atendimento.</p> : null}
            {problem.uncertain ? <p className="font-normal text-foreground">Não deu para confirmar se o pedido chegou. Tentar de novo é seguro: a chave é a mesma.</p> : null}
            {problem.stale ? <Button type="button" size="sm" variant="outline" onClick={() => { setProblem(null); setNonce((value) => value + 1); }}>Ver a prévia de novo</Button> : null}
          </ErrorNote>
        ) : null}
      </div>
      <DialogFooter>
        <Button type="button" variant="outline" onClick={onClose}>Voltar</Button>
        <Button type="button" disabled={!data || dirty || fiscalMissing || unaware || bill.isPending} aria-busy={bill.isPending} onClick={() => void confirm()}>
          {bill.isPending ? <Loader2 className="mr-2 size-4 animate-spin motion-reduce:animate-none" aria-hidden="true" /> : null}
          Confirmar faturamento
        </Button>
      </DialogFooter>
    </>
  );
}
