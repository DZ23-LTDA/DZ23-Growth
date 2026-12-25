import { useState } from "react";

import { useCompanyZone } from "@/contexts/company-zone";
import { Field } from "@/components/ds/Field";
import { ScreenState } from "@/components/ds/ScreenState";
import { SidePanel } from "@/components/ds/SidePanel";
import { isForbidden } from "@/components/ds/useScreenState";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";

import { bankingErrorInfo, type BankAccount, type LedgerLine } from "./api";
import { formatCents, formatDateBR } from "./format";
import { useAccountLedger } from "./hooks";

export interface AccountMovementsProps {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  account: BankAccount | null;
}

const PAGE_SIZE = 50;
const MINUS = "−";

/** Nome do tipo de lançamento do razão em português; o que não é conhecido não vira chip (a descrição já diz). */
function kindLabel(kind: string): string | null {
  if (kind === "transferencia") return "Transferência";
  if (kind === "baixa_juros") return "Juros";
  if (kind === "baixa_multa") return "Multa";
  if (kind.startsWith("estorno")) return "Estorno";
  return null;
}

function MovementLine({ line }: { line: LedgerLine }) {
  const companyZone = useCompanyZone();
  const incoming = line.amountCents >= 0;
  const label = kindLabel(line.kind);
  return (
    <li className="flex items-start justify-between gap-3 border-b border-border py-3 last:border-b-0">
      <div className="min-w-0 space-y-0.5">
        <p className="break-words text-sm font-medium text-foreground">{line.description}</p>
        <p className="break-words text-xs text-muted-foreground">{formatDateBR(line.on, companyZone)}</p>
        {label ? <span className="inline-block rounded-md border border-border bg-muted px-2 py-0.5 text-xs font-medium text-foreground">{label}</span> : null}
      </div>
      <div className="shrink-0 text-right">
        <p className={`text-sm font-semibold tabular-nums ${incoming ? "text-success" : "text-foreground"}`}>
          {incoming ? "+" : MINUS} {formatCents(Math.abs(line.amountCents))}
        </p>
        <p className="text-xs tabular-nums text-muted-foreground">Saldo {formatCents(line.runningBalanceCents)}</p>
      </div>
    </li>
  );
}

function Summary({ label, cents }: { label: string; cents: number }) {
  return (
    <div className="space-y-0.5">
      <dt className="text-xs text-muted-foreground">{label}</dt>
      <dd className="text-sm font-semibold tabular-nums text-foreground">{formatCents(cents)}</dd>
    </div>
  );
}

/**
 * F3-I2 — movimentos de uma conta, em painel lateral, pelo razão da conta: o período (padrão do servidor: do dia 1º do
 * mês até hoje), o saldo inicial, as linhas com o saldo depois de cada uma e o saldo final, paginados de 50 em 50.
 * Quem escolhe o período é a pessoa (até 400 dias; o servidor recusa mais que isso e a mensagem dele aparece).
 */
export function AccountMovements({ open, onOpenChange, account }: AccountMovementsProps) {
  const companyZone = useCompanyZone();
  const [from, setFrom] = useState("");
  const [to, setTo] = useState("");
  const [page, setPage] = useState(1);
  const ledger = useAccountLedger(open && account ? account.id : null, { ...(from ? { from } : {}), ...(to ? { to } : {}), page, pageSize: PAGE_SIZE });
  if (!account) return null;

  const data = ledger.data;
  const pages = data ? Math.max(1, Math.ceil(data.total / data.pageSize)) : 1;

  let body;
  if (ledger.isPending) {
    body = <p role="status" className="text-sm text-muted-foreground">Carregando os movimentos…</p>;
  } else if (ledger.isError && !data && isForbidden(ledger.error)) {
    body = <ScreenState kind="forbidden" headingLevel="h2" title="Sem acesso" description="O seu perfil não vê os movimentos desta conta." />;
  } else if (ledger.isError && !data) {
    body = <ScreenState kind="error" headingLevel="h2" description={bankingErrorInfo(ledger.error).message} action={{ label: "Tentar de novo", onClick: () => void ledger.refetch() }} />;
  } else if (data) {
    body = (
      <div className="space-y-4">
        <p className="text-sm text-muted-foreground">{`Período: ${formatDateBR(data.from, companyZone)} a ${formatDateBR(data.to, companyZone)}`}</p>
        <dl className="grid grid-cols-3 gap-3 rounded-lg border border-border bg-muted/30 p-3">
          <Summary label="Saldo inicial" cents={data.openingBalanceCents} />
          <Summary label="Movimento do período" cents={data.periodCents} />
          <Summary label="Saldo final" cents={data.closingBalanceCents} />
        </dl>
        {data.items.length === 0 ? (
          <p className="text-sm text-muted-foreground">Nenhum movimento neste período.</p>
        ) : (
          <ul aria-label="Movimentos">
            {data.items.map((line) => <MovementLine key={line.entryId} line={line} />)}
          </ul>
        )}
        {data.total > data.pageSize ? (
          <nav aria-label="Páginas dos movimentos" className="flex items-center justify-between gap-2">
            <Button type="button" variant="outline" size="sm" disabled={page <= 1 || ledger.isFetching} onClick={() => setPage((current) => Math.max(1, current - 1))}>Página anterior</Button>
            <span className="text-sm text-muted-foreground">{`Página ${data.page} de ${pages}`}</span>
            <Button type="button" variant="outline" size="sm" disabled={page >= pages || ledger.isFetching} onClick={() => setPage((current) => current + 1)}>Próxima página</Button>
          </nav>
        ) : null}
      </div>
    );
  }

  return (
    <SidePanel open={open} onOpenChange={onOpenChange} title={`Movimentos de ${account.name}`}>
      <div className="space-y-4">
        <div className="grid gap-3 sm:grid-cols-2">
          <Field label="De">
            <Input type="date" value={from} onChange={(event) => { setFrom(event.target.value); setPage(1); }} />
          </Field>
          <Field label="Até">
            <Input type="date" value={to} onChange={(event) => { setTo(event.target.value); setPage(1); }} />
          </Field>
        </div>
        {body}
      </div>
    </SidePanel>
  );
}
