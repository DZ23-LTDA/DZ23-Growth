import { PixMandateCard } from "@/features/charges/PixMandateCard";
import { useId, useState, type ReactNode } from "react";
import { Link } from "react-router";
import { toast } from "sonner";

import { DataTable, type DataTableColumn } from "@/components/ds/DataTable";
import { ScreenState } from "@/components/ds/ScreenState";
import { SidePanel } from "@/components/ds/SidePanel";
import { useScreenState } from "@/components/ds/useScreenState";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { useAccess } from "@/features/access/useAccess";
import { IssueFromOriginButton } from "@/features/fiscal/issue/IssueFromOriginButton";
import { ApiError } from "@/lib/http/ApiError";
import { cn } from "@/lib/utils";

import { salesErrorInfo, type ContractAdjustmentRecord, type ContractBillingRow, type ContractStatus, type ContractSummary } from "./api";
import { useContract, useContractAdjustments, useContractPreview, useContracts, useEditAdjustment, usePartyNames, useRejectAdjustment } from "./hooks";
import { salesFormHref } from "./openSalesForm";
import { ADJUSTMENT_INDEX_LABELS, brl, FREQUENCY_LABELS, percentToBp } from "./sales-form.schema";
import { competenceLabel, CONTRACT_STATUS_LABELS, dateBr, percentText } from "./sales-status";

export interface ContractsListProps {
  /** Contrato aberto no painel (`?contrato=<id>`). */
  openId: string | null;
  onOpen: (id: string) => void;
  onClose: () => void;
}

const SELECT_CLASS =
  "flex h-9 w-full cursor-pointer rounded-md border border-input bg-background px-3 py-1 text-base shadow-sm focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring md:text-sm";

const CONTRACT_TONE: Record<ContractStatus, string> = {
  rascunho: "border-border bg-muted",
  ativo: "border-success/40 bg-success/10",
  suspenso: "border-warning/40 bg-warning/10",
  encerrado: "border-border bg-muted",
};

function ContractBadge({ status }: { status: ContractStatus }) {
  return <span className={cn("inline-flex rounded-full border px-2 py-0.5 text-xs font-medium text-foreground", CONTRACT_TONE[status])}>{CONTRACT_STATUS_LABELS[status]}</span>;
}

/**
 * F2-G5 — aba Contratos da página Vendas (venda recorrente, D3/D4): lista com a próxima cobrança e,
 * no painel, o valor de cada cobrança, a prévia dos próximos 12 meses e os reajustes propostos, que
 * podem ser recusados ou ter o percentual editado (o servidor avisa 15 dias antes; sem decisão, vale
 * o proposto).
 */
export function ContractsList({ openId, onOpen, onClose }: ContractsListProps) {
  const { can } = useAccess();
  const statusId = useId();
  const searchId = useId();
  const [status, setStatus] = useState<ContractStatus | "">("");
  const [search, setSearch] = useState("");
  const params = { ...(status ? { status } : {}), ...(search.trim() ? { q: search.trim() } : {}) };
  const query = useContracts(params);
  const items = query.data ?? [];
  const names = usePartyNames(items.map((contract) => contract.partyId));
  const kind = useScreenState(query, { isEmpty: (data) => (data as ContractSummary[]).length === 0 });
  const filtered = Boolean(status || search.trim());

  const columns: DataTableColumn<ContractSummary>[] = [
    { id: "numero", header: "Nº", cell: (contract) => <span className="tabular-nums font-medium">{contract.number}</span> },
    { id: "cliente", header: "Cliente", cell: (contract) => names.get(contract.partyId) ?? "Cliente" },
    { id: "situacao", header: "Situação", cell: (contract) => <ContractBadge status={contract.status} /> },
    { id: "frequencia", header: "Cobrança", cell: (contract) => FREQUENCY_LABELS[contract.billing.frequency] ?? contract.billing.frequency },
    { id: "proxima", header: "Próxima cobrança", cell: (contract) => <span className="tabular-nums">{contract.status === "ativo" ? dateBr(contract.nextBillingDate) : "—"}</span> },
  ];

  let content: ReactNode;
  if (kind === "empty") {
    content = filtered ? (
      <ScreenState kind="empty" headingLevel="h2" title="Nenhum contrato encontrado" description="Limpe os filtros para ver todos."
        action={{ label: "Limpar filtros", onClick: () => { setStatus(""); setSearch(""); } }} />
    ) : (
      <section role="status" className="space-y-3 rounded-lg border border-dashed border-border p-6 text-center">
        <h2 className="text-lg font-semibold">Nenhum contrato ainda</h2>
        <p className="text-sm text-muted-foreground">Contrato é venda recorrente: gera a venda e a conta a receber de cada mês, sozinho.</p>
        {can("contracts", "create") ? (
          <Button asChild><Link to={salesFormHref("recorrente")}>Novo contrato</Link></Button>
        ) : null}
      </section>
    );
  } else if (kind === "loading" || kind === "ready" || (kind === "stale" && query.data)) {
    content = (
      <DataTable label="Contratos" columns={columns} rows={items} getRowId={(contract) => contract.id}
        state={kind === "loading" ? "loading" : "ready"} emptyState={null} onRowClick={(contract) => onOpen(contract.id)} />
    );
  } else {
    content = <ScreenState kind={kind} headingLevel="h2" action={kind === "error" ? { label: "Tentar de novo", onClick: () => void query.refetch() } : undefined} />;
  }

  return (
    <div className="space-y-4">
      <div className="grid gap-3 sm:grid-cols-[minmax(0,2fr)_minmax(0,1fr)]">
        <div className="space-y-1.5">
          <Label htmlFor={searchId}>Buscar contrato</Label>
          <Input id={searchId} type="search" placeholder="Número ou cliente" value={search} onChange={(event) => setSearch(event.target.value)} />
        </div>
        <div className="space-y-1.5">
          <Label htmlFor={statusId}>Situação do contrato</Label>
          <select id={statusId} className={SELECT_CLASS} value={status} onChange={(event) => setStatus(event.target.value as ContractStatus | "")}>
            <option value="">Todas</option>
            {(Object.keys(CONTRACT_STATUS_LABELS) as ContractStatus[]).map((value) => <option key={value} value={value}>{CONTRACT_STATUS_LABELS[value]}</option>)}
          </select>
        </div>
      </div>
      {content}
      <ContractPanel contractId={openId} onClose={onClose} />
    </div>
  );
}

function ContractPanel({ contractId, onClose }: { contractId: string | null; onClose: () => void }) {
  const query = useContract(contractId);
  const contract = query.data;
  const title = contract && contract.id === contractId ? `Contrato nº ${contract.number}` : "Contrato";
  return (
    <SidePanel open={contractId !== null} onOpenChange={(open) => { if (!open) onClose(); }} title={title}>
      {query.isPending ? (
        <p role="status" className="text-sm text-muted-foreground">Carregando o contrato…</p>
      ) : query.isError || !contract ? (
        <p className="text-sm">{ApiError.from(query.error).httpStatus === 404 ? "Contrato não encontrado." : "Não foi possível abrir o contrato agora."}</p>
      ) : (
        <ContractBody key={contract.id} contractId={contract.id} />
      )}
    </SidePanel>
  );
}

function ContractBody({ contractId }: { contractId: string }) {
  const baseId = useId();
  const { can } = useAccess();
  const contract = useContract(contractId).data!;
  const names = usePartyNames([contract.partyId]);
  const previewable = contract.status !== "encerrado" && contract.billing.dayOfMonth !== undefined;
  const preview = useContractPreview(contractId, previewable);
  const adjustments = useContractAdjustments(contractId);
  const pending = (adjustments.data ?? []).filter((record) => record.status === "proposto" || record.status === "adiado");

  return (
    <div className="space-y-5 text-sm">
      <div className="space-y-1">
        <ContractBadge status={contract.status} />
        <p className="text-base font-medium">{names.get(contract.partyId) ?? "Cliente"}</p>
        <p className="text-muted-foreground">
          {FREQUENCY_LABELS[contract.billing.frequency] ?? contract.billing.frequency}
          {contract.billing.dayOfMonth ? `, todo dia ${contract.billing.dayOfMonth}` : ""} · {contract.billingsGenerated} cobrança(s) gerada(s)
        </p>
        <p>Valor de cada cobrança: <span className="font-medium tabular-nums">{brl(contract.amountCents)}</span></p>
        {contract.next ? (
          <p className="font-medium tabular-nums">Próxima cobrança: {dateBr(contract.next.dueDate)} · {brl(contract.next.amountCents)}</p>
        ) : contract.status === "ativo" ? null : (
          <p className="text-muted-foreground">Sem próxima cobrança: o contrato está {CONTRACT_STATUS_LABELS[contract.status].toLowerCase()}.</p>
        )}
      </div>

      {pending.length > 0 ? (
        <section aria-labelledby={`${baseId}-reajuste`} className="space-y-3">
          <h3 id={`${baseId}-reajuste`} className="font-semibold">Reajuste</h3>
          {pending.map((record) => <AdjustmentCard key={record.id} contractId={contractId} record={record} canEdit={can("contracts", "edit")} />)}
        </section>
      ) : null}

      {/* F3-I4: Pix Automático do contrato (se esconde sozinho sem charges.view). */}
      <PixMandateCard contractId={contractId} contractActive={contract.status === "ativo"} />

      <ContractBillings contractId={contractId} billings={contract.billings} />

      <section aria-labelledby={`${baseId}-previa`} className="space-y-2">
        <h3 id={`${baseId}-previa`} className="font-semibold">Próximos 12 meses</h3>
        {!previewable ? (
          <p className="text-muted-foreground">{contract.status === "encerrado" ? "Contrato encerrado: não há próximas cobranças." : "Defina o dia de vencimento para ver a prévia."}</p>
        ) : preview.isPending ? (
          <p role="status" className="text-muted-foreground">Calculando a prévia…</p>
        ) : preview.isError ? (
          <p>{salesErrorInfo(preview.error).message}</p>
        ) : (preview.data ?? []).length === 0 ? (
          <p className="text-muted-foreground">Nenhuma cobrança prevista.</p>
        ) : (
          <table aria-label="Próximas 12 cobranças" className="w-full text-left tabular-nums">
            <thead>
              <tr className="border-b border-border text-xs text-muted-foreground">
                <th scope="col" className="py-1 pr-2 font-medium">Vencimento</th>
                <th scope="col" className="py-1 pr-2 font-medium">Referente a</th>
                <th scope="col" className="py-1 text-right font-medium">Valor</th>
              </tr>
            </thead>
            <tbody>
              {(preview.data ?? []).map((entry) => (
                <tr key={`${entry.competence}-${entry.dueDate}`} className="border-b border-border/60">
                  <td className="py-1 pr-2">{dateBr(entry.dueDate)}</td>
                  <td className="py-1 pr-2">{competenceLabel(entry.competence)}</td>
                  <td className="py-1 text-right">
                    {brl(entry.amountCents)}
                    {entry.projected ? <span className="block text-xs text-muted-foreground">com reajuste previsto</span> : null}
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        )}
      </section>
    </div>
  );
}

/** Quantas cobranças aparecem de início (cada uma consulta a nota do seu ciclo); "Ver todas" mostra o resto. */
const BILLINGS_SHOWN = 6;

/**
 * F4-I3: cobranças já geradas do contrato, da mais nova para a mais velha. Cada ciclo gerado tem o seu "Emitir nota"
 * (NFS-e da competência, com prévia do servidor) ou a nota ligada, quando já existe.
 */
function ContractBillings({ contractId, billings }: { contractId: string; billings: ContractBillingRow[] }) {
  const baseId = useId();
  const [all, setAll] = useState(false);
  if (billings.length === 0) return null;
  const sorted = [...billings].sort((a, b) => (a.competence < b.competence ? 1 : a.competence > b.competence ? -1 : 0));
  const shown = all ? sorted : sorted.slice(0, BILLINGS_SHOWN);
  return (
    <section aria-labelledby={`${baseId}-cobrancas`} className="space-y-2">
      <h3 id={`${baseId}-cobrancas`} className="font-semibold">Cobranças geradas</h3>
      <ul aria-label="Cobranças geradas" className="divide-y divide-border rounded-md border border-border">
        {shown.map((billing) => (
          <li key={billing.id} className="space-y-2 p-2">
            <div className="flex flex-wrap items-baseline justify-between gap-x-3 gap-y-1">
              <span className="font-medium">{competenceLabel(billing.competence)}</span>
              <span className="tabular-nums text-muted-foreground">Vence {dateBr(billing.dueDate)} · {brl(billing.amountCents)}</span>
            </div>
            {billing.status === "cancelada" ? (
              <p className="text-muted-foreground">Cancelada</p>
            ) : billing.salesDocumentId ? (
              <IssueFromOriginButton
                origin={{ kind: "contrato_ciclo", contractId, cycleId: billing.id }}
                type="nfse"
                label="Emitir nota"
                allowedTypes={["nfse", "nfse_nacional", "nfe"]}
              />
            ) : null}
          </li>
        ))}
      </ul>
      {sorted.length > BILLINGS_SHOWN && !all ? (
        <Button type="button" variant="ghost" size="sm" onClick={() => setAll(true)}>Ver todas as cobranças</Button>
      ) : null}
    </section>
  );
}

function AdjustmentCard({ contractId, record, canEdit }: { contractId: string; record: ContractAdjustmentRecord; canEdit: boolean }) {
  const baseId = useId();
  const reject = useRejectAdjustment();
  const edit = useEditAdjustment();
  const [editing, setEditing] = useState(false);
  const [percent, setPercent] = useState("");
  const [error, setError] = useState<string | null>(null);
  const [problem, setProblem] = useState<string | null>(null);
  const source = record.mode === "indice" && record.index ? ADJUSTMENT_INDEX_LABELS[record.index] : "percentual fixo";

  const doReject = async () => {
    setProblem(null);
    try {
      await reject.mutateAsync({ contractId, adjustmentId: record.id });
      toast.success("Reajuste recusado: a próxima cobrança fica com o valor atual.");
    } catch (failure) {
      setProblem(salesErrorInfo(failure).message);
    }
  };

  const doEdit = async () => {
    const bp = percent.trim() ? percentToBp(percent) : null;
    if (bp === null) {
      setError("Informe um percentual de 0 a 100, como 4,5.");
      return;
    }
    setError(null);
    setProblem(null);
    try {
      await edit.mutateAsync({ contractId, adjustmentId: record.id, percentBp: bp });
      setEditing(false);
      setPercent("");
      toast.success("Percentual do reajuste atualizado.");
    } catch (failure) {
      setProblem(salesErrorInfo(failure).message);
    }
  };

  if (record.status === "adiado") {
    return (
      <div className="rounded-md border border-warning/40 bg-warning/10 p-3">
        <p className="font-medium">Reajuste de {competenceLabel(record.competence)} adiado</p>
        <p>O índice do período ainda não saiu. A cobrança segue com o valor atual até ele sair; nada é aplicado como zero.</p>
      </div>
    );
  }

  return (
    <div className="space-y-2 rounded-md border border-border p-3">
      <p className="font-medium">Reajuste proposto para {competenceLabel(record.competence)}</p>
      <p className="tabular-nums">
        {brl(record.beforeCents)} → {record.afterCents !== undefined ? brl(record.afterCents) : "—"} ({source} {percentText(record.accumulatedPercent)})
      </p>
      <p className="text-muted-foreground">Se ninguém recusar, o novo valor vale a partir dessa cobrança.</p>
      {problem ? <p role="alert" className="text-danger">{problem}</p> : null}
      {canEdit ? (
        editing ? (
          <div className="flex flex-wrap items-end gap-2">
            <div className="space-y-1">
              <Label htmlFor={`${baseId}-percentual`}>Novo percentual (%)</Label>
              <Input id={`${baseId}-percentual`} inputMode="decimal" className="w-32" value={percent}
                aria-invalid={error ? true : undefined} aria-describedby={error ? `${baseId}-erro` : undefined}
                onChange={(event) => { setPercent(event.target.value); setError(null); }} />
            </div>
            <Button type="button" size="sm" disabled={edit.isPending} onClick={() => void doEdit()}>Salvar percentual</Button>
            <Button type="button" size="sm" variant="ghost" onClick={() => { setEditing(false); setError(null); }}>Voltar</Button>
            {error ? <p id={`${baseId}-erro`} className="basis-full text-xs text-danger">{error}</p> : null}
          </div>
        ) : (
          <div className="flex flex-wrap gap-2">
            <Button type="button" size="sm" variant="outline" disabled={reject.isPending} onClick={() => void doReject()}>Recusar reajuste</Button>
            <Button type="button" size="sm" variant="ghost" onClick={() => setEditing(true)}>Editar percentual</Button>
          </div>
        )
      ) : null}
    </div>
  );
}
