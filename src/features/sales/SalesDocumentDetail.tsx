import { Copy, Loader2, Pencil, Send, XCircle } from "lucide-react";
import { useEffect, useId, useRef, useState } from "react";
import { Link } from "react-router";
import { toast } from "sonner";

import { SidePanel } from "@/components/ds/SidePanel";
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
import { Label } from "@/components/ui/label";
import { Textarea } from "@/components/ui/textarea";
import { RESTRICTED } from "@/features/access/restricted-text";
import { useAccess } from "@/features/access/useAccess";
import { IssueFromOriginButton } from "@/features/fiscal/issue/IssueFromOriginButton";
import { SaleNoteMarkSection } from "@/features/fiscal/year-end/SaleNoteMarkSection";
import { ApiError } from "@/lib/http/ApiError";
import { makeIdempotencyKey } from "@/lib/idempotency";
import { cn } from "@/lib/utils";

import { totalDifferenceLabel } from "../../../backend/shared/src/price-tax";
import { bornFromPosQuote, type SalesDocument } from "../../../backend/shared/src/sales";
import { BuyerRecordLink } from "./BuyerRecordLink";
import { salesErrorInfo, type CreditProblem, type SaleApproval, type SalesDocumentDetail as Detail, type SalesErrorInfo, type SaleToConfirm } from "./api";
import { ConvertButton, type ConvertTarget } from "./ConvertButton";
import { useCancelSalesDocument, useDuplicateSalesDocument, usePartyNames, useReloadSalesDocument, useSalesDocument, useSalesLookupAccess, useSalespeople } from "./hooks";
import { SaleConfirmation } from "./SaleConfirmation";
import { brl, PAYMENT_METHOD_LABELS, quantityToInput } from "./sales-form.schema";
import { dateBr, documentActions, documentTitle, KIND_NAME, RECEIVABLE_LABELS, STATUS_LABELS, statusTone, TONE_CLASS } from "./sales-status";
import { ShareQuoteDialog } from "./ShareQuoteDialog";
import { QuotePdfButton } from "@/features/quotes/QuotePdfButton";
import { SaleReceivablesLinks } from "@/features/sales-reports/SaleLinks";

const FINANCE_PATH = "/dashboard/financeiro";

/** Venda que nasceu em outro lugar emite pela origem (o servidor recusa por aqui, para não haver nota em dobro). */
const FISCAL_ELSEWHERE: Partial<Record<SalesDocument["origin"], string>> = {
  pdv: "Esta venda nasceu no PDV: emita a NFC-e pela venda do PDV.",
  contrato: "Esta venda nasceu de um contrato: emita a nota pela cobrança do contrato (aba Contratos).",
};

export interface SalesDocumentDetailProps {
  /** Documento aberto (null = painel fechado). */
  documentId: string | null;
  onOpenChange: (open: boolean) => void;
  /** Abrir outro documento (o criado na conversão, a cópia, a origem). */
  onOpenDocument: (id: string) => void;
  /** "Editar" leva ao mesmo formulário da G3, preenchido. */
  onEdit: (id: string) => void;
  /** Abre o envio do orçamento assim que carregar (`?enviar=1`, vindo do "Salvar e enviar"). */
  autoSend?: boolean;
  onAutoSendDone?: () => void;
}

interface Problem {
  message: string;
  nextAction?: string;
  credit?: CreditProblem;
  maxDiscountBp?: number;
  confirm?: SaleToConfirm;
  askBuyerType?: boolean;
  financeLink?: string;
  retry?: (approval: SaleApproval) => void;
}

const PERCENT = (bp: number) => `${(bp / 100).toLocaleString("pt-BR", { maximumFractionDigits: 2 })} %`;

export function StatusBadge({ status }: { status: string }) {
  return (
    <span className={cn("inline-flex items-center rounded-full border px-2 py-0.5 text-xs font-medium", TONE_CLASS[statusTone(status)])}>
      {STATUS_LABELS[status] ?? status}
    </span>
  );
}

/**
 * F2-G5 — detalhe do orçamento, pedido ou venda em painel lateral: itens, totais, parcelas com a
 * situação de cada título (vinda do Financeiro pela API, nunca calculada aqui) e as ações que a
 * situação permite. Cada ação respeita o perfil (`useAccess`) e trata a resposta do servidor:
 * 409 de crédito (com "Aprovar mesmo assim" só para quem tem `sales.approve`), 403 de alçada de
 * desconto, 409 de parcela paga no cancelamento (com link ao Financeiro).
 */
export function SalesDocumentDetail({ documentId, onOpenChange, onOpenDocument, onEdit, autoSend, onAutoSendDone }: SalesDocumentDetailProps) {
  const query = useSalesDocument(documentId);
  const doc = query.data;
  const notFound = query.isError && ApiError.from(query.error).httpStatus === 404;
  const title = doc && doc.id === documentId ? documentTitle(doc) : "Documento";

  return (
    <SidePanel open={documentId !== null} onOpenChange={onOpenChange} title={title}>
      {query.isPending ? (
        <p role="status" className="text-sm text-muted-foreground">Carregando o documento…</p>
      ) : notFound ? (
        <div className="space-y-1 text-sm">
          <p className="font-medium">Documento não encontrado.</p>
          <p className="text-muted-foreground">Ele pode ser de outra empresa ou de outro vendedor, ou o link está errado.</p>
        </div>
      ) : query.isError || !doc ? (
        <div className="space-y-2 text-sm">
          <p>Não foi possível abrir o documento agora.</p>
          <Button type="button" variant="outline" size="sm" onClick={() => void query.refetch()}>Tentar de novo</Button>
        </div>
      ) : (
        <DocumentBody key={doc.id} doc={doc} onOpenDocument={onOpenDocument} onEdit={onEdit} autoSend={autoSend} onAutoSendDone={onAutoSendDone} />
      )}
    </SidePanel>
  );
}

interface BodyProps {
  doc: Detail;
  onOpenDocument: (id: string) => void;
  onEdit: (id: string) => void;
  autoSend?: boolean;
  onAutoSendDone?: () => void;
}

function DocumentBody({ doc, onOpenDocument, onEdit, autoSend, onAutoSendDone }: BodyProps) {
  const baseId = useId();
  const { can } = useAccess();
  const names = usePartyNames([doc.partyId]);
  const { partyNames } = useSalesLookupAccess();
  const salespeople = useSalespeople();
  const cancel = useCancelSalesDocument();
  const duplicate = useDuplicateSalesDocument();
  const reload = useReloadSalesDocument();
  const duplicateKey = useRef(makeIdempotencyKey("duplicar"));
  const alertRef = useRef<HTMLDivElement>(null);
  const [problem, setProblem] = useState<Problem | null>(null);
  const [sending, setSending] = useState(false);
  const [confirmCancel, setConfirmCancel] = useState(false);
  const [reason, setReason] = useState("");
  const [reasonError, setReasonError] = useState<string | null>(null);

  const actions = documentActions(doc);
  const canCreate = can("sales", "create");
  const canEdit = can("sales", "edit");
  const canConvert = canCreate && canEdit;
  const partyName = names.get(doc.partyId) ?? (partyNames ? "Cliente" : RESTRICTED);
  const salesperson = doc.salespersonId ? salespeople.data?.find((person) => person.id === doc.salespersonId)?.name : undefined;
  const kindName = KIND_NAME[doc.kind];

  useEffect(() => {
    if (autoSend && actions.send && canEdit) {
      setSending(true);
      onAutoSendDone?.();
    }
    // Só na abertura do documento.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  useEffect(() => {
    if (problem) alertRef.current?.focus();
  }, [problem]);

  const showProblem = (info: SalesErrorInfo, retry?: (approval: SaleApproval) => void) => {
    // FIX-REV-E: o painel passa a mostrar o documento de agora; o próximo clique já vai com a versão nova. Se a releitura falhar, o aviso fica.
    if (info.serverCode === "SALES_DOCUMENT_CHANGED") void reload(doc.id).catch(() => undefined);
    const paid = doc.receivables.find((row) => row.status === "paga" || row.paidCents > 0);
    setProblem({
      message: info.message,
      nextAction: info.nextAction,
      credit: info.credit,
      confirm: info.confirm,
      askBuyerType: info.askBuyerType,
      maxDiscountBp: info.maxDiscountBp ?? (info.serverCode === "SALES_DISCOUNT_APPROVAL_REQUIRED" ? 10_000 : undefined),
      ...(info.serverCode === "SALE_HAS_PAYMENTS" ? { financeLink: `${FINANCE_PATH}?registro=${encodeURIComponent(paid?.receivableId ?? "")}` } : {}),
      ...(retry ? { retry } : {}),
    });
  };

  const converted = (created: SalesDocument) => {
    setProblem(null);
    toast.success(`${documentTitle(created)} criad${KIND_NAME[created.kind].article}.`);
    onOpenDocument(created.id);
  };

  const doDuplicate = async () => {
    setProblem(null);
    try {
      const copy = await duplicate.mutateAsync({ id: doc.id, idempotencyKey: duplicateKey.current });
      duplicateKey.current = makeIdempotencyKey("duplicar");
      toast.success(`${documentTitle(copy)} criad${KIND_NAME[copy.kind].article} como cópia.`, { description: "Revise e salve as mudanças." });
      onOpenDocument(copy.id);
    } catch (error) {
      showProblem(salesErrorInfo(error));
    }
  };

  const doCancel = async () => {
    if (!reason.trim()) {
      setReasonError("Conte o motivo: ele fica no histórico.");
      return;
    }
    try {
      await cancel.mutateAsync({ id: doc.id, reason });
      setConfirmCancel(false);
      setReason("");
      toast.success(`${documentTitle(doc)} cancelad${kindName.article}.`);
    } catch (error) {
      setConfirmCancel(false);
      showProblem(salesErrorInfo(error));
    }
  };

  const convertButton = (to: ConvertTarget, variant: "default" | "outline") => (
    <ConvertButton document={doc} to={to} variant={variant} onDone={converted} onProblem={showProblem} />
  );

  const installments = [...doc.installments].sort((a, b) => a.number - b.number);
  const receivableOf = (number: number) => doc.receivables.find((row) => row.installment === number);
  const totals = doc.totals;

  return (
    <div className="space-y-5 text-sm">
      <div className="space-y-1">
        <div className="flex flex-wrap items-center gap-2">
          <StatusBadge status={doc.status} />
          {doc.isDemo ? <span className="text-xs text-muted-foreground">Demonstração</span> : null}
        </div>
        <p className="text-base font-medium">{partyName}</p>
        <p className="text-muted-foreground">
          Emitid{kindName.article} em {dateBr(doc.issueDate)}
          {salesperson ? ` · Vendedor: ${salesperson}` : ""}
        </p>
        {doc.kind === "orcamento" && doc.validUntil ? <p className="text-muted-foreground">Válido até {dateBr(doc.validUntil)}</p> : null}
        {doc.sourceDocumentId ? (
          <Button type="button" variant="link" className="h-auto p-0" onClick={() => onOpenDocument(doc.sourceDocumentId!)}>Ver documento de origem</Button>
        ) : null}
      </div>

      {problem ? (
        <div ref={alertRef} role="alert" tabIndex={-1} className="space-y-2 rounded-md border border-danger/40 bg-danger/5 p-3 text-danger outline-none focus-visible:ring-2 focus-visible:ring-ring">
          <p className="font-medium">{problem.message}</p>
          {problem.maxDiscountBp !== undefined ? (
            <p>Peça aprovação a quem aprova descontos{problem.maxDiscountBp < 10_000 ? ` (até ${PERCENT(problem.maxDiscountBp)} você pode dar sozinho)` : ""}.</p>
          ) : null}
          {problem.credit ? (
            <>
              <p className="tabular-nums text-foreground">
                Em aberto: {brl(problem.credit.openCents)}
                {problem.credit.limitCents !== null ? ` · Limite: ${brl(problem.credit.limitCents)}` : ""}
                {problem.credit.blocked ? " · Crédito bloqueado" : ""}
                {` · Este documento: ${brl(totals.totalCents)}`}
              </p>
              {can("sales", "approve") && problem.retry ? (
                <Button type="button" size="sm" variant="outline" onClick={() => { const retry = problem.retry!; setProblem(null); retry({ overrideCreditLimit: true }); }}>
                  Aprovar mesmo assim
                </Button>
              ) : (
                <p className="text-foreground">Receba as contas em aberto, diminua o valor ou peça a quem aprova vendas para liberar.</p>
              )}
            </>
          ) : null}
          {problem.confirm && problem.retry ? (
            <SaleConfirmation sale={problem.confirm} onConfirm={(approval) => { const retry = problem.retry!; setProblem(null); retry(approval); }} />
          ) : null}
          {problem.nextAction ? <p>{problem.nextAction}</p> : null}
          {problem.askBuyerType && can("customers", "view") ? <BuyerRecordLink partyId={doc.partyId} /> : null}
          {problem.financeLink ? (
            <Link to={problem.financeLink} className="font-medium text-foreground underline underline-offset-2">Abrir no Financeiro</Link>
          ) : null}
        </div>
      ) : null}

      {doc.kind === "orcamento" && doc.status === "convertido" ? (
        <p className="rounded-md border border-border bg-muted/40 p-3">Este orçamento já virou venda ou pedido. Para um novo com os mesmos itens, use Duplicar.</p>
      ) : null}

      <div role="group" aria-label="Ações" className="flex flex-wrap gap-2">
        {doc.kind === "orcamento" ? <QuotePdfButton documentId={doc.id} label="Baixar PDF" size="default" /> : null}
        {actions.convert && canConvert ? convertButton("venda", "default") : null}
        {actions.invoice && canConvert ? convertButton("faturar", "default") : null}
        {actions.makeOrder && canConvert ? convertButton("pedido", "outline") : null}
        {actions.send && canEdit ? (
          <Button type="button" variant="outline" onClick={() => setSending(true)}>
            <Send className="mr-2 size-4" aria-hidden="true" />
            Enviar
          </Button>
        ) : null}
        {actions.edit && canEdit ? (
          <Button type="button" variant="outline" onClick={() => onEdit(doc.id)}>
            <Pencil className="mr-2 size-4" aria-hidden="true" />
            Editar
          </Button>
        ) : null}
        {actions.duplicate && canCreate ? (
          <Button type="button" variant="outline" disabled={duplicate.isPending} aria-busy={duplicate.isPending} onClick={() => void doDuplicate()}>
            {duplicate.isPending ? <Loader2 className="mr-2 size-4 animate-spin motion-reduce:animate-none" aria-hidden="true" /> : <Copy className="mr-2 size-4" aria-hidden="true" />}
            Duplicar
          </Button>
        ) : null}
        {actions.cancel && canEdit ? (
          <Button type="button" variant="ghost" className="text-danger" onClick={() => { setReasonError(null); setConfirmCancel(true); }}>
            <XCircle className="mr-2 size-4" aria-hidden="true" />
            Cancelar {doc.kind === "venda" ? "venda" : "pedido"}
          </Button>
        ) : null}
      </div>

      <section aria-labelledby={`${baseId}-itens`} className="space-y-2">
        <h3 id={`${baseId}-itens`} className="font-semibold">Itens</h3>
        <ul className="divide-y divide-border rounded-md border border-border">
          {doc.items.map((item) => (
            <li key={item.id} className="flex flex-wrap items-baseline justify-between gap-x-3 gap-y-1 p-2">
              <span className="min-w-0 break-words">{item.description}</span>
              <span className="tabular-nums text-muted-foreground">
                {quantityToInput(item.quantity)} × {brl(item.unitPriceCents)}
                {item.discountCents ? ` − ${brl(item.discountCents)}` : ""} = <span className="font-medium text-foreground">{brl(item.lineTotalCents)}</span>
              </span>
            </li>
          ))}
        </ul>
        <dl className="grid grid-cols-[1fr_auto] gap-x-4 gap-y-1 tabular-nums">
          <dt className="text-muted-foreground">Itens</dt>
          <dd className="text-right">{brl(totals.itemsCents)}</dd>
          {totals.discountCents > 0 ? (
            <>
              <dt className="text-muted-foreground">Desconto</dt>
              <dd className="text-right">− {brl(totals.discountCents)}</dd>
            </>
          ) : null}
          {totals.freightCents > 0 ? (
            <>
              <dt className="text-muted-foreground">Frete</dt>
              <dd className="text-right">{brl(totals.freightCents)}</dd>
            </>
          ) : null}
          {totals.otherCostsCents > 0 ? (
            <>
              <dt className="text-muted-foreground">Outros custos</dt>
              <dd className="text-right">{brl(totals.otherCostsCents)}</dd>
            </>
          ) : null}
          {(totals.taxesOnTopCents ?? 0) !== 0 ? (
            <>
              <dt className="text-muted-foreground">{totalDifferenceLabel(totals.taxesOnTopCents!)}</dt>
              <dd className="text-right">{brl(totals.taxesOnTopCents!)}</dd>
            </>
          ) : null}
          <dt className="font-semibold">{doc.status === "cancelada" ? "Total" : "Cliente paga"}</dt>
          <dd className="text-right font-semibold">{brl(totals.totalCents)}</dd>
        </dl>
        {doc.approvedDiscountBy ? <p className="text-muted-foreground">Desconto aprovado por quem aprova vendas, só para este cliente, estes itens e estes preços. Mudar ou duplicar pede nova aprovação.</p> : null}
      </section>

      <section aria-labelledby={`${baseId}-parcelas`} className="space-y-2">
        <h3 id={`${baseId}-parcelas`} className="font-semibold">Pagamento</h3>
        {installments.length === 0 ? (
          <p className="text-muted-foreground">Sem parcelas.</p>
        ) : (
          <ul aria-label="Parcelas" className="divide-y divide-border rounded-md border border-border">
            {installments.map((installment) => {
              const receivable = doc.kind === "venda" ? receivableOf(installment.number) : undefined;
              const state = doc.kind !== "venda" ? "prevista" : receivable ? RECEIVABLE_LABELS[receivable.status] : "sem conta a receber";
              return (
                <li key={installment.number} className="flex flex-wrap items-baseline justify-between gap-x-3 gap-y-1 p-2">
                  <span>
                    <span className={cn("font-medium", receivable?.status === "paga" && "text-success", receivable?.status === "vencida" && "text-danger")}>
                      Parcela {installment.number}/{installments.length} · {state}
                    </span>
                    <span className="block text-xs text-muted-foreground">
                      Vence {dateBr(receivable?.dueDate ?? installment.dueDate)} · {PAYMENT_METHOD_LABELS[installment.method]}
                    </span>
                  </span>
                  <span className="tabular-nums">{brl(receivable?.amountCents ?? installment.amountCents)}</span>
                </li>
              );
            })}
          </ul>
        )}
        {doc.kind === "venda" ? <SaleReceivablesLinks saleNumber={doc.number} receivables={doc.receivables} /> : null}
        {doc.kind === "venda" && doc.receivables.length > 0 ? (
          <p className="text-xs text-muted-foreground">Situação vinda do Financeiro. Recebimentos são baixados lá.</p>
        ) : null}
      </section>

      {doc.kind === "venda" ? (
        <IssueFromOriginButton
          origin={{ kind: "venda", saleId: doc.id }}
          type="nfe"
          label="Emitir nota"
          allowedTypes={bornFromPosQuote(doc) ? ["nfe", "nfce", "nfse", "nfse_nacional"] : ["nfe", "nfse", "nfse_nacional"]}
          usualFromServer={bornFromPosQuote(doc)}
          itemLabels={Object.fromEntries(doc.items.map((item) => [item.id, item.description]))}
          issuable={doc.status === "confirmada"}
          blockedReason={bornFromPosQuote(doc) ? undefined : FISCAL_ELSEWHERE[doc.origin]}
          heading="Nota fiscal"
        />
      ) : null}
      {doc.kind === "venda" && (doc.status === "confirmada" || doc.status === "cancelada") && !doc.isDemo ? <SaleNoteMarkSection saleId={doc.id} number={String(doc.number)} readOnly={doc.status === "cancelada"} /> : null}

      {doc.notes ? (
        <section aria-labelledby={`${baseId}-obs`} className="space-y-1">
          <h3 id={`${baseId}-obs`} className="font-semibold">Observações</h3>
          <p className="whitespace-pre-wrap break-words">{doc.notes}</p>
        </section>
      ) : null}

      {sending ? (
        <ShareQuoteDialog document={doc} partyName={names.get(doc.partyId)} open={sending} onOpenChange={setSending} />
      ) : null}

      <AlertDialog open={confirmCancel} onOpenChange={setConfirmCancel}>
        <AlertDialogContent>
          <AlertDialogHeader>
            <AlertDialogTitle>Cancelar {doc.kind === "venda" ? "a venda" : "o pedido"} nº {doc.number}?</AlertDialogTitle>
            <AlertDialogDescription>
              {doc.kind === "venda"
                ? "As contas a receber em aberto são canceladas e a comissão é estornada. Venda com parcela já recebida não pode ser cancelada."
                : "O pedido sai da lista de abertos. Nada foi cobrado ainda."}
            </AlertDialogDescription>
          </AlertDialogHeader>
          <div className="space-y-1.5">
            <Label htmlFor={`${baseId}-motivo`}>Motivo do cancelamento</Label>
            <Textarea
              id={`${baseId}-motivo`}
              value={reason}
              maxLength={1000}
              rows={3}
              aria-invalid={reasonError ? true : undefined}
              aria-describedby={reasonError ? `${baseId}-motivo-erro` : undefined}
              onChange={(event) => {
                setReason(event.target.value);
                setReasonError(null);
              }}
            />
            {reasonError ? <p id={`${baseId}-motivo-erro`} className="text-xs text-danger">{reasonError}</p> : null}
          </div>
          <AlertDialogFooter>
            <AlertDialogCancel>Voltar</AlertDialogCancel>
            <Button type="button" variant="destructive" disabled={cancel.isPending} aria-busy={cancel.isPending} onClick={() => void doCancel()}>
              {cancel.isPending ? <Loader2 className="mr-2 size-4 animate-spin motion-reduce:animate-none" aria-hidden="true" /> : null}
              Cancelar {doc.kind === "venda" ? "venda" : "pedido"}
            </Button>
          </AlertDialogFooter>
        </AlertDialogContent>
      </AlertDialog>
    </div>
  );
}
