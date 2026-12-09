import { useQueries } from "@tanstack/react-query";
import { toast } from "sonner";

import { SidePanel } from "@/components/ds/SidePanel";
import { Button } from "@/components/ui/button";

import { errorMessage, listReconciliationLines, type BankAccountOption, type ReconciliationLine } from "./api";
import { formatCents, formatDateBr, formatSignedCents } from "./format";
import { InlineError } from "./fields";
import { useIdempotencyKeeper, useReconciliationCompanyId, useTransferMutation } from "./hooks";
import { reconciliationKeys } from "./keys";

export interface TransferPanelProps {
  line: ReconciliationLine;
  open: boolean;
  onOpenChange: (open: boolean) => void;
  accounts: readonly BankAccountOption[];
  canConfirm: boolean;
}

/**
 * "É transferência": a outra ponta (mesmo valor, sinal oposto) é uma linha ainda sem conciliar de OUTRA conta da empresa.
 * Mostra só as que servem, com a conta e a data, e liga as duas de uma vez.
 */
export function TransferPanel({ line, open, onOpenChange, accounts, canConfirm }: TransferPanelProps) {
  const companyId = useReconciliationCompanyId();
  const others = accounts.filter((account) => account.id.toLowerCase() !== line.bankAccountId.toLowerCase());
  const results = useQueries({
    queries: others.map((account) => ({
      queryKey: reconciliationKeys.transferCandidates(companyId, account.id),
      queryFn: () => listReconciliationLines({ bankAccountId: account.id, status: "pendente", page: 1, pageSize: 100 }),
      enabled: open,
    })),
  });
  const mutation = useTransferMutation();
  const keeper = useIdempotencyKeeper("concil-transf");
  const loading = results.some((result) => result.isPending);
  const failed = results.find((result) => result.isError);
  const candidates = others.flatMap((account, index) =>
    (results[index]?.data?.items ?? [])
      .filter((candidate) => candidate.amountCents === -line.amountCents)
      .map((candidate) => ({ account, candidate })));

  return (
    <SidePanel open={open} onOpenChange={onOpenChange} title="É transferência entre contas">
      <div className="space-y-4">
        <p className="text-sm text-muted-foreground">
          Transferência é dinheiro que saiu de uma conta sua e entrou em outra. Escolha a outra ponta de{" "}
          <strong className="text-foreground">{formatCents(Math.abs(line.amountCents))}</strong>, que ainda não foi conciliada.
        </p>
        {loading ? <p className="text-sm text-muted-foreground" role="status">Procurando nas outras contas…</p> : null}
        {failed ? <InlineError>{errorMessage(failed.error, "Não foi possível procurar nas outras contas. Tente de novo.")}</InlineError> : null}
        {!loading && !failed && others.length === 0 ? <p className="text-sm text-muted-foreground">A empresa tem só esta conta. Cadastre a outra conta para registrar a transferência.</p> : null}
        {!loading && !failed && others.length > 0 && candidates.length === 0 ? (
          <p className="text-sm text-muted-foreground">Não há, nas outras contas, uma linha {line.amountCents < 0 ? "de entrada" : "de saída"} de {formatCents(Math.abs(line.amountCents))} sem conciliar. Importe o extrato da outra conta primeiro.</p>
        ) : null}
        <ul className="space-y-2">
          {candidates.map(({ account, candidate }) => (
            <li key={candidate.id} className="space-y-2 rounded-md border border-border p-3">
              <p className="break-words text-sm font-medium text-foreground">{account.name}</p>
              <p className="break-words text-sm text-muted-foreground">{formatDateBr(candidate.postedOn)} · {candidate.description} · {formatSignedCents(candidate.amountCents)}</p>
              {canConfirm ? (
                <Button
                  type="button"
                  size="sm"
                  disabled={mutation.isPending}
                  onClick={() => mutation.mutate(
                    { transactionId: line.id, counterpartTransactionId: candidate.id, idempotencyKey: keeper.keyFor(`${line.id}:${candidate.id}`) },
                    { onSuccess: () => { keeper.reset(); toast.success("Transferência conciliada."); onOpenChange(false); } },
                  )}
                >
                  Ligar as duas linhas
                </Button>
              ) : null}
            </li>
          ))}
        </ul>
        <InlineError>{mutation.isError ? errorMessage(mutation.error) : null}</InlineError>
      </div>
    </SidePanel>
  );
}
