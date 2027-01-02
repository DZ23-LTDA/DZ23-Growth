import { useId, useState } from "react";
import { Link } from "react-router";

import { Field } from "@/components/ds/Field";
import { ScreenState } from "@/components/ds/ScreenState";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { useAccess } from "@/features/access/useAccess";
import { NativeSelect } from "@/features/catalog/fields";
import { useSaveParty } from "@/features/parties/hooks";
import { RECORD_PARAM } from "@/features/search/useRecordFromUrl";

import { BUYER_TYPES, BUYER_TYPE_LABELS, type BuyerType } from "../../../../backend/shared/src/public-buyer";
import { fiscalErrorInfo } from "../api";
import { useBuyersToIdentify, useRefreshBuyers, useWaitingDueDate, type BuyerToIdentify } from "./api";
import { openWorkText, waitingChargeText } from "./texts";

const PAGE_SIZE = 50;

/** A resposta de um cliente: fica no cadastro dele e vale para todas as vendas e contratos. */
function BuyerAnswer({ buyer, today, canSetDueDate }: { buyer: BuyerToIdentify; today: string; canSetDueDate: boolean }) {
  const save = useSaveParty();
  const refresh = useRefreshBuyers();
  const errorId = useId();
  const [answer, setAnswer] = useState<"" | BuyerType>("");
  const dueDate = useWaitingDueDate();
  const [dueDates, setDueDates] = useState<Record<string, string>>({});
  const charges = canSetDueDate ? buyer.waitingCharges : [];
  const busy = save.isPending || dueDate.isPending;
  const error = dueDate.error ?? save.error;
  /** O vencimento vai antes: a resposta libera a cobrança. */
  const submit = async () => {
    try {
      for (const charge of charges) {
        const chosen = dueDates[charge.contractId];
        if (chosen && chosen !== charge.dueDate) await dueDate.mutateAsync({ contractId: charge.contractId, competence: charge.competence, dueDate: chosen });
      }
      if (answer) await save.mutateAsync({ id: buyer.partyId, body: { buyerType: answer } });
      refresh();
    } catch {
      // O motivo aparece na linha (`error`).
    }
  };
  return (
    <form
      className="flex flex-col gap-2 sm:flex-row sm:flex-wrap sm:items-end"
      onSubmit={(event) => {
        event.preventDefault();
        if (answer && !busy) void submit();
      }}
    >
      <Field label={`Tipo de comprador de ${buyer.name}`} className="w-full sm:w-80">
        <NativeSelect value={answer} aria-invalid={save.isError || undefined} aria-describedby={error ? errorId : undefined} onChange={(event) => setAnswer(event.target.value as "" | BuyerType)}>
          <option value="" disabled>Escolha</option>
          {BUYER_TYPES.map((item) => <option key={item} value={item}>{BUYER_TYPE_LABELS[item]}</option>)}
        </NativeSelect>
      </Field>
      {charges.map((charge) => (
        <Field key={charge.contractId} label={`Vencimento da cobrança do contrato nº ${charge.contractNumber}`} className="w-full sm:w-64">
          <Input type="date" min={today} value={dueDates[charge.contractId] ?? charge.dueDate} aria-invalid={dueDate.isError || undefined} aria-describedby={error ? errorId : undefined}
            onChange={(event) => setDueDates((current) => ({ ...current, [charge.contractId]: event.target.value }))} />
        </Field>
      ))}
      <Button type="submit" size="sm" className="min-h-11 sm:min-h-9" disabled={!answer || busy} aria-label={`Salvar o tipo de comprador de ${buyer.name}`}>{busy ? "Salvando…" : "Salvar"}</Button>
      {error ? <p id={errorId} role="alert" className="text-sm text-destructive sm:self-center">{fiscalErrorInfo(error).message}</p> : null}
    </form>
  );
}

/** R27 (REV-B6, achado 5) — quem falta identificar e o que cada um tem em aberto, com a resposta na própria linha. A página é a do servidor. */
export function BuyersToIdentifyList() {
  const { can } = useAccess();
  const [page, setPage] = useState(1);
  const query = useBuyersToIdentify({ limit: PAGE_SIZE, offset: (page - 1) * PAGE_SIZE }, { enabled: true });
  const data = query.data;
  if (query.isPending) return <ScreenState kind="loading" title="Carregando os clientes…" />;
  if (query.isError || !data) {
    const info = fiscalErrorInfo(query.error);
    return info.forbidden
      ? <ScreenState kind="forbidden" headingLevel="h2" description="O seu perfil de acesso não inclui as notas fiscais. Peça acesso a quem administra a empresa." />
      : <ScreenState kind="error" headingLevel="h2" title="Não foi possível carregar os clientes" description={info.message} action={{ label: "Tentar de novo", onClick: () => void query.refetch() }} />;
  }
  if (data.restricted) return <ScreenState kind="forbidden" headingLevel="h2" description="Esta lista é da empresa inteira, e o seu perfil vê só os próprios registros. Fale com quem administra a empresa." />;
  if (data.total === 0) return <ScreenState kind="empty" headingLevel="h2" title="Nenhum cliente falta responder" description="Quem tem contrato, orçamento ou ordem de serviço em aberto já está identificado." />;
  const lastPage = Math.max(1, Math.ceil(data.total / PAGE_SIZE));
  const canEdit = can("customers", "edit");
  const canOpen = can("customers", "view");
  return (
    <div className="space-y-4">
      <p className="text-sm text-muted-foreground">O DZ23 consulta o CNPJ uma vez por dia e responde sozinho quando a natureza jurídica decide. Falta a pessoa responder os que estão abaixo, uma vez por cliente.</p>
      <ul aria-label="Clientes sem tipo de comprador" className="divide-y divide-border rounded-lg border border-border">
        {data.items.map((buyer) => (
          <li key={buyer.partyId} className="flex flex-col gap-3 p-3 text-sm lg:flex-row lg:items-end lg:justify-between">
            <div className="min-w-0 space-y-1">
              {canOpen
                ? <Link to={`/dashboard/contatos?${RECORD_PARAM}=${encodeURIComponent(buyer.partyId)}`} className="inline-flex min-h-6 items-center break-words font-medium text-primary underline underline-offset-4 hover:no-underline focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring">{buyer.name}</Link>
                : <p className="break-words font-medium">{buyer.name}</p>}
              <p className="text-muted-foreground">{`Em aberto: ${openWorkText(buyer)}`}</p>
              {buyer.waitingCharges.map((charge) => <p key={charge.contractId}>{waitingChargeText(charge)}</p>)}
            </div>
            {buyer.situation === "orgao_publico"
              ? <p className="max-w-md text-muted-foreground">Órgão público. A venda para ele fica recusada até o DZ23 calcular a redução das compras públicas.</p>
              : canEdit ? <BuyerAnswer buyer={buyer} today={data.today} canSetDueDate={can("contracts", "edit")} /> : <p className="max-w-md text-muted-foreground">Peça a quem cuida dos cadastros para responder o tipo de comprador.</p>}
          </li>
        ))}
      </ul>
      {data.items.length === 0 || lastPage > 1 ? (
        <nav aria-label="Páginas" className="flex items-center justify-between gap-2">
          <Button type="button" size="sm" variant="outline" disabled={page <= 1} onClick={() => setPage((current) => Math.min(current - 1, lastPage))}>Anterior</Button>
          <p className="text-sm text-muted-foreground">{`Página ${page} de ${lastPage}`}</p>
          <Button type="button" size="sm" variant="outline" disabled={page >= lastPage} onClick={() => setPage((current) => current + 1)}>Próxima</Button>
        </nav>
      ) : null}
    </div>
  );
}
