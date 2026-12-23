import { useMemo, useState } from "react";
import { Link } from "react-router";

import { Field } from "@/components/ds/Field";
import { ScreenState } from "@/components/ds/ScreenState";
import { useWideLayout } from "@/components/ds/useWideLayout";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { BusinessDayNotice } from "@/components/ds/BusinessDayNotice";
import { useAccess } from "@/features/access/useAccess";

import { FISCAL_MODEL_INFO } from "../../../../backend/shared/src/fiscal-document-models";

import { fiscalErrorInfo, type FiscalDocument, type FiscalListParams } from "../api";
import { EnvironmentTotalsNote } from "../EnvironmentTotalsNote";
import { FiscalEnvironmentSeal } from "../FiscalStatusBadge";
import { brl, countText, dateBr } from "../format";
import { useFiscalDocuments } from "../hooks";
import { fiscalDocumentPath, SALES_PATH } from "../paths";
import { useReformaPeriod } from "./useReformaPeriod";

const PAGE_SIZE = 50;
const NO_NOTES: readonly FiscalDocument[] = [];

/** "Série-Nº" da nota; sem número ainda, diz que aguarda (as autorizadas sempre têm). */
function numberLabel(note: FiscalDocument): string {
  if (!note.number) return "Aguardando número";
  return note.series ? `${note.series}-${note.number}` : note.number;
}

/** Valor que o servidor leu do snapshot do cálculo; `null` = nada destacado; ausente = o servidor não informou. */
function taxText(note: FiscalDocument, kind: "ibsCents" | "cbsCents"): string {
  if (note.reformTaxes === undefined) return "Não informado";
  if (note.reformTaxes === null) return "Sem destaque";
  return brl(note.reformTaxes[kind]);
}

/**
 * F4-I6 + F4-SRV-TELAS — IBS e CBS destacados por nota emitida, no período. O servidor lista as notas autorizadas com o
 * IBS e a CBS de cada uma (lidos do snapshot do cálculo gravado na emissão) e SOMA o período com os mesmos filtros; a tela
 * só mostra. Nota sem linha de IBS/CBS no cálculo aparece como "Sem destaque".
 */
export function IbsCbsByDocument() {
  const { can } = useAccess();
  const wide = useWideLayout();
  const canCreate = can("fiscal", "create");
  // FUSO-TELAS: o período padrão é do 1º do mês de hoje até hoje NO DIA DA EMPRESA; sem o fuso a consulta fica desligada.
  const { from, to, setFrom, setTo, day, ready } = useReformaPeriod();
  const [page, setPage] = useState(1);

  const params: FiscalListParams = {
    status: "autorizada",
    limit: PAGE_SIZE,
    offset: (page - 1) * PAGE_SIZE,
    ...(from ? { from } : {}),
    ...(to ? { to } : {}),
  };
  const query = useFiscalDocuments(params, { enabled: ready });
  const items = useMemo(() => query.data?.items ?? NO_NOTES, [query.data]);
  const total = query.data?.total ?? 0;
  const period = query.data?.counters.reformTaxesCents ?? null;
  const lastPage = Math.max(1, Math.ceil(total / PAGE_SIZE));

  const openLink = (note: FiscalDocument) => (
    <Link
      to={fiscalDocumentPath(note.id)}
      aria-label={`Abrir a nota ${numberLabel(note)}`}
      className="font-medium underline-offset-4 hover:underline focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
    >
      {numberLabel(note)}
    </Link>
  );

  const body = () => {
    if (!ready) {
      return day.state === "loading"
        ? <ScreenState kind="loading" title="Lendo o fuso horário da empresa…" />
        : <ScreenState kind="empty" headingLevel="h2" title="Escolha o período" description="Não consegui ler o fuso horário da empresa para sugerir o período. Preencha as duas datas acima." />;
    }
    if (query.isPending) return <ScreenState kind="loading" title="Carregando as notas do período…" />;
    if (query.isError) {
      const info = fiscalErrorInfo(query.error);
      return info.forbidden ? (
        <ScreenState kind="forbidden" headingLevel="h2" description="O seu perfil de acesso não inclui as notas fiscais. Peça acesso a quem administra a empresa." />
      ) : (
        <ScreenState kind="error" headingLevel="h2" title="Não foi possível carregar as notas do período" description={info.message} action={{ label: "Tentar de novo", onClick: () => void query.refetch() }} />
      );
    }
    if (items.length === 0) {
      return (
        <ScreenState
          kind="empty"
          headingLevel="h2"
          title="Nenhuma nota autorizada no período"
          description="Ajuste o período ou emita a primeira nota a partir de uma venda."
          {...(canCreate ? { action: { label: "Emita uma nota a partir de uma venda", to: SALES_PATH } } : {})}
        />
      );
    }
    if (!wide) {
      return (
        <ul data-testid="reforma-notes-mobile" aria-label="Notas autorizadas do período" className="space-y-3">
          {items.map((note) => (
            <li key={note.id}>
              <article aria-label={`Nota ${numberLabel(note)}`} className="space-y-2 rounded-lg border border-border p-3">
                <div className="flex items-start justify-between gap-3">
                  <div className="min-w-0 space-y-1">
                    <p className="break-words text-sm font-semibold">{openLink(note)}</p>
                    <p className="text-xs text-muted-foreground">{`${FISCAL_MODEL_INFO[note.type].label} · Emissão ${dateBr(note.factDate)}`}</p>
                  </div>
                  <p className="shrink-0 text-sm font-semibold tabular-nums">{brl(note.totals.documentCents)}</p>
                </div>
                <p className="text-sm tabular-nums">{note.reformTaxes ? `IBS ${taxText(note, "ibsCents")} · CBS ${taxText(note, "cbsCents")}` : `IBS e CBS: ${taxText(note, "ibsCents")}`}</p>
                <FiscalEnvironmentSeal environment={note.environment} />
              </article>
            </li>
          ))}
        </ul>
      );
    }
    return (
      <div className="rounded-lg border border-border">
        <table aria-label="IBS e CBS por nota emitida" className="w-full text-sm">
          <thead className="bg-muted/50 text-left text-xs uppercase tracking-wide text-muted-foreground">
            <tr>
              <th scope="col" className="px-3 py-2">Série-Nº</th>
              <th scope="col" className="px-3 py-2">Emissão</th>
              <th scope="col" className="px-3 py-2">Tipo</th>
              <th scope="col" className="px-3 py-2 text-right">Valor da nota</th>
              <th scope="col" className="px-3 py-2 text-right">IBS destacado</th>
              <th scope="col" className="px-3 py-2 text-right">CBS destacada</th>
            </tr>
          </thead>
          <tbody className="divide-y divide-border">
            {items.map((note) => (
              <tr key={note.id}>
                <td className="whitespace-nowrap px-3 py-2 align-top">
                  <div className="space-y-1">
                    {openLink(note)}
                    <FiscalEnvironmentSeal environment={note.environment} />
                  </div>
                </td>
                <td className="whitespace-nowrap px-3 py-2 align-top">{dateBr(note.factDate)}</td>
                <td className="whitespace-nowrap px-3 py-2 align-top">{FISCAL_MODEL_INFO[note.type].label}</td>
                <td className="whitespace-nowrap px-3 py-2 text-right align-top tabular-nums">{brl(note.totals.documentCents)}</td>
                <td className="whitespace-nowrap px-3 py-2 text-right align-top tabular-nums">{taxText(note, "ibsCents")}</td>
                <td className="whitespace-nowrap px-3 py-2 text-right align-top tabular-nums">{taxText(note, "cbsCents")}</td>
              </tr>
            ))}
          </tbody>
        </table>
      </div>
    );
  };

  return (
    <section aria-labelledby="reforma-notes-title" className="space-y-4">
      <div className="space-y-1">
        <h2 id="reforma-notes-title" className="text-lg font-semibold">IBS e CBS por nota emitida</h2>
        <p className="text-sm text-muted-foreground">As notas autorizadas do período, uma a uma.</p>
      </div>


      <BusinessDayNotice day={day} />
      <div className="grid gap-3 sm:grid-cols-2 lg:grid-cols-[12rem_12rem_1fr]">
        <Field label="Emissão de"><Input type="date" value={from} onChange={(event) => { setFrom(event.target.value); setPage(1); }} /></Field>
        <Field label="Emissão até"><Input type="date" value={to} onChange={(event) => { setTo(event.target.value); setPage(1); }} /></Field>
        {query.isSuccess && total > 0 ? (
          <p role="status" className="self-end pb-2 text-sm text-muted-foreground">{`${countText(total)} ${total === 1 ? "nota autorizada" : "notas autorizadas"} no período`}</p>
        ) : null}
      </div>

      {query.isSuccess && period && total > 0 ? (
        <div role="group" aria-label="IBS e CBS do período" className="space-y-3 rounded-lg border border-border p-3 sm:max-w-md">
          <EnvironmentTotalsNote environment={query.data?.counters.environment} others={query.data?.counters.otherEnvironments} />
          <dl className="grid grid-cols-2 gap-3">
            <div className="min-w-0"><dt className="text-sm text-muted-foreground">IBS destacado no período</dt><dd className="break-words font-semibold tabular-nums">{brl(period.ibsCents)}</dd></div>
            <div className="min-w-0"><dt className="text-sm text-muted-foreground">CBS destacada no período</dt><dd className="break-words font-semibold tabular-nums">{brl(period.cbsCents)}</dd></div>
          </dl>
        </div>
      ) : null}

      {body()}

      {query.isSuccess && total > PAGE_SIZE ? (
        <nav aria-label="Páginas das notas do período" className="flex items-center justify-between gap-2">
          <Button type="button" size="sm" variant="outline" disabled={page <= 1} onClick={() => setPage((current) => current - 1)}>Anterior</Button>
          <p className="text-sm text-muted-foreground">{`Página ${page} de ${lastPage}`}</p>
          <Button type="button" size="sm" variant="outline" disabled={page >= lastPage} onClick={() => setPage((current) => current + 1)}>Próxima</Button>
        </nav>
      ) : null}
    </section>
  );
}
