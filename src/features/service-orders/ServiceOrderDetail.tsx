import { useRef, useState } from "react";
import { Link } from "react-router";

import { useCompanyZone } from "@/contexts/company-zone";
import { PageHeader } from "@/components/ds/PageHeader";
import { ScreenState } from "@/components/ds/ScreenState";
import { useWideLayout } from "@/components/ds/useWideLayout";
import { Button } from "@/components/ui/button";
import { RESTRICTED } from "@/features/access/restricted-text";
import { useAccess } from "@/features/access/useAccess";
import { createIdempotencyKeeper } from "@/lib/idempotency";

import { EDITABLE_STATUSES, serviceOrderErrorInfo, type ServiceOrderDetail as OrderDetail, type TransitionTarget } from "./api";
import { AcceptanceDialog } from "./AcceptanceDialog";
import { BillDialog } from "./BillDialog";
import { ChecklistPanel } from "./ChecklistPanel";
import { brl, dateTimeBr, qtyText } from "./format";
import { useBilledSale, useCancelServiceOrder, useCustomerNames, useServiceOrder, useTransitionServiceOrder } from "./hooks";
import { ErrorNote } from "./ErrorNote";
import { OS_PATH, saleLink } from "./labels";
import { LaborTimer } from "./LaborTimer";
import { PartsPanel } from "./PartsPanel";
import { PhotosPanel } from "./PhotosPanel";
import { ReasonDialog } from "./ReasonDialog";
import { ScheduleDialog } from "./ScheduleDialog";
import { ServiceOrderForm } from "./ServiceOrderForm";
import { ServiceOrderTimeline } from "./ServiceOrderTimeline";
import { StatusBadge } from "./StatusBadge";

type Open = "edit" | "schedule" | "accept" | "bill" | "cancel" | "return" | null;

const KIND_LABELS = { peca: "Peça", servico: "Serviço", mao_de_obra: "Mão de obra" } as const;

/** P-b: o nome que o servidor mandou (`technicianName`); nunca o id do membro. */
function technicianText(order: Pick<OrderDetail, "technicianMemberId" | "technicianName">): string {
  if (order.technicianName?.trim()) return order.technicianName;
  return order.technicianMemberId ? "Nome do técnico indisponível" : "Sem técnico";
}

/**
 * F5-E5 — detalhe da ordem de serviço: resumo, itens (total do SERVIDOR), checklist, fotos, mão de obra, aceite do cliente,
 * faturamento e linha do tempo. Cada ação aparece só para quem pode e só no estado em que cabe; o servidor confere de novo.
 * "Faturar" é de quem aprova ordens de serviço (o técnico não vê). OS cancelada não fatura: "Abra outra OS".
 */
export function ServiceOrderDetail({ id }: { id: string }) {
  const companyZone = useCompanyZone();
  const { can } = useAccess();
  const wide = useWideLayout();
  const canView = can("service_orders", "view");
  const canEdit = can("service_orders", "edit");
  const canCancel = can("service_orders", "delete");
  const canApprove = can("service_orders", "approve");
  const canSchedule = canEdit && can("calendar", "create");

  const query = useServiceOrder(id, canView);
  const order = query.data;
  const names = useCustomerNames(order ? [order.customerPartyId] : []);
  const billedSale = useBilledSale(id, order?.status === "faturada" && canApprove);
  const transition = useTransitionServiceOrder(id);
  const cancel = useCancelServiceOrder(id);
  const [keeper] = useState(() => createIdempotencyKeeper("os-estado"));
  const busy = useRef(false);
  const [open, setOpen] = useState<Open>(null);
  const [failure, setFailure] = useState<string | null>(null);

  if (!canView) {
    return <ScreenState kind="forbidden" headingLevel="h1" description="O seu perfil de acesso não inclui as ordens de serviço. Peça acesso a quem administra a empresa." />;
  }
  if (query.isPending) return <ScreenState kind="loading" title="Carregando a ordem de serviço…" />;
  if (query.isError) {
    const info = serviceOrderErrorInfo(query.error);
    if (info.notFound) {
      return <ScreenState kind="empty" headingLevel="h1" title="Ordem de serviço não encontrada" description="Ela não existe nesta empresa ou não é uma das suas." action={{ label: "Voltar para as ordens de serviço", to: OS_PATH }} />;
    }
    if (info.forbidden) {
      return <ScreenState kind="forbidden" headingLevel="h1" description="O seu perfil de acesso não inclui as ordens de serviço. Peça acesso a quem administra a empresa." />;
    }
    return <ScreenState kind="error" headingLevel="h1" title="Não foi possível carregar a ordem de serviço" description={info.message} action={{ label: "Tentar de novo", onClick: () => void query.refetch() }} />;
  }

  const current: OrderDetail = query.data;
  const editable = EDITABLE_STATUSES.includes(current.status);
  const needsAcceptance = current.acceptanceRequired && current.acceptance === null;

  const move = async (to: TransitionTarget) => {
    if (busy.current) return;
    busy.current = true;
    setFailure(null);
    try {
      await transition.mutateAsync({ to, expectedVersion: current.version, idempotencyKey: keeper.keyFor(`${to}|${current.version}`) });
    } catch (error) {
      const info = serviceOrderErrorInfo(error, "Não foi possível mudar o estado da OS. Tente de novo.");
      setFailure(info.stale ? `${info.message} Atualize a página para ver a versão mais recente.` : info.message);
    } finally {
      busy.current = false;
    }
  };

  // F5-J2-FIX: sem exigência de aceite, concluir é em_execucao → aguardando_aceite → concluida (o servidor e o gatilho do banco não
  // aceitam em_execucao → concluida); cada passo leva a versão que o anterior devolveu.
  // F5-J2D (triagem I1): se a OS já está em aguardando_aceite (o segundo passo falhou antes), manda só o que falta; quem decide
  // se pode concluir continua sendo o servidor.
  const conclude = async () => {
    if (busy.current) return;
    busy.current = true;
    setFailure(null);
    let waitingReached = current.status === "aguardando_aceite";
    try {
      let version = current.version;
      if (!waitingReached) {
        const waiting = await transition.mutateAsync({ to: "aguardando_aceite", expectedVersion: version, idempotencyKey: keeper.keyFor(`aguardando_aceite|${version}`) });
        waitingReached = true;
        version = waiting.order.version;
      }
      await transition.mutateAsync({ to: "concluida", expectedVersion: version, idempotencyKey: keeper.keyFor(`concluida|${version}`) });
    } catch (error) {
      const info = serviceOrderErrorInfo(error, "Não foi possível concluir a OS. Tente de novo.");
      const base = info.stale ? `${info.message} Atualize a página para ver a versão mais recente.` : info.message;
      // JUNCAO-O11 (TRIAGEM-J2BE T3): com a versão vencida o estado da OS não é sabido — só a orientação de atualizar.
      setFailure(waitingReached && !info.stale ? `${base} A OS ficou aguardando o aceite; clique em Concluir OS para terminar.` : base);
    } finally {
      busy.current = false;
    }
  };

  const actions = (
    <>
      {canEdit && editable ? <Button type="button" variant="outline" onClick={() => setOpen("edit")}>Editar</Button> : null}
      {canSchedule && (current.status === "aberta" || current.status === "agendada") ? <Button type="button" variant="outline" onClick={() => setOpen("schedule")}>Agendar</Button> : null}
      {canEdit && (current.status === "aberta" || current.status === "agendada") ? <Button type="button" disabled={transition.isPending} onClick={() => void move("em_execucao")}>Iniciar execução</Button> : null}
      {canEdit && current.status === "em_execucao" && current.acceptanceRequired ? <Button type="button" variant="outline" disabled={transition.isPending} onClick={() => void move("aguardando_aceite")}>Aguardar aceite</Button> : null}
      {canEdit && (current.status === "em_execucao" || current.status === "aguardando_aceite") && needsAcceptance ? <Button type="button" onClick={() => setOpen("accept")}>Registrar aceite do cliente</Button> : null}
      {canEdit && (current.status === "em_execucao" || current.status === "aguardando_aceite") && !current.acceptanceRequired ? <Button type="button" disabled={transition.isPending} onClick={() => void conclude()}>Concluir OS</Button> : null}
      {canEdit && current.status === "aguardando_aceite" ? <Button type="button" variant="outline" onClick={() => setOpen("return")}>Voltar para execução</Button> : null}
      {canApprove && current.status === "concluida" ? <Button type="button" onClick={() => setOpen("bill")}>Faturar</Button> : null}
      {canCancel && current.status !== "cancelada" && current.status !== "faturada" ? <Button type="button" variant="outline" onClick={() => setOpen("cancel")}>Cancelar OS</Button> : null}
    </>
  );

  const customer = names.get(current.customerPartyId) ?? (can("customers") || can("suppliers") ? "Cliente" : `Cliente: ${RESTRICTED.toLowerCase()}`);

  return (
    <div className="space-y-4">
      <PageHeader
        title={current.number}
        description={<><span>{customer}</span> <StatusBadge status={current.status} /></>}
        actions={actions}
      />
      {failure ? <ErrorNote>{failure}</ErrorNote> : null}

      <section aria-labelledby="os-resumo" className="space-y-2 rounded-lg border border-border p-4">
        <h2 id="os-resumo" className="text-base font-semibold">Resumo</h2>
        <dl className="grid grid-cols-[auto_minmax(0,1fr)] gap-x-3 gap-y-1 text-sm">
          <dt className="text-muted-foreground">Equipamento</dt>
          <dd className="break-words">{current.equipment ? `${current.equipment.description}${current.equipment.serial ? ` · série ${current.equipment.serial}` : ""}` : "Não informado"}</dd>
          <dt className="text-muted-foreground">Problema relatado</dt>
          <dd className="break-words">{current.reportedIssue}</dd>
          <dt className="text-muted-foreground">Diagnóstico</dt>
          <dd className="break-words">{current.diagnosis ?? "Ainda sem diagnóstico"}</dd>
          <dt className="text-muted-foreground">Técnico</dt>
          <dd className="break-words">{technicianText(current)}</dd>
          <dt className="text-muted-foreground">Aberta em</dt>
          <dd>{dateTimeBr(current.createdAt, companyZone)}</dd>
        </dl>
        {current.status === "cancelada" ? (
          <p className="rounded-md border border-warning/40 bg-warning/10 p-3 text-sm">{`Esta OS foi cancelada${current.cancelReason ? `. Motivo: ${current.cancelReason}` : ""}. Ela não pode ser faturada: Abra outra OS para continuar o atendimento.`}</p>
        ) : null}
      </section>

      <section aria-labelledby="os-itens" className="space-y-3 rounded-lg border border-border p-4">
        <h2 id="os-itens" className="text-base font-semibold">Itens</h2>
        {current.items.length === 0 ? <p className="text-sm text-muted-foreground">Nenhum item ainda. Use Editar para incluir o serviço e as peças.</p> : null}
        {current.items.length > 0 && wide ? (
          <div className="rounded-lg border border-border">
            <table aria-label="Itens da ordem de serviço" className="w-full text-sm">
              <thead className="bg-muted/50 text-left text-xs uppercase tracking-wide text-muted-foreground">
                <tr>
                  <th scope="col" className="px-3 py-2">Item</th>
                  <th scope="col" className="px-3 py-2">Tipo</th>
                  <th scope="col" className="px-3 py-2 text-right">Quantidade</th>
                  <th scope="col" className="px-3 py-2 text-right">Valor unitário</th>
                  <th scope="col" className="px-3 py-2 text-right">Total</th>
                </tr>
              </thead>
              <tbody className="divide-y divide-border">
                {current.items.map((item) => (
                  <tr key={item.id}>
                    <td className="max-w-[18rem] break-words px-3 py-2 align-top">{item.description}</td>
                    <td className="px-3 py-2 align-top">{KIND_LABELS[item.kind]}</td>
                    <td className="px-3 py-2 text-right align-top tabular-nums">{qtyText(item.qtyMilli)}</td>
                    <td className="whitespace-nowrap px-3 py-2 text-right align-top tabular-nums">{brl(item.unitPriceCents)}</td>
                    <td className="whitespace-nowrap px-3 py-2 text-right align-top tabular-nums">{brl(item.totalCents)}</td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        ) : null}
        {current.items.length > 0 && !wide ? (
          <ul aria-label="Itens da ordem de serviço" className="space-y-2">
            {current.items.map((item) => (
              <li key={item.id}>
                <article aria-label={item.description} className="space-y-1 rounded-lg border border-border p-3 text-sm">
                  <p className="break-words font-medium">{item.description}</p>
                  <p className="text-xs text-muted-foreground">{`${KIND_LABELS[item.kind]} · ${qtyText(item.qtyMilli)} × ${brl(item.unitPriceCents)}`}</p>
                  <p className="font-semibold tabular-nums">{brl(item.totalCents)}</p>
                </article>
              </li>
            ))}
          </ul>
        ) : null}
        <p className="flex justify-between gap-3 text-sm font-semibold"><span>Total da OS</span><span className="tabular-nums">{brl(current.totalCents)}</span></p>
      </section>

      <PartsPanel order={current} />
      <ChecklistPanel order={current} />
      <PhotosPanel order={current} />
      <LaborTimer order={current} />

      <section aria-labelledby="os-aceite" className="space-y-2 rounded-lg border border-border p-4">
        <h2 id="os-aceite" className="text-base font-semibold">Aceite do cliente</h2>
        {current.acceptance ? (
          <p className="text-sm">{`${current.acceptance.anonymized ? "Titular anonimizado (LGPD)" : current.acceptance.signerName} · ${current.acceptance.kind === "assinatura" ? "assinatura no traço" : "nome digitado como aceite"} · ${dateTimeBr(current.acceptance.signedAt, companyZone)}`}</p>
        ) : (
          <p className="text-sm text-muted-foreground">{current.acceptanceRequired ? "Ainda sem aceite. A empresa exige o aceite do cliente para concluir a OS." : "A empresa não exige o aceite do cliente nesta OS."}</p>
        )}
      </section>

      {current.status === "faturada" ? (
        <section aria-labelledby="os-faturamento" className="space-y-2 rounded-lg border border-border p-4">
          <h2 id="os-faturamento" className="text-base font-semibold">Faturamento</h2>
          {billedSale.data ? (
            <Link to={saleLink(billedSale.data.id)} className="text-sm font-medium text-primary underline underline-offset-4 focus-visible:rounded-sm focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring">{`Ver a venda ${billedSale.data.number} e a nota`}</Link>
          ) : canApprove && billedSale.isError ? (
            <div className="space-y-2 text-sm">
              <p className="text-danger">{`Não foi possível encontrar a venda desta OS. ${serviceOrderErrorInfo(billedSale.error).message} A venda e a nota também estão em Vendas.`}</p>
              <Button type="button" size="sm" variant="outline" onClick={() => void billedSale.refetch()}>Tentar de novo</Button>
            </div>
          ) : canApprove && billedSale.isSuccess && billedSale.data === null ? (
            <p className="text-sm text-muted-foreground">Esta OS está faturada, mas o servidor não devolveu a venda. Procure a venda em Vendas.</p>
          ) : (
            <p role={canApprove ? "status" : undefined} className="text-sm text-muted-foreground">{canApprove ? "Procurando a venda desta OS…" : "Esta OS já foi faturada. A venda e a nota estão em Vendas."}</p>
          )}
        </section>
      ) : null}

      <ServiceOrderTimeline orderId={current.id} />

      {open === "edit" ? <ServiceOrderForm open onOpenChange={(next) => { if (!next) setOpen(null); }} order={current} /> : null}
      {open === "schedule" ? <ScheduleDialog open onOpenChange={(next) => { if (!next) setOpen(null); }} order={current} /> : null}
      {open === "accept" ? <AcceptanceDialog open onOpenChange={(next) => { if (!next) setOpen(null); }} order={current} /> : null}
      {open === "bill" ? <BillDialog open onOpenChange={(next) => { if (!next) setOpen(null); }} order={current} /> : null}
      <ReasonDialog
        open={open === "cancel"}
        onOpenChange={(next) => { if (!next) setOpen(null); }}
        title="Cancelar a ordem de serviço"
        description="A OS cancelada não pode ser faturada nem reaberta; as peças reservadas voltam para o estoque. Para continuar o atendimento, abra outra OS."
        fieldLabel="Motivo do cancelamento"
        confirmLabel="Cancelar a OS"
        destructive
        fingerprint={`cancelar|${current.version}`}
        onConfirm={(reason, idempotencyKey) => cancel.mutateAsync({ reason, expectedVersion: current.version, idempotencyKey })}
      />
      <ReasonDialog
        open={open === "return"}
        onOpenChange={(next) => { if (!next) setOpen(null); }}
        title="Voltar para a execução"
        description="A OS volta a ficar em execução para novos itens, fotos ou horas. O motivo fica na linha do tempo."
        fieldLabel="Motivo"
        confirmLabel="Voltar para execução"
        fingerprint={`voltar|${current.version}`}
        onConfirm={(reason, idempotencyKey) => transition.mutateAsync({ to: "em_execucao", reason, expectedVersion: current.version, idempotencyKey })}
      />
    </div>
  );
}
