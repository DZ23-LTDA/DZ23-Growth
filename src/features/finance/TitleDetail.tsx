import { useMemo, useState } from "react";
import { Link } from "react-router";

import { useCompanyZone } from "@/contexts/company-zone";
import { RecordHistory } from "@/components/ds/RecordHistory";
import { ScreenState } from "@/components/ds/ScreenState";
import { SidePanel } from "@/components/ds/SidePanel";
import { Button } from "@/components/ui/button";
import { Skeleton } from "@/components/ui/skeleton";
import { RESTRICTED } from "@/features/access/restricted-text";
import { useAccess } from "@/features/access/useAccess";
import { formatAuditDateTime } from "@/features/audit/audit-format";
import { useAuditActorNames } from "@/features/audit/useAuditActorNames";

import { financeErrorInfo, type ChargeSummary, type TitleDetailData, type TitleInstallment, type TitleSettlement } from "./api";
import { AttachmentsField } from "./AttachmentsField";
import { CancelInstallmentsDialog } from "./CancelInstallmentsDialog";
import { ChargeDialog } from "./ChargeDialog";
import { brl, dateBr, originHref, originSeal, PAYMENT_METHOD_LABELS, STATUS_LABELS } from "./format";
import { useBankAccounts, useDocument, useInstallmentCharges, useInstallmentDunning, useTitleParty } from "./hooks";
import { RenegotiateDialog } from "./RenegotiateDialog";
import { RescheduleDialog } from "./RescheduleDialog";
import { ReverseSettlementDialog } from "./ReverseSettlementDialog";
import { SettleDialog, type SettleTarget } from "./SettleDialog";

export interface TitleDetailProps {
  /** Id do título (documento). `null` = painel fechado. */
  documentId: string | null;
  onClose: () => void;
  onEdit: (detail: TitleDetailData) => void;
}

const CHARGE_STATUS_LABELS: Record<ChargeSummary["status"], string> = {
  criando: "Criando",
  ativa: "Ativa",
  paga: "Paga",
  cancelada: "Cancelada",
  expirada: "Expirada",
  falhou: "Falhou",
};

/**
 * F3-I1 — detalhe do título: parcelas (com "Marcar como pago", "Cobrar", "Reprogramar" e "Excluir"), pagamentos
 * (quem, quando, conta, forma; "Desfazer pagamento" só para quem pode aprovar), cobranças e mensagens da régua
 * de cada parcela, anexos e o histórico da trilha. A origem travada (venda, contrato, PDV, comissão) mostra o selo e
 * o link para a origem, e esconde o que só a origem pode fazer.
 */
export function TitleDetail({ documentId, onClose, onEdit }: TitleDetailProps) {
  return (
    <SidePanel open={Boolean(documentId)} onOpenChange={(next) => { if (!next) onClose(); }} title="Detalhes do lançamento">
      {documentId ? <DetailBody key={documentId} documentId={documentId} onEdit={onEdit} /> : null}
    </SidePanel>
  );
}

function DetailBody({ documentId, onEdit }: { documentId: string; onEdit: (detail: TitleDetailData) => void }) {
  const companyZone = useCompanyZone();
  const query = useDocument(documentId);
  if (query.isPending) {
    return (
      <div role="status" aria-busy="true" aria-label="Carregando o lançamento" className="space-y-3">
        <Skeleton className="h-6 w-2/3" />
        <Skeleton className="h-20 w-full" />
        <Skeleton className="h-32 w-full" />
      </div>
    );
  }
  if (query.isError) {
    const info = financeErrorInfo(query.error);
    return (
      <ScreenState
        kind={info.forbidden ? "forbidden" : "error"}
        headingLevel="h2"
        title={info.forbidden ? "Sem permissão para ver este lançamento" : "Não foi possível abrir este lançamento"}
        description={info.message}
        {...(info.forbidden ? {} : { action: { label: "Tentar de novo", onClick: () => void query.refetch() } })}
      />
    );
  }
  return <DetailContent detail={query.data} onEdit={onEdit} />;
}

function DetailContent({ detail, onEdit }: { detail: TitleDetailData; onEdit: (detail: TitleDetailData) => void }) {
  const companyZone = useCompanyZone();
  const { can } = useAccess();
  const doc = detail.document;
  const resource = doc.direction === "receber" ? "finance_receivables" : "finance_payables";
  const canEdit = can(resource, "edit");
  const canDelete = can(resource, "delete");
  const canApprove = can(resource, "approve");
  const canCharge = doc.direction === "receber" && can("charges", "create");
  const canSeeCharges = doc.direction === "receber" && can("charges", "view");
  const party = useTitleParty(doc.partyId);
  const accounts = useBankAccounts();
  const names = useAuditActorNames(detail.settlements.length > 0);

  const [settleTargets, setSettleTargets] = useState<SettleTarget[]>([]);
  const [rescheduling, setRescheduling] = useState<TitleInstallment | null>(null);
  const [cancelling, setCancelling] = useState<TitleInstallment[]>([]);
  const [reversing, setReversing] = useState<TitleSettlement | null>(null);
  const [renegotiating, setRenegotiating] = useState(false);
  const [charging, setCharging] = useState<TitleInstallment[]>([]);

  const seal = originSeal(doc.origin, doc.documentNumber);
  const sealLink = originHref(doc.origin, doc.originRef);
  const reversed = useMemo(() => new Set(detail.settlements.filter((item) => item.kind === "estorno" && item.reversalOf).map((item) => item.reversalOf as string)), [detail.settlements]);
  const accountName = (id: string) => accounts.data?.find((item) => item.id === id)?.name ?? (can("bank_accounts") ? "Conta não disponível" : `Conta: ${RESTRICTED.toLowerCase()}`);
  const open = detail.installments.filter((item) => item.status === "aberta" || item.status === "parcial");
  const toTarget = (item: TitleInstallment): SettleTarget => ({
    installmentId: item.id,
    description: `${doc.description}${detail.installments.length > 1 ? ` · parcela ${item.number}/${detail.installments.length}` : ""}`,
    dueDate: item.dueDate,
    openCents: item.openCents,
    direction: doc.direction,
    expectedBankAccountId: item.expectedBankAccountId,
    paymentMethod: item.paymentMethod,
  });
  const nameOfInstallment = (item: TitleInstallment) => (detail.installments.length > 1 ? `parcela ${item.number}` : "a parcela");

  return (
    <div className="space-y-6">
      <header className="space-y-2">
        <div className="flex flex-wrap items-start justify-between gap-2">
          <div className="min-w-0">
            <p className="break-words text-lg font-semibold">{doc.description}</p>
            <p className="text-sm text-muted-foreground">
              {doc.direction === "receber" ? "A receber" : "A pagar"}
              {party.data ? ` · ${party.data.name}` : doc.partyId && !can("customers") && !can("suppliers") ? ` · Nome ${RESTRICTED.toLowerCase()}` : ""}
              {` · Competência ${doc.competenceDate.slice(5, 7)}/${doc.competenceDate.slice(0, 4)}`}
            </p>
          </div>
          <p className="text-lg font-semibold tabular-nums">{brl(doc.totalCents)}</p>
        </div>
        <p className="flex flex-wrap items-center gap-2 text-sm">
          {seal ? (
            sealLink
              ? <Link to={sealLink} className="inline-flex rounded-full border border-border px-2 py-0.5 text-xs font-medium text-primary underline underline-offset-4">{seal}</Link>
              : <span className="inline-flex rounded-full border border-border px-2 py-0.5 text-xs font-medium">{seal}</span>
          ) : null}
          {doc.status !== "ativo" ? <span className="rounded-full bg-muted px-2 py-0.5 text-xs font-medium">{doc.status === "cancelado" ? "Cancelado" : "Renegociado"}</span> : null}
        </p>
        {detail.lockedMessage ? <p className="rounded-md bg-muted/50 p-2 text-sm">{detail.lockedMessage}</p> : null}
        <div className="flex flex-wrap gap-2">
          {canEdit ? <Button type="button" variant="outline" size="sm" onClick={() => onEdit(detail)}>Editar</Button> : null}
          {canApprove && !detail.locked && open.length > 0 ? (
            <Button
              type="button"
              variant="outline"
              size="sm"
              disabled={!doc.partyId}
              title={doc.partyId ? undefined : "Só dá para renegociar título com cliente ou fornecedor."}
              onClick={() => setRenegotiating(true)}
            >
              Renegociar
            </Button>
          ) : null}
        </div>
      </header>

      <section aria-labelledby="det-parcelas" className="space-y-2">
        <h3 id="det-parcelas" className="text-base font-semibold">Parcelas</h3>
        <ul className="space-y-3">
          {detail.installments.map((item) => {
            const isOpen = item.status === "aberta" || item.status === "parcial";
            const hasPayment = item.paidCents > 0 || detail.settlements.some((settlement) => settlement.installmentId === item.id);
            return (
              <li key={item.id} className="space-y-2 rounded-md border border-border p-3">
                <div className="flex flex-wrap items-center justify-between gap-2 text-sm">
                  <p className="font-medium">{`${item.number}/${detail.installments.length} · vence em ${dateBr(item.dueDate)}`}</p>
                  <p className="tabular-nums">{brl(item.amountCents)} <span className="ml-1 rounded-full bg-muted px-2 py-0.5 text-xs font-medium">{STATUS_LABELS[item.status]}</span></p>
                </div>
                {item.paidCents > 0 ? <p className="text-xs text-muted-foreground">{`Pago ${brl(item.paidCents)}${isOpen ? ` · falta ${brl(item.openCents)}` : ""}`}</p> : null}
                {item.cancelReason ? <p className="text-xs text-muted-foreground">{`Motivo: ${item.cancelReason}`}</p> : null}
                {isOpen ? (
                  <div className="flex flex-wrap gap-2">
                    {canEdit ? <Button type="button" size="sm" aria-label={`Marcar como pago ${nameOfInstallment(item)}`} onClick={() => setSettleTargets([toTarget(item)])}>Marcar como pago</Button> : null}
                    {canCharge ? <Button type="button" size="sm" variant="outline" aria-label={`Cobrar ${nameOfInstallment(item)}`} onClick={() => setCharging([item])}>Cobrar</Button> : null}
                    {canEdit && !(detail.locked && doc.origin === "comissao") ? <Button type="button" size="sm" variant="outline" aria-label={`Reprogramar ${nameOfInstallment(item)}`} onClick={() => setRescheduling(item)}>Reprogramar</Button> : null}
                    {canDelete && !detail.locked && !hasPayment ? <Button type="button" size="sm" variant="ghost" aria-label={`Excluir ${nameOfInstallment(item)}`} onClick={() => setCancelling([item])}>Excluir</Button> : null}
                  </div>
                ) : null}
                {canSeeCharges ? <InstallmentExtras installmentId={item.id} number={item.number} total={detail.installments.length} /> : null}
              </li>
            );
          })}
        </ul>
      </section>

      <section aria-labelledby="det-pagamentos" className="space-y-2">
        <h3 id="det-pagamentos" className="text-base font-semibold">Pagamentos</h3>
        {detail.settlements.length === 0 ? (
          <p className="text-sm text-muted-foreground">Nenhum pagamento ainda. Use "Marcar como pago" na parcela.</p>
        ) : (
          <ul className="space-y-2">
            {detail.settlements.map((settlement) => {
              const isReversal = settlement.kind === "estorno";
              const wasReversed = reversed.has(settlement.id);
              const original = isReversal ? detail.settlements.find((item) => item.id === settlement.reversalOf) : undefined;
              const installment = detail.installments.find((item) => item.id === settlement.installmentId);
              return (
                <li key={settlement.id} className="space-y-1 rounded-md border border-border p-3 text-sm">
                  <div className="flex flex-wrap items-center justify-between gap-2">
                    <p className="font-medium">
                      {isReversal ? "Pagamento desfeito: " : ""}{dateBr(settlement.paidOn)} · {brl(settlement.totalCents)}
                      {detail.installments.length > 1 && installment ? ` · parcela ${installment.number}` : ""}
                    </p>
                    {wasReversed ? <span className="rounded-full bg-muted px-2 py-0.5 text-xs font-medium">Desfeito</span> : null}
                  </div>
                  {original ? <p className="text-xs text-muted-foreground">{`Desfaz o pagamento de ${dateBr(original.paidOn)}.`}</p> : null}
                  <p className="text-xs text-muted-foreground">
                    {`${PAYMENT_METHOD_LABELS[settlement.method]} · ${accountName(settlement.bankAccountId)} · por ${names.nameOf({ actorId: settlement.createdBy, actorKind: "user" })} em ${formatAuditDateTime(settlement.createdAt, companyZone)}`}
                  </p>
                  {settlement.fineCents + settlement.interestCents > 0 || settlement.discountCents > 0 ? (
                    <p className="text-xs text-muted-foreground">
                      {`Valor ${brl(settlement.principalCents)}${settlement.fineCents ? ` + multa ${brl(settlement.fineCents)}` : ""}${settlement.interestCents ? ` + juros ${brl(settlement.interestCents)}` : ""}${settlement.discountCents ? ` − desconto ${brl(settlement.discountCents)}` : ""}`}
                    </p>
                  ) : null}
                  {settlement.reason ? <p className="text-xs text-muted-foreground">{`Motivo: ${settlement.reason}`}</p> : null}
                  {!isReversal && !wasReversed && canApprove ? (
                    <Button type="button" size="sm" variant="outline" onClick={() => setReversing(settlement)}>Desfazer pagamento</Button>
                  ) : null}
                </li>
              );
            })}
          </ul>
        )}
      </section>

      <section aria-labelledby="det-rateio" className="space-y-2">
        <h3 id="det-rateio" className="text-base font-semibold">Categoria e centro de custo</h3>
        <ul className="divide-y divide-border rounded-md border border-border text-sm">
          {detail.allocations.map((line) => (
            <li key={line.line} className="flex justify-between gap-2 px-3 py-2">
              <span className="min-w-0">{line.categoryName ?? "Categoria"}{line.costCenterName ? ` · ${line.costCenterName}` : ""}</span>
              <span className="shrink-0 tabular-nums">{brl(line.amountCents)}</span>
            </li>
          ))}
        </ul>
      </section>

      <section aria-labelledby="det-anexos" className="space-y-2">
        <h3 id="det-anexos" className="text-base font-semibold">Anexos</h3>
        <AttachmentsField documentId={doc.id} attachments={detail.attachments} canEdit={canEdit} deleteLocked={detail.settlements.length > 0} />
      </section>

      {doc.notes ? (
        <section aria-labelledby="det-obs" className="space-y-1">
          <h3 id="det-obs" className="text-base font-semibold">Observações</h3>
          <p className="whitespace-pre-wrap text-sm">{doc.notes}</p>
        </section>
      ) : null}

      <section aria-labelledby="det-historico" className="space-y-2">
        <h3 id="det-historico" className="text-base font-semibold">Histórico</h3>
        <RecordHistory resource="fin_documents" recordId={doc.id} />
      </section>

      <SettleDialog open={settleTargets.length > 0} onOpenChange={(next) => { if (!next) setSettleTargets([]); }} targets={settleTargets} onDone={() => setSettleTargets([])} />
      <RescheduleDialog
        open={Boolean(rescheduling)}
        onOpenChange={(next) => { if (!next) setRescheduling(null); }}
        target={rescheduling ? { installmentId: rescheduling.id, description: toTarget(rescheduling).description, dueDate: rescheduling.dueDate } : null}
      />
      <CancelInstallmentsDialog open={cancelling.length > 0} onOpenChange={(next) => { if (!next) setCancelling([]); }} items={cancelling.map((item) => ({ installmentId: item.id, description: toTarget(item).description }))} />
      <ReverseSettlementDialog open={Boolean(reversing)} onOpenChange={(next) => { if (!next) setReversing(null); }} settlement={reversing} />
      <RenegotiateDialog
        open={renegotiating}
        onOpenChange={setRenegotiating}
        items={open.map((item) => ({ installmentId: item.id, description: toTarget(item).description, dueDate: item.dueDate, openCents: item.openCents, partyId: doc.partyId, direction: doc.direction }))}
      />
      <ChargeDialog
        open={charging.length > 0}
        onOpenChange={(next) => { if (!next) setCharging([]); }}
        targets={charging.map((item) => ({ installmentId: item.id, description: toTarget(item).description, openCents: item.openCents }))}
      />
    </div>
  );
}

/** Cobranças e mensagens da régua de UMA parcela (só para quem pode ver cobranças). Falha aqui não derruba o detalhe. */
function InstallmentExtras({ installmentId, number, total }: { installmentId: string; number: number; total: number }) {
  const companyZone = useCompanyZone();
  const charges = useInstallmentCharges(installmentId, true);
  const dunning = useInstallmentDunning(installmentId, true);
  const label = total > 1 ? `parcela ${number}` : "a parcela";
  const list = charges.data ?? [];
  const messages = dunning.data?.messages ?? [];
  if (charges.isError && dunning.isError) return null;
  if (list.length === 0 && messages.length === 0 && !dunning.data?.paused) return null;
  return (
    <div className="space-y-1 border-t border-border pt-2 text-xs">
      {list.length > 0 ? (
        <ul aria-label={`Cobranças d${label === "a parcela" ? "a parcela" : `a ${label}`}`} className="space-y-0.5">
          {list.map((charge) => (
            <li key={charge.id}>{`Cobrança ${charge.kind === "pix" ? "Pix" : charge.kind === "cartao_link" ? "por cartão" : charge.kind === "pix_automatico" ? "Pix Automático" : "boleto com Pix"} · ${brl(charge.amountCents)} · ${CHARGE_STATUS_LABELS[charge.status]}${charge.simulated ? " (teste)" : ""}`}</li>
          ))}
        </ul>
      ) : null}
      {dunning.data?.paused ? <p className="font-medium">Régua de cobrança pausada nesta parcela.</p> : null}
      {messages.length > 0 ? (
        <ul aria-label={`Mensagens da régua d${label === "a parcela" ? "a parcela" : `a ${label}`}`} className="space-y-0.5 text-muted-foreground">
          {messages.map((message) => (
            <li key={message.id}>{`${message.channel} · ${message.sentAt ? `enviada em ${formatAuditDateTime(message.sentAt, companyZone)}` : message.scheduledFor ? `agendada para ${formatAuditDateTime(message.scheduledFor, companyZone)}` : message.status}${message.skipReason ? ` (${message.skipReason})` : ""}`}</li>
          ))}
        </ul>
      ) : null}
    </div>
  );
}
