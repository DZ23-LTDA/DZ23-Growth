import { useState } from "react";
import { toast } from "sonner";

import { useCompanyZone } from "@/contexts/company-zone";
import { ScreenState } from "@/components/ds/ScreenState";
import { SidePanel } from "@/components/ds/SidePanel";
import { isForbidden } from "@/components/ds/useScreenState";
import { Button } from "@/components/ui/button";
import { ReasonDialog } from "@/features/reconciliation/ReasonDialog";

import { bankingErrorInfo, type BankAccount, type TransferRow } from "./api";
import { formatCents, formatDateBR } from "./format";
import { useReverseTransfer, useTransfers } from "./hooks";

export interface TransfersPanelProps {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  /** Todas as contas (ativas ou não): só para dizer o nome de cada lado da transferência. */
  accounts: readonly BankAccount[];
}

const PAGE_SIZE = 50;
const PARAMS = { status: "ativa", page: 1, pageSize: PAGE_SIZE } as const;

/**
 * F3-I2 — "Desfazer transferência": escolhe numa lista as transferências ainda ativas (mais nova primeiro) e desfaz
 * uma com o motivo. Desfazer estorna a saída e a entrada juntas e exige `bank_accounts.approve` (quem abre este
 * painel já passou por essa barreira na tela). Transferência com conta fora do escopo do perfil nem aparece.
 */
export function TransfersPanel({ open, onOpenChange, accounts }: TransfersPanelProps) {
  const companyZone = useCompanyZone();
  const query = useTransfers(PARAMS, open);
  const reverse = useReverseTransfer();
  const [target, setTarget] = useState<TransferRow | null>(null);
  const [problem, setProblem] = useState<string | null>(null);

  const nameOf = (id: string) => accounts.find((account) => account.id === id)?.name ?? "outra conta";
  // O servidor já filtra por situação; a tela confere de novo para nunca oferecer "desfazer" no que já foi desfeito.
  const items = (query.data?.items ?? []).filter((row) => row.status === "ativa");

  let body;
  if (query.isPending) {
    body = <p role="status" className="text-sm text-muted-foreground">Carregando as transferências…</p>;
  } else if (query.isError && isForbidden(query.error)) {
    body = <ScreenState kind="forbidden" headingLevel="h2" title="Sem acesso" description="O seu perfil não vê as transferências." />;
  } else if (query.isError) {
    body = <ScreenState kind="error" headingLevel="h2" action={{ label: "Tentar de novo", onClick: () => void query.refetch() }} />;
  } else if (items.length === 0) {
    body = <p className="text-sm text-muted-foreground">Nenhuma transferência para desfazer.</p>;
  } else {
    body = (
      <div className="space-y-3">
        {query.data?.partial ? <p role="status" className="text-sm text-muted-foreground">Você vê só as transferências entre contas do seu perfil.</p> : null}
        <ul aria-label="Transferências que dá para desfazer" className="space-y-2">
          {items.map((row) => (
            <li key={row.id} className="space-y-2 rounded-lg border border-border p-3 text-sm">
              <div className="flex items-start justify-between gap-2">
                <span className="min-w-0 break-words font-medium">{row.description}</span>
                <span className="shrink-0 font-semibold tabular-nums">{formatCents(row.amountCents)}</span>
              </div>
              <p className="break-words text-muted-foreground">
                {`${nameOf(row.fromAccountId)} → ${nameOf(row.toAccountId)} · ${formatDateBR(row.on, companyZone)}${row.byName ? ` · por ${row.byName}` : ""}`}
              </p>
              <Button type="button" variant="outline" size="sm" aria-label={`Desfazer: ${row.description}`} onClick={() => { setProblem(null); setTarget(row); }}>
                Desfazer
              </Button>
            </li>
          ))}
        </ul>
        {query.data && query.data.total > query.data.items.length ? (
          <p className="text-xs text-muted-foreground">{`Mostrando as ${query.data.items.length} mais novas de ${query.data.total}.`}</p>
        ) : null}
      </div>
    );
  }

  return (
    <>
      <SidePanel open={open} onOpenChange={onOpenChange} title="Desfazer transferência">
        {body}
      </SidePanel>
      <ReasonDialog
        open={target !== null}
        onOpenChange={(next) => { if (!next) setTarget(null); }}
        title="Desfazer esta transferência?"
        description={
          <span>
            {target ? `${formatCents(target.amountCents)} de ${nameOf(target.fromAccountId)} para ${nameOf(target.toAccountId)}, em ${formatDateBR(target.on, companyZone)}. ` : ""}
            O dinheiro volta para a conta de origem e a transferência sai da lista. O motivo fica registrado.
          </span>
        }
        minLength={3}
        confirmLabel="Sim, desfazer"
        pendingLabel="Desfazendo…"
        pending={reverse.isPending}
        error={problem}
        destructive
        onSubmit={(reason) => {
          if (!target) return;
          setProblem(null);
          reverse.mutate({ id: target.id, reason }, {
            onSuccess: () => { toast.success("Transferência desfeita."); setTarget(null); },
            onError: (error) => setProblem(bankingErrorInfo(error).message),
          });
        }}
      />
    </>
  );
}
