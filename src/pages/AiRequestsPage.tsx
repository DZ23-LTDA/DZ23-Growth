import { useId, useState } from "react";
import { Link, useSearchParams } from "react-router";

import { DataTable, type DataTableColumn } from "@/components/ds/DataTable";
import { Field } from "@/components/ds/Field";
import { PageHeader } from "@/components/ds/PageHeader";
import { ScreenState } from "@/components/ds/ScreenState";
import { SidePanel } from "@/components/ds/SidePanel";
import { personLabel } from "@/components/inbox/inbox-labels";
import { Button } from "@/components/ui/button";
import { useCompanyZone } from "@/contexts/company-zone";
import { NativeSelect } from "@/features/catalog/fields";
import { SITUATION_LABELS, finishedAfterAnswer, isRefused, releaseTime, type AiRequest, type AiRequestView } from "@/features/connection-actions/api";
import { useAiRequest, useAiRequestPages } from "@/features/connection-actions/hooks";
import { ResolveDialog } from "@/features/connection-actions/ResolveDialog";
import { formatCents } from "@/features/parties/format";
import { usePageTitle } from "@/hooks/usePageTitle";
import { formatInstant, type InstantZone } from "@/lib/instante";
import { useAuthStore } from "@/stores/authStore";

const PAGE = 20;

const money = (cents: number | null): string => (cents === null ? "Sem valor" : formatCents(cents));

/** Dia e hora no relógio da empresa, o mesmo do resto do sistema. */
function When({ at }: { at: string | null }) {
  return <>{formatInstant(at, useCompanyZone(), "curto")}</>;
}

const BASE_COLUMNS: DataTableColumn<AiRequest>[] = [
  { id: "acao", header: "O que a IA tentou", cell: (row) => <span className="block min-w-0"><span className="block font-medium">{row.titulo}</span><span className="block break-words text-muted-foreground">{row.resumo}</span></span> },
  { id: "valor", header: "Valor", cell: (row) => <span className="tabular-nums">{money(row.valorCents)}</span> },
  { id: "quando", header: "Quando", cell: (row) => <When at={row.quando} /> },
  { id: "conexao", header: "Conexão", cell: (row) => <span className="break-words">{row.conexao}</span> },
];

function Answer({ request, userId }: { request: AiRequest; userId: string | undefined }) {
  if (!request.conferencia) return null;
  const { quando, quem, aconteceu } = request.conferencia;
  return <>{aconteceu ? "Aconteceu" : "Não aconteceu"} · {personLabel(quem, { currentUserId: userId })}, em <When at={quando} />{finishedAfterAnswer(request) ? ". Atenção: a ação terminou depois desta resposta" : ""}</>;
}

/** O que a pessoa pode responder agora, e por quê. */
function howToAnswer({ naoAconteceuApos, efeitoGravadoEm }: AiRequest, zone: InstantZone): string {
  if (efeitoGravadoEm) return `A ação terminou: o DZ23 gravou às ${formatInstant(efeitoGravadoEm, zone, "hora")}. Confira o que foi gravado e responda "Aconteceu". Se não era para ter feito, desfaça pela tela.`;
  if (naoAconteceuApos) return `A ação ainda pode terminar. "Não aconteceu" libera às ${releaseTime(naoAconteceuApos, zone)}. Se você já viu que aconteceu, pode responder agora.`;
  return "Já conferiu? Diga o que houve.";
}

/** O que conferir antes de responder. Só o que dá para dizer do pedido: a pessoa é quem olha. */
function WhatToCheck({ check }: { check: NonNullable<AiRequest["conferir"]> }) {
  return (
    <section aria-label="O que conferir" className="space-y-2 rounded-md border border-border bg-muted p-3">
      <h3 className="font-medium text-foreground">O que conferir antes de responder</h3>
      <ul className="list-disc space-y-1 pl-5 text-foreground">
        {check.deFora ? <li>Fora do DZ23, veja se saiu ou chegou: {check.deFora}.</li> : null}
        {check.tela ? <li>No DZ23, veja se o registro mudou: <Link to={check.tela} className="font-medium text-primary underline">abrir a tela</Link>.</li> : null}
        <li>Se não der para ter certeza, não responda ainda: pedir de novo pode fazer duas vezes.</li>
      </ul>
    </section>
  );
}

function Detail({ request, userId, onAnswer }: { request: AiRequest; userId: string | undefined; onAnswer: (happened: boolean) => void }) {
  const waitId = useId();
  const zone = useCompanyZone();
  const doubtful = request.situacao === "incerto" && request.conferir !== null;
  return (
    <div className="space-y-4 text-sm">
      <p className="break-words text-foreground">{request.resumo}</p>
      <dl className="grid gap-3 sm:grid-cols-2">
        <div><dt className="text-muted-foreground">Valor</dt><dd className="tabular-nums text-foreground">{money(request.valorCents)}</dd></div>
        <div><dt className="text-muted-foreground">Situação</dt><dd className="text-foreground">{SITUATION_LABELS[request.situacao]}</dd></div>
        <div><dt className="text-muted-foreground">Quando</dt><dd className="text-foreground"><When at={request.quando} /></dd></div>
        <div className="min-w-0"><dt className="text-muted-foreground">Conexão que pediu</dt><dd className="break-words text-foreground">{request.conexao}</dd></div>
        {request.destinatarios.length > 0 ? <div className="min-w-0 sm:col-span-2"><dt className="text-muted-foreground">Para quem</dt><dd className="break-words text-foreground">{request.destinatarios.join(", ")}</dd></div> : null}
        {request.efeitos.length > 0 ? <div className="sm:col-span-2"><dt className="text-muted-foreground">O que a ação faz</dt><dd><ul className="list-disc pl-5 text-foreground">{request.efeitos.map((effect) => <li key={effect} className="break-words">{effect}</li>)}</ul></dd></div> : null}
      </dl>
      <p className="break-words text-foreground">{request.mensagem}</p>
      {request.conferencia ? <p className="text-foreground"><Answer request={request} userId={userId} /></p> : null}
      {request.conferir && doubtful ? (
        <>
          <WhatToCheck check={request.conferir} />
          {/* O texto muda sozinho quando libera: quem usa leitor de tela precisa ouvir. */}
          <p id={waitId} role="status" className="text-foreground">{howToAnswer(request, zone)}</p>
          <div className="flex flex-wrap gap-2">
            <Button type="button" className="min-h-11" onClick={() => onAnswer(true)}>Aconteceu</Button>
            <Button type="button" variant="outline" className="min-h-11" disabled={request.naoAconteceuApos !== null || request.efeitoGravadoEm !== null} aria-describedby={waitId} onClick={() => onAnswer(false)}>Não aconteceu</Button>
          </div>
        </>
      ) : null}
    </div>
  );
}

/**
 * F7-FIX-K4F: os pedidos de IA que ficaram sem resultado. Quem pediu, ou quem faz a mesma ação no DZ23, confere por fora e diz se aconteceu; até lá, um pedido
 * igual espera. Sem permissão própria na rota: o servidor só devolve o que a pessoa pode ver. Chega-se pelo sino e por Desenvolvedores; não há item de menu.
 */
export function AiRequestsPage() {
  usePageTitle("Pedidos de IA para conferir");
  const viewId = useId();
  const userId = useAuthStore((state) => state.user?.id);
  const [params, setParams] = useSearchParams();
  const view: AiRequestView = params.get("ver") === "historico" ? "historico" : "duvida";
  const selected = params.get("pedido");
  const [answering, setAnswering] = useState<boolean | null>(null);
  const list = useAiRequestPages(view, PAGE);
  const one = useAiRequest(selected);

  const change = (name: string, value: string | null) => setParams((current) => {
    const next = new URLSearchParams(current);
    if (value === null) next.delete(name); else next.set(name, value);
    return next;
  }, { replace: true });
  const openRequest = (id: string | null) => { setAnswering(null); change("pedido", id); };

  const items = list.data ?? [];
  const columns = view === "duvida" ? BASE_COLUMNS : [...BASE_COLUMNS, { id: "resposta", header: "Resposta", cell: (row: AiRequest) => <Answer request={row} userId={userId} /> }];

  let content;
  if (list.isError && isRefused(list.error)) {
    content = <ScreenState kind="forbidden" title="Sem permissão para ver estes pedidos" description="Peça acesso a quem administra a empresa." action={{ label: "Voltar ao Início", to: "/dashboard" }} />;
  } else if (list.isError && !list.data) {
    content = <ScreenState kind="error" headingLevel="h2" title="Não foi possível carregar os pedidos" description="Confira a internet e tente de novo." action={{ label: "Tentar de novo", onClick: () => void list.refetch() }} />;
  } else {
    content = (
      <div className="space-y-3">
        <DataTable
          label={view === "duvida" ? "Pedidos para conferir" : "Pedidos já conferidos"}
          columns={columns}
          rows={items}
          getRowId={(row) => row.pedido}
          state={list.isPending ? "loading" : "ready"}
          emptyState={view === "duvida"
            ? <ScreenState kind="empty" headingLevel="h2" title="Nada para conferir" description="Quando uma ação pedida por uma IA ficar sem resultado, ela aparece aqui para você dizer se aconteceu." />
            : <ScreenState kind="empty" headingLevel="h2" title="Nenhum pedido conferido" description="Aqui ficam os pedidos que alguém da empresa conferiu nos últimos 90 dias." />}
          onRowClick={(row) => openRequest(row.pedido)}
        />
        {list.isFetchNextPageError ? <p role="alert" className="text-sm text-foreground">Não foi possível carregar mais pedidos. Tente de novo.</p> : null}
        {list.hasNextPage ? <Button type="button" variant="outline" className="min-h-11" disabled={list.isFetching} onClick={() => void list.fetchNextPage()}>{list.isFetchingNextPage ? "Carregando…" : "Mostrar mais"}</Button> : null}
      </div>
    );
  }

  let panel;
  if (one.data) panel = <Detail request={one.data} userId={userId} onAnswer={setAnswering} />;
  else if (one.isError) {
    panel = isRefused(one.error)
      ? <ScreenState kind="forbidden" headingLevel="h2" title="Este pedido não está disponível para você" description="Ele não existe, é de outra empresa, ou o seu perfil não faz esta ação." action={{ label: "Ver a lista", onClick: () => openRequest(null) }} />
      : <ScreenState kind="error" headingLevel="h2" title="Não foi possível abrir o pedido" description="Confira a internet e tente de novo." action={{ label: "Tentar de novo", onClick: () => void one.refetch() }} />;
  } else panel = <p role="status" className="text-sm text-muted-foreground">Abrindo o pedido…</p>;

  return (
    <div className="mx-auto w-full max-w-6xl space-y-4">
      <PageHeader title="Pedidos de IA para conferir" description="Ações pedidas por uma IA que ficaram sem resultado. Confira se aconteceu e responda: até lá, um pedido igual espera." />
      <div className="max-w-xs">
        <Field label="Mostrar" id={viewId}>
          <NativeSelect value={view} onChange={(event) => change("ver", event.target.value === "historico" ? "historico" : null)}>
            <option value="duvida">Para conferir</option>
            <option value="historico">Já conferidos</option>
          </NativeSelect>
        </Field>
      </div>
      <div aria-live="polite" className="sr-only">{list.data ? `${items.length} ${items.length === 1 ? "pedido" : "pedidos"} na lista` : ""}</div>
      {content}
      <SidePanel open={selected !== null} onOpenChange={(next) => { if (!next) openRequest(null); }} title={one.data?.titulo ?? "Pedido de IA"}>
        {selected ? panel : null}
      </SidePanel>
      {answering !== null && one.data ? <ResolveDialog request={one.data} happened={answering} onClose={() => setAnswering(null)} /> : null}
    </div>
  );
}
