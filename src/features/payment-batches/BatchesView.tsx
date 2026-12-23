import { Plus } from "lucide-react";
import { useEffect, useMemo, useState } from "react";
import { useSearchParams } from "react-router";
import { toast } from "sonner";

import { Field } from "@/components/ds/Field";
import { PageHeader } from "@/components/ds/PageHeader";
import { ScreenState } from "@/components/ds/ScreenState";
import { useScreenState } from "@/components/ds/useScreenState";
import { Button } from "@/components/ui/button";
import { Tabs, TabsContent, TabsList, TabsTrigger } from "@/components/ui/tabs";
import { RESTRICTED } from "@/features/access/restricted-text";
import { useAccess } from "@/features/access/useAccess";
import { NativeSelect } from "@/features/catalog/fields";
import { useBankAccounts } from "@/features/finance/hooks";

import { BATCH_STATUSES, LIST_PAGE_SIZE, type PaymentBatch, type BatchStatus } from "./api";
import { BatchApproval } from "./BatchApproval";
import { BatchForm, type BatchFormMode } from "./BatchForm";
import { BatchesList } from "./BatchesList";
import { DdaInbox } from "./DdaInbox";
import { BATCH_STATUS_LABEL } from "./format";
import { usePaymentBatches } from "./hooks";

type TabId = "lotes" | "dda";

/** Parâmetros do endereço: `?novo=1&parcelas=<ids>` (botão "Pôr em lote" das contas a pagar), `?lote=<id>` e `?aba=dda`. */
const NEW_PARAM = "novo";
const INSTALLMENTS_PARAM = "parcelas";
const BATCH_PARAM = "lote";
const TAB_PARAM = "aba";

const TRUNCATED_TEXT = "Há mais itens do que a lista mostra: filtre pela situação";

/** Esperando aprovação primeiro (é o que o dono abre no celular), depois o mais novo. */
function sortBatches(items: readonly PaymentBatch[]): PaymentBatch[] {
  const rank = (batch: PaymentBatch) => (batch.status === "aguardando_aprovacao" ? 0 : 1);
  return [...items].sort((a, b) => rank(a) - rank(b) || b.number - a.number);
}

/**
 * F3-I6 — Pagamentos em lote (Finanças). Duas abas: "Lotes" (montar a partir das contas a pagar, mandar para aprovação,
 * aprovar ou recusar, pagar agora, ver o resultado por item) e "Boletos contra a empresa (DDA)". A aprovação cabe inteira
 * em 390 px. Quem decide o acesso é o servidor; a tela só esconde o que o perfil já não pode.
 */
export function BatchesView() {
  const { can } = useAccess();
  const [params, setParams] = useSearchParams();
  const [tab, setTab] = useState<TabId>(params.get(TAB_PARAM) === "dda" ? "dda" : "lotes");
  const [status, setStatus] = useState<BatchStatus | "">("");
  const [selectedId, setSelectedId] = useState<string | null>(null);
  const [form, setForm] = useState<BatchFormMode | null>(null);

  const canCreate = can("payment_batches", "create");
  const canApprove = can("payment_batches", "approve");
  const list = usePaymentBatches(status);
  const accounts = useBankAccounts();
  const accountNames = useMemo(() => new Map((accounts.data ?? []).map((account) => [account.id, account.name])), [accounts.data]);
  const accountName = (id: string) => accountNames.get(id) ?? (can("bank_accounts") ? "Conta de saída" : `Conta de saída: ${RESTRICTED.toLowerCase()}`);

  // Links: o parâmetro abre o que pediu e sai do endereço (o lote do celular, "Pôr em lote" das contas a pagar).
  const novo = params.get(NEW_PARAM);
  const loteParam = params.get(BATCH_PARAM);
  useEffect(() => {
    if (novo === null && loteParam === null) return;
    const next = new URLSearchParams(params);
    next.delete(NEW_PARAM);
    next.delete(INSTALLMENTS_PARAM);
    next.delete(BATCH_PARAM);
    setParams(next, { replace: true });
    if (loteParam) { setTab("lotes"); setSelectedId(loteParam); return; }
    if (novo !== null && canCreate) {
      const ids = (params.get(INSTALLMENTS_PARAM) ?? "").split(",").map((id) => id.trim()).filter(Boolean);
      setTab("lotes");
      setForm({ kind: "new", ...(ids.length > 0 ? { installmentIds: ids } : {}) });
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps -- reage só aos parâmetros; `canCreate` muda junto com o acesso
  }, [novo, loteParam]);

  const items = useMemo(() => sortBatches(list.data?.items ?? []), [list.data]);
  const awaiting = status === "" ? items.filter((batch) => batch.status === "aguardando_aprovacao").length : 0;
  const state = useScreenState(list, { isEmpty: (data) => (data as { items: unknown[] }).items.length === 0 && status === "" });
  const openNew = () => setForm({ kind: "new" });

  const actions = canCreate ? (
    <Button type="button" onClick={openNew}>
      <Plus aria-hidden="true" />
      Novo lote
    </Button>
  ) : null;

  let lotes;
  if (state === "loading") lotes = <ScreenState kind="loading" headingLevel="h2" title="Carregando os lotes…" />;
  else if (state === "forbidden") lotes = <ScreenState kind="forbidden" headingLevel="h2" description="O seu perfil não vê os pagamentos em lote. Peça acesso a quem administra a empresa." />;
  else if (state === "error" || state === "offline") lotes = <ScreenState kind={state} headingLevel="h2" action={{ label: "Tentar de novo", onClick: () => void list.refetch() }} />;
  else if (state === "empty") {
    lotes = (
      <ScreenState
        kind="empty"
        headingLevel="h2"
        title="Nenhum lote ainda"
        description="Junte contas a pagar num lote, mande para aprovação e pague de uma vez. Nenhum dinheiro sai sem a aprovação da alçada."
        action={canCreate ? { label: "Montar o primeiro lote", onClick: openNew } : undefined}
      />
    );
  } else {
    const total = list.data?.total ?? items.length;
    lotes = (
      <div className="space-y-4">
        {state === "stale" ? <ScreenState kind="stale" action={{ label: "Atualizar", onClick: () => void list.refetch() }} /> : null}
        {list.data?.truncated ? <p role="status" className="rounded-md border border-warning/40 bg-warning/10 p-3 text-sm">{TRUNCATED_TEXT}</p> : null}
        {list.data && !list.data.truncated && total > items.length ? (
          <p role="status" className="text-sm text-muted-foreground">{`Mostrando os primeiros ${items.length} de ${total} lotes (máximo ${LIST_PAGE_SIZE}). Filtre pela situação para ver os outros.`}</p>
        ) : null}
        {awaiting > 0 && canApprove ? (
          <div role="status" aria-label="Lotes esperando aprovação" className="flex flex-wrap items-center justify-between gap-2 rounded-md border border-warning/40 bg-warning/10 p-3 text-sm">
            <span>{awaiting === 1 ? "Há 1 lote esperando aprovação" : `Há ${awaiting} lotes esperando aprovação`}</span>
            <Button type="button" size="sm" aria-label="Ver os lotes esperando aprovação" onClick={() => setStatus("aguardando_aprovacao")}>Ver</Button>
          </div>
        ) : null}
        <Field label="Situação do lote" className="max-w-xs">
          <NativeSelect value={status} onChange={(event) => setStatus(event.target.value as BatchStatus | "")}>
            <option value="">Todas as situações</option>
            {BATCH_STATUSES.map((item) => <option key={item} value={item}>{BATCH_STATUS_LABEL[item]}</option>)}
          </NativeSelect>
        </Field>
        {items.length === 0 ? (
          <p className="text-sm text-muted-foreground">Nenhum lote com esta situação.</p>
        ) : (
          <BatchesList items={items} accountName={accountName} onOpen={(batch) => setSelectedId(batch.id)} />
        )}
      </div>
    );
  }

  return (
    <div className="space-y-4">
      <PageHeader title="Pagamentos em lote" description="Junte contas a pagar, aprove e pague de uma vez. Boletos que chegam contra a empresa ficam no DDA." actions={actions} />
      <Tabs value={tab} onValueChange={(next) => setTab(next as TabId)}>
        <TabsList aria-label="Pagamentos">
          <TabsTrigger value="lotes">Lotes</TabsTrigger>
          <TabsTrigger value="dda">Boletos contra a empresa (DDA)</TabsTrigger>
        </TabsList>
        <TabsContent value="lotes" className="mt-4">{lotes}</TabsContent>
        <TabsContent value="dda" className="mt-4"><DdaInbox /></TabsContent>
      </Tabs>

      <BatchApproval
        batchId={selectedId}
        accountName={accountName}
        onClose={() => setSelectedId(null)}
        onEdit={(detail) => { setSelectedId(null); setForm({ kind: "edit", detail }); }}
      />
      {form ? (
        <BatchForm
          open
          mode={form}
          onOpenChange={(next) => { if (!next) setForm(null); }}
          onSaved={(detail, info) => {
            const editing = form.kind === "edit";
            setForm(null);
            setSelectedId(detail.batch.id);
            toast.success(info.submitted ? "Lote enviado para aprovação." : editing ? "Itens do lote atualizados." : "Rascunho do lote salvo.");
          }}
        />
      ) : null}
    </div>
  );
}
