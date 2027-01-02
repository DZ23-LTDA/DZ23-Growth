import { useState } from "react";
import { Link } from "react-router";

import { Field } from "@/components/ds/Field";
import { ScreenState } from "@/components/ds/ScreenState";
import { useWideLayout } from "@/components/ds/useWideLayout";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { useCompanyZone } from "@/contexts/company-zone";
import { useAccess } from "@/features/access/useAccess";
import { NativeSelect } from "@/features/catalog/fields";

import { fiscalErrorInfo } from "../api";
import { dateTimeBr } from "../detail/labels";
import { brl, dateBr } from "../format";
import { fiscalDocumentPath, SALES_PATH } from "../paths";
import { useYearEndPending } from "./hooks";
import { SaleNoteMarkDialog } from "./SaleNoteMarkDialog";
import { lateReceiptStep, lockedStep, MARK_KIND_LABELS, recordedLateStep, YEAR_END_SITUATION_LABELS } from "./texts";

import type { YearEndFilter, YearEndSale, YearEndSituation } from "./api";

const PAGE_SIZE = 50;
const SITUATIONS = Object.keys(YEAR_END_SITUATION_LABELS) as YearEndSituation[];
const ORIGIN_LABELS: Record<string, string> = { pdv: "Caixa", orcamento_do_caixa: "Orçamento do caixa", contrato: "Contrato", ordem_servico: "Ordem de serviço" };

/** O que fazer em cada situação, em uma frase; com a emissão travada (depois da virada), `lockedStep` no lugar do que manda emitir. */
const NEXT_STEP: Record<YearEndSituation, string> = {
  sem_nota: "Abra a venda e emita a nota.",
  rejeitada: "Abra a venda, veja o motivo, corrija e reenvie.",
  nota_de_teste: "A nota emitida é de teste e não vale. Cancele a de teste e emita a de verdade.",
  em_processamento: "Aguarde a resposta da emissão; não emita outra.",
  sem_configuracao: "A venda é de antes de a empresa configurar as notas no DZ23. Confira com o contador se ela tem nota.",
};

/** A venda que só está no caixa não tem tela em Vendas: não há o que abrir ainda. */
const WAITING_STEP = "A venda está no caixa e ainda não chegou em Vendas. Confira o caixa.";
const NEEDS_ISSUE: readonly YearEndSituation[] = ["sem_nota", "rejeitada", "nota_de_teste"];

const missingText = (sale: YearEndSale): string => (sale.missing.length > 1 ? "Produtos e serviços" : sale.missing[0] === "servico" ? "Serviços" : "Produtos");

/**
 * R27-AVISO (R-27-33) — as vendas de antes da virada que ainda estão sem nota, com o filtro de situação e a página do servidor.
 * Tabela em tela larga; cartões em 390 px. A tela não soma nem decide nada. PEND-226: quem tem "aprovar" em Notas fiscais marca a venda
 * que não vai ter nota pelo DZ23 e desfaz; o filtro das marcadas mostra as de qualquer data (com filtro de data), quem, quando, por quê e a situação da nota.
 */
export function YearEndSalesList() {
  const { can } = useAccess();
  const wide = useWideLayout();
  const [situation, setSituation] = useState<YearEndFilter>("pendentes");
  const [page, setPage] = useState(1);
  const [since, setSince] = useState("");
  const [until, setUntil] = useState("");
  const [chosen, setChosen] = useState<YearEndSale | null>(null);
  const zone = useCompanyZone();
  const marked = situation === "marcada";
  const query = useYearEndPending({ situation, limit: PAGE_SIZE, offset: (page - 1) * PAGE_SIZE, ...(marked && since ? { since } : {}), ...(marked && until ? { until } : {}) }, { enabled: true });
  const canOpen = can("sales", "view");
  const canMark = can("fiscal", "approve");
  const data = query.data;

  const number = (sale: YearEndSale) => (canOpen && sale.inSales !== false ? (
    <Link
      to={`${SALES_PATH}?documento=${encodeURIComponent(sale.saleId)}`}
      aria-label={`Abrir a venda ${sale.number}`}
      className="inline-flex min-h-6 min-w-6 items-center font-medium text-primary underline underline-offset-4 hover:no-underline focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
    >
      {sale.number}
    </Link>
  ) : <span className="font-medium">{sale.number}</span>);
  const origin = (sale: YearEndSale) => ORIGIN_LABELS[sale.origin];
  const client = (sale: YearEndSale) => sale.partyName ?? "Cliente sem nome";
  const lateNote = (sale: YearEndSale) => (data?.phase === "travada" && sale.situation === "rejeitada" ? sale.lateReceiptNoteId : undefined);
  const step = (sale: YearEndSale) => {
    if (data && lateNote(sale)) return lateReceiptStep(data.deadline.slice(0, 4));
    if (sale.recordedLate && data && NEEDS_ISSUE.includes(sale.situation)) return recordedLateStep(sale.recordedLate, data.deadline.slice(0, 4));
    if (sale.inSales === false) return WAITING_STEP;
    return data?.phase === "travada" && NEEDS_ISSUE.includes(sale.situation) ? lockedStep(data.deadline.slice(0, 4)) : NEXT_STEP[sale.situation];
  };
  const status = (sale: YearEndSale) => (sale.mark ? (
    <div className="max-w-md space-y-1 break-words">
      <p className="font-medium">{MARK_KIND_LABELS[sale.mark.kind]}</p>
      <p className="text-xs">{`Situação da nota no DZ23: ${YEAR_END_SITUATION_LABELS[sale.situation].toLowerCase()}`}</p>
      <p className="text-xs">{sale.mark.reason}</p>
      {sale.mark.documentNumber ? <p className="text-xs">{`Número da nota: ${sale.mark.documentNumber}`}</p> : null}
      {sale.mark.accessKey ? <p className="break-all text-xs">{`Chave: ${sale.mark.accessKey}`}</p> : null}
      <p className="text-xs text-muted-foreground">{`Marcada por ${sale.mark.createdByName ?? "pessoa sem nome cadastrado"} em ${dateTimeBr(sale.mark.createdAt, zone)}`}</p>
      {markButton(sale)}
    </div>
  ) : (
    <div className="space-y-1">
      <p className="font-medium">{YEAR_END_SITUATION_LABELS[sale.situation]}</p>
      <p className="text-xs text-muted-foreground">{step(sale)}</p>
      {lateNote(sale) ? <Link to={fiscalDocumentPath(lateNote(sale)!)} aria-label={`Ver o que fazer com o cupom da venda ${sale.number}`} className="inline-flex min-h-6 items-center text-xs font-medium underline underline-offset-2">Ver o que fazer</Link> : null}
      {sale.situation === "em_processamento" ? null : markButton(sale)}
    </div>
  ));
  const markButton = (sale: YearEndSale) => (canMark ? (
    <Button type="button" size="sm" variant="outline" aria-label={sale.mark ? `Desfazer a marcação da venda ${sale.number}` : `Marcar que a venda ${sale.number} não vai ter nota aqui`} onClick={() => setChosen(sale)}>
      {sale.mark ? "Desfazer" : "Não vai ter nota aqui"}
    </Button>
  ) : null);

  const body = () => {
    if (query.isPending) return <ScreenState kind="loading" title="Carregando as vendas sem nota…" />;
    if (query.isError || !data) {
      const info = fiscalErrorInfo(query.error);
      return info.forbidden ? (
        <ScreenState kind="forbidden" headingLevel="h2" description="O seu perfil de acesso não inclui as notas fiscais. Peça acesso a quem administra a empresa." />
      ) : (
        <ScreenState kind="error" headingLevel="h2" title="Não foi possível carregar as vendas sem nota" description={info.message} action={{ label: "Tentar de novo", onClick: () => void query.refetch() }} />
      );
    }
    if (data.items.length === 0) {
      return situation === "pendentes"
        ? <ScreenState kind="empty" headingLevel="h2" title="Nenhuma venda sem nota" description={`Nenhuma venda de ${data.deadline.slice(0, 4)} que você pode ver está esperando nota.`} />
        : <ScreenState kind="empty" headingLevel="h2" title="Nenhuma venda nesta situação" description={marked && (since || until) ? "Nenhuma venda marcada nestas datas. Mude ou limpe as datas." : "Escolha outra situação para ver as demais."} />;
    }
    if (!wide) {
      return (
        <ul aria-label="Vendas sem nota" className="space-y-3">
          {data.items.map((sale) => (
            <li key={sale.saleId} className="space-y-2 rounded-lg border border-border p-3 text-sm">
              <div className="flex items-start justify-between gap-3">
                <div className="min-w-0 space-y-1">
                  <p>Venda {number(sale)}{origin(sale) ? ` · ${origin(sale)}` : ""}</p>
                  <p className="break-words text-muted-foreground">{client(sale)}</p>
                  <p className="text-xs text-muted-foreground">{`${dateBr(sale.factDate)} · Falta a nota de: ${missingText(sale)}`}</p>
                </div>
                <p className="shrink-0 font-semibold tabular-nums">{brl(sale.missingCents)}</p>
              </div>
              <div>{status(sale)}</div>
            </li>
          ))}
        </ul>
      );
    }
    return (
      <div className="rounded-lg border border-border">
        <table aria-label="Vendas sem nota" className="w-full text-sm">
          <thead className="bg-muted/50 text-left text-xs uppercase tracking-wide text-muted-foreground">
            <tr>
              {["Venda", "Data", "Cliente", "Falta a nota de", "Situação"].map((label) => <th key={label} scope="col" className="px-3 py-2">{label}</th>)}
              <th scope="col" className="px-3 py-2 text-right">Valor sem nota</th>
            </tr>
          </thead>
          <tbody className="divide-y divide-border">
            {data.items.map((sale) => (
              <tr key={sale.saleId}>
                <td className="whitespace-nowrap px-3 py-2 align-top">{number(sale)}{origin(sale) ? <span className="block text-xs text-muted-foreground">{origin(sale)}</span> : null}</td>
                <td className="whitespace-nowrap px-3 py-2 align-top">{dateBr(sale.factDate)}</td>
                <td className="max-w-[16rem] px-3 py-2 align-top"><span className="block truncate" title={client(sale)}>{client(sale)}</span></td>
                <td className="px-3 py-2 align-top">{missingText(sale)}</td>
                <td className="px-3 py-2 align-top">{status(sale)}</td>
                <td className="whitespace-nowrap px-3 py-2 text-right align-top tabular-nums">{brl(sale.missingCents)}</td>
              </tr>
            ))}
          </tbody>
        </table>
      </div>
    );
  };

  const lastPage = Math.max(1, Math.ceil((data?.total ?? 0) / PAGE_SIZE));
  return (
    <div className="space-y-4">
      <div className="flex flex-wrap items-end gap-3">
        <Field label="Situação" className="w-full sm:w-72">
          <NativeSelect value={situation} onChange={(event) => { setSituation(event.target.value as YearEndFilter); setPage(1); }}>
            <option value="pendentes">Todas que precisam de nota</option>
            {SITUATIONS.map((item) => <option key={item} value={item}>{YEAR_END_SITUATION_LABELS[item]}{data ? ` (${data.summary[item].count})` : ""}</option>)}
            <option value="marcada">{`Nota por outro sistema ou dispensada${data ? ` (${data.marked.count})` : ""}`}</option>
          </NativeSelect>
        </Field>
        {marked ? (
          <>
            <Field label="De" className="w-full sm:w-44"><Input type="date" value={since} onChange={(event) => { setSince(event.target.value); setPage(1); }} /></Field>
            <Field label="Até" className="w-full sm:w-44"><Input type="date" value={until} onChange={(event) => { setUntil(event.target.value); setPage(1); }} /></Field>
          </>
        ) : null}
      </div>
      {body()}
      {query.isSuccess && lastPage > 1 ? (
        <nav aria-label="Páginas" className="flex items-center justify-between gap-2">
          <Button type="button" size="sm" variant="outline" disabled={page <= 1} onClick={() => setPage((current) => current - 1)}>Anterior</Button>
          <p className="text-sm text-muted-foreground">{`Página ${page} de ${lastPage}`}</p>
          <Button type="button" size="sm" variant="outline" disabled={page >= lastPage} onClick={() => setPage((current) => current + 1)}>Próxima</Button>
        </nav>
      ) : null}
      {chosen ? <SaleNoteMarkDialog sale={chosen} onClose={() => setChosen(null)} /> : null}
    </div>
  );
}