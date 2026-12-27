import { Loader2, Plus, RefreshCw, Search } from "lucide-react";
import { useEffect, useMemo, useState } from "react";
import { useSearchParams } from "react-router";
import { toast } from "sonner";

import { PageHeader } from "@/components/ds/PageHeader";
import { ScreenState } from "@/components/ds/ScreenState";
import { useScreenState } from "@/components/ds/useScreenState";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Tabs, TabsContent, TabsList, TabsTrigger } from "@/components/ui/tabs";
import { useAccess } from "@/features/access/useAccess";
import { NativeSelect } from "@/features/catalog/fields";

import { CHARGES_PAGE_SIZE, financeErrorInfo, type ChargeKind, type ChargeListItem } from "./api";
import { ChargeDetail } from "./ChargeDetail";
import { ChargesList } from "./ChargesList";
import { CreateChargeDialog } from "./CreateChargeDialog";
import { KIND_LABEL, needsAttention, TAB_STATUSES } from "./format";
import { useCharges, usePaidChargesSync, useRefreshAll, useUnappliedPayments } from "./hooks";
import { UnappliedPayments } from "./UnappliedPayments";

type TabId = "ativas" | "pagas" | "encerradas" | "nao-sairam" | "sem-titulo";

/** Parâmetros do endereço: `?novo=1` (atalho N B) abre "Nova cobrança"; `?parcela=<id>` já escolhe a parcela. */
const NEW_PARAM = "novo";
const INSTALLMENT_PARAM = "parcela";
const KINDS = Object.keys(KIND_LABEL) as ChargeKind[];

function sortFor(tab: TabId, items: ChargeListItem[]): ChargeListItem[] {
  const copy = [...items];
  if (tab === "ativas") return copy.sort((a, b) => (a.dueDate ?? "9999").localeCompare(b.dueDate ?? "9999"));
  if (tab === "pagas") return copy.sort((a, b) => (b.paidAt ?? "").localeCompare(a.paidAt ?? ""));
  return copy.sort((a, b) => b.updatedAt.localeCompare(a.updatedAt));
}

/**
 * F3-I4 — tela de Cobranças: lista com abas Ativas / Pagas / Encerradas (e "Pagamentos sem título" para quem
 * aprova recebimentos), filtros por tipo, período e texto, "Atualizar situação" (consulta o banco e, se algo
 * foi pago, revalida o Financeiro), "Nova cobrança" (também pelo atalho N B) e o detalhe em painel lateral.
 * Quem decide o acesso é o servidor; a tela só esconde o que o perfil já não pode.
 */
export function ChargesView() {
  const { can } = useAccess();
  const [params, setParams] = useSearchParams();
  const [tab, setTab] = useState<TabId>("ativas");
  const [kind, setKind] = useState<ChargeKind | "">("");
  const [from, setFrom] = useState("");
  const [to, setTo] = useState("");
  const [term, setTerm] = useState("");
  const [selectedId, setSelectedId] = useState<string | null>(null);
  const [creating, setCreating] = useState<{ open: boolean; installmentId?: string }>({ open: false });
  const [progress, setProgress] = useState<{ done: number; total: number } | null>(null);

  const canCreate = can("charges", "create");
  const canApprove = can("finance_receivables", "approve");
  const filtered = kind !== "" || from !== "" || to !== "";
  const list = useCharges({ ...(kind ? { kind } : {}), ...(from ? { from } : {}), ...(to ? { to } : {}) });
  const unapplied = useUnappliedPayments(canApprove);
  const refreshAll = useRefreshAll();
  usePaidChargesSync(list.data?.items);

  // Atalho N B e links: o parâmetro abre o que pediu e sai do endereço.
  const novo = params.get(NEW_PARAM);
  useEffect(() => {
    if (novo === null) return;
    const installmentId = params.get(INSTALLMENT_PARAM) ?? undefined;
    const next = new URLSearchParams(params);
    next.delete(NEW_PARAM);
    next.delete(INSTALLMENT_PARAM);
    setParams(next, { replace: true });
    if (canCreate) setCreating({ open: true, ...(installmentId ? { installmentId } : {}) });
    // eslint-disable-next-line react-hooks/exhaustive-deps -- reage só ao parâmetro; `canCreate` muda junto com o acesso
  }, [novo]);

  const items = useMemo(() => list.data?.items ?? [], [list.data]);
  const searched = useMemo(() => {
    const needle = term.trim().toLocaleLowerCase("pt-BR");
    if (!needle) return items;
    return items.filter((charge) => `${charge.payer.name} ${charge.description} ${KIND_LABEL[charge.kind]}`.toLocaleLowerCase("pt-BR").includes(needle));
  }, [items, term]);
  const byTab = useMemo(() => {
    const pick = (statuses: readonly string[]) => searched.filter((charge) => statuses.includes(charge.status));
    return { ativas: pick(TAB_STATUSES.ativas), pagas: pick(TAB_STATUSES.pagas), encerradas: pick(TAB_STATUSES.encerradas), "nao-sairam": searched.filter(needsAttention) };
  }, [searched]);
  const selected = selectedId ? items.find((charge) => charge.id === selectedId) ?? null : null;

  const state = useScreenState(list, { isEmpty: (data) => (data as { items: unknown[] }).items.length === 0 && !filtered });
  const openNew = () => setCreating({ open: true });

  const updateStatus = async () => {
    setProgress({ done: 0, total: byTab.ativas.length });
    try {
      const result = await refreshAll.mutateAsync({ charges: items, onProgress: (done, total) => setProgress({ done, total }) });
      if (result.checked === 0 && result.failed === 0) toast.success("Nenhuma cobrança para atualizar.");
      else if (result.paid > 0) toast.success(`Situação atualizada: ${result.paid} ${result.paid === 1 ? "cobrança paga" : "cobranças pagas"}.`);
      else if (result.changed > 0) toast.success(`Situação atualizada: ${result.changed} ${result.changed === 1 ? "cobrança mudou" : "cobranças mudaram"}.`);
      else toast.success("Situação atualizada. Nada mudou.");
      if (result.failed > 0) toast.warning(`${result.failed} ${result.failed === 1 ? "cobrança não respondeu" : "cobranças não responderam"}. Tente de novo em instantes.`);
    } catch (error) {
      toast.error(financeErrorInfo(error).message);
    } finally {
      setProgress(null);
    }
  };

  const actions = (
    <>
      {byTab.ativas.length > 0 ? (
        <Button type="button" variant="outline" disabled={refreshAll.isPending} onClick={() => void updateStatus()}>
          {refreshAll.isPending ? <Loader2 className="mr-2 size-4 animate-spin motion-reduce:animate-none" aria-hidden="true" /> : <RefreshCw aria-hidden="true" />}
          {progress && progress.total > 0 ? `Atualizando ${progress.done} de ${progress.total}…` : "Atualizar situação"}
        </Button>
      ) : null}
      {canCreate ? (
        <Button type="button" onClick={openNew}>
          <Plus aria-hidden="true" />
          Nova cobrança
        </Button>
      ) : null}
    </>
  );

  let content;
  if (state === "loading") content = <ScreenState kind="loading" headingLevel="h2" title="Carregando as cobranças…" />;
  else if (state === "forbidden") content = <ScreenState kind="forbidden" headingLevel="h2" description="O seu perfil não vê as cobranças. Peça acesso a quem administra a empresa." />;
  else if (state === "error" || state === "offline") content = <ScreenState kind={state} headingLevel="h2" action={{ label: "Tentar de novo", onClick: () => void list.refetch() }} />;
  else if (state === "empty") {
    content = (
      <ScreenState
        kind="empty"
        headingLevel="h2"
        title="Nenhuma cobrança ainda"
        description="Gere a primeira a partir de uma conta a receber: o cliente recebe um link para pagar por boleto com Pix, Pix ou cartão."
        action={canCreate ? { label: "Nova cobrança", onClick: openNew } : undefined}
      />
    );
  } else {
    const total = list.data?.total ?? items.length;
    const tabItems = tab === "sem-titulo" ? [] : sortFor(tab, byTab[tab]);
    content = (
      <div className="space-y-4">
        {state === "stale" ? <ScreenState kind="stale" action={{ label: "Atualizar", onClick: () => void list.refetch() }} /> : null}

        <div className="grid gap-3 sm:grid-cols-2 lg:grid-cols-4">
          <div className="relative sm:col-span-2 lg:col-span-1">
            <Search className="pointer-events-none absolute left-2.5 top-2.5 size-4 text-muted-foreground" aria-hidden="true" />
            <Input type="search" aria-label="Buscar cobrança" placeholder="Cliente ou descrição" value={term} className="pl-8" onChange={(event) => setTerm(event.target.value)} />
          </div>
          <NativeSelect aria-label="Tipo de cobrança" value={kind} onChange={(event) => setKind(event.target.value as ChargeKind | "")}>
            <option value="">Todos os tipos</option>
            {KINDS.map((item) => <option key={item} value={item}>{KIND_LABEL[item]}</option>)}
          </NativeSelect>
          <label className="flex items-center gap-2 text-sm text-muted-foreground">
            <span className="shrink-0">Criadas de</span>
            <Input type="date" value={from} max={to || undefined} onChange={(event) => setFrom(event.target.value)} />
          </label>
          <label className="flex items-center gap-2 text-sm text-muted-foreground">
            <span className="shrink-0">até</span>
            <Input type="date" value={to} min={from || undefined} onChange={(event) => setTo(event.target.value)} />
          </label>
        </div>

        {total > items.length ? (
          <p role="status" className="text-sm text-muted-foreground">
            {`Mostrando as primeiras ${items.length} de ${total} cobranças (máximo ${CHARGES_PAGE_SIZE}). Use os filtros de tipo e de período para ver as outras.`}
          </p>
        ) : null}

        <Tabs value={tab} onValueChange={(next) => setTab(next as TabId)}>
          <TabsList aria-label="Situação das cobranças">
            <TabsTrigger value="ativas">{`Ativas (${byTab.ativas.length})`}</TabsTrigger>
            <TabsTrigger value="pagas">{`Pagas (${byTab.pagas.length})`}</TabsTrigger>
            <TabsTrigger value="encerradas">{`Encerradas (${byTab.encerradas.length})`}</TabsTrigger>
            {byTab["nao-sairam"].length > 0 || tab === "nao-sairam" ? <TabsTrigger value="nao-sairam">{`Não saíram (${byTab["nao-sairam"].length})`}</TabsTrigger> : null}
            {canApprove ? <TabsTrigger value="sem-titulo">{unapplied.data ? `Pagamentos sem título (${unapplied.data.length})` : "Pagamentos sem título"}</TabsTrigger> : null}
          </TabsList>
          <TabsContent value={tab} className="mt-4">
            {tab === "sem-titulo" ? (
              <UnappliedPayments />
            ) : tabItems.length === 0 ? (
              <p className="text-sm text-muted-foreground">
                {term || filtered ? "Nenhuma cobrança com esses filtros." : tab === "ativas" ? "Nenhuma cobrança ativa agora." : tab === "pagas" ? "Nenhuma cobrança paga ainda." : tab === "nao-sairam" ? "Nada pendente: tudo saiu." : "Nenhuma cobrança encerrada."}
              </p>
            ) : (
              <ChargesList items={tabItems} label={`Cobranças: ${tab}`} onOpen={(charge) => setSelectedId(charge.id)} />
            )}
          </TabsContent>
        </Tabs>
      </div>
    );
  }

  return (
    <div className="space-y-4">
      <PageHeader title="Cobranças" description="Boletos com Pix, Pix e links de cartão enviados aos clientes, e o que já foi pago." actions={actions} />
      {content}
      <ChargeDetail
        charge={selected}
        onClose={() => setSelectedId(null)}
        onCreateAgain={(installmentId) => {
          setSelectedId(null);
          setCreating({ open: true, installmentId });
        }}
      />
      <CreateChargeDialog
        open={creating.open}
        onOpenChange={(open) => setCreating((current) => ({ ...current, open }))}
        {...(creating.installmentId ? { installmentId: creating.installmentId } : {})}
      />
    </div>
  );
}
