import { Field } from "@/components/ds/Field";
import { ScreenState } from "@/components/ds/ScreenState";
import { useWideLayout } from "@/components/ds/useWideLayout";
import { BusinessDayNotice } from "@/components/ds/BusinessDayNotice";
import { Input } from "@/components/ui/input";
import { useAccess } from "@/features/access/useAccess";

import { fiscalErrorInfo } from "../api";
import { EnvironmentTotalsNote } from "../EnvironmentTotalsNote";
import { brl, countText } from "../format";
import { FISCAL_PATH } from "../paths";
import type { SupplierTotal, SupplierTotalsParams } from "./api";
import { cnpjText } from "./format";
import { useSupplierTotals } from "./hooks";
import { useReformaPeriod } from "./useReformaPeriod";

const supplierName = (item: SupplierTotal): string => item.issuerName?.trim() || "Fornecedor sem nome";
const notesText = (count: number) => `${countText(count)} ${count === 1 ? "nota" : "notas"}`;

/**
 * F4-I6 — crédito de IBS e CBS por fornecedor no período, a partir das notas recebidas autorizadas COM XML guardado. O
 * servidor lê o IBS e a CBS destacados no XML e SOMA por fornecedor; a tela só mostra. É informativo: a norma do crédito
 * ainda não está nas fontes oficiais carregadas, então nada daqui entra na apuração. Nota com XML ainda não lida aparece
 * contada à parte (o valor dela não está na soma).
 */
export function SupplierCredit() {
  const { can } = useAccess();
  const wide = useWideLayout();
  const allowed = can("fiscal_received", "view");
  // FUSO-TELAS: período do 1º do mês de hoje até hoje NO DIA DA EMPRESA; sem o fuso a consulta fica desligada.
  const { from, to, setFrom, setTo, day, ready } = useReformaPeriod();

  const params: SupplierTotalsParams = { ...(from ? { from } : {}), ...(to ? { to } : {}) };
  const query = useSupplierTotals(params, allowed && ready);
  const items = query.data?.items ?? [];
  const totals = query.data?.totals;

  const header = (
    <div className="space-y-1">
      <div className="flex flex-wrap items-center gap-2">
        <h2 id="reforma-credit-title" className="text-lg font-semibold">Crédito de IBS e CBS por fornecedor</h2>
        <span className="inline-flex items-center rounded-full bg-info/10 px-2 py-0.5 text-xs font-medium text-info">Informativo</span>
      </div>
      <p className="text-sm text-muted-foreground">O IBS e a CBS destacados nas notas recebidas com XML guardado, somados por fornecedor no período.</p>
    </div>
  );

  if (!allowed) {
    return (
      <section aria-labelledby="reforma-credit-title" className="space-y-4">
        {header}
        <ScreenState
          kind="forbidden"
          headingLevel="h2"
          title="Sem permissão para ver as notas recebidas"
          description="O seu perfil de acesso não inclui as notas recebidas. Peça acesso a quem administra a empresa."
        />
      </section>
    );
  }

  const body = () => {
    if (!ready) {
      return day.state === "loading"
        ? <ScreenState kind="loading" title="Lendo o fuso horário da empresa…" />
        : <ScreenState kind="empty" headingLevel="h2" title="Escolha o período" description="Não consegui ler o fuso horário da empresa para sugerir o período. Preencha as duas datas acima." />;
    }
    if (query.isPending) return <ScreenState kind="loading" title="Somando o IBS e a CBS das notas recebidas…" />;
    if (query.isError) {
      const info = fiscalErrorInfo(query.error);
      return info.forbidden ? (
        <ScreenState kind="forbidden" headingLevel="h2" title="Sem permissão para ver as notas recebidas" description="O seu perfil de acesso não inclui as notas recebidas. Peça acesso a quem administra a empresa." />
      ) : (
        <ScreenState kind="error" headingLevel="h2" title="Não foi possível somar as notas recebidas" description={info.message} action={{ label: "Tentar de novo", onClick: () => void query.refetch() }} />
      );
    }
    if (items.length === 0) {
      return (
        <ScreenState
          kind="empty"
          headingLevel="h2"
          title="Nenhuma nota recebida com XML no período"
          description="Quando uma nota recebida autorizada tiver o XML guardado, ela entra aqui. Ajuste o período ou abra as notas recebidas."
          action={{ label: "Abrir as notas recebidas", to: FISCAL_PATH }}
        />
      );
    }
    if (!wide) {
      return (
        <ul data-testid="reforma-suppliers-mobile" aria-label="Fornecedores do período" className="space-y-3">
          {items.map((item) => (
            <li key={item.issuerCnpj}>
              <article aria-label={`Fornecedor ${supplierName(item)}`} className="space-y-2 rounded-lg border border-border p-3">
                <div className="min-w-0 space-y-1">
                  <p className="break-words text-sm font-semibold">{supplierName(item)}</p>
                  <p className="text-xs text-muted-foreground">{`${cnpjText(item.issuerCnpj)} · ${notesText(item.documents)} · ${brl(item.totalCents)}`}</p>
                </div>
                <p className="text-sm tabular-nums">{`IBS ${brl(item.ibsCents)} · CBS ${brl(item.cbsCents)}`}</p>
                {item.unreadDocuments > 0 ? <p className="text-xs text-muted-foreground">{`${notesText(item.unreadDocuments)} com XML ainda não lido`}</p> : null}
              </article>
            </li>
          ))}
        </ul>
      );
    }
    return (
      <div className="rounded-lg border border-border">
        <table aria-label="IBS e CBS por fornecedor" className="w-full text-sm">
          <thead className="bg-muted/50 text-left text-xs uppercase tracking-wide text-muted-foreground">
            <tr>
              <th scope="col" className="px-3 py-2">Fornecedor</th>
              <th scope="col" className="px-3 py-2 text-right">Notas</th>
              <th scope="col" className="px-3 py-2 text-right">Valor das notas</th>
              <th scope="col" className="px-3 py-2 text-right">IBS</th>
              <th scope="col" className="px-3 py-2 text-right">CBS</th>
            </tr>
          </thead>
          <tbody className="divide-y divide-border">
            {items.map((item) => (
              <tr key={item.issuerCnpj}>
                <td className="max-w-[20rem] px-3 py-2 align-top">
                  <span className="block truncate font-medium" title={supplierName(item)}>{supplierName(item)}</span>
                  <span className="block text-xs text-muted-foreground">{cnpjText(item.issuerCnpj)}</span>
                  {item.unreadDocuments > 0 ? <span className="block text-xs text-muted-foreground">{`${notesText(item.unreadDocuments)} com XML ainda não lido`}</span> : null}
                </td>
                <td className="whitespace-nowrap px-3 py-2 text-right align-top tabular-nums">{countText(item.documents)}</td>
                <td className="whitespace-nowrap px-3 py-2 text-right align-top tabular-nums">{brl(item.totalCents)}</td>
                <td className="whitespace-nowrap px-3 py-2 text-right align-top tabular-nums">{brl(item.ibsCents)}</td>
                <td className="whitespace-nowrap px-3 py-2 text-right align-top tabular-nums">{brl(item.cbsCents)}</td>
              </tr>
            ))}
          </tbody>
        </table>
      </div>
    );
  };

  return (
    <section aria-labelledby="reforma-credit-title" className="space-y-4">
      {header}

      <section role="note" aria-label="O crédito de IBS e CBS é informativo" className="rounded-lg border border-info/40 bg-info/5 p-3 text-sm">
        Este quadro é informativo: a norma do crédito de IBS e CBS ainda não está entre as fontes oficiais carregadas no DZ23. Nada daqui entra na
        apuração nem vira crédito a abater. Só entram notas autorizadas com o XML guardado. Nas notas emitidas antes do início da cobrança de IBS e CBS, os dois são
        só destaque de teste: aparecem na soma, mas o fornecedor não cobrou por eles.
      </section>

      <BusinessDayNotice day={day} />
      <div className="grid gap-3 sm:grid-cols-2 lg:grid-cols-[12rem_12rem_1fr]">
        <Field label="Emissão de"><Input type="date" value={from} onChange={(event) => setFrom(event.target.value)} /></Field>
        <Field label="Emissão até"><Input type="date" value={to} onChange={(event) => setTo(event.target.value)} /></Field>
      </div>

      {query.isSuccess && totals && totals.documents > 0 ? (
        <div role="group" aria-label="Total do período" className="space-y-3 rounded-lg border border-border p-3">
          <EnvironmentTotalsNote environment={query.data?.environment} others={query.data?.otherEnvironments} />
          <dl className="grid grid-cols-2 gap-3 sm:grid-cols-4">
            <div className="min-w-0"><dt className="text-sm text-muted-foreground">Notas com XML</dt><dd className="font-semibold tabular-nums">{countText(totals.documents)}</dd></div>
            <div className="min-w-0"><dt className="text-sm text-muted-foreground">Valor das notas</dt><dd className="break-words font-semibold tabular-nums">{brl(totals.totalCents)}</dd></div>
            <div className="min-w-0"><dt className="text-sm text-muted-foreground">IBS destacado</dt><dd className="break-words font-semibold tabular-nums">{brl(totals.ibsCents)}</dd></div>
            <div className="min-w-0"><dt className="text-sm text-muted-foreground">CBS destacada</dt><dd className="break-words font-semibold tabular-nums">{brl(totals.cbsCents)}</dd></div>
          </dl>
        </div>
      ) : null}

      {body()}

      {query.isSuccess && totals && totals.unreadDocuments > 0 ? (
        <p className="text-sm text-muted-foreground">
          {`${notesText(totals.unreadDocuments)} com XML ainda não ${totals.unreadDocuments === 1 ? "foi lida" : "foram lidas"} para o IBS/CBS: o valor delas não está na soma.`}
        </p>
      ) : null}
    </section>
  );
}
