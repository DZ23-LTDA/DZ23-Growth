import { useQuery } from "@tanstack/react-query";
import { Download } from "lucide-react";
import { useEffect, useId, useMemo, useState, type ReactNode } from "react";
import { toast } from "sonner";

import { BusinessDayNotice } from "@/components/ds/BusinessDayNotice";
import { ScreenState } from "@/components/ds/ScreenState";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { RestrictedNote } from "@/features/access/Restricted";
import { useAccess } from "@/features/access/useAccess";
import { runLibraryReport, type ReportRow } from "@/features/reports/api";
import { formatDateBR } from "@/features/reports/format";
import { addDaysIso } from "@/features/sales/sales-form.schema";
import { useBusinessDay } from "@/hooks/useBusinessDay";
import { ApiError } from "@/lib/http/ApiError";
import { cn } from "@/lib/utils";

import { METHOD_LABEL, formatCents, formatQty, plural } from "./format";
import { usePosCompanyId, useTerminals } from "./hooks";
import { posKeys } from "./keys";
import {
  downloadPosSalesReportCsv,
  getPosSalesReport,
  posSalesReportFilename,
  type PosSalesReport,
  type PosSalesReportParams,
} from "./reports-api";

const INT = new Intl.NumberFormat("pt-BR", { maximumFractionDigits: 0 });
const SELECT_CLASS = "flex h-11 w-full rounded-md border border-input bg-background px-3 text-sm text-foreground focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring";

/** Hora do cálculo no relógio da EMPRESA (FUSO-TELAS, J2); sem o fuso lido a hora não é mostrada. */
function calculatedAtText(iso: string, timeZone: string | null): string {
  if (timeZone === null) return "";
  return ` · calculado pelo servidor às ${new Intl.DateTimeFormat("pt-BR", { timeZone, day: "2-digit", month: "2-digit", hour: "2-digit", minute: "2-digit" }).format(new Date(iso))}`;
}

function validatePeriod(from: string, to: string): { from?: string; to?: string } {
  const errors: { from?: string; to?: string } = {};
  if (!/^\d{4}-\d{2}-\d{2}$/u.test(from)) errors.from = "Informe a data inicial.";
  if (!/^\d{4}-\d{2}-\d{2}$/u.test(to)) errors.to = "Informe a data final.";
  if (!errors.from && !errors.to && from > to) errors.from = "A data inicial vem depois da final.";
  return errors;
}

function Metric({ label, children }: { label: string; children: ReactNode }) {
  const id = useId();
  return (
    <div role="group" aria-labelledby={id} className="min-w-0 rounded-lg border bg-muted/30 p-3">
      <p id={id} className="text-xs font-medium text-muted-foreground">{label}</p>
      <div className="mt-1 text-lg font-semibold tabular-nums text-foreground">{children}</div>
    </div>
  );
}

function Table({ caption, head, children }: { caption: string; head: string[]; children: ReactNode }) {
  return (
    <div className="overflow-x-auto">
      <table className="w-full min-w-[18rem] text-sm">
        <caption className="mb-2 text-left text-sm font-semibold text-foreground">{caption}</caption>
        <thead>
          <tr className="border-b text-left text-xs text-muted-foreground">
            {head.map((title, index) => (
              <th key={title} scope="col" className={cn("py-2 pr-2 font-medium", index > 0 && "text-right")}>{title}</th>
            ))}
          </tr>
        </thead>
        <tbody>{children}</tbody>
      </table>
    </div>
  );
}

function Row({ label, cells }: { label: string; cells: string[] }) {
  return (
    <tr className="border-b last:border-0">
      <th scope="row" className="break-words py-2 pr-2 text-left font-normal">{label}</th>
      {cells.map((cell, index) => <td key={index} className="py-2 pr-2 text-right tabular-nums">{cell}</td>)}
    </tr>
  );
}

function ReportBody({ report }: { report: PosSalesReport }) {
  const { timeZone } = useBusinessDay();
  const { totals } = report;
  return (
    <div className="space-y-4">
      {report.ownOnly ? <p className="text-sm text-muted-foreground">Só as suas vendas (dos turnos que você abriu).</p> : null}
      <div className="grid grid-cols-2 gap-3 lg:grid-cols-4">
        <Metric label="Vendas válidas">
          <span className="block">{INT.format(totals.salesCount)}</span>
          <span className="block text-sm font-normal">{formatCents(totals.totalCents)}</span>
        </Metric>
        <Metric label="Descontos concedidos">{formatCents(totals.discountCents)}</Metric>
        <Metric label="Cancelamentos">
          <span className="block">{INT.format(totals.canceledCount)}</span>
          <span className="block text-sm font-normal">{formatCents(totals.canceledTotalCents)}</span>
        </Metric>
        <Metric label="Ticket médio">{formatCents(totals.averageTicketCents)}</Metric>
      </div>

      {totals.salesCount === 0 && totals.canceledCount === 0 ? (
        <div className="rounded-lg border border-dashed p-4 text-sm">
          <p className="font-medium text-foreground">Nenhuma venda do caixa neste período</p>
          <p className="mt-1 text-muted-foreground">Mude o período ou os filtros. Só entram vendas do caixa feitas nos dias escolhidos.</p>
        </div>
      ) : (
        <div className="grid gap-4 lg:grid-cols-2">
          {report.byPayment.length > 0 ? (
            <Table caption="Por forma de pagamento" head={["Forma", "Vendas", "Valor"]}>
              {report.byPayment.map((row) => (
                <Row key={row.method} label={METHOD_LABEL[row.method]} cells={[INT.format(row.salesCount), formatCents(row.amountCents)]} />
              ))}
            </Table>
          ) : null}
          {report.bySeller.length > 0 ? (
            <Table caption="Por vendedor" head={["Vendedor", "Vendas", "Total", "Descontos"]}>
              {report.bySeller.map((row) => (
                <Row key={row.sellerId ?? "sem-vendedor"} label={row.sellerName}
                  cells={[INT.format(row.salesCount), formatCents(row.totalCents), formatCents(row.discountCents)]} />
              ))}
            </Table>
          ) : null}
          {report.byProduct.items.length > 0 ? (
            <div className="space-y-1 lg:col-span-2">
              <Table caption="Por produto" head={["Produto", "Quantidade", "Total"]}>
                {report.byProduct.items.map((row) => (
                  <Row key={row.productId} label={row.name} cells={[formatQty(row.qtyMilli), formatCents(row.totalCents)]} />
                ))}
              </Table>
              {report.byProduct.count > report.byProduct.items.length ? (
                <p className="text-xs text-muted-foreground">
                  Mostrando os {INT.format(report.byProduct.items.length)} mais vendidos de {plural(report.byProduct.count, "produto", "produtos")}. O CSV traz todas as vendas.
                </p>
              ) : null}
            </div>
          ) : null}
        </div>
      )}
      <p className="text-xs text-muted-foreground">
        Período {report.from.split("-").reverse().join("/")} a {report.to.split("-").reverse().join("/")}{calculatedAtText(report.generatedAt, timeZone)}
      </p>
    </div>
  );
}

/** Quantas vendas a tela mostra (as mais novas), como na página antiga; todas saem no CSV. */
const SALES_SHOWN = 8;
const cellText = (value: unknown): string => (typeof value === "string" && value !== "" ? value : "—");
const cellInteger = (value: unknown): string => (typeof value === "number" ? INT.format(value) : "—");
const cellMoney = (value: unknown): string => (typeof value === "number" ? formatCents(value) : "—");

/**
 * FIX-L1 (R-F6-33) — vendas uma a uma, com os ITENS de cada uma: a coluna que a página de Relatórios antiga tinha. Lê o relatório
 * `vendas_do_caixa` da biblioteca (o mesmo período e os mesmos filtros da tela); a contagem é do servidor. Falha aqui não derruba o
 * resto do painel. Relatório fora da biblioteca (404) → a seção não aparece.
 */
function SalesOneByOne({ params }: { params: PosSalesReportParams }) {
  const companyId = usePosCompanyId();
  const { can } = useAccess();
  const canReports = can("reports");
  const sales = useQuery({
    enabled: canReports,
    queryKey: [...posKeys.salesReport(companyId, params), "uma-a-uma"],
    queryFn: () => runLibraryReport("vendas_do_caixa", {
      preset: "personalizado", from: params.from, to: params.to, comparison: "nenhuma", page: 1, pageSize: SALES_SHOWN,
      filters: { terminalId: params.terminalId ?? "", vendedorId: params.sellerId ?? "", turnoId: params.shiftId ?? "" },
    }),
    retry: false,
    placeholderData: (previous) => previous,
  });
  if (!canReports) return <RestrictedNote what="você não vê os relatórios, então as vendas uma a uma não aparecem" />;
  if (sales.isError && !sales.data) {
    if (sales.error instanceof ApiError && sales.error.httpStatus === 404) return null;
    return (
      <div className="flex flex-col gap-2 rounded-lg border border-dashed p-3 text-sm sm:flex-row sm:items-center sm:justify-between">
        <p className="text-muted-foreground">Não foi possível carregar as vendas uma a uma.</p>
        <Button type="button" variant="outline" className="h-11" aria-label="Carregar as vendas de novo" onClick={() => void sales.refetch()}>Tentar de novo</Button>
      </div>
    );
  }
  if (!sales.data || sales.data.rows.length === 0) return null;
  const { rows, page } = sales.data;
  return (
    <div className="space-y-1">
      <Table caption="Vendas, uma a uma" head={["Data", "Itens", "Total", "Vendedor"]}>
        {rows.map((row: ReportRow, index) => (
          <Row key={typeof row.id === "string" ? row.id : index} label={typeof row.data === "string" ? formatDateBR(row.data) : "—"}
            cells={[cellInteger(row.itens), cellMoney(row.totalCents), cellText(row.vendedor)]} />
        ))}
      </Table>
      {page !== null && page.total > rows.length ? (
        <p className="text-xs text-muted-foreground">Mostrando {INT.format(rows.length)} de {INT.format(page.total)} vendas, das mais novas para as mais antigas. O CSV traz todas.</p>
      ) : null}
    </div>
  );
}

/** Link na página durante o clique (alguns navegadores ignoram link solto) e endereço liberado só depois do download começar. */
function triggerDownload(blob: Blob, filename: string) {
  const url = URL.createObjectURL(blob);
  const anchor = document.createElement("a");
  anchor.href = url;
  anchor.download = filename;
  document.body.appendChild(anchor);
  anchor.click();
  anchor.remove();
  window.setTimeout(() => URL.revokeObjectURL(url), 1000);
}

/** Mensagem do erro de leitura: a do servidor (400/404/422), a de rede só sem conexão, e uma neutra para o resto (5xx, formato). */
function loadErrorMessage(error: unknown): string {
  if (error instanceof ApiError && error.httpStatus !== undefined && [400, 404, 422].includes(error.httpStatus) && error.message) return error.message;
  if (error instanceof ApiError && error.code === "network") return "Confira a internet e tente de novo.";
  return "Não foi possível carregar o relatório agora. Tente de novo em instantes.";
}

/**
 * F5-R1 — "Relatório de vendas do caixa" (aba Avançado), lido de `/api/pos/v2/reports/sales`: totais das vendas válidas,
 * descontos, cancelamentos, ticket médio, por forma de pagamento, por vendedor e por produto, com filtros de período, terminal,
 * vendedor e turno aberto, e o CSV venda a venda do servidor. Substitui a antiga aba "Relatórios" (somava no navegador). Aqui nada
 * é somado: a tela só formata o que o servidor devolveu.
 */
export function PosSalesReportPanel({ currentShiftId = null, initialPeriod }: { currentShiftId?: string | null; initialPeriod?: { from: string; to: string } }) {
  const headingId = useId();
  const fromId = useId();
  const toId = useId();
  const terminalId = useId();
  const sellerId = useId();
  const shiftId = useId();
  const companyId = usePosCompanyId();
  // FUSO-TELAS (J2): sem escolha da pessoa, são os últimos 30 dias até hoje NO DIA DA EMPRESA (segue a virada do dia).
  const day = useBusinessDay();
  const [fromChosen, setFromChosen] = useState<string | null>(initialPeriod?.from ?? null);
  const [toChosen, setToChosen] = useState<string | null>(initialPeriod?.to ?? null);
  const from = fromChosen ?? (day.today === "" ? "" : addDaysIso(day.today, -29));
  const to = toChosen ?? day.today;
  const waitingDay = (fromChosen === null || toChosen === null) && day.state === "loading";
  const [terminal, setTerminal] = useState("");
  const [seller, setSeller] = useState("");
  const [onlyShift, setOnlyShift] = useState(false);
  const [sellers, setSellers] = useState<Array<{ id: string; name: string }>>([]);
  const [downloading, setDownloading] = useState(false);
  const terminals = useTerminals();

  const errors = waitingDay ? {} : validatePeriod(from, to);
  const valid = !waitingDay && !errors.from && !errors.to;
  const params = useMemo<PosSalesReportParams>(() => ({
    from, to,
    ...(terminal ? { terminalId: terminal } : {}),
    ...(seller ? { sellerId: seller } : {}),
    ...(onlyShift && currentShiftId ? { shiftId: currentShiftId } : {}),
  }), [from, to, terminal, seller, onlyShift, currentShiftId]);

  const query = useQuery({
    queryKey: posKeys.salesReport(companyId, params),
    queryFn: () => getPosSalesReport(params),
    enabled: valid,
    retry: false,
    placeholderData: (previous) => previous,
  });

  // Vendedores para o filtro: os que o servidor já devolveu (a escolha de um não some com os outros).
  const listed = query.data?.bySeller;
  useEffect(() => {
    if (!listed) return;
    setSellers((current) => {
      const known = new Map(current.map((entry) => [entry.id, entry.name]));
      for (const row of listed) if (row.sellerId) known.set(row.sellerId, row.sellerName);
      return [...known].map(([id, name]) => ({ id, name })).sort((a, b) => a.name.localeCompare(b.name, "pt-BR"));
    });
  }, [listed]);

  const exportCsv = async () => {
    setDownloading(true);
    try {
      triggerDownload(await downloadPosSalesReportCsv(params), posSalesReportFilename(params));
      toast.success("Vendas do caixa exportadas");
    } catch (error) {
      toast.error(error instanceof ApiError && error.message ? error.message : "Não foi possível exportar agora. Tente de novo.");
    } finally {
      setDownloading(false);
    }
  };

  let body: ReactNode;
  if (query.isError && !query.data) {
    const error = query.error;
    if (error instanceof ApiError && error.httpStatus === 403) {
      body = <p className="text-sm text-muted-foreground">Seu perfil não inclui o relatório do caixa. Peça a quem administra a empresa para liberar.</p>;
    } else {
      body = (
        <ScreenState kind="error" headingLevel="h2" title="Não foi possível carregar o relatório do caixa" description={loadErrorMessage(error)}
          action={{ label: "Tentar de novo", onClick: () => void query.refetch() }} />
      );
    }
  } else if (!valid) {
    body = null;
  } else if (!query.data) {
    body = <ScreenState kind="loading" title="Carregando o relatório do caixa…" />;
  } else {
    body = (
      <div aria-busy={query.isFetching} className={cn("transition-opacity", query.isFetching && "opacity-70")}>
        <ReportBody report={query.data} />
        <div className="mt-4"><SalesOneByOne params={params} /></div>
      </div>
    );
  }

  const ownOnly = query.data?.ownOnly === true;
  // O terminal escolhido continua na lista mesmo se deixar de estar ativo: a tela mostra o filtro que vai ao servidor.
  const terminalOptions = (terminals.data ?? []).filter((entry) => entry.active || entry.id === terminal);
  // Números na tela ainda do filtro anterior: o CSV (dos filtros atuais) não sai até a resposta deles chegar.
  const showingPrevious = query.isPlaceholderData;

  return (
    <section aria-labelledby={headingId} className="mb-4 space-y-4 rounded-lg border bg-card p-3 sm:p-4">
      <div className="flex flex-col gap-3 sm:flex-row sm:items-start sm:justify-between">
        <div className="min-w-0">
          <h2 id={headingId} className="text-base font-semibold text-foreground">Relatório de vendas do caixa</h2>
          <p className="text-xs text-muted-foreground">Números calculados pelo servidor, em centavos, só com as vendas do caixa.</p>
        </div>
        <Button type="button" variant="outline" className="h-11 w-full sm:w-auto" onClick={() => void exportCsv()} disabled={!valid || downloading || showingPrevious}>
          <Download aria-hidden="true" className="mr-2 h-4 w-4" />
          Exportar CSV
        </Button>
      </div>

      <div data-testid="pdv-relatorio-filtros" className="grid grid-cols-1 gap-3 sm:grid-cols-2 lg:grid-cols-4">
        <div className="space-y-1">
          <Label htmlFor={fromId} className="text-xs text-muted-foreground">De</Label>
          <Input id={fromId} type="date" value={from} max={to || undefined} onChange={(event) => setFromChosen(event.target.value)} className="h-11"
            aria-invalid={errors.from ? true : undefined} aria-describedby={errors.from ? `${fromId}-erro` : undefined} />
          {errors.from ? <p id={`${fromId}-erro`} className="text-xs text-danger">{errors.from}</p> : null}
        </div>
        <div className="space-y-1">
          <Label htmlFor={toId} className="text-xs text-muted-foreground">Até</Label>
          <Input id={toId} type="date" value={to} min={from || undefined} onChange={(event) => setToChosen(event.target.value)} className="h-11"
            aria-invalid={errors.to ? true : undefined} aria-describedby={errors.to ? `${toId}-erro` : undefined} />
          {errors.to ? <p id={`${toId}-erro`} className="text-xs text-danger">{errors.to}</p> : null}
        </div>
        <div className="space-y-1">
          <Label htmlFor={terminalId} className="text-xs text-muted-foreground">Terminal</Label>
          <select id={terminalId} value={terminal} onChange={(event) => setTerminal(event.target.value)} className={SELECT_CLASS}>
            <option value="">Todos os terminais</option>
            {terminalOptions.map((entry) => <option key={entry.id} value={entry.id}>{entry.active ? entry.name : `${entry.name} (inativo)`}</option>)}
          </select>
        </div>
        {ownOnly ? null : (
          <div className="space-y-1">
            <Label htmlFor={sellerId} className="text-xs text-muted-foreground">Vendedor</Label>
            <select id={sellerId} value={seller} onChange={(event) => setSeller(event.target.value)} className={SELECT_CLASS}>
              <option value="">Todos os vendedores</option>
              {sellers.map((entry) => <option key={entry.id} value={entry.id}>{entry.name}</option>)}
            </select>
          </div>
        )}
        {currentShiftId ? (
          <div className="flex min-h-11 items-center gap-2 sm:col-span-2 lg:col-span-4">
            <input id={shiftId} type="checkbox" checked={onlyShift} onChange={(event) => setOnlyShift(event.target.checked)}
              className="h-5 w-5 rounded border-input accent-primary" />
            <Label htmlFor={shiftId} className="text-sm">Só o turno aberto agora</Label>
          </div>
        ) : null}
      </div>

      {fromChosen === null || toChosen === null ? <BusinessDayNotice day={day} /> : null}

      {body}
    </section>
  );
}
