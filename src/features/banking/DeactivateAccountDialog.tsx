import { Loader2 } from "lucide-react";
import { useEffect, useState } from "react";

import {
  AlertDialog,
  AlertDialogCancel,
  AlertDialogContent,
  AlertDialogDescription,
  AlertDialogFooter,
  AlertDialogHeader,
  AlertDialogTitle,
} from "@/components/ui/alert-dialog";
import { Button } from "@/components/ui/button";
import { buttonVariants } from "@/components/ui/button.variants";

import { bankingErrorInfo, serverCodeOf, type BankAccount } from "./api";
import { useDeactivateBankAccount } from "./hooks";

export interface DeactivateAccountDialogProps {
  account: BankAccount | null;
  onOpenChange: (open: boolean) => void;
  /** Conta com saldo: leva a pessoa à transferência para zerar. */
  onTransferBalance?: (account: BankAccount) => void;
  /** Só aparece quando a pessoa pode transferir. */
  canTransfer: boolean;
  onDone?: (account: BankAccount) => void;
}

/**
 * F3-I2 — desativar uma conta pede confirmação. A conta some das escolhas, o histórico fica e dá para
 * reativar. Com saldo diferente de zero o servidor recusa (409): a tela mostra quanto sobra e oferece a
 * transferência.
 */
export function DeactivateAccountDialog({ account, onOpenChange, onTransferBalance, canTransfer, onDone }: DeactivateAccountDialogProps) {
  const deactivate = useDeactivateBankAccount();
  const [problem, setProblem] = useState<{ message: string; hasBalance: boolean } | null>(null);

  useEffect(() => setProblem(null), [account?.id]);

  const confirm = async () => {
    if (!account) return;
    setProblem(null);
    try {
      await deactivate.mutateAsync(account.id);
      onDone?.(account);
      onOpenChange(false);
    } catch (error) {
      setProblem({ message: bankingErrorInfo(error).message, hasBalance: serverCodeOf(error) === "BANK_ACCOUNT_HAS_BALANCE" });
    }
  };

  return (
    <AlertDialog open={account !== null} onOpenChange={(next) => (deactivate.isPending ? undefined : onOpenChange(next))}>
      <AlertDialogContent>
        <AlertDialogHeader>
          <AlertDialogTitle>Desativar {account?.name}?</AlertDialogTitle>
          <AlertDialogDescription>
            A conta sai das escolhas de pagamento e recebimento. O histórico fica e você pode reativá-la depois. Para desativar, o saldo precisa estar zerado.
          </AlertDialogDescription>
        </AlertDialogHeader>
        {problem ? <p role="alert" className="rounded-md border border-danger/40 bg-danger/10 p-3 text-sm text-danger">{problem.message}</p> : null}
        <AlertDialogFooter>
          <AlertDialogCancel disabled={deactivate.isPending}>Cancelar</AlertDialogCancel>
          {problem?.hasBalance && canTransfer && account ? (
            <Button type="button" variant="outline" onClick={() => { onOpenChange(false); onTransferBalance?.(account); }}>
              Transferir o saldo
            </Button>
          ) : null}
          <button type="button" className={buttonVariants({ variant: "destructive" })} disabled={deactivate.isPending} onClick={() => void confirm()}>
            {deactivate.isPending ? <Loader2 className="size-4 animate-spin motion-reduce:animate-none" aria-hidden="true" /> : null}
            Desativar
          </button>
        </AlertDialogFooter>
      </AlertDialogContent>
    </AlertDialog>
  );
}
