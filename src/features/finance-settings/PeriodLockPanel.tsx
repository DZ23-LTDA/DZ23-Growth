import { useQueryClient } from "@tanstack/react-query";
import { useEffect, useRef, useState } from "react";
import { toast } from "sonner";

import { Field } from "@/components/ds/Field";
import { ScreenBody } from "@/components/ds/ScreenBody";
import { SidePanel } from "@/components/ds/SidePanel";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { useAccess } from "@/features/access/useAccess";
import { useAuditActorNames } from "@/features/audit/useAuditActorNames";
import { useCompanyZone } from "@/contexts/company-zone";
import { brl, dateBr } from "@/features/finance/format";
import { formatInstant } from "@/lib/instante";
import { createIdempotencyKeeper } from "@/lib/idempotency";

import { errorMessage, isPeriodChanged, type LateFact, type PeriodAction, type PeriodState } from "./api";
import { CancelledReturns } from "./CancelledReturns";
import { InlineError, NativeSelect, ReadOnlyNote } from "./fields";
import { useChangePeriod, useFinanceSettingsCompanyId, useLateFacts, usePeriodLock, usePeriodPreview, useResolveLateFact } from "./hooks";
import { financeSettingsKeys } from "./keys";
import { UncollectedTaxes } from "./UncollectedTaxes";

const MONTHS = ["janeiro", "fevereiro", "março", "abril", "maio", "junho", "julho", "agosto", "setembro", "outubro", "novembro", "dezembro"];
const monthLabel = (day: string) => `${MONTHS[Number(day.slice(5, 7)) - 1]} de ${day.slice(0, 4)}`;
/** Escolha de reabrir tudo: nenhum mês continua fechado (R-DIN-08: é o que libera a troca do fuso da empresa). */
const ALL_MONTHS = "todos";
const SUBJECT_LABELS: Record<LateFact["subjectKind"], string> = {
  titulo: "Título",
  baixa: "Pagamento",
  transferencia: "Transferência entre contas",
  linha_extrato: "Linha do extrato",
};
/** O que aconteceu com o valor, em uma frase. */
function postingText(fact: LateFact): string {
  if (fact.kind === "credito_usado") return "A nota de devolução foi cancelada, mas o cliente já tinha usado este crédito. Acerte o valor com ele.";
  if (fact.kind === "estorno_pendente") return "A nota de devolução foi cancelada, mas esta parcela está em outra operação (lote de pagamento, renegociação ou cancelamento) e o valor não voltou sozinho.";
  return fact.postedOn ? `Lançado em ${dateBr(fact.postedOn)}.` : "Ainda não lançado. Escolha no extrato a que se refere este valor.";
}
const PAGE_SIZE = 20;

/** Configurações › Fechar o mês: até que dia o financeiro está fechado, fechar, reabrir com motivo, histórico e pendências. */
export function PeriodLockPanel() {
  const { can } = useAccess();
  const canClose = can("finance_setup", "edit");
  const canReopen = can("finance_setup", "approve");
  const query = usePeriodLock();
  const [action, setAction] = useState<PeriodAction | null>(null);
  const state = query.data;

  return (
    <div className="space-y-4">
      {!canClose && !canReopen ? <ReadOnlyNote /> : null}
      <ScreenBody query={query} isEmpty={() => false} empty={{ title: "Nenhum mês fechado" }} loadingTitle="Carregando o fechamento…">
        {state ? (
          <div className="space-y-4">
            <section className="space-y-3 rounded-lg border border-border bg-card p-4" aria-labelledby="fechamento-situacao">
              <div>
                <h3 id="fechamento-situacao" className="text-base font-semibold">
                  {state.closedThrough ? `Financeiro fechado até ${dateBr(state.closedThrough)}` : "Nenhum mês fechado"}
                </h3>
                <p className="text-sm text-muted-foreground">
                  Com o mês fechado, ninguém grava, altera nem apaga nada com data até esse dia. O estorno de um pagamento antigo entra no dia em que é feito. O que chegar atrasado entra no mês aberto e aparece nas pendências abaixo.
                </p>
              </div>
              <div className="flex flex-col gap-2 sm:flex-row">
                {canClose ? <Button type="button" disabled={state.closeOptions.length === 0} onClick={() => setAction("fechar")}>Fechar um mês</Button> : null}
                {canReopen && state.closedThrough ? <Button type="button" variant="outline" onClick={() => setAction("reabrir")}>Reabrir um mês</Button> : null}
              </div>
              {canClose && state.closeOptions.length === 0 ? <p className="text-sm text-muted-foreground">Todos os meses que já terminaram estão fechados.</p> : null}
            </section>
            {canReopen ? <><CancelledReturns /><UncollectedTaxes /></> : null}
            <LateFacts canResolve={canClose} />
            <History state={state} />
          </div>
        ) : null}
      </ScreenBody>
      {state ? <ChangePanel action={action} state={state} onClose={() => setAction(null)} /> : null}
    </div>
  );
}

function ChangePanel({ action, state, onClose }: { action: PeriodAction | null; state: PeriodState; onClose: () => void }) {
  const client = useQueryClient();
  const companyId = useFinanceSettingsCompanyId();
  const keeper = useRef(createIdempotencyKeeper("fechamento")).current;
  const change = useChangePeriod();
  const [month, setMonth] = useState("");
  const [reason, setReason] = useState("");
  const [error, setError] = useState<string | null>(null);
  const reopening = action === "reabrir";
  const options = reopening ? state.reopenOptions : state.closeOptions;

  useEffect(() => {
    if (!action) return;
    setMonth((action === "reabrir" ? state.reopenOptions : state.closeOptions)[0]?.month ?? "");
    setReason("");
    setError(null);
    // Só reinicia ao abrir; a situação muda sozinha depois de gravar.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [action]);

  const target = reopening && month === ALL_MONTHS ? { month, closedThrough: null } : options.find((option) => option.month === month);
  const preview = usePeriodPreview(action, target ? target.closedThrough : undefined);
  const summary = preview.data?.summary;

  const submit = async () => {
    if (!action || !target || !preview.data) return;
    const text = reason.trim();
    if (reopening && text.length < 3) { setError("Escreva por que o mês precisa ser reaberto."); return; }
    setError(null);
    const body = { closedThrough: target.closedThrough, previewHash: preview.data.previewHash, ...(text ? { reason: text } : {}) };
    try {
      await change.mutateAsync({ action, body: { ...body, idempotencyKey: keeper.keyFor(JSON.stringify({ action, ...body })) } });
      keeper.reset();
      toast.success(target.closedThrough === null ? "Todos os meses reabertos." : reopening ? `Reaberto a partir de ${monthLabel(target.month)}.` : `Financeiro fechado até ${dateBr(target.month)}.`);
      onClose();
    } catch (e) {
      setError(errorMessage(e));
      if (isPeriodChanged(e)) void client.invalidateQueries({ queryKey: financeSettingsKeys.period(companyId) });
    }
  };

  return (
    <SidePanel
      open={action !== null}
      onOpenChange={(open) => { if (!open) onClose(); }}
      title={reopening ? "Reabrir um mês" : "Fechar um mês"}
      initialFocusId="fechamento-mes"
      footer={
        <div className="flex flex-wrap justify-end gap-2">
          <Button type="button" variant="outline" onClick={onClose}>Cancelar</Button>
          <Button type="button" onClick={() => void submit()} disabled={change.isPending || !preview.data || preview.isFetching}>
            {change.isPending ? "Gravando…" : reopening ? "Reabrir" : "Fechar o mês"}
          </Button>
        </div>
      }
    >
      <form className="space-y-4" noValidate onSubmit={(event) => { event.preventDefault(); void submit(); }}>
        <Field label={reopening ? "Reabrir a partir de" : "Fechar até o fim de"}>
          <NativeSelect id="fechamento-mes" value={month} onChange={(e) => { setMonth(e.target.value); setError(null); }}>
            {options.map((option) => <option key={option.month} value={option.month}>{monthLabel(option.month)}</option>)}
            {reopening ? <option value={ALL_MONTHS}>Todos os meses</option> : null}
          </NativeSelect>
        </Field>
        {preview.isError ? <InlineError>{errorMessage(preview.error)}</InlineError> : null}
        {preview.isFetching ? <p role="status" className="text-sm text-muted-foreground">Conferindo os lançamentos…</p> : null}
        {summary && !preview.isFetching ? (
          <dl aria-label="O que há no período" className="grid grid-cols-[1fr_auto] gap-x-4 gap-y-2 rounded-md border border-border bg-muted/40 p-3 text-sm">
            <dt>Lançamentos no período</dt><dd className="text-right tabular-nums">{summary.entries}</dd>
            <dt>Dinheiro que entrou</dt><dd className="text-right tabular-nums">{brl(summary.cashInCents)}</dd>
            <dt>Dinheiro que saiu</dt><dd className="text-right tabular-nums">{brl(summary.cashOutCents)}</dd>
            <dt>Linhas do extrato sem conciliar</dt><dd className="text-right tabular-nums">{summary.pendingStatementLines}</dd>
            <dt>Pendências em aberto</dt><dd className="text-right tabular-nums">{summary.openLateFacts}</dd>
          </dl>
        ) : null}
        {summary && !reopening && summary.pendingStatementLines > 0 ? (
          <p role="status" className="rounded-md border border-warning/50 bg-warning/10 p-3 text-sm">Há linhas do extrato deste período sem conciliar. Se fechar agora, elas entram no mês aberto quando forem conciliadas.</p>
        ) : null}
        {summary && !reopening && summary.openLateFacts > 0 ? (
          <p role="status" className="rounded-md border border-warning/50 bg-warning/10 p-3 text-sm">Há pendências para conferir. Fechar não as resolve: elas continuam na lista.</p>
        ) : null}
        {summary && reopening ? (
          <p role="status" className="rounded-md border border-warning/50 bg-warning/10 p-3 text-sm">Com o mês reaberto, os números dele podem mudar. Se você já entregou os números deste período ao contador, avise que eles podem ficar diferentes.</p>
        ) : null}
        {/* R-DIN-05: a faixa guardada na troca (grupo da categoria e modelo de DRE) continua valendo depois de reabrir; só uma troca nova, com o mês aberto, a substitui. */}
        {summary && reopening ? (
          <p className="text-sm text-muted-foreground">O grupo de categoria ou o modelo de DRE que você trocou com o mês fechado não muda nele sozinho ao reabrir. Para o mês usar a escolha nova, com ele aberto, escolha outro, salve e volte ao que você quer.</p>
        ) : null}
        <Field label={reopening ? "Motivo (fica no histórico)" : "Observação (opcional)"}>
          <Input value={reason} maxLength={500} required={reopening} onChange={(e) => setReason(e.target.value)} aria-describedby={error ? "fechamento-erro" : undefined} />
        </Field>
        <InlineError id="fechamento-erro">{error}</InlineError>
      </form>
    </SidePanel>
  );
}

function LateFacts({ canResolve }: { canResolve: boolean }) {
  const [page, setPage] = useState(1);
  const [selected, setSelected] = useState<LateFact | null>(null);
  const query = useLateFacts(page, PAGE_SIZE);
  const data = query.data;
  const names = useAuditActorNames((data?.items.length ?? 0) > 0);
  const ownerName = (ownerId: string) => names.nameOf({ actorId: ownerId, actorKind: ownerId.startsWith("sistema:") ? "system" : "user" });
  return (
    <section className="space-y-3 rounded-lg border border-border bg-card p-4" aria-labelledby="fechamento-pendencias">
      <h3 id="fechamento-pendencias" className="text-base font-semibold">Pendências para conferir{data && data.total > 0 ? ` (${data.total})` : ""}</h3>
      <ScreenBody query={query} isEmpty={(value) => (value as { total: number }).total === 0}
        empty={{ title: "Nada pendente", description: "O que chegar com data de mês fechado, ou não puder ser desfeito sozinho, aparece aqui para você conferir." }} loadingTitle="Carregando as pendências…">
        <p className="text-sm text-muted-foreground">Se você desfizer o lançamento, a pendência dele se encerra sozinha.</p>
        <ul className="divide-y divide-border">
          {(data?.items ?? []).map((fact) => (
            <li key={fact.id} className="flex flex-col gap-2 py-3 sm:flex-row sm:items-start sm:justify-between">
              <div className="min-w-0 space-y-1 text-sm">
                <p className="break-words font-medium">{SUBJECT_LABELS[fact.subjectKind]}{fact.description ? `: ${fact.description}` : ""}</p>
                <p className="text-muted-foreground">
                  Data do fato: {dateBr(fact.factDate)}. {postingText(fact)}
                </p>
                <p className="text-muted-foreground">{`Responsável: ${ownerName(fact.ownerId)}`}</p>
              </div>
              <div className="flex items-center justify-between gap-3 sm:justify-end">
                <span className="font-medium tabular-nums">{brl(fact.amountCents)}</span>
                {canResolve ? <Button type="button" size="sm" variant="outline" onClick={() => setSelected(fact)} aria-label={`Marcar como conferida: ${SUBJECT_LABELS[fact.subjectKind]} de ${brl(fact.amountCents)}`}>Conferida</Button> : null}
              </div>
            </li>
          ))}
        </ul>
        {data && data.total > PAGE_SIZE ? (
          <div className="flex items-center justify-between gap-2 text-sm">
            <Button type="button" size="sm" variant="outline" disabled={page === 1} onClick={() => setPage(page - 1)}>Anterior</Button>
            <span>Página {page}</span>
            <Button type="button" size="sm" variant="outline" disabled={page * PAGE_SIZE >= data.total} onClick={() => setPage(page + 1)}>Próxima</Button>
          </div>
        ) : null}
      </ScreenBody>
      <ResolvePanel fact={selected} onClose={() => { setSelected(null); setPage(1); }} />
    </section>
  );
}

function ResolvePanel({ fact, onClose }: { fact: LateFact | null; onClose: () => void }) {
  const resolve = useResolveLateFact();
  const [note, setNote] = useState("");
  const [error, setError] = useState<string | null>(null);
  useEffect(() => { setNote(""); setError(null); }, [fact?.id]);
  const submit = async () => {
    if (!fact) return;
    if (note.trim().length < 3) { setError("Escreva o que você conferiu."); return; }
    setError(null);
    try {
      await resolve.mutateAsync({ id: fact.id, note: note.trim() });
      toast.success("Pendência resolvida.");
      onClose();
    } catch (e) {
      setError(errorMessage(e));
    }
  };
  return (
    <SidePanel open={fact !== null} onOpenChange={(open) => { if (!open) onClose(); }} title="Marcar como conferida" initialFocusId="pendencia-nota"
      footer={
        <div className="flex flex-wrap justify-end gap-2">
          <Button type="button" variant="outline" onClick={onClose}>Cancelar</Button>
          <Button type="button" disabled={resolve.isPending} onClick={() => void submit()}>{resolve.isPending ? "Gravando…" : "Marcar como conferida"}</Button>
        </div>
      }>
      <form className="space-y-4" noValidate onSubmit={(event) => { event.preventDefault(); void submit(); }}>
        <p className="text-sm text-muted-foreground">Isto não lança nem muda valores: registra que você conferiu. Se o fato precisa entrar no mês fechado, reabra o mês antes.</p>
        <Field label="O que você conferiu"><Input id="pendencia-nota" value={note} maxLength={500} onChange={(e) => setNote(e.target.value)} aria-describedby={error ? "pendencia-erro" : undefined} /></Field>
        <InlineError id="pendencia-erro">{error}</InlineError>
      </form>
    </SidePanel>
  );
}

function History({ state }: { state: PeriodState }) {
  const zone = useCompanyZone();
  return (
    <section className="space-y-3 rounded-lg border border-border bg-card p-4" aria-labelledby="fechamento-historico">
      <h3 id="fechamento-historico" className="text-base font-semibold">Histórico</h3>
      {state.history.length === 0 ? <p className="text-sm text-muted-foreground">Nenhum mês foi fechado ainda.</p> : (
        <ul className="divide-y divide-border">
          {state.history.map((event) => (
            <li key={event.id} className="space-y-1 py-3 text-sm">
              <p className="font-medium">
                {event.action === "fechar" ? `Fechado até ${dateBr(event.toThrough ?? "")}` : event.toThrough ? `Reaberto: segue fechado até ${dateBr(event.toThrough)}` : "Reaberto: nenhum mês fechado"}
              </p>
              <p className="text-muted-foreground"><time dateTime={event.createdAt}>{formatInstant(event.createdAt, zone, "curto")}</time></p>
              {event.reason ? <p className="break-words">{event.reason}</p> : null}
            </li>
          ))}
        </ul>
      )}
      <p className="text-xs text-muted-foreground">Quem fechou e quem reabriu fica registrado na trilha de auditoria.</p>
    </section>
  );
}
