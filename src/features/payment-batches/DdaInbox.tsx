import { NOT_CONNECTED } from "@/lib/integration-texts";
import { Loader2, RefreshCw } from "lucide-react";
import { useRef, useState, type ReactNode } from "react";
import { toast } from "sonner";

import { useCompanyZone } from "@/contexts/company-zone";
import { Field } from "@/components/ds/Field";
import { ScreenState } from "@/components/ds/ScreenState";
import { useScreenState } from "@/components/ds/useScreenState";
import { useWideLayout } from "@/components/ds/useWideLayout";
import { Button } from "@/components/ui/button";
import { Dialog, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle } from "@/components/ui/dialog";
import { Input } from "@/components/ui/input";
import { Table, TableBody, TableCell, TableHead, TableHeader, TableRow } from "@/components/ui/table";
import { RestrictedField, RestrictedNote } from "@/features/access/Restricted";
import { useAccess } from "@/features/access/useAccess";
import { NativeSelect } from "@/features/catalog/fields";
import { useCategories } from "@/features/finance/hooks";
import { InlineError } from "@/features/reconciliation/fields";
import { ReasonDialog } from "@/features/reconciliation/ReasonDialog";

import { DDA_STATUSES, financeErrorInfo, type DdaBoleto, type DdaStatus } from "./api";
import { brl, dayBr, DDA_STATUS_LABEL, maskDocument } from "./format";
import { useDda, useIgnoreDda, useLaunchDda, useLinkDda, usePayables, useSyncDda } from "./hooks";

const TRUNCATED_TEXT = "Há mais itens do que a lista mostra: filtre pela situação";

function ddaNote(boleto: DdaBoleto): string | null {
  switch (boleto.status) {
    case "lancado": return "Lançado como conta a pagar.";
    case "vinculado": return "Ligado a uma conta a pagar.";
    case "ignorado": return boleto.ignoreReason ? `Ignorado: ${boleto.ignoreReason}` : "Ignorado.";
    case "pago": return "Pago.";
    default: return null;
  }
}

/* ---------------------------------- diálogos ---------------------------------- */

function LaunchDialog({ boleto, onOpenChange }: { boleto: DdaBoleto | null; onOpenChange: (open: boolean) => void }) {
  const companyZone = useCompanyZone();
  const { can } = useAccess();
  const canSeeCategories = can("finance_receivables") || can("finance_payables") || can("finance_setup");
  const categories = useCategories({ enabled: canSeeCategories });
  const launch = useLaunchDda();
  const busyRef = useRef(false);
  const [categoryId, setCategoryId] = useState("");
  const [description, setDescription] = useState("");
  const [problem, setProblem] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  if (!boleto) return null;
  const options = (categories.data ?? []).filter((category) => category.kind === "despesa" && category.active);

  async function submit() {
    if (busyRef.current || !boleto) return;
    if (!categoryId) { setProblem("Escolha a categoria da despesa."); return; }
    busyRef.current = true;
    setBusy(true);
    setProblem(null);
    try {
      await launch.mutateAsync({ id: boleto.id, categoryId, ...(description.trim() ? { description: description.trim() } : {}) });
      toast.success("Boleto lançado como conta a pagar.");
      onOpenChange(false);
    } catch (error) {
      setProblem(financeErrorInfo(error).message);
    } finally {
      busyRef.current = false;
      setBusy(false);
    }
  }

  return (
    <Dialog open onOpenChange={(next) => { if (!busy) onOpenChange(next); }}>
      <DialogContent className="max-w-lg">
        <form onSubmit={(event) => { event.preventDefault(); void submit(); }} noValidate className="space-y-4">
          <DialogHeader>
            <DialogTitle>Lançar como conta a pagar</DialogTitle>
            <DialogDescription>
              {`${boleto.beneficiaryName} · ${brl(boleto.amountCents)} · vence em ${dayBr(boleto.dueDate, companyZone)}. O fornecedor é achado pelo documento do boleto (ou criado). Nada é pago agora: o pagamento sai por um lote, com aprovação.`}
            </DialogDescription>
          </DialogHeader>
          {canSeeCategories ? <Field label="Categoria">
            <NativeSelect value={categoryId} disabled={busy} aria-invalid={problem === "Escolha a categoria da despesa." ? true : undefined} onChange={(event) => { setCategoryId(event.target.value); setProblem(null); }}>
              <option value="">Escolha a categoria…</option>
              {options.map((category) => <option key={category.id} value={category.id}>{category.name}</option>)}
            </NativeSelect>
          </Field> : <RestrictedField label="Categoria" what="você não vê as categorias do financeiro, e o lançamento precisa de uma" />}
          <Field label="Descrição (opcional)">
            <Input value={description} maxLength={250} disabled={busy} onChange={(event) => setDescription(event.target.value)} />
          </Field>
          <InlineError>{problem}</InlineError>
          <DialogFooter className="gap-2 sm:gap-0">
            <Button type="button" variant="outline" disabled={busy} onClick={() => onOpenChange(false)}>Voltar</Button>
            <Button type="submit" disabled={busy || !canSeeCategories} aria-busy={busy}>{busy ? "Lançando…" : "Lançar conta a pagar"}</Button>
          </DialogFooter>
        </form>
      </DialogContent>
    </Dialog>
  );
}

function LinkDialog({ boleto, onOpenChange }: { boleto: DdaBoleto | null; onOpenChange: (open: boolean) => void }) {
  const companyZone = useCompanyZone();
  const [search, setSearch] = useState("");
  const { can } = useAccess();
  const canSeePayables = can("finance_payables");
  const payables = usePayables(search, boleto !== null);
  const link = useLinkDda();
  const busyRef = useRef(false);
  const [picked, setPicked] = useState<string | null>(null);
  const [problem, setProblem] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  if (!boleto) return null;
  // O servidor só liga a parcela em aberto com o MESMO valor do boleto: a lista já mostra só essas.
  const matches = (payables.data ?? []).filter((item) => item.openCents === boleto.amountCents);

  async function submit() {
    if (busyRef.current || !boleto) return;
    if (!picked) { setProblem("Escolha a conta a pagar."); return; }
    busyRef.current = true;
    setBusy(true);
    setProblem(null);
    try {
      await link.mutateAsync({ id: boleto.id, installmentId: picked });
      toast.success("Boleto ligado à conta a pagar.");
      onOpenChange(false);
    } catch (error) {
      setProblem(financeErrorInfo(error).message);
    } finally {
      busyRef.current = false;
      setBusy(false);
    }
  }

  return (
    <Dialog open onOpenChange={(next) => { if (!busy) onOpenChange(next); }}>
      <DialogContent className="max-w-lg">
        <form onSubmit={(event) => { event.preventDefault(); void submit(); }} noValidate className="space-y-4">
          <DialogHeader>
            <DialogTitle>Ligar a uma conta</DialogTitle>
            <DialogDescription>
              {`Ligar o boleto de ${boleto.beneficiaryName} (${brl(boleto.amountCents)}) a uma conta a pagar que você já lançou. Só aparecem contas em aberto com o mesmo valor.`}
            </DialogDescription>
          </DialogHeader>
          {canSeePayables ? <Field label="Buscar conta a pagar">
            <Input type="search" placeholder="Fornecedor ou descrição" value={search} onChange={(event) => setSearch(event.target.value)} />
          </Field> : <RestrictedNote what="você não vê as contas a pagar, então não dá para ligar o boleto a uma delas" />}
          {payables.isLoading ? <p className="text-sm text-muted-foreground">Buscando…</p> : null}
          {payables.data && matches.length === 0 ? <p className="text-sm text-muted-foreground">{`Nenhuma conta a pagar em aberto com o valor de ${brl(boleto.amountCents)}. Lance o boleto como conta nova.`}</p> : null}
          {matches.length > 0 ? (
            <fieldset className="max-h-64 space-y-2 overflow-y-auto">
              <legend className="sr-only">Contas a pagar com o mesmo valor</legend>
              {matches.map((item) => (
                <label key={item.installmentId} className="flex min-h-11 cursor-pointer items-start gap-2 rounded-lg border border-border p-2 text-sm">
                  <input type="radio" name="conta-dda" className="mt-1 size-4" checked={picked === item.installmentId} onChange={() => { setPicked(item.installmentId); setProblem(null); }} />
                  <span className="min-w-0 break-words">
                    {[item.description, item.partyName, `vence em ${dayBr(item.dueDate, companyZone)}`, brl(item.openCents)].filter(Boolean).join(" · ")}
                  </span>
                </label>
              ))}
            </fieldset>
          ) : null}
          <InlineError>{problem}</InlineError>
          <DialogFooter className="gap-2 sm:gap-0">
            <Button type="button" variant="outline" disabled={busy} onClick={() => onOpenChange(false)}>Voltar</Button>
            <Button type="submit" disabled={busy || !canSeePayables} aria-busy={busy}>{busy ? "Ligando…" : "Ligar"}</Button>
          </DialogFooter>
        </form>
      </DialogContent>
    </Dialog>
  );
}

/* ---------------------------------- lista ---------------------------------- */

/**
 * F3-I6 — caixa do DDA: os boletos emitidos contra a empresa chegam pelo parceiro e viram contas a pagar sugeridas.
 * Nada é pago aqui: "Lançar" cria a conta a pagar (o pagamento sai pelo lote, com aprovação), "Ligar a uma conta" usa uma
 * conta que já existe e "Ignorar" pede o motivo. Boleto com linha inválida mostra o aviso do servidor e não deixa lançar
 * nem ligar. Sem parceiro conectado: "Ainda não conectado".
 */
export function DdaInbox() {
  const companyZone = useCompanyZone();
  const { can } = useAccess();
  const wide = useWideLayout();
  const [status, setStatus] = useState<DdaStatus | "">("novo");
  const query = useDda(status);
  const sync = useSyncDda();
  const ignore = useIgnoreDda();
  const link = useLinkDda();
  const [launching, setLaunching] = useState<DdaBoleto | null>(null);
  const [linking, setLinking] = useState<DdaBoleto | null>(null);
  const [ignoring, setIgnoring] = useState<DdaBoleto | null>(null);
  const [ignoreProblem, setIgnoreProblem] = useState<string | null>(null);
  const [rowProblem, setRowProblem] = useState<string | null>(null);
  const linkBusy = useRef(false);

  const canCreate = can("payment_batches", "create");
  const partnerOff = query.data?.partner.configured === false;
  const state = useScreenState(query, { isEmpty: (data) => (data as { items: unknown[] }).items.length === 0 });
  const items = query.data?.items ?? [];

  const runSync = async () => {
    try {
      const report = await sync.mutateAsync();
      toast.success(report.created > 0 ? `Buscamos no banco: ${report.created} ${report.created === 1 ? "boleto novo" : "boletos novos"}.` : "Buscamos no banco: nenhum boleto novo.");
    } catch (error) {
      toast.error(financeErrorInfo(error).message);
    }
  };

  const linkSuggestion = async (boleto: DdaBoleto) => {
    if (linkBusy.current || !boleto.suggestion) return;
    linkBusy.current = true;
    setRowProblem(null);
    try {
      await link.mutateAsync({ id: boleto.id, installmentId: boleto.suggestion.installmentId });
      toast.success("Boleto ligado à conta a pagar.");
    } catch (error) {
      setRowProblem(financeErrorInfo(error).message);
    } finally {
      linkBusy.current = false;
    }
  };

  const actionsOf = (boleto: DdaBoleto): ReactNode => {
    if (!canCreate || boleto.status !== "novo") return null;
    const locked = !boleto.canLaunch;
    return (
      <div className="flex flex-wrap gap-2">
        {boleto.suggestion && !locked ? (
          <Button type="button" size="sm" className="min-h-9" onClick={() => void linkSuggestion(boleto)} aria-label={`Ligar a esta conta: ${boleto.suggestion.description}`}>Ligar a esta conta</Button>
        ) : null}
        <Button type="button" size="sm" variant="outline" className="min-h-9" disabled={locked} aria-label={`Lançar o boleto de ${boleto.beneficiaryName}`} onClick={() => setLaunching(boleto)}>Lançar</Button>
        <Button type="button" size="sm" variant="outline" className="min-h-9" disabled={locked} aria-label={`Ligar a uma conta: boleto de ${boleto.beneficiaryName}`} onClick={() => setLinking(boleto)}>Ligar a uma conta</Button>
        <Button type="button" size="sm" variant="ghost" className="min-h-9" aria-label={`Ignorar o boleto de ${boleto.beneficiaryName}`} onClick={() => { setIgnoreProblem(null); setIgnoring(boleto); }}>Ignorar</Button>
      </div>
    );
  };

  const extraOf = (boleto: DdaBoleto): ReactNode => (
    <>
      {boleto.warning ? <span className="mt-1 block break-words text-sm text-danger">{boleto.warning}</span> : null}
      {boleto.suggestion ? (
        <span className="mt-1 block break-words text-sm text-muted-foreground">
          {`Parece a conta “${boleto.suggestion.description}” (vence em ${dayBr(boleto.suggestion.dueDate, companyZone)}, ${brl(boleto.suggestion.amountCents)}).`}
        </span>
      ) : null}
      {ddaNote(boleto) ? <span className="mt-1 block text-sm text-muted-foreground">{ddaNote(boleto)}</span> : null}
    </>
  );

  let content: ReactNode;
  if (state === "loading") {
    content = <ScreenState kind="loading" headingLevel="h2" title="Carregando os boletos do DDA…" />;
  } else if (state === "forbidden") {
    content = <ScreenState kind="forbidden" headingLevel="h2" description="O seu perfil não vê os pagamentos em lote. Peça acesso a quem administra a empresa." />;
  } else if (state === "error" || state === "offline") {
    content = <ScreenState kind={state} headingLevel="h2" action={{ label: "Tentar de novo", onClick: () => void query.refetch() }} />;
  } else if (items.length === 0 && partnerOff) {
    // Sem parceiro e nada guardado: a caixa de cima já diz o que falta; nada de "tudo resolvido".
    content = null;
  } else if (items.length === 0) {
    content = status === "novo" ? (
      <ScreenState kind="empty" headingLevel="h2" title="Nenhum boleto novo no DDA" description="Tudo o que chegou já foi lançado, ligado ou ignorado. Use “Sincronizar agora” para buscar de novo." />
    ) : (
      <ScreenState kind="empty" headingLevel="h2" title="Nenhum boleto nesta situação" description="Troque a situação acima para ver os outros." />
    );
  } else if (!wide) {
    content = (
      <ul aria-label="Boletos do DDA" className="space-y-2">
        {items.map((boleto) => (
          <li key={boleto.id} className="space-y-2 rounded-lg border border-border bg-card p-3 text-sm">
            <span className="flex items-start justify-between gap-2">
              <span className="min-w-0 break-words font-medium">{boleto.beneficiaryName}</span>
              <span className="shrink-0 font-semibold">{brl(boleto.amountCents)}</span>
            </span>
            <span className="block text-muted-foreground">{`${maskDocument(boleto.beneficiaryDocument)} · vence em ${dayBr(boleto.dueDate, companyZone)}`}</span>
            {extraOf(boleto)}
            {actionsOf(boleto)}
          </li>
        ))}
      </ul>
    );
  } else {
    content = (
      <Table aria-label="Boletos do DDA">
        <TableHeader>
          <TableRow>
            <TableHead>Beneficiário</TableHead>
            <TableHead>Vencimento</TableHead>
            <TableHead className="text-right">Valor</TableHead>
            <TableHead>O que fazer</TableHead>
          </TableRow>
        </TableHeader>
        <TableBody>
          {items.map((boleto) => (
            <TableRow key={boleto.id}>
              <TableCell className="max-w-72">
                <span className="block break-words font-medium">{boleto.beneficiaryName}</span>
                <span className="block text-xs text-muted-foreground">{maskDocument(boleto.beneficiaryDocument)}</span>
                {extraOf(boleto)}
              </TableCell>
              <TableCell>{dayBr(boleto.dueDate, companyZone)}</TableCell>
              <TableCell className="text-right font-medium">{brl(boleto.amountCents)}</TableCell>
              <TableCell>{actionsOf(boleto)}</TableCell>
            </TableRow>
          ))}
        </TableBody>
      </Table>
    );
  }

  return (
    <div className="space-y-4">
      <div className="flex flex-col gap-3 sm:flex-row sm:items-end sm:justify-between">
        <p className="max-w-prose text-sm text-muted-foreground">
          Boletos emitidos contra a empresa chegam aqui pelo banco. Lance como conta a pagar, ligue a uma conta que você já tem ou ignore. O pagamento sai por um lote, com aprovação.
        </p>
        <div className="flex flex-wrap items-end gap-2">
          <Field label="Situação do boleto" className="min-w-44">
            <NativeSelect value={status} onChange={(event) => setStatus(event.target.value as DdaStatus | "")}>
              {DDA_STATUSES.map((item) => <option key={item} value={item}>{DDA_STATUS_LABEL[item]}</option>)}
              <option value="">Todos</option>
            </NativeSelect>
          </Field>
          {canCreate ? (
            <Button type="button" variant="outline" disabled={sync.isPending} onClick={() => void runSync()}>
              {sync.isPending ? <Loader2 className="mr-2 size-4 animate-spin motion-reduce:animate-none" aria-hidden="true" /> : <RefreshCw aria-hidden="true" />}
              Sincronizar agora
            </Button>
          ) : null}
        </div>
      </div>

      {partnerOff ? (
        <section role="status" aria-label="Parceiro do DDA" className="rounded-md border border-warning/40 bg-warning/10 p-3 text-sm">
          <h2 className="font-semibold">{NOT_CONNECTED}</h2>
          {query.data?.partner.message ? <p className="mt-1 break-words text-muted-foreground">{query.data.partner.message}</p> : null}
        </section>
      ) : null}
      {state === "stale" ? <ScreenState kind="stale" action={{ label: "Atualizar", onClick: () => void query.refetch() }} /> : null}
      {query.data?.truncated ? <p role="status" className="rounded-md border border-warning/40 bg-warning/10 p-3 text-sm">{TRUNCATED_TEXT}</p> : null}
      {query.data && query.data.total > items.length && !query.data.truncated ? (
        <p role="status" className="text-sm text-muted-foreground">{`Mostrando os primeiros ${items.length} de ${query.data.total} boletos. Filtre pela situação para ver os outros.`}</p>
      ) : null}
      <InlineError>{rowProblem}</InlineError>
      {content}

      <LaunchDialog key={launching?.id ?? "launch"} boleto={launching} onOpenChange={(next) => { if (!next) setLaunching(null); }} />
      <LinkDialog key={linking?.id ?? "link"} boleto={linking} onOpenChange={(next) => { if (!next) setLinking(null); }} />
      <ReasonDialog
        open={ignoring !== null}
        onOpenChange={(next) => { if (!next) setIgnoring(null); }}
        title="Ignorar este boleto"
        description={<span>{ignoring ? `${ignoring.beneficiaryName} · ${brl(ignoring.amountCents)}. O boleto sai da caixa e não vira conta a pagar. O motivo fica registrado.` : ""}</span>}
        minLength={3}
        confirmLabel="Ignorar boleto"
        pendingLabel="Ignorando…"
        pending={ignore.isPending}
        error={ignoreProblem}
        onSubmit={(reason) => {
          if (!ignoring) return;
          setIgnoreProblem(null);
          ignore.mutate({ id: ignoring.id, reason }, {
            onSuccess: () => { toast.success("Boleto ignorado."); setIgnoring(null); },
            onError: (error) => setIgnoreProblem(financeErrorInfo(error).message),
          });
        }}
      />
    </div>
  );
}
